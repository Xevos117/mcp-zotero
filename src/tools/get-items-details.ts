import { z } from "zod";
import { zoteroKey } from "../utils/zotero-keys.js";
import { ZoteroApiInterface } from "../types/zotero-types.js";
import { formatJsonResult, formatEmptyResult } from "../utils/error-formatter.js";
import { formatCreators, formatTags } from "../utils/item-formatter.js";
import { fetchItemsByKeys } from "../utils/pagination.js";
import { resolveLibrary, libraryArgsSchema } from "../utils/library-context.js";
import { ITEM_KEY_HINT } from "../utils/error-hints.js";

export const toolConfig = {
  name: "get_items_details",
  description:
    "Get metadata for multiple Zotero items in a single call. Accepts an array of item keys and returns a map of key → metadata. Use this instead of one call per item. Returns all type-specific fields (e.g. bookTitle for bookSection, proceedingsTitle for conferencePaper, university for thesis). Each entry also carries its current `version`: pass it to update_item to edit the item safely (update_item rejects a stale version). Set include_abstract to include abstracts (excluded by default to keep responses lightweight). Set include_tags to include each document's own tags (excluded by default). Annotations on a document's PDF are separate items with their own tags: neither they nor their tags are ever part of the document's entry, use get_annotations with the document's key for those. Keys not found in the library are listed in not_found (present only when some are missing).",
  inputSchema: {
    item_keys: z
      .array(zoteroKey())
      .min(1, "Provide at least one item key")
      .describe(
        'Array of Zotero item keys (e.g. ["EUHUT5K3", "F9UQM7N2"]). Get these from search_library, add_items_by_doi, or get_collection_items.'
      ),
    include_abstract: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Include abstractNote in the response. Default false to keep responses lightweight."
      ),
    include_tags: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Include `tags`, the tags of the document itself as an array of names ([] if it has none), not those of its annotations (see get_annotations). Default false: imported items can carry many automatic keywords."
      ),
    ...libraryArgsSchema,
  },
} as const;

const GetItemsDetailsSchema = z.object(toolConfig.inputSchema);

/** Fields excluded from the response (structural/internal, not bibliographic metadata). */
const SKIP_FIELDS = new Set([
  "key", "version", "dateAdded", "dateModified",
  "collections", "tags", "relations", "creators",
  "abstractNote",
]);

export async function handleGetItemsDetails(
  zoteroApi: ZoteroApiInterface,
  userId: string,
  args: Record<string, unknown>
): Promise<{ content: Array<{ type: "text"; text: string }> }> {
  // item_keys is validated with .min(1), so an empty array is a schema error (-32602) before we get here,
  // consistent with delete_items/add_items.
  const { item_keys, include_abstract, include_tags, library_type, library_id } = GetItemsDetailsSchema.parse(args);
  const { type: libraryType, id: libraryId } = resolveLibrary({ library_type, library_id }, userId);

  const { items } = await fetchItemsByKeys(
    (params) => zoteroApi.library(libraryType, libraryId).items().get(params),
    item_keys
  );

  if (items.length === 0) {
    return formatEmptyResult("No items found for the given keys", {
      item_keys,
      suggestion: `None of these keys exists in this library as a live item (permanently deleted, in another library, or in the trash: restore it in Zotero, or remove it for good with delete_items permanent: true). ${ITEM_KEY_HINT}`,
    });
  }

  const result: Record<string, Record<string, unknown>> = {};
  for (const item of items) {
    const key = item.key;
    if (!key) continue;

    const entry: Record<string, unknown> = {
      itemType: item.itemType || "document",
      title: item.title || "Untitled",
      authors: formatCreators(item.creators),
    };
    // Current object version, needed by update_item (optimistic concurrency); still excluded from the
    // generic field loop below via SKIP_FIELDS. The skill's inject.js metadataToCsl ignores it.
    if (typeof item.version === "number") {
      entry.version = item.version;
    }
    // Structured names as stored in Zotero (firstName/lastName or single-field name): lets the
    // skill's inject.js build CSL names exactly like inject_citations, multi-word surnames included
    if (item.creators && item.creators.length > 0) {
      entry.creators = item.creators;
    }

    // Include all non-empty bibliographic fields from the Zotero response
    const raw = item as Record<string, unknown>;
    for (const [field, value] of Object.entries(raw)) {
      if (SKIP_FIELDS.has(field)) continue;
      if (field in entry) continue;
      if (value === undefined || value === null || value === "" || value === false) continue;
      entry[field] = value;
    }

    if (include_abstract && item.abstractNote) {
      entry.abstractNote = item.abstractNote;
    }

    if (include_tags) {
      entry.tags = formatTags(item.tags);
    }

    result[key] = entry;
  }

  // Lowercase name: never collides with an item key (8 uppercase characters); the skill's inject.js skips it
  const notFound = [...new Set(item_keys)].filter((k) => !(k in result));
  return formatJsonResult(notFound.length > 0 ? { ...result, not_found: notFound } : result);
}
