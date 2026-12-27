import { z } from "zod";
import { zoteroKey } from "../utils/zotero-keys.js";
import { ZoteroApiInterface, ZoteroItemData, isZoteroApiError } from "../types/zotero-types.js";
import { formatJsonResult, formatEmptyResult, formatErrorResponse } from "../utils/error-formatter.js";
import { formatTags } from "../utils/item-formatter.js";
import { fetchAllPages } from "../utils/pagination.js";
import { isLinkedUrl } from "../utils/attachments.js";
import { resolveLibrary, libraryArgsSchema } from "../utils/library-context.js";
import { ITEM_KEY_HINT } from "../utils/error-hints.js";

export const toolConfig = {
  name: "get_annotations",
  description:
    "Get all the annotations (highlights, underlines, comments, sticky notes, image and ink areas) the user made in Zotero on an item's attachments (PDF, EPUB, web snapshot), in reading order and with their own tags. Pass the parent item to read every attachment, or one attachment. Each annotation has its key, attachment_key, type, tags and, when present, text (the highlighted passage), comment, color, page and author. Use this to work on what the user marked while reading; for the text of the whole document use get_item_fulltext. Read-only. Child notes are not annotations and are not returned.",
  inputSchema: {
    item_key: zoteroKey().describe("Item key (the parent item or one of its attachments), from search_library or get_collection_items"),
    ...libraryArgsSchema,
  },
} as const;

const GetAnnotationsSchema = z.object(toolConfig.inputSchema);

/** annotationSortIndex is zero-padded (page|offset|top), so plain string order is reading order. */
function bySortIndex(a: ZoteroItemData, b: ZoteroItemData): number {
  const x = a.annotationSortIndex ?? "";
  const y = b.annotationSortIndex ?? "";
  return x < y ? -1 : x > y ? 1 : 0;
}

function formatAnnotation(item: ZoteroItemData, attachmentKey: string) {
  return {
    key: item.key,
    attachment_key: attachmentKey,
    type: item.annotationType,
    ...(item.annotationText && { text: item.annotationText }),
    ...(item.annotationComment && { comment: item.annotationComment }),
    ...(item.annotationColor && { color: item.annotationColor }),
    ...(item.annotationPageLabel && { page: item.annotationPageLabel }),
    ...(item.annotationAuthorName && { author: item.annotationAuthorName }),
    tags: formatTags(item.tags),
  };
}

export async function handleGetAnnotations(
  zoteroApi: ZoteroApiInterface,
  userId: string,
  args: Record<string, unknown>
) {
  const { item_key, library_type, library_id } = GetAnnotationsSchema.parse(args);
  const { type: libraryType, id: libraryId } = resolveLibrary({ library_type, library_id }, userId);
  const library = () => zoteroApi.library(libraryType, libraryId);
  const children = async (key: string) =>
    (await fetchAllPages((params) => library().items(key).children().get(params))).items;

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

  // A web link has no file in Zotero, so it cannot be annotated
  const candidates = item.itemType === "attachment" ? [item] : await children(item_key);
  const attachments = candidates.filter((c) => c.itemType === "attachment" && c.key && !isLinkedUrl(c));

  const annotations: Array<ReturnType<typeof formatAnnotation>> = [];
  for (const { key } of attachments) {
    const found = (await children(key!)).filter((c) => c.itemType === "annotation").sort(bySortIndex);
    annotations.push(...found.map((a) => formatAnnotation(a, key!)));
  }

  if (annotations.length === 0) {
    return formatEmptyResult("No annotations found for this item", {
      item_key,
      suggestion:
        attachments.length === 0
          ? "The item has no stored file (PDF, EPUB or snapshot) that can carry annotations."
          : "The user has not annotated it in Zotero, or the annotations are not synced yet. Highlights saved inside the PDF by another reader are not Zotero annotations unless the user imports them.",
    });
  }

  return formatJsonResult({ item_key, total_annotations: annotations.length, annotations });
}
