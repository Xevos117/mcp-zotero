import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { live, startLive, LiveServer, createItems, title, trackItems, FAKE_KEY } from "./helpers/live.js";

/** Annotazioni vere create via Web API su un PDF importato dalla run, fuori ordine e con tag propri. */
describe.skipIf(!live.enabled)("get_annotations (live)", () => {
  let s: LiveServer;
  let parent: string;
  let attachment: string;
  let bare: string;
  let keys: string[];

  const highlight = (page: number, text: string, extra: Record<string, unknown> = {}) => ({
    itemType: "annotation",
    parentItem: attachment,
    annotationType: "highlight",
    annotationText: text,
    annotationComment: "",
    annotationColor: "#ffd400",
    annotationPageLabel: String(page + 1),
    annotationSortIndex: `${String(page).padStart(5, "0")}|000010|00100`,
    annotationPosition: JSON.stringify({ pageIndex: page, rects: [[10, 10, 100, 20]] }),
    ...extra,
  });

  beforeAll(async () => {
    s = await startLive();
    [parent, bare] = await createItems([
      { itemType: "journalArticle", title: title("Annotations parent"), tags: [{ tag: "mzt-doc-tag" }] },
      { itemType: "book", title: title("No attachments") },
    ]);
    const imported = await s.call("import_pdf_to_zotero", { url: `${live.fixtureBase}/paper.pdf`, parent_item: parent, filename: "mzt-annotations.pdf" });
    if (imported.isError) throw new Error(`import_pdf_to_zotero in setup: ${imported.text}`);
    attachment = imported.json.item_key;
    trackItems(attachment);
    keys = await createItems([
      highlight(2, "third", { tags: [{ tag: "question" }], annotationComment: "why?" }),
      highlight(0, "first", { tags: [{ tag: "concept" }] }),
      highlight(1, "second"),
    ]);
  });
  afterAll(async () => {
    await s?.close();
  });

  it("LIVE-GA-01 dal documento: tutte le annotazioni, in ordine, con i propri tag e non quelli del documento", async () => {
    const r = await s.call("get_annotations", { item_key: parent });
    expect(r.isError, r.text).toBe(false);
    expect(r.json.total_annotations).toBe(3);
    expect(r.json.annotations.map((a: { key: string }) => a.key)).toEqual([keys[1], keys[2], keys[0]]);
    const [first, second, third] = r.json.annotations;
    expect(first).toMatchObject({ attachment_key: attachment, type: "highlight", text: "first", color: "#ffd400", page: "1" });
    expect([...first.tags].sort()).toEqual(["concept", live.runTag].sort());
    expect(second.tags).toEqual([live.runTag]);
    expect(third).toMatchObject({ text: "third", comment: "why?" });
    expect(third.tags).toContain("question");
    expect(r.text).not.toContain("mzt-doc-tag");
  });

  it("LIVE-GA-02 dalla chiave del PDF: stesse annotazioni", async () => {
    const r = await s.call("get_annotations", { item_key: attachment });
    expect(r.json.annotations).toHaveLength(3);
  });

  it("LIVE-GA-03 voce senza allegati → vuoto senza isError; chiave di un'annotazione → errore col genitore; inesistente → not found", async () => {
    const empty = await s.call("get_annotations", { item_key: bare });
    expect(empty.isError).toBe(false);
    expect(empty.json.message).toBe("No annotations found for this item");
    const single = await s.call("get_annotations", { item_key: keys[0] });
    expect(single.isError).toBe(true);
    expect(single.json.parent_item).toBe(attachment);
    expect((await s.call("get_annotations", { item_key: FAKE_KEY })).json.error).toBe("Item not found in this library");
  });
});
