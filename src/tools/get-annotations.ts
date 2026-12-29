import { z } from "zod";
import { zoteroKey } from "../utils/zotero-keys.js";
import { ZoteroApiInterface, ZoteroItemData, isZoteroApiError } from "../types/zotero-types.js";
import { formatJsonResult, formatEmptyResult, formatErrorResponse } from "../utils/error-formatter.js";
import { formatTags } from "../utils/item-formatter.js";
import { asArray, fetchAllPages } from "../utils/pagination.js";
import { isAnnotatable } from "../utils/attachments.js";
import { mapWithConcurrency } from "../utils/concurrency.js";
import { resolveLibrary, libraryArgsSchema } from "../utils/library-context.js";
import { ITEM_KEY_HINT } from "../utils/error-hints.js";

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;
/** Long highlights can make a page too big for the client (Claude Code cuts tool output at 25k tokens by default). */
const MAX_PAGE_CHARS = 40_000;
/** Files of one document read at the same time: few, because a request refused for rate limits fails the whole call. */
const MAX_PARALLEL_FILES = 3;
const MS_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2}))?$/;

export const toolConfig = {
  name: "get_annotations",
  description:
    `Get the annotations the user made in Zotero while reading a document: highlights, underlines, comments, sticky notes, image and ink areas. In Zotero each annotation is a separate item under the document's file (article → PDF → annotations), with its own key and its own tags, so get_items_details on the article does not return them: use this tool instead.

Pass the document's key (all its PDF, EPUB and web snapshot files are read) or the key of one of those files. No annotation keys are needed. Annotations are grouped by file (oldest file first) and, within a file, in reading order. Each one has:
- key, attachment_key (the file it is on: when there are several, get_items_details with these keys gives titles and file names), type (highlight, underline, note, text, image, ink)
- tags: the annotation's own tags, not the document's ([] if none)
- date_modified: when it was last changed (UTC), to tell the new ones from those already read
- text (the marked passage), comment (what the user wrote), color, page, author (group libraries): only when present

Filter with tags to get only the annotations that have at least one of them. And filter with modified_since to get only the annotations modified at or after a UTC timestamp.
If none matches, the result lists the tags in use (available_tags).
At most ${DEFAULT_LIMIT} annotations are returned per call (see limit), fewer when their text is long. If the response has truncated: true, call again with start = next_start and the same filters. total_annotations counts all the matching ones.

Examples:
  - Everything marked in a paper: { "item_key": "ABCD2345" }
  - Only the open questions: { "item_key": "ABCD2345", "tags": ["question"] }
  - Only what changed since 2026-12-27: { "item_key": "ABCD2345", "modified_since": "2026-12-27" }

Read-only. Child notes are not annotations and are not returned. For the text of the whole document use get_item_fulltext.`,
  inputSchema: {
    item_key: zoteroKey().describe("Key of the document (e.g. a journalArticle) or of one of its PDF/EPUB/snapshot attachments, from search_library or get_collection_items"),
    tags: z
      .array(z.string().trim().min(1))
      .min(1)
      .optional()
      .describe("Return only annotations with at least one of these tags (whole tag, case-insensitive). Omit for all annotations."),
    modified_since: z
      .string()
      .trim()
      .regex(MS_DATE_PATTERN, "modified_since: use a UTC date (2026-12-20) or a timestamp with Z or offset")
      .refine((s) => !Number.isNaN(Date.parse(s)), "not a real calendar date")
      .optional()
      .describe("Return only annotations modified at or after this UTC timestamp (ISO 8601, e.g. 2026-12-20T12:00:00Z; a bare date counts as midnight UTC). Omit for all annotations."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_LIMIT)
      .optional()
      .default(DEFAULT_LIMIT)
      .describe(`Maximum number of annotations to return, 1-${MAX_LIMIT} (default: ${DEFAULT_LIMIT})`),
    start: z
      .number()
      .int()
      .min(0)
      .optional()
      .default(0)
      .describe("Offset to start from (default 0). Only needed to continue a truncated response: pass the next_start it returned."),
    ...libraryArgsSchema,
  },
} as const;

const GetAnnotationsSchema = z.object(toolConfig.inputSchema);

/** Plain string comparison on one field, then on the key: the same order on every call, which paging relies on. */
const byField = (field: "annotationSortIndex" | "dateAdded") => (a: ZoteroItemData, b: ZoteroItemData): number => {
  const [x, y] = [a, b].map((i) => `${i[field] ?? ""} ${i.key}`);
  return x < y ? -1 : x > y ? 1 : 0;
};
// Zero-padded numbers of fixed width within a file type (page|offset|top in a PDF), so strings sort in reading order
const bySortIndex = byField("annotationSortIndex");

/** How many annotations from the start of the list fit in one response (at least one). */
function countThatFit(annotations: unknown[]): number {
  let chars = 0;
  for (let n = 0; n < annotations.length; n++) {
    chars += JSON.stringify(annotations[n], null, 2).length;
    if (chars > MAX_PAGE_CHARS) return Math.max(n, 1);
  }
  return annotations.length;
}

function formatAnnotation(item: ZoteroItemData, attachmentKey: string, createdBy?: string) {
  const author = item.annotationAuthorName || createdBy;
  return {
    key: item.key,
    attachment_key: attachmentKey,
    type: item.annotationType,
    ...(item.annotationText && { text: item.annotationText }),
    ...(item.annotationComment && { comment: item.annotationComment }),
    ...(item.annotationColor && { color: item.annotationColor }),
    ...(item.annotationPageLabel && { page: item.annotationPageLabel }),
    ...(author && { author }),
    tags: formatTags(item.tags),
    ...(item.dateModified && { date_modified: item.dateModified }),
  };
}

export async function handleGetAnnotations(
  zoteroApi: ZoteroApiInterface,
  userId: string,
  args: Record<string, unknown>
) {
  const { item_key, tags, modified_since, limit, start, library_type, library_id } = GetAnnotationsSchema.parse(args);
  const { type: libraryType, id: libraryId } = resolveLibrary({ library_type, library_id }, userId);
  const library = () => zoteroApi.library(libraryType, libraryId);
  // In group libraries the user who made an annotation is in the response's meta, not in its data
  const createdBy = new Map<string, string>();
  const children = async (key: string) =>
    (
      await fetchAllPages(async (params) => {
        const response = await library().items(key).children().get(params);
        const meta = response.getMeta();
        asArray(response.getData()).forEach((child, i) => {
          const user = meta[i]?.createdByUser;
          const name = user?.name || user?.username;
          if (child.key && name) createdBy.set(child.key, name);
        });
        return response;
      })
    ).items;

  let item: ZoteroItemData;
  try {
    item = (await library().items(item_key).get()).getData() as ZoteroItemData;
  } catch (err) {
    if (isZoteroApiError(err) && err.response?.status === 404) {
      return formatErrorResponse("Item not found in this library", { item_key, hint: ITEM_KEY_HINT });
    }
    throw err;
  }

  // Starting from the document Zotero already leaves out trashed files and annotations
  if (item.deleted) {
    return formatEmptyResult("This item is in the Zotero trash", {
      item_key,
      suggestion: "Its annotations are not listed. Restore the item in Zotero first, or pass the key of another file.",
    });
  }

  if (item.itemType === "annotation" || item.itemType === "note") {
    return formatErrorResponse(
      `This key is ${item.itemType === "note" ? "a note" : "a single annotation"}: annotations are listed per document.`,
      {
        item_key,
        ...(item.parentItem && { parent_item: item.parentItem }),
        hint: item.parentItem
          ? "Call again with parent_item as item_key."
          : "Pass the key of a regular item or of one of its attachments.",
      }
    );
  }

  // Zotero answers 400 to /children on any other attachment, which would lose the annotations of the rest
  const candidates = item.itemType === "attachment" ? [item] : await children(item_key);
  const attachments = candidates.filter((c) => c.key && isAnnotatable(c)).sort(byField("dateAdded"));

  const files = await mapWithConcurrency(attachments, ({ key }) => children(key!), MAX_PARALLEL_FILES);
  const all = files.flatMap((file, i) => {
    if (file.status === "rejected") throw file.reason;
    const found = file.value.filter((c) => c.itemType === "annotation").sort(bySortIndex);
    return found.map((a) => formatAnnotation(a, attachments[i].key!, createdBy.get(a.key!)));
  });

  if (all.length === 0) {
    return formatEmptyResult("No annotations found for this item", {
      item_key,
      suggestion:
        attachments.length === 0
          ? "There is no stored PDF, EPUB or web snapshot here, the only files that can carry annotations."
          : "The user has not annotated it in Zotero, or the annotations are not synced yet. Highlights saved inside the PDF by another reader are not Zotero annotations unless the user imports them.",
    });
  }

  const sinceMs = modified_since ? Date.parse(modified_since) : undefined;
  const wanted = tags && new Set(tags.map((t) => t.toLowerCase()));
  const matching = all.filter((a) =>
    (!wanted || a.tags.some((t) => wanted.has(t.toLowerCase()))) &&
    (sinceMs === undefined || (a.date_modified !== undefined && Date.parse(a.date_modified) >= sinceMs))
  );
  if (matching.length === 0) {
    const available = [...new Set(all.flatMap((a) => a.tags))].sort();
    if (sinceMs !== undefined && tags) {
      return formatEmptyResult("No annotations modified since this date with these tags", {
        item_key,
        tags,
        modified_since,
        available_tags: available,
        suggestion: `The item has ${all.length} annotation(s), none modified at or after ${modified_since} with these tags. Widen the search by omitting one filter.`,
      });
    }
    if (sinceMs !== undefined) {
      return formatEmptyResult("No annotations modified since this date", {
        item_key,
        modified_since,
        available_tags: available,
        suggestion: `The item has ${all.length} annotation(s), none modified at or after ${modified_since}. Omit modified_since to get them all.`,
      });
    }
    return formatEmptyResult("No annotations with these tags", {
      item_key,
      tags,
      available_tags: available,
      suggestion: `The item has ${all.length} annotation(s), none with these tags. Use a tag from available_tags, or omit tags to get them all.`,
    });
  }

  if (start >= matching.length) {
    return formatEmptyResult("No annotations from this start", {
      item_key,
      start,
      total_annotations: matching.length,
      suggestion: "start is past the last annotation: use the next_start of the previous response, or omit it.",
    });
  }

  const page = matching.slice(start, start + limit);
  const annotations = page.slice(0, countThatFit(page));
  const next = start + annotations.length;
  return formatJsonResult({
    item_key,
    total_annotations: matching.length,
    annotations,
    ...(next < matching.length ? { truncated: true, next_start: next } : {}),
  });
}
