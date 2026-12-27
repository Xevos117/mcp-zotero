import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  Harness,
  startHarness,
  expectValidationError,
  expectErrorJson,
  expectApiError,
  ZOTERO_ERROR_STATUSES,
} from "../helpers/mcp-harness.js";
import { ZBASE, ZItem, zSingle, zList, zError, zLibraryQuery, article, pdfAttachment } from "../helpers/zotero-fake.js";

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

  it("GA-03 più di 100 annotazioni: lette tutte le pagine", async () => {
    const many = Array.from({ length: 130 }, (_, i) => annotation(`K${i}`, String(i).padStart(5, "0")));
    h.net.on("GET", url(PDF), zSingle(pdfAttachment(PDF, PARENT)));
    h.net.on("GET", children(PDF), zLibraryQuery(many));
    const out = await h.call("get_annotations", { item_key: PDF });
    expect(out.json.total_annotations).toBe(130);
    expect(out.json.annotations.map((a: { key: string }) => a.key)).toEqual(many.map((m) => m.key));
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
    expect(none.isError).toBe(false);
    expect(none.json).toMatchObject({ message: "No annotations found for this item", suggestion: expect.stringMatching(/not synced yet/) });

    h.net.on("GET", url(PARENT), zSingle(article(PARENT)));
    h.net.on("GET", children(PARENT), zList([]));
    const noFile = await h.call("get_annotations", { item_key: PARENT });
    expect(noFile.isError).toBe(false);
    expect(noFile.json.suggestion).toMatch(/no stored file/);
  });

  it("GA-07 chiave di un'annotazione o di una nota → errore con il genitore da usare", async () => {
    h.net.on("GET", url("ANNQQQQ2"), zSingle(annotation("ANNQQQQ2", "1")));
    const a = await h.call("get_annotations", { item_key: "ANNQQQQ2" });
    expect(a.isError).toBe(true);
    expect(a.json).toMatchObject({ error: expect.stringMatching(/single annotation/), parent_item: PDF });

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
});
