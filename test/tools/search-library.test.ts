import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  Harness,
  startHarness,
  expectValidationError,
  expectApiError,
  TEST_API_KEY,
  carriesApiKey,
  ZOTERO_ERROR_STATUSES,
  expectEmptyResult,
} from "../helpers/mcp-harness.js";
import { jsonResponse, networkError, statusResponse } from "../helpers/fake-net.js";
import { ZBASE, zList, zLibraryQuery, zError, article, pdfAttachment } from "../helpers/zotero-fake.js";

const ITEMS = `${ZBASE}/items/top`;
const ALL_ITEMS = `${ZBASE}/items`;

describe("search_library (MCP)", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await startHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  it("SL-01 query: GET /items/top con q, sort/direction/limit di default e lista formattata", async () => {
    h.net.on("GET", ITEMS, zList([article("AAAA1111"), article("BBBB2222", { title: "Second" })]));

    const out = await h.call("search_library", { query: "deep learning" });

    expect(out.isError).toBe(false);
    expect(Object.keys(out.json)).toEqual(["total_items", "items"]);
    expect(out.json.total_items).toBe(2);
    expect(out.json.items).toEqual([
      {
        title: "Article AAAA1111",
        authors: "Ada Lovelace",
        date: "2023-05-01",
        key: "AAAA1111",
        itemType: "journalArticle",
        dateAdded: "2024-01-01T00:00:00Z",
      },
      expect.objectContaining({ key: "BBBB2222", title: "Second" }),
    ]);
    const [req] = h.net.requests("GET", ITEMS);
    expect(req.url.searchParams.get("q")).toBe("deep learning");
    expect(req.url.searchParams.get("sort")).toBe("dateAdded");
    expect(req.url.searchParams.get("direction")).toBe("desc");
    expect(req.url.searchParams.get("limit")).toBe("25");
    expect(carriesApiKey(req.headers)).toBe(true);
    expect(h.net.calls).toHaveLength(1);
  });

  it("SL-17 include_children: GET /items, figli con parentItem; senza, solo /items/top", async () => {
    h.net.on("GET", ALL_ITEMS, zList([pdfAttachment("ATTQQQQR", "AAAARRRR"), article("AAAARRRR")]));
    const all = await h.call("search_library", { query: "x", limit: 7, include_children: true });
    expect(all.json.items).toEqual([
      expect.objectContaining({ key: "ATTQQQQR", itemType: "attachment", parentItem: "AAAARRRR" }),
      expect.not.objectContaining({ parentItem: expect.anything() }),
    ]);
    const params = h.net.requests("GET", ALL_ITEMS)[0].url.searchParams;
    expect([params.get("q"), params.get("limit"), params.get("sort")]).toEqual(["x", "7", "dateAdded"]);

    h.net.on("GET", ITEMS, zList([article("AAAARRRR")]));
    for (const args of [{}, { include_children: false }]) expect((await h.call("search_library", args)).json.items).toHaveLength(1);
    expect(h.net.requests("GET", ITEMS)).toHaveLength(2);
    expectValidationError(await h.call("search_library", { include_children: "yes" }), "include_children");
  });

  it("SL-02 senza query: elenco recenti, nessun parametro q", async () => {
    h.net.on("GET", ITEMS, zList([article("AAAA1111")]));
    const out = await h.call("search_library", {});
    expect(out.isError).toBe(false);
    expect(out.json.items).toHaveLength(1);
    expect(h.net.calls[0].url.searchParams.has("q")).toBe(false);
  });

  it("SL-03 query di soli spazi: trattata come nessuna query (elenca tutto), query trimmata quando presente", async () => {
    h.net.on("GET", ITEMS, zList([article("AAAA1111")]));
    const blank = await h.call("search_library", { query: "   " });
    await h.call("search_library", { query: "  transformers  " });
    expect(blank.isError).toBe(false);
    expect(blank.json.items).toHaveLength(1); // elenca gli item, non un errore né una query
    expect(h.net.calls[0].url.searchParams.has("q")).toBe(false);
    expect(h.net.calls[1].url.searchParams.get("q")).toBe("transformers");
  });

  it("SL-04 limit oltre 100 viene limitato a 100", async () => {
    h.net.on("GET", ITEMS, zList([article("AAAA1111")]));
    await h.call("search_library", { limit: 500 });
    expect(h.net.calls[0].url.searchParams.get("limit")).toBe("100");
  });

  it("SL-05 sort/direction personalizzati; dateAdded assente se sort != dateAdded", async () => {
    h.net.on("GET", ITEMS, zList([article("AAAA1111")]));
    const out = await h.call("search_library", { sort: "title", direction: "asc", limit: 5 });
    const p = h.net.calls[0].url.searchParams;
    expect(p.get("sort")).toBe("title");
    expect(p.get("direction")).toBe("asc");
    expect(p.get("limit")).toBe("5");
    expect(out.json.items[0]).not.toHaveProperty("dateAdded");
  });

  it("SL-06 nessun risultato con query: risultato vuoto con query e suggestion", async () => {
    h.net.on("GET", ITEMS, zList([]));
    const json = expectEmptyResult(await h.call("search_library", { query: "zzz" }), "No results found");
    expect(json.query).toBe("zzz");
    expect(json.suggestion).toMatch(/title, creator or year.*omit query/);
  });

  it("SL-07 libreria vuota senza query: risultato vuoto 'No items found'", async () => {
    h.net.on("GET", ITEMS, zList([]));
    const json = expectEmptyResult(await h.call("search_library", {}), "No items found");
    expect(json.suggestion).toMatch(/add_items_by_doi.*add_items/);
  });

  it("SL-08 unicode: query codificata correttamente e titoli/autori preservati", async () => {
    h.net.on(
      "GET",
      ITEMS,
      zList([
        article("UNI00001", {
          title: "Apprendimento profondo: 机器学习 & Müller–Ñandú 🚀",
          creators: [{ creatorType: "author", firstName: "Zoë", lastName: "Æsir-Øster" }],
        }),
      ])
    );
    const q = "Müller 机器学习 \"quoted\" & co";
    const out = await h.call("search_library", { query: q });
    expect(h.net.calls[0].url.searchParams.get("q")).toBe(q);
    expect(out.json.items[0].title).toBe("Apprendimento profondo: 机器学习 & Müller–Ñandú 🚀");
    expect(out.json.items[0].authors).toBe("Zoë Æsir-Øster");
  });

  it("SL-09 item con metadati mancanti usa i fallback (Untitled, No authors listed, No date)", async () => {
    h.net.on("GET", ITEMS, zList([{ key: "MIN00001", itemType: "book" }]));
    const out = await h.call("search_library", {});
    expect(out.json.items[0]).toMatchObject({
      title: "Untitled",
      authors: "No authors listed",
      date: "No date",
      key: "MIN00001",
      dateAdded: null,
    });
  });

  it("SL-10 creator senza nome ignorato nella stringa autori", async () => {
    h.net.on(
      "GET",
      ITEMS,
      zList([
        article("CRE00001", {
          creators: [
            { creatorType: "author", firstName: "", lastName: "" },
            { creatorType: "author", lastName: "Solo" },
          ],
        }),
      ])
    );
    const out = await h.call("search_library", {});
    expect(out.json.items[0].authors).toBe("Solo");
  });

  it("SL-14 creator istituzionale (solo name) → nella stringa autori, non \"No authors listed\"", async () => {
    h.net.on("GET", ITEMS, zList([article("INST0001", { creators: [{ creatorType: "author", name: "Test Consortium" }] })]));
    const out = await h.call("search_library", {});
    expect(out.json.items[0].authors).toBe("Test Consortium");
  });

  it("SL-18 paginazione: total_items, truncated e next_start fino all'ultima pagina; start oltre la fine → messaggio col totale", async () => {
    const lib = Array.from({ length: 5 }, (_, i) => article(`PAGE000${i}`));
    h.net.on("GET", ITEMS, zLibraryQuery(lib));
    const keys: string[] = [];
    let start: number | undefined = 0;
    for (let i = 0; start !== undefined && i < 5; i++) {
      const { json } = await h.call("search_library", { limit: 2, start });
      expect(json.total_items).toBe(5);
      keys.push(...json.items.map((x: { key: string }) => x.key));
      expect(json.truncated).toBe(json.next_start === undefined ? undefined : true);
      start = json.next_start;
    }
    expect(keys).toEqual(lib.map((x) => x.key));
    expect(h.net.calls).toHaveLength(3);
    const json = expectEmptyResult(await h.call("search_library", { start: 9 }), "No items from this start");
    expect(json).toMatchObject({ start: 9, total_items: 5 });
  });

  it("SL-19 tags: almeno uno (||), trattino iniziale con escape solo all'inizio del valore; insieme a query", async () => {
    h.net.on("GET", ITEMS, zList([article("AAAA1111")]));
    await h.call("search_library", { tags: ["to read", " R&D "], query: "x" });
    await h.call("search_library", { tags: ["-draft", "-old"] });
    await h.call("search_library", { tags: ["a", "-old"] });
    expect(h.net.calls.map((c) => c.url.searchParams.getAll("tag"))).toEqual([["to read || R&D"], ["\\-draft || -old"], ["a || -old"]]);
    expect(h.net.calls[0].url.searchParams.get("q")).toBe("x");
  });

  it("SL-20 nessuna voce con i tag: available_tags con i simili, altrimenti i più usati; se la lettura dei tag fallisce il risultato resta", async () => {
    const tagList = (...names: string[]) => jsonResponse(names.map((tag) => ({ tag, links: {}, meta: { type: 0, numItems: 1 } })));
    h.net.on("GET", ITEMS, zList([]));
    h.net.on("GET", `${ITEMS}/tags`, (req) => (req.url.searchParams.get("q") === "read" ? tagList("to read", "Read later") : req.url.searchParams.has("q") ? tagList() : tagList("biology")));
    const near = expectEmptyResult(await h.call("search_library", { tags: ["read"] }), "No items found with these tags");
    expect(near.available_tags).toEqual(["to read", "Read later"]);
    expect(near.suggestion).toMatch(/include_children: true/);
    const none = await h.call("search_library", { tags: ["zzz"], query: "deep" });
    expect(none.json).toMatchObject({ query: "deep", available_tags: ["biology"], suggestion: expect.stringMatching(/both query and tags/) });
    expect(h.net.requests("GET", `${ITEMS}/tags`).at(-1)!.url.searchParams.get("sort")).toBe("numItems");

    h.net.on("GET", `${ITEMS}/tags`, zError(500));
    const failed = expectEmptyResult(await h.call("search_library", { tags: ["read"] }), "No items found with these tags");
    expect(failed).not.toHaveProperty("available_tags");
    expect(failed.suggestion).not.toMatch(/available_tags/);
    h.net.calls.length = 0;
    await h.call("search_library", { tags: ["a", "b", "c", "d", "e"] });
    expect(h.net.requests("GET", `${ITEMS}/tags`)).toHaveLength(3);
  });

  it("SL-21 full_text: qmode=everything con query; senza query → errore senza chiamare Zotero", async () => {
    h.net.on("GET", ITEMS, zList([article("AAAA1111")]));
    await h.call("search_library", { query: '"batch effect"', full_text: true });
    await h.call("search_library", { query: "x" });
    expect(h.net.calls.map((c) => c.url.searchParams.get("qmode"))).toEqual(["everything", null]);
    const out = await h.call("search_library", { query: "  ", full_text: true });
    expect(out.isError).toBe(true);
    expect(out.json.error).toBe("full_text needs a query");
    expect(h.net.calls).toHaveLength(2);
  });

  describe("validazione input", () => {
    it.each([
      ["sort", { sort: "relevance" }],
      ["direction", { direction: "up" }],
      ["limit", { limit: "10" }],
      ["limit", { limit: 0 }],
      ["limit", { limit: -3 }],
      ["limit", { limit: 2.5 }],
      ["query", { query: 42 }],
      ["tags", { tags: [] }],
      ["tags", { tags: "to read" }],
      ["tags", { tags: ["a || b"] }],
      ["tags", { tags: Array.from({ length: 11 }, (_, i) => `t${i}`) }],
      ["full_text", { query: "x", full_text: "yes" }],
      ["start", { start: -1 }],
      ["start", { start: 50_001 }],
    ])("SL-11 rifiuta %s non valido senza chiamare Zotero", async (field, args) => {
      const out = await h.call("search_library", args);
      expectValidationError(out, field);
      expect(h.net.calls).toHaveLength(0);
    });
  });

  describe("errori API Zotero", () => {
    it.each(ZOTERO_ERROR_STATUSES)("SL-12 HTTP %i → isError con lo status", async (status) => {
      h.net.on("GET", ITEMS, zError(status));
      const out = await h.call("search_library", { query: "x" });
      expectApiError(out, status);
    });

    it("SL-13 errore di rete → isError", async () => {
      h.net.on("GET", ITEMS, networkError("getaddrinfo ENOTFOUND api.zotero.org"));
      const json = expectApiError(await h.call("search_library", { query: "x" }));
      expect(json.error).toContain("ENOTFOUND");
      expect(json.hint).toMatch(/cannot reach the service/);
    });

    it("SL-15 403 → chiave senza accesso: niente retry, cosa dire all'utente (pagina chiavi, impostazioni del server)", async () => {
      h.net.on("GET", ITEMS, zError(403, "Invalid key"));
      const json = expectApiError(await h.call("search_library", { query: "x" }), 403);
      expect(json.details).toBe("Invalid key");
      expect(json.hint).toMatch(/will not help/);
      expect(json.hint).toContain("https://www.zotero.org/settings/keys");
      expect(json.hint).toMatch(/ZOTERO_API_KEY.*restart the client/);
      // nessuna chiave né URL dell'API nel testo che vede il modello
      expect(JSON.stringify(json)).not.toContain(TEST_API_KEY);
      expect(JSON.stringify(json)).not.toContain("api.zotero.org/users");
    });

    it("SL-16 429 con Retry-After → attendi quei secondi e riprova una volta", async () => {
      h.net.on("GET", ITEMS, statusResponse(429, "Too many requests", { "Retry-After": "12" }));
      const json = expectApiError(await h.call("search_library", { query: "x" }), 429);
      expect(json.retry_after_s).toBe(12);
      expect(json.hint).toMatch(/^Wait 12 s and retry once/);
    });
  });
});
