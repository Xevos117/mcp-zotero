import { z } from "zod";
import { ZoteroApiInterface, ZoteroItemData } from "../types/zotero-types.js";
import { formatJsonResult, formatEmptyResult } from "../utils/error-formatter.js";
import { formatCreators } from "../utils/item-formatter.js";
import { resolveLibrary, libraryArgsSchema } from "../utils/library-context.js";

export const toolConfig = {
  name: "search_library",
  description: `Search your Zotero library or list items sorted by a field.

Returns top-level items: documents, plus any PDF or note saved on its own. Their child notes, attachments and annotations are left out, unless include_children is true.
When 'query' is provided, matches it against titles, creator names and years (not abstracts, tags or full text). A document also matches through its child notes and attachments (e.g. a PDF's title), so its own title may not contain the query.
When 'query' is omitted — or is empty / only whitespace — it is treated as no query: the tool lists items sorted by the chosen field (default: dateAdded, descending), up to 'limit'.

Examples:
  - Search: { "query": "deep learning" }
  - Recent items: { "sort": "dateAdded", "limit": 10 }
  - Recent child notes and attachments too: { "include_children": true }
  - Recent with search: { "query": "transformers", "sort": "dateAdded", "limit": 5 }

Use the returned item keys with get_items_details, get_item_fulltext, or inject_citations.`,
  inputSchema: {
    query: z
      .string()
      .optional()
      .describe("Search query. If omitted, empty or only whitespace, returns items sorted by the chosen field."),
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
    include_children: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Also list child notes, attachments and annotations as separate results, each with its parentItem (default: false). They count towards limit. For the annotations of one document use get_annotations."
      ),
    ...libraryArgsSchema,
  },
} as const;

const SearchSchema = z.object(toolConfig.inputSchema);

export async function handleSearchLibrary(
  zoteroApi: ZoteroApiInterface,
  userId: string,
  args: Record<string, unknown>
): Promise<{ content: Array<{ type: "text"; text: string }> }> {
  const { query, sort, direction, limit, include_children, library_type, library_id } = SearchSchema.parse(args);
  const { type: libraryType, id: libraryId } = resolveLibrary({ library_type, library_id }, userId);

  const params: Record<string, string | number> = {
    sort,
    direction,
    limit: Math.min(limit, 100),
  };

  if (query?.trim()) {
    params.q = query.trim();
  }

  const allItems = zoteroApi.library(libraryType, libraryId).items();
  const response = await (include_children ? allItems : allItems.top()).get(params);

  const items = response.getData();

  if (!Array.isArray(items) || items.length === 0) {
    if (query) {
      return formatEmptyResult("No results found", {
        query,
        suggestion:
          "Nothing in this library matches the query in title, creator or year. Try fewer or different words (one author surname or a title keyword), or omit query to list recent items. For a group library pass library_type and library_id.",
      });
    }
    return formatEmptyResult("No items found", {
      suggestion: "This library has no items yet. Add some with add_items_by_doi (items with a DOI) or add_items.",
    });
  }

  const formatted = items.map((item: ZoteroItemData) => ({
    title: item.title || "Untitled",
    authors: formatCreators(item.creators),
    date: item.date || "No date",
    key: item.key,
    itemType: item.itemType,
    ...(item.parentItem && { parentItem: item.parentItem }),
    ...(sort === "dateAdded" && { dateAdded: item.dateAdded || null }),
  }));

  return formatJsonResult(formatted);
}
