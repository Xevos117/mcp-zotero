import { z } from "zod";
import { zoteroKey } from "../utils/zotero-keys.js";
import { ZoteroApiInterface, ZoteroItemData, isZoteroApiError } from "../types/zotero-types.js";
import { formatJsonResult, formatEmptyResult, formatErrorResponse } from "../utils/error-formatter.js";
import { formatTags } from "../utils/item-formatter.js";
import { asArray, fetchAllPages } from "../utils/pagination.js";
import { isAnnotatable } from "../utils/attachments.js";
import { resolveLibrary, libraryArgsSchema } from "../utils/library-context.js";
import { ITEM_KEY_HINT } from "../utils/error-hints.js";

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;

export const toolConfig = {
  name: "get_annotations",
  description:
    `Get the annotations the user made in Zotero while reading a document: highlights, underlines, comments, sticky notes, image and ink areas. In Zotero each annotation is a separate item under the document's file (article → PDF → annotations), with its own key and its own tags, so get_items_details on the article does not return them: use this tool instead.

Pass the document's key (all its PDF, EPUB and web snapshot files are read) or the key of one of those files. No annotation keys are needed. Annotations are grouped by file and, within a file, in reading order. Each one has:
- key, attachment_key (the file it is on), type (highlight, underline, note, text, image, ink)
- tags: the annotation's own tags, not the document's ([] if none)
- text (the marked passage), comment (what the user wrote), color, page, author (group libraries): only when present

Filter with tags to get only the annotations that have at least one of them. If none matches, the result lists the tags in use (available_tags).
At most ${DEFAULT_LIMIT} annotations are returned per call (see limit). If the response has truncated: true, call again with start = next_start and the same tags. total_annotations counts all the matching ones.

Examples:
  - Everything marked in a paper: { "item_key": "ABCD2345" }
  - Only the open questions: { "item_key": "ABCD2345", "tags": ["question"] }

Read-only. Child notes are not annotations and are not returned. For the text of the whole document use get_item_fulltext.`,
  inputSchema: {
    item_key: zoteroKey().describe("Key of the document (e.g. a journalArticle) or of one of its PDF/EPUB/snapshot attachments, from search_library or get_collection_items"),
    tags: z
      .array(z.string().trim().min(1))
      .min(1)
      .optional()
      .describe("Return only annotations with at least one of these tags (whole tag, case-insensitive). Omit for all annotations."),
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

/** annotationSortIndex holds numbers separated by "|" (page|offset|top in a PDF); their padding can vary. */
function bySortIndex(a: ZoteroItemData, b: ZoteroItemData): number {
  const x = (a.annotationSortIndex ?? "").split("|").map(Number);
  const y = (b.annotationSortIndex ?? "").split("|").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const diff = (x[i] || 0) - (y[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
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
  };
}

export async function handleGetAnnotations(
  zoteroApi: ZoteroApiInterface,
  userId: string,
  args: Record<string, unknown>
) {
  const { item_key, tags, limit, start, library_type, library_id } = GetAnnotationsSchema.parse(args);
  const { type: libraryType, id: libraryId } = resolveLibrary({ library_type, library_id }, userId);
  const library = () => zoteroApi.library(libraryType, libraryId);
  // In group libraries the user who made an annotation is in the response's meta, not in its data
  const createdBy = new Map<string, string>();
  const children = async (key: string) =>
    (
      await fetchAllPages(async (params) => {
        const response = await library().items(key).children().get(params);
        const meta = response.getMeta?.() ?? [];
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
  const attachments = candidates.filter((c) => c.key && isAnnotatable(c));

  const all: Array<ReturnType<typeof formatAnnotation>> = [];
  for (const { key } of attachments) {
    const found = (await children(key!)).filter((c) => c.itemType === "annotation").sort(bySortIndex);
    all.push(...found.map((a) => formatAnnotation(a, key!, createdBy.get(a.key!))));
  }

  if (all.length === 0) {
    return formatEmptyResult("No annotations found for this item", {
      item_key,
      suggestion:
        attachments.length === 0
          ? "There is no stored PDF, EPUB or web snapshot here, the only files that can carry annotations."
          : "The user has not annotated it in Zotero, or the annotations are not synced yet. Highlights saved inside the PDF by another reader are not Zotero annotations unless the user imports them.",
    });
  }

  const wanted = tags && new Set(tags.map((t) => t.toLowerCase()));
  const matching = wanted ? all.filter((a) => a.tags.some((t) => wanted.has(t.toLowerCase()))) : all;
  if (matching.length === 0) {
    return formatEmptyResult("No annotations with these tags", {
      item_key,
      tags,
      available_tags: [...new Set(all.flatMap((a) => a.tags))].sort(),
      suggestion: `The item has ${all.length} annotation(s), none with these tags. Use a tag from available_tags, or omit tags to get them all.`,
    });
  }

  const annotations = matching.slice(start, start + limit);
  const next = start + annotations.length;
  return formatJsonResult({
    item_key,
    total_annotations: matching.length,
    annotations,
    ...(annotations.length > 0 && next < matching.length ? { truncated: true, next_start: next } : {}),
  });
}
