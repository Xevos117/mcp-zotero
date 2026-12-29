import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { live, startLive, LiveServer, createItems, storedFile, title, trackItems, rawItem, web, FAKE_KEY } from "./helpers/live.js";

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
      storedFile(parent, "supplement.docx", { contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }),
      storedFile(parent, "figure.png", { contentType: "image/png" }),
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
    const [pdf] = await createItems([storedFile(doc, "t.pdf", { deleted: 1 })]);
    expect((await s.call("get_annotations", { item_key: pdf })).json.message).toBe("This item is in the Zotero trash");
    expect((await s.call("get_annotations", { item_key: doc })).json.message).toBe("No annotations found for this item");
  });

  it("LIVE-GA-07 i sei tipi fatti nel lettore di Zotero 10.0.6 (oggetti salvati dal client): ordine, testo, commento e tag", async () => {
    const made: Array<Record<string, any>> = JSON.parse(readFileSync(new URL("./fixtures-reader-annotations.json", import.meta.url), "utf8"));
    const [doc] = await createItems([{ itemType: "book", title: title("reader annotations") }]);
    const [pdf] = await createItems([storedFile(doc, "r.pdf")]);
    await createItems([...made].reverse().map((a) => ({ ...a, parentItem: pdf })));
    const r = await s.call("get_annotations", { item_key: doc });
    expect(r.json.annotations.map((a: { type: string }) => a.type)).toEqual(["text", "ink", "note", "underline", "image", "highlight"]);
    const last = r.json.annotations[5];
    expect(last).toMatchObject({ text: made[5].annotationText, comment: "why?", page: "1" });
    expect(last.tags).toContain("question");
  });

  it("LIVE-GA-08 modified_since: solo l'annotazione cambiata dopo le altre; nel futuro → vuoto; data inesistente → errore", async () => {
    const [doc] = await createItems([{ itemType: "book", title: title("modified since") }]);
    const [pdf] = await createItems([storedFile(doc, "m.pdf")]);
    const [changed, untouched] = await createItems([
      { ...highlight(0, "changed"), parentItem: pdf },
      { ...highlight(1, "untouched"), parentItem: pdf },
    ]);
    // le date di Zotero hanno la precisione del secondo
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const { version } = (await rawItem(changed))!;
    const patched = await web().request("PATCH", `items/${changed}`, { annotationComment: "new" }, { "If-Unmodified-Since-Version": String(version) });
    expect(patched.status).toBe(204);

    const all = (await s.call("get_annotations", { item_key: doc })).json.annotations;
    const date = (key: string) => all.find((a: { key: string }) => a.key === key).date_modified;
    expect(Date.parse(date(changed))).toBeGreaterThan(Date.parse(date(untouched)));

    const since = await s.call("get_annotations", { item_key: doc, modified_since: date(changed) });
    expect(since.json.total_annotations).toBe(1);
    expect(since.json.annotations[0]).toMatchObject({ key: changed, comment: "new" });
    const future = await s.call("get_annotations", { item_key: doc, modified_since: "2999-01-01" });
    expect(future.isError).toBe(false);
    expect(future.json.message).toBe("No annotations modified since this date");
    expect((await s.call("get_annotations", { item_key: doc, modified_since: "2026-02-30" })).isError).toBe(true);
  });

  it.skipIf(!live.groupId)("LIVE-GA-05 gruppo: l'annotazione ha l'autore anche senza annotationAuthorName", async () => {
    const group = web().withLibrary(`groups/${live.groupId}`);
    const tags = [{ tag: live.runTag }];
    const [doc] = await group.create("items", [{ itemType: "book", title: title("group annotations"), tags }]);
    const [pdf] = await group.create("items", [storedFile(doc, "group.pdf", { tags })]);
    await group.create("items", [{ ...highlight(0, "shared"), parentItem: pdf, tags }]);
    const r = await s.call("get_annotations", { item_key: doc, library_type: "group", library_id: live.groupId! });
    expect(r.isError).toBe(false);
    // solo un booleano: il nome identifica l'account di test e non deve finire nei log
    const author = r.json.annotations[0].author;
    expect(typeof author === "string" && author.length > 0).toBe(true);
  });
});
