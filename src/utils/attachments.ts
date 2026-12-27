import { ZoteroApiInterface, ZoteroItemData } from "../types/zotero-types.js";
import { LibraryType } from "./library-context.js";
import { fetchAllPages } from "./pagination.js";

export function isPdfAttachment(item: ZoteroItemData): boolean {
  return item.itemType === "attachment" && item.contentType === "application/pdf";
}

/**
 * A link to a PDF on the web (linkMode "linked_url"): Zotero stores no file for it, so it has no
 * full text on the server and cannot be opened or indexed in Zotero desktop.
 */
export function isLinkedUrl(item: ZoteroItemData): boolean {
  return item.linkMode === "linked_url";
}

/** File types Zotero can annotate: its API answers 400 to /children on any other attachment. */
const ANNOTATABLE_TYPES = new Set(["application/pdf", "application/epub+zip", "text/html"]);

/** A file stored in or linked from Zotero that can carry annotations (a web link has no file). */
export function isAnnotatable(item: ZoteroItemData): boolean {
  return item.itemType === "attachment" && !isLinkedUrl(item) && ANNOTATABLE_TYPES.has(item.contentType ?? "");
}

/** All PDF attachments (stored files and links) among the children of an item. */
export async function findPdfAttachments(
  zoteroApi: ZoteroApiInterface,
  library: { type: LibraryType; id: string },
  itemKey: string
): Promise<ZoteroItemData[]> {
  // Every page: a PDF can come after many notes, and without a limit the API returns only 25 children
  const { items } = await fetchAllPages((params) =>
    zoteroApi.library(library.type, library.id).items(itemKey).children().get(params)
  );
  return items.filter(isPdfAttachment);
}

/** First PDF attachment among the children of an item, if any. */
export async function findPdfAttachment(
  zoteroApi: ZoteroApiInterface,
  library: { type: LibraryType; id: string },
  itemKey: string
): Promise<ZoteroItemData | undefined> {
  return (await findPdfAttachments(zoteroApi, library, itemKey))[0];
}
