import { z } from "zod";
import { ZoteroApiInterface, ZoteroTag } from "../types/zotero-types.js";
import { formatJsonResult, formatEmptyResult, formatErrorResponse } from "../utils/error-formatter.js";
import { formatCreators, formatTags } from "../utils/item-formatter.js";
import { asArray } from "../utils/pagination.js";
import { resolveLibrary, libraryArgsSchema } from "../utils/library-context.js";

const MAX_LIMIT = 100;
/** The Zotero API answers 400 to a start above this. */
const MAX_START = 50_000;
/** Tags listed in available_tags when nothing carries the requested ones. */
const MAX_SUGGESTED_TAGS = 30;
/** Requested tags looked up for similar ones: one request each. */
const MAX_TAG_LOOKUPS = 3;

export const toolConfig = {
  name: "search_library",
  description: `Search your Zotero library, or list items sorted by a field.

Returns top-level items: documents, plus any PDF or note saved on its own. Their child notes, attachments and annotations are left out, unless include_children is true. The filters combine: an item must match all those given. Without filters it lists the most recent items.
- query: every word must match a title, a creator's name or the year. For two co-authors search one of them. A document also matches through its child notes and attachments (e.g. a PDF's title), so its own title may not contain the query. Abstracts and tags are not searched.
- full_text: query also searches the text inside PDFs and other indexed files (still not abstracts or annotations). All the words must be in the file's text, or all in the title, creators and year: an author plus a topic finds nothing, so search the topic and pick the author from the results. Put a phrase in double quotes.
- tags: items with at least one of these tags. Only the item's own tags count, not those of its notes or annotations.

The result is { total_items, items }. If it has truncated: true, call again with start = next_start and the same arguments. If no item has the tags, available_tags lists similar ones in the library.

Examples:
  - Search: { "query": "deep learning" }
  - Recent items: { "sort": "dateAdded", "limit": 10 }
  - Which papers mention a topic: { "query": "\\"batch effect\\"", "full_text": true }
  - A reading list: { "tags": ["to read"] }

Use the returned item keys with get_items_details, get_item_fulltext, get_annotations or inject_citations.`,
  inputSchema: {
    query: z
      .string()
      .trim()
      .optional()
      .describe("Search query. If omitted, empty or only whitespace, items are not filtered by text."),
    full_text: z
      .boolean()
      .optional()
      .default(false)
      .describe("Search query also in the text of indexed files (default: false). Needs query."),
    tags: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .refine((t) => !t.includes(" || "), 'Zotero cannot search a tag containing " || ": pass each tag as a separate array element')
      )
      .min(1)
      .max(10)
      .optional()
      .describe("Only items with at least one of these tags, 1-10 (whole tag, ignoring case and accents)."),
    sort: z
      .enum(["dateAdded", "dateModified", "title", "creator", "date"])
      .optional()
      .default("dateAdded")
      .describe("Field to sort by (default: dateAdded)"),
    direction: z
      .enum(["asc", "desc"])
      .optional()
      .default("desc")
      .describe("Sort direction (default: desc)"),
    limit: z
      .number()
      .int()
      .min(1)
      .optional()
      .default(25)
      .describe("Maximum number of items to return, 1-100 (default: 25; above 100 returns 100)"),
    start: z
      .number()
      .int()
      .min(0)
      .max(MAX_START)
      .optional()
      .default(0)
      .describe("Offset to start from (default 0). Only needed to continue a truncated response: pass the next_start it returned."),
    include_children: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Also list child notes, attachments and annotations as separate results, each with its parentItem (default: false). They count towards limit, and tags then matches their own tags too. A query never matches the text of annotations: for those of one document use get_annotations."
      ),
    ...libraryArgsSchema,
  },
} as const;

const SearchSchema = z.object(toolConfig.inputSchema);

/** "a || b" is OR for Zotero. A leading "-" would negate the whole value: it is escaped, and only there. */
function tagParam(tags: string[]): string {
  return tags.join(" || ").replace(/^-/, "\\-");
}

export async function handleSearchLibrary(
  zoteroApi: ZoteroApiInterface,
  userId: string,
  args: Record<string, unknown>
) {
  const { full_text, tags, sort, direction, limit, start, include_children, query, library_type, library_id } =
    SearchSchema.parse(args);
  const { type: libraryType, id: libraryId } = resolveLibrary({ library_type, library_id }, userId);

  if (full_text && !query) {
    return formatErrorResponse("full_text needs a query", {
      hint: "Pass the words to look for in query, or drop full_text to list items.",
    });
  }

  const scope = () => {
    const items = zoteroApi.library(libraryType, libraryId).items();
    return include_children ? items : items.top();
  };
  const response = await scope().get({
    sort,
    direction,
    limit: Math.min(limit, MAX_LIMIT),
    ...(start > 0 && { start }),
    ...(query && { q: query }),
    ...(full_text && { qmode: "everything" }),
    ...(tags && { tag: tagParam(tags) }),
  });

  const items = asArray(response.getData());
  const total = response.getTotalResults() ?? start + items.length;

  if (items.length === 0) {
    if (start > 0 && total > 0) {
      return formatEmptyResult("No items from this start", {
        start,
        total_items: total,
        suggestion: "start is past the last item: use the next_start of the previous response, or omit it.",
      });
    }
    if (tags) {
      const available = await availableTags(scope, tags);
      return formatEmptyResult("No items found with these tags", {
        ...(query && { query }),
        tags,
        ...(available && { available_tags: available }),
        suggestion: [
          query && "Items must match both query and tags: try one of the two alone.",
          available
            ? "available_tags lists the similar tags in this library, or its most used ones if none is similar: use one of those, or omit tags."
            : "Check the spelling, or omit tags.",
          !include_children && "Tags found only on notes or annotations need include_children: true.",
        ]
          .filter(Boolean)
          .join(" "),
      });
    }
    if (query) {
      return formatEmptyResult("No results found", {
        query,
        suggestion:
          (full_text
            ? "Nothing in this library matches the query in title, creator or year, nor in the text of indexed files. Words from the file's text do not combine with an author or title word: search them alone. Try fewer or different words (one author surname or a title keyword), "
            : "Nothing in this library matches the query in title, creator or year. Try fewer or different words (one author surname or a title keyword), set full_text: true to search inside the files, ") +
          "or omit query to list recent items. For a group library pass library_type and library_id.",
      });
    }
    return formatEmptyResult("No items found", {
      suggestion: "This library has no items yet. Add some with add_items_by_doi (items with a DOI) or add_items.",
    });
  }

  const next = start + items.length;
  return formatJsonResult({
    total_items: total,
    items: items.map((item) => ({
      title: item.title || "Untitled",
      authors: formatCreators(item.creators),
      date: item.date || "No date",
      key: item.key,
      itemType: item.itemType,
      ...(item.parentItem && { parentItem: item.parentItem }),
      ...(sort === "dateAdded" && { dateAdded: item.dateAdded || null }),
    })),
    ...(next < total && next <= MAX_START ? { truncated: true, next_start: next } : {}),
  });
}

/** Tags in use that contain one of the requested ones, else the most used. Only a hint: a failure leaves it out. */
async function availableTags(scope: () => ZoteroApiInterface, tags: string[]): Promise<string[] | undefined> {
  const read = async (params: Record<string, unknown>) =>
    formatTags(asArray((await scope().tags().get({ limit: MAX_SUGGESTED_TAGS, ...params })).getData()) as ZoteroTag[]);
  try {
    let found = (await Promise.all(tags.slice(0, MAX_TAG_LOOKUPS).map((q) => read({ q })))).flat();
    if (found.length === 0) found = await read({ sort: "numItems", direction: "desc" });
    return [...new Set(found)].slice(0, MAX_SUGGESTED_TAGS);
  } catch {
    return undefined;
  }
}
