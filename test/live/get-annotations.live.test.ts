import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { live, startLive, LiveServer, createItems, title, trackItems, web, FAKE_KEY } from "./helpers/live.js";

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
    // allegati non annotabili accanto al PDF: l'API risponde 400 a /children su questi
    await createItems([
      { itemType: "attachment", parentItem: parent, linkMode: "imported_file", title: title("supplement.docx"), filename: "supplement.docx", contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
      { itemType: "attachment", parentItem: parent, linkMode: "imported_file", title: title("figure.png"), filename: "figure.png", contentType: "image/png" },
    ]);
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
    expect(second.date_modified).toMatch(/^\d{4}-\d\d-\d\dT/);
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

  it("LIVE-GA-04 filtro tags e paginazione", async () => {
    const q = await s.call("get_annotations", { item_key: parent, tags: ["QUESTION"] });
    expect(q.json.annotations.map((a: { key: string }) => a.key)).toEqual([keys[0]]);
    const none = await s.call("get_annotations", { item_key: parent, tags: ["mzt-nope"] });
    expect(none.json.available_tags).toEqual(expect.arrayContaining(["concept", "question"]));
    const page = await s.call("get_annotations", { item_key: parent, limit: 2 });
    expect(page.json).toMatchObject({ total_annotations: 3, truncated: true, next_start: 2 });
    const rest = await s.call("get_annotations", { item_key: parent, limit: 2, start: 2 });
    expect(rest.json.annotations.map((a: { key: string }) => a.key)).toEqual([keys[0]]);
  });

  it("LIVE-GA-06 file nel cestino: vuoto con spiegazione dalla sua chiave, ignorato dal documento", async () => {
    const [doc] = await createItems([{ itemType: "book", title: title("trashed file") }]);
    const [pdf] = await createItems([{ itemType: "attachment", parentItem: doc, linkMode: "imported_file", title: title("t.pdf"), filename: "t.pdf", contentType: "application/pdf", deleted: 1 }]);
    expect((await s.call("get_annotations", { item_key: pdf })).json.message).toBe("This item is in the Zotero trash");
    expect((await s.call("get_annotations", { item_key: doc })).json.message).toBe("No annotations found for this item");
  });

  it("LIVE-GA-07 i sei tipi fatti nel lettore di Zotero 10.0.6 (oggetti salvati dal client): ordine, testo, commento e tag", async () => {
    const made: Array<Record<string, any>> = JSON.parse(readFileSync(new URL("./fixtures-reader-annotations.json", import.meta.url), "utf8"));
    const [doc] = await createItems([{ itemType: "book", title: title("reader annotations") }]);
    const [pdf] = await createItems([{ itemType: "attachment", parentItem: doc, linkMode: "imported_file", title: title("r.pdf"), filename: "r.pdf", contentType: "application/pdf" }]);
    await createItems([...made].reverse().map((a) => ({ ...a, parentItem: pdf })));
    const r = await s.call("get_annotations", { item_key: doc });
    expect(r.json.annotations.map((a: { type: string }) => a.type)).toEqual(["text", "ink", "note", "underline", "image", "highlight"]);
    const last = r.json.annotations[5];
    expect(last).toMatchObject({ text: made[5].annotationText, comment: "why?", page: "1" });
    expect(last.tags).toContain("question");
  });

  it.skipIf(!live.groupId)("LIVE-GA-05 gruppo: l'annotazione ha l'autore anche senza annotationAuthorName", async () => {
    const group = web().withLibrary(`groups/${live.groupId}`);
    const tags = [{ tag: live.runTag }];
    const [doc] = await group.create("items", [{ itemType: "book", title: title("group annotations"), tags }]);
    const [pdf] = await group.create("items", [{ itemType: "attachment", parentItem: doc, linkMode: "imported_file", title: title("group.pdf"), filename: "group.pdf", contentType: "application/pdf", tags }]);
    await group.create("items", [{ ...highlight(0, "shared"), parentItem: pdf, tags }]);
    const r = await s.call("get_annotations", { item_key: doc, library_type: "group", library_id: live.groupId! });
    expect(r.isError).toBe(false);
    // solo un booleano: il nome identifica l'account di test e non deve finire nei log
    const author = r.json.annotations[0].author;
    expect(typeof author === "string" && author.length > 0).toBe(true);
  });
});
