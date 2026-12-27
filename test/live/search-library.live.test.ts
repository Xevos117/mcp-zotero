import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { live, startLive, LiveServer, createItems, title, web } from "./helpers/live.js";
import { poll } from "./helpers/zotero-web.js";

describe.skipIf(!live.enabled)("search_library (live)", () => {
  let s: LiveServer;
  beforeAll(async () => {
    s = await startLive();
  });
  afterAll(async () => {
    await s?.close();
  });

  it("LIVE-SL-01 query sul titolo di una fixture → solo quella voce, con autori e data", async () => {
    const r = await poll(() => s.call("search_library", { query: title("Many authors paper") }), (x) => x.json?.items?.length > 0);
    expect(r.isError).toBe(false);
    expect(r.json.items.map((i: { key: string }) => i.key)).toEqual([live.fixtures.many]);
    expect(r.json.items[0]).toMatchObject({ title: title("Many authors paper"), date: "2020-06-25", itemType: "journalArticle" });
    expect(r.json.items[0].authors).toContain("Pessoa");
  });

  it("LIVE-SL-02 query sul prefisso della run, sort title asc, limit 3 → le prime 3 voci della run in ordine", async () => {
    const r = await poll(() => s.call("search_library", { query: live.prefix, sort: "title", direction: "asc", limit: 3 }), (x) => x.json?.items?.length === 3);
    const titles: string[] = r.json.items.map((i: { title: string }) => i.title);
    expect(titles.every((t) => t.startsWith(live.prefix))).toBe(true);
    expect([...titles].sort((a, b) => a.localeCompare(b))).toEqual(titles);
  });

  it("LIVE-SL-03 senza query: limit 5 per ogni sort/direction → 5 voci", async () => {
    for (const sort of ["dateAdded", "dateModified", "title", "creator", "date"]) {
      for (const direction of ["asc", "desc"]) {
        const r = await s.call("search_library", { sort, direction, limit: 5 });
        expect(r.isError, `${sort} ${direction}`).toBe(false);
        expect(r.json.items.length, `${sort} ${direction}`).toBe(5);
      }
    }
  });

  it("LIVE-SL-04 limit 500 → al massimo 100 (limite dell'API)", async () => {
    const total = await web().totalResults("items/top");
    const r = await s.call("search_library", { limit: 500 });
    expect(r.json.items.length).toBe(Math.min(100, total));
  });

  it("LIVE-SL-05 dateAdded desc → ordine decrescente, la prima voce non è più vecchia delle fixture della run", async () => {
    const r = await s.call("search_library", { sort: "dateAdded", direction: "desc", limit: 50 });
    const dates: string[] = r.json.items.map((i: { dateAdded: string }) => i.dateAdded);
    expect(dates.every((d) => /^\d{4}-\d{2}-\d{2}T/.test(d))).toBe(true);
    expect([...dates].sort().reverse()).toEqual(dates);
    const fixture = (await web().getOk(`items/${live.fixtures.article}`)).data.data.dateAdded;
    expect(dates[0] >= fixture).toBe(true);
  });

  it("LIVE-SL-06 nessun risultato → messaggio, senza isError", async () => {
    const r = await s.call("search_library", { query: `${live.prefix}-nothing-matches-this` });
    expect(r.isError).toBe(false);
    expect(r.json.message).toBe("No results found");
  });

  it("LIVE-SL-07 argomenti non validi → isError col nome del campo", async () => {
    expect((await s.call("search_library", { sort: "bogus" })).text).toMatch(/sort/);
    expect((await s.call("search_library", { limit: "ten" })).text).toMatch(/limit/);
  });

  it("LIVE-SL-08 override libreria: library_id = proprio id → stessi risultati; gruppo senza id → errore; gruppo inesistente → isError", async () => {
    const own = await s.call("search_library", { query: title("Many authors paper"), library_type: "user", library_id: live.userId });
    expect(own.json.items.map((i: { key: string }) => i.key)).toEqual([live.fixtures.many]);
    const noId = await s.call("search_library", { library_type: "group" });
    expect(noId.isError).toBe(true);
    expect(noId.text).toMatch(/library_id/);
    const ghost = await s.call("search_library", { library_type: "group", library_id: "999999999", limit: 1 });
    expect(ghost.isError).toBe(true);
    expect(ghost.text).toMatch(/40[34]/);
  });

  it("LIVE-SL-09 di base solo documenti, trovati anche dal titolo di un figlio; include_children elenca i figli", async () => {
    const word = `mztchild${live.runId.replace(/[^a-z0-9]/g, "")}`;
    const [doc] = await createItems([{ itemType: "book", title: title("Search parent") }]);
    const [link, note] = await createItems([
      { itemType: "attachment", parentItem: doc, linkMode: "linked_url", title: word, url: "https://example.org/mzt-search" },
      { itemType: "note", parentItem: doc, note: `<p>${word}</p>` },
    ]);
    const keys = (r: { json: { items: Array<{ key: string }> } }) => r.json.items.map((i) => i.key);
    const docs = await poll(() => s.call("search_library", { query: word }), (x) => x.json?.items?.length > 0);
    expect(keys(docs)).toEqual([doc]);
    const all = await poll(() => s.call("search_library", { query: word, include_children: true }), (x) => x.json?.items?.length === 2);
    expect(keys(all).sort()).toEqual([link, note].sort());
    expect(all.json.items.every((i: { parentItem?: string }) => i.parentItem === doc)).toBe(true);
  });

  it("LIVE-SL-10 tags: solo i tag della voce, almeno uno, trattino iniziale; pagine; tag simili se nessuna voce li ha", async () => {
    const t = `${live.prefix}-tag`;
    const [a, b] = await createItems([
      { itemType: "book", title: title("tag a"), tags: [{ tag: t }] },
      { itemType: "book", title: title("tag b"), tags: [{ tag: `-${t}` }] },
    ]);
    const [note] = await createItems([{ itemType: "note", parentItem: a, note: "<p>x</p>", tags: [{ tag: `${t}-note` }] }]);
    const keys = (r: { json: { items: Array<{ key: string }> } }) => r.json.items.map((i) => i.key).sort();
    const find = (args: Record<string, unknown>) => s.call("search_library", args);
    expect(keys(await poll(() => find({ tags: [t.toUpperCase()] }), (x) => x.json?.items?.length === 1))).toEqual([a]);
    expect(keys(await find({ tags: [`-${t}`, t] }))).toEqual([a, b].sort());
    const first = await find({ tags: [t, `-${t}`], limit: 1 });
    expect(first.json).toMatchObject({ total_items: 2, truncated: true, next_start: 1 });
    const second = await find({ tags: [t, `-${t}`], limit: 1, start: 1 });
    expect(second.json).not.toHaveProperty("truncated");
    expect([...keys(first), ...keys(second)].sort()).toEqual([a, b].sort());
    expect((await find({ tags: [t], start: 9 })).json).toMatchObject({ message: "No items from this start", total_items: 1 });
    // il tag della nota figlia: non trova il documento, trova la nota con include_children
    const none = await find({ tags: [`${t}-note`] });
    expect(none.json.message).toBe("No items found with these tags");
    expect(keys(await find({ tags: [`${t}-note`], include_children: true }))).toEqual([note]);
    expect((await find({ tags: [live.prefix] })).json.available_tags).toContain(t);
  });

  it("LIVE-SL-11 full_text: la parola nel testo del PDF trova il documento, solo con full_text", async () => {
    const word = `mztft${live.runTag.replace(/[^a-z0-9]/gi, "")}`;
    const [doc] = await createItems([{ itemType: "book", title: title("full text") }]);
    const [pdf] = await createItems([{ itemType: "attachment", parentItem: doc, linkMode: "imported_file", title: title("ft.pdf"), filename: "ft.pdf", contentType: "application/pdf" }]);
    const put = await web().request("PUT", `items/${pdf}/fulltext`, { content: `alpha ${word} beta`, indexedPages: 1, totalPages: 1 });
    expect(put.status).toBe(204);
    const r = await poll(() => s.call("search_library", { query: word, full_text: true }), (x) => x.json?.items?.length > 0);
    expect(r.json.items.map((i: { key: string }) => i.key)).toEqual([doc]);
    expect((await s.call("search_library", { query: word })).json.message).toBe("No results found");
  });
});
