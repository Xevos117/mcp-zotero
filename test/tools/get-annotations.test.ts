import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  Harness,
  startHarness,
  expectValidationError,
  expectErrorJson,
  expectEmptyResult,
  expectApiError,
  ZOTERO_ERROR_STATUSES,
} from "../helpers/mcp-harness.js";
import { jsonResponse } from "../helpers/fake-net.js";
import { ZBASE, ZItem, zoteroEntity, zSingle, zList, zError, zLibraryQuery, article, pdfAttachment } from "../helpers/zotero-fake.js";

const PARENT = "PARQQQQR";
const PDF = "ATTQQQQR";
const url = (key: string) => `${ZBASE}/items/${key}`;
const children = (key: string) => `${url(key)}/children`;

function annotation(key: string, sortIndex: string, extra: Record<string, unknown> = {}): ZItem {
  return {
    key,
    itemType: "annotation",
    parentItem: PDF,
    annotationType: "highlight",
    annotationText: `text ${key}`,
    annotationComment: "",
    annotationColor: "#ffd400",
    annotationPageLabel: "4",
    annotationSortIndex: sortIndex,
    annotationPosition: '{"pageIndex":3,"rects":[[1,2,3,4]]}',
    tags: [],
    ...extra,
  };
}

describe("get_annotations (MCP)", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await startHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  const call = (args: Record<string, unknown>) => h.call("get_annotations", { item_key: PDF, ...args });
  const get = async (args: Record<string, unknown>) => (await call(args)).json;
  const keys = (j: { annotations: Array<{ key: string }> }) => j.annotations.map((a) => a.key);
  /** One PDF with three annotations, changed on December 20, 21 and 22. */
  const serveDated = () => {
    h.net.on("GET", url(PDF), zSingle(pdfAttachment(PDF, PARENT)));
    h.net.on("GET", children(PDF), zList([
      annotation("ANNQQQQ2", "1", { dateModified: "2026-12-20T10:00:00Z" }),
      annotation("ANNQQQQ3", "2", { dateModified: "2026-12-21T18:32:14Z" }),
      annotation("ANNQQQQ4", "3", { dateModified: "2026-12-22T04:13:21Z" }),
    ]));
  };

  it("GA-01 item padre: annotazioni del PDF in ordine di lettura, con i propri tag e non quelli del documento", async () => {
    h.net.on("GET", url(PARENT), zSingle(article(PARENT, { tags: [{ tag: "doc-tag" }] })));
    h.net.on("GET", children(PARENT), zList([pdfAttachment(PDF, PARENT)]));
    h.net.on("GET", children(PDF), zList([
      annotation("ANNQQQQ3", "00005|000010|00100", { annotationComment: "why?", tags: [{ tag: "question" }], annotationPageLabel: "6" }),
      annotation("ANNQQQQ2", "00003|000200|00300", { tags: [{ tag: "concept" }, { tag: "intuition", type: 1 }] }),
    ]));
    const out = await h.call("get_annotations", { item_key: PARENT });
    expect(out.isError).toBe(false);
    expect(out.json).toEqual({
      item_key: PARENT,
      total_annotations: 2,
      annotations: [
        { key: "ANNQQQQ2", attachment_key: PDF, type: "highlight", text: "text ANNQQQQ2", color: "#ffd400", page: "4", tags: ["concept", "intuition"] },
        { key: "ANNQQQQ3", attachment_key: PDF, type: "highlight", text: "text ANNQQQQ3", comment: "why?", color: "#ffd400", page: "6", tags: ["question"] },
      ],
    });
  });

  it("GA-02 chiave di un allegato: solo i suoi figli", async () => {
    h.net.on("GET", url(PDF), zSingle(pdfAttachment(PDF, PARENT)));
    h.net.on("GET", children(PDF), zList([annotation("ANNQQQQ2", "1")]));
    const out = await h.call("get_annotations", { item_key: PDF });
    expect(out.json).toMatchObject({ item_key: PDF, total_annotations: 1 });
    expect(h.net.calls.map((c) => c.url.pathname.split("/items/")[1])).toEqual([PDF, `${PDF}/children`]);
  });

  it("GA-03 più di 100 annotazioni: lette tutte le pagine, restituite 100 alla volta con next_start", async () => {
    const many = Array.from({ length: 130 }, (_, i) => annotation(`K${i}`, String(i).padStart(5, "0")));
    h.net.on("GET", url(PDF), zSingle(pdfAttachment(PDF, PARENT)));
    h.net.on("GET", children(PDF), zLibraryQuery(many));
    const out = await h.call("get_annotations", { item_key: PDF });
    expect(out.json.total_annotations).toBe(130);
    const keys = (o: typeof out) => o.json.annotations.map((a: { key: string }) => a.key);
    expect(keys(out)).toEqual(many.slice(0, 100).map((m) => m.key));
    expect(out.json).toMatchObject({ truncated: true, next_start: 100 });
    const rest = await h.call("get_annotations", { item_key: PDF, start: 100 });
    expect(keys(rest)).toEqual(many.slice(100).map((m) => m.key));
    expect(rest.json).not.toHaveProperty("truncated");
    const mid = await h.call("get_annotations", { item_key: PDF, start: 10, limit: 5 });
    expect(keys(mid)).toEqual(many.slice(10, 15).map((m) => m.key));
    expect(mid.json.next_start).toBe(15);
    const past = await h.call("get_annotations", { item_key: PDF, start: 500 });
    expect(expectEmptyResult(past, "No annotations from this start")).toMatchObject({ start: 500, total_annotations: 130 });
  });

  it("GA-04 più allegati (PDF, EPUB): tutti letti; note e link web ignorati", async () => {
    h.net.on("GET", url(PARENT), zSingle(article(PARENT)));
    h.net.on("GET", children(PARENT), zList([
      { key: "NTEQQQQR", itemType: "note", parentItem: PARENT, note: "<p>x</p>" },
      pdfAttachment("LNKQQQQR", PARENT, { linkMode: "linked_url" }),
      pdfAttachment(PDF, PARENT),
      pdfAttachment("EPBQQQQR", PARENT, { contentType: "application/epub+zip" }),
    ]));
    h.net.on("GET", children(PDF), zList([annotation("ANNQQQQ2", "1")]));
    h.net.on("GET", children("EPBQQQQR"), zList([annotation("ANNQQQQ3", "1", { parentItem: "EPBQQQQR" })]));
    const out = await h.call("get_annotations", { item_key: PARENT });
    expect(out.json.annotations.map((a: { attachment_key: string }) => a.attachment_key)).toEqual([PDF, "EPBQQQQR"]);
    expect(h.net.requests("GET", children("LNKQQQQR"))).toHaveLength(0);
  });

  it("GA-04b allegati non annotabili (Word, immagine, senza tipo): saltati, le annotazioni del PDF restano", async () => {
    h.net.on("GET", url(PARENT), zSingle(article(PARENT)));
    h.net.on("GET", children(PARENT), zList([
      pdfAttachment("DCXQQQQR", PARENT, { contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }),
      pdfAttachment("PNGQQQQR", PARENT, { contentType: "image/png" }),
      pdfAttachment("VTAQQQQR", PARENT, { contentType: "" }),
      pdfAttachment(PDF, PARENT),
    ]));
    // come l'API reale: 400 a /children su un allegato non annotabile
    for (const k of ["DCXQQQQR", "PNGQQQQR", "VTAQQQQR"]) h.net.on("GET", children(k), zError(400, "/children can only be called on PDF, EPUB, and snapshot attachments"));
    h.net.on("GET", children(PDF), zList([annotation("ANNQQQQ2", "1")]));
    const out = await h.call("get_annotations", { item_key: PARENT });
    expect(out.isError, out.text).toBe(false);
    expect(out.json.total_annotations).toBe(1);

    h.net.on("GET", url("DCXQQQQR"), zSingle(pdfAttachment("DCXQQQQR", PARENT, { contentType: "application/msword" })));
    const direct = await h.call("get_annotations", { item_key: "DCXQQQQR" });
    expect(direct.isError).toBe(false);
    expect(direct.json.suggestion).toMatch(/no stored PDF, EPUB or web snapshot/);
  });

  it("GA-11 filtro tags: almeno uno, senza distinzione di maiuscole, prima della paginazione; nessuno → available_tags", async () => {
    h.net.on("GET", url(PDF), zSingle(pdfAttachment(PDF, PARENT)));
    h.net.on("GET", children(PDF), zList([
      annotation("ANNQQQQ2", "1", { tags: [{ tag: "concept" }] }),
      annotation("ANNQQQQ3", "2", { tags: [{ tag: "Question" }] }),
      annotation("ANNQQQQ4", "3"),
      annotation("ANNQQQQ5", "4", { tags: [{ tag: "question" }, { tag: "intuition" }] }),
    ]));
    const q = await get({ tags: ["question"], limit: 1 });
    expect(q).toMatchObject({ total_annotations: 2, truncated: true, next_start: 1 });
    expect(keys(q)).toEqual(["ANNQQQQ3"]);
    expect(keys(await get({ tags: ["question"], start: 1 }))).toEqual(["ANNQQQQ5"]);
    expect(keys(await get({ tags: ["concept", "intuition"] }))).toEqual(["ANNQQQQ2", "ANNQQQQ5"]);
    expect(keys(await get({ tags: ["Cóncept"] }))).toEqual(["ANNQQQQ2"]);
    const none = await h.call("get_annotations", { item_key: PDF, tags: ["questions"] });
    expect(expectEmptyResult(none, "No annotations with these tags")).toMatchObject({ available_tags: ["Question", "concept", "intuition", "question"] });
    expectValidationError(await h.call("get_annotations", { item_key: PDF, tags: [] }), "tags");
    expectValidationError(await h.call("get_annotations", { item_key: PDF, limit: 201 }), "limit");
  });

  it("GA-12 gruppo senza annotationAuthorName: autore da meta.createdByUser; data di modifica; ordine dello snapshot", async () => {
    const withUser = (item: ZItem, createdByUser: Record<string, unknown>) => ({ ...zoteroEntity(item), meta: { createdByUser } });
    h.net.on("GET", url(PDF), zSingle(pdfAttachment(PDF, PARENT, { contentType: "text/html" })));
    h.net.on("GET", children(PDF), jsonResponse([
      withUser(annotation("ANNQQQQ3", "0010000", { dateModified: "2026-12-20T10:00:00Z" }), { id: 1, username: "ada", name: "Ada L." }),
      withUser(annotation("ANNQQQQ2", "0009999", { dateModified: "2026-12-21T10:00:00Z" }), { id: 2, username: "alan", name: "" }),
    ], { headers: { "Total-Results": "2" } }));
    const { annotations } = (await h.call("get_annotations", { item_key: PDF })).json;
    expect(annotations.map((a: { key: string; author: string; date_modified: string }) => [a.key, a.author, a.date_modified])).toEqual([
      ["ANNQQQQ2", "alan", "2026-12-21T10:00:00Z"],
      ["ANNQQQQ3", "Ada L.", "2026-12-20T10:00:00Z"],
    ]);
  });

  it("GA-13 evidenziazioni lunghe: la pagina si ferma prima di limit e next_start riprende senza salti né doppioni", async () => {
    const long = Array.from({ length: 30 }, (_, i) => annotation(`K${i}`, String(i).padStart(5, "0"), { annotationText: "x".repeat(i === 25 ? 50_000 : 3_000) }));
    h.net.on("GET", url(PDF), zSingle(pdfAttachment(PDF, PARENT)));
    h.net.on("GET", children(PDF), zLibraryQuery(long));
    const seen: string[] = [];
    const sizes: number[] = [];
    let start: number | undefined = 0;
    while (start !== undefined && sizes.length < 20) {
      const out = await h.call("get_annotations", { item_key: PDF, start });
      expect(out.json.total_annotations).toBe(30);
      seen.push(...out.json.annotations.map((a: { key: string }) => a.key));
      sizes.push(out.json.annotations.length);
      // una sola annotazione può superare il tetto, una pagina di più annotazioni no
      if (out.json.annotations.length > 1) expect(out.text.length).toBeLessThan(45_000);
      start = out.json.next_start;
    }
    expect(seen).toEqual(long.map((a) => a.key));
    expect(sizes).toContain(1);
    expect(sizes[0]).toBeGreaterThan(5);
  });

  it("GA-14 file in ordine di aggiunta, qualunque sia l'ordine della risposta", async () => {
    h.net.on("GET", url(PARENT), zSingle(article(PARENT)));
    h.net.on("GET", children(PARENT), zList([
      pdfAttachment("NEWQQQQR", PARENT, { dateAdded: "2026-12-02T00:00:00Z" }),
      pdfAttachment(PDF, PARENT, { dateAdded: "2026-12-01T00:00:00Z" }),
    ]));
    h.net.on("GET", children("NEWQQQQR"), zList([annotation("ANNQQQQ2", "00000")]));
    h.net.on("GET", children(PDF), zList([annotation("ANNQQQQ3", "00009")]));
    const out = await h.call("get_annotations", { item_key: PARENT });
    expect(out.json.annotations.map((a: { attachment_key: string }) => a.attachment_key)).toEqual([PDF, "NEWQQQQR"]);
  });

  it("GA-15 file nel cestino passato direttamente: vuoto con spiegazione, nessuna lettura dei figli", async () => {
    h.net.on("GET", url(PDF), zSingle(pdfAttachment(PDF, PARENT, { deleted: 1 })));
    const out = await h.call("get_annotations", { item_key: PDF });
    expectEmptyResult(out, "This item is in the Zotero trash");
    expect(h.net.requests("GET", children(PDF))).toHaveLength(0);
  });

  it("GA-05 annotazione immagine in un gruppo: niente text, autore presente, tags sempre un array", async () => {
    h.net.on("GET", url(PDF), zSingle(pdfAttachment(PDF, PARENT)));
    h.net.on("GET", children(PDF), zList([
      annotation("ANNQQQQ2", "1", { annotationType: "image", annotationText: undefined, annotationAuthorName: "Ada", tags: undefined }),
    ]));
    const [a] = (await h.call("get_annotations", { item_key: PDF })).json.annotations;
    expect(a).toEqual({ key: "ANNQQQQ2", attachment_key: PDF, type: "image", color: "#ffd400", page: "4", author: "Ada", tags: [] });
  });

  it("GA-06 PDF senza annotazioni / voce senza file → risultato vuoto con suggerimento, non un errore", async () => {
    h.net.on("GET", url(PDF), zSingle(pdfAttachment(PDF, PARENT)));
    h.net.on("GET", children(PDF), zList([]));
    const none = await h.call("get_annotations", { item_key: PDF });
    expect(expectEmptyResult(none, "No annotations found for this item").suggestion).toMatch(/not synced yet/);

    h.net.on("GET", url(PARENT), zSingle(article(PARENT)));
    h.net.on("GET", children(PARENT), zList([]));
    const noFile = await h.call("get_annotations", { item_key: PARENT });
    expect(expectEmptyResult(noFile, "No annotations found for this item").suggestion).toMatch(/no stored PDF, EPUB or web snapshot/);
  });

  it("GA-07 chiave di un'annotazione o di una nota → errore con il genitore da usare", async () => {
    h.net.on("GET", url("ANNQQQQ2"), zSingle(annotation("ANNQQQQ2", "1")));
    const a = await h.call("get_annotations", { item_key: "ANNQQQQ2" });
    expect(expectErrorJson(a, /single annotation/).parent_item).toBe(PDF);

    h.net.on("GET", url("NTEQQQQR"), zSingle({ key: "NTEQQQQR", itemType: "note", note: "x" }));
    const n = await h.call("get_annotations", { item_key: "NTEQQQQR" });
    expect(n.isError).toBe(true);
    expect(n.json).not.toHaveProperty("parent_item");
  });

  it("GA-08 chiave inesistente → Item not found", async () => {
    h.net.on("GET", url(PARENT), zError(404, "Item does not exist"));
    expectErrorJson(await h.call("get_annotations", { item_key: PARENT }), "Item not found in this library");
  });

  it.each(ZOTERO_ERROR_STATUSES.filter((s) => s !== 404))("GA-09 Zotero %i → isError strutturato", async (status) => {
    h.net.on("GET", url(PDF), zSingle(pdfAttachment(PDF, PARENT)));
    h.net.on("GET", children(PDF), zError(status));
    expectApiError(await h.call("get_annotations", { item_key: PDF }), status);
  });

  it("GA-10 item_key mancante → errore di validazione; library_type group → path del gruppo", async () => {
    expectValidationError(await h.call("get_annotations", {}), "item_key");
    h.net.on("GET", "api.zotero.org/groups/777/items/ATTQQQQR", zSingle(pdfAttachment(PDF, PARENT)));
    h.net.on("GET", "api.zotero.org/groups/777/items/ATTQQQQR/children", zList([annotation("ANNQQQQ2", "1")]));
    const out = await h.call("get_annotations", { item_key: PDF, library_type: "group", library_id: "777" });
    expect(out.json.total_annotations).toBe(1);
  });

  it("GA-16 filtro per data di modifica: paginazione e risultato vuoto", async () => {
    serveDated();
    const q = await get({ modified_since: "2026-12-20T10:00:00Z", limit: 1 });
    expect(q).toMatchObject({ total_annotations: 3, truncated: true, next_start: 1 });
    expect(keys(q)).toEqual(["ANNQQQQ2"]);
    expect(keys(await get({ modified_since: "2026-12-20T12:00:00Z" }))).toEqual(["ANNQQQQ3", "ANNQQQQ4"]);
    expect(keys(await get({ modified_since: "2026-12-21T20:00:00Z" }))).toEqual(["ANNQQQQ4"]);
    const none = await h.call("get_annotations", { item_key: PDF, modified_since: "2027-01-01T10:00:00Z" });
    expect(expectEmptyResult(none, "No annotations modified since this date")).toMatchObject({ item_key: PDF, modified_since: "2027-01-01T10:00:00Z" });
  });

  it("GA-17 tags e modified_since combinati: nessun risultato → messaggio che menziona entrambi i filtri", async () => {
    h.net.on("GET", url(PDF), zSingle(pdfAttachment(PDF, PARENT)));
    h.net.on("GET", children(PDF), zList([
      annotation("ANNQQQQ2", "1", { dateModified: "2026-12-21T10:00:00Z", tags: [{ tag: "stale" }] }),
      annotation("ANNQQQQ3", "2", { dateModified: "2026-12-22T10:00:00Z", tags: [{ tag: "new" }] }),
    ]));
    const none = await h.call("get_annotations", { item_key: PDF, modified_since: "2026-12-22T00:00:00Z", tags: ["stale"] });
    expect(expectEmptyResult(none, "No annotations modified since this date with these tags")).toMatchObject({ item_key: PDF, modified_since: "2026-12-22T00:00:00Z", tags: ["stale"] });
  });

  it("GA-18 validazione di modified_since: rifiuta numero, stringa vuota e timestamp senza Z/offset; accetta data sola, Z e offset", async () => {
    serveDated();
    for (const value of [12, "12", "", "2026-12-20T10:00:00"]) {
      expectValidationError(await call({ modified_since: value }), "modified_since");
    }
    for (const value of ["2026-12-21", "2026-12-21T10:00:00Z", "2026-12-21T10:00Z", "2026-12-21T10:00:00.000Z"]) {
      expect(keys(await get({ modified_since: value }))).toEqual(["ANNQQQQ3", "ANNQQQQ4"]);
    }
    expect(keys(await get({ modified_since: "2026-12-21T15:00:00-05:00" }))).toEqual(["ANNQQQQ4"]);
  });

  it("GA-19 modified_since con una data che non esiste: errore, non il giorno dopo", async () => {
    for (const value of ["2026-02-30", "2026-02-29T10:00:00Z", "2026-13-01", "2026-12-21T25:00:00Z"]) {
      expectValidationError(await h.call("get_annotations", { item_key: PDF, modified_since: value }), "modified_since");
    }
    h.net.on("GET", url(PDF), zSingle(pdfAttachment(PDF, PARENT)));
    h.net.on("GET", children(PDF), zList([annotation("ANNQQQQ2", "1", { dateModified: "2028-02-29T10:00:00Z" })]));
    const leap = await h.call("get_annotations", { item_key: PDF, modified_since: "2028-02-29" });
    expect(leap.json.total_annotations).toBe(1);
  });

  it("GA-20 modified_since: escluse le annotazioni senza dateModified, che senza filtro ci sono", async () => {
    h.net.on("GET", url(PDF), zSingle(pdfAttachment(PDF, PARENT)));
    h.net.on("GET", children(PDF), zList([
      annotation("ANNQQQQ2", "1"),
      annotation("ANNQQQQ3", "2", { dateModified: "2026-12-21T18:32:14Z" }),
    ]));
    const filtered = await h.call("get_annotations", { item_key: PDF, modified_since: "2000-01-01" });
    expect(filtered.json.annotations.map((a: { key: string }) => a.key)).toEqual(["ANNQQQQ3"]);
    expect((await h.call("get_annotations", { item_key: PDF })).json.total_annotations).toBe(2);
  });
  it("GA-21 gruppo: se il nome scritto nell'annotazione non è di chi l'ha aggiunta, created_by dice chi è stato", async () => {
    const by = (item: ZItem, name: string) => ({ ...zoteroEntity(item), meta: { createdByUser: { id: 1, username: name, name: "" } } });
    h.net.on("GET", url(PDF), zSingle(pdfAttachment(PDF, PARENT)));
    h.net.on("GET", children(PDF), jsonResponse([
      by(annotation("ANNQQQQ2", "1", { annotationAuthorName: "Ada" }), "mallory"),
      by(annotation("ANNQQQQ3", "2", { annotationAuthorName: "alan" }), "alan"),
    ], { headers: { "Total-Results": "2" } }));
    const [other, same] = (await get({})).annotations;
    expect(other).toMatchObject({ author: "Ada", created_by: "mallory" });
    expect(same.author).toBe("alan");
    expect(same).not.toHaveProperty("created_by");
  });

  it("GA-22 un file rifiutato ferma la lettura degli altri", async () => {
    const pdfs = Array.from({ length: 40 }, (_, i) => pdfAttachment(`ATTQQQ${"23456789"[i >> 3]}${"ABCDEFGH"[i & 7]}`, PARENT));
    h.net.on("GET", url(PARENT), zSingle(article(PARENT)));
    h.net.on("GET", children(PARENT), zList(pdfs));
    for (const { key } of pdfs) h.net.on("GET", children(key as string), zError(403));
    expectApiError(await call({ item_key: PARENT }), 403);
    expect(h.net.calls.length).toBeLessThanOrEqual(2 + 3);
  });

  it("GA-23 available_tags: al massimo 30, i più usati", async () => {
    h.net.on("GET", url(PDF), zSingle(pdfAttachment(PDF, PARENT)));
    h.net.on("GET", children(PDF), zList([
      annotation("ANNQQQQ2", "1", { tags: Array.from({ length: 60 }, (_, i) => ({ tag: `a${i}` })) }),
      annotation("ANNQQQQ3", "2", { tags: [{ tag: "z-used" }] }),
      annotation("ANNQQQQ4", "3", { tags: [{ tag: "z-used" }] }),
    ]));
    const { available_tags } = await get({ tags: ["nope"] });
    expect(available_tags).toHaveLength(30);
    expect(available_tags).toContain("z-used");
  });
});
