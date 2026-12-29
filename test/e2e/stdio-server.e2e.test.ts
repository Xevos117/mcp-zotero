import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeNetServer, FakeNetServer } from "./fake-net-server.js";
import { SERVER, CALL_TIMEOUT_MS, Spawned, spawnServer, call, runUntilExit } from "./server-process.js";
import { jsonResponse } from "../helpers/fake-net.js";
import {
  ZBASE,
  USER_ID,
  zList,
  zSingle,
  zWrite,
  zPatch,
  zDeleted,
  zLibraryQuery,
  zCollectionNotFound,
  article,
  collection,
  pdfAttachment,
} from "../helpers/zotero-fake.js";
import { installUploadPipeline, installUnpaywall, servePdf, oaGold, UNPAYWALL_EMAIL } from "../helpers/pdf-pipeline.js";
import { makeDocx, para, zcite, readDocumentXml } from "../helpers/fixtures.js";

/**
 * E2E: avvia il server compilato (`node build/server.js`) su stdio come farebbe
 * un client MCP reale. Tutte le fetch del processo figlio (api.zotero.org,
 * doi.org, Unpaywall, storage, PDF) sono reindirizzate da fetch-redirect.mjs a
 * una FakeNet locale: niente rete reale né credenziali.
 * Prerequisito: `npm run build` (lo fa `npm run test:e2e`).
 */

const ITEMS = `${ZBASE}/items`;

describe("e2e: build/server.js su stdio", () => {
  let fake: FakeNetServer;
  let cwd: string;
  let s: Spawned;

  beforeAll(async () => {
    if (!existsSync(SERVER)) throw new Error(`${SERVER} non trovato: eseguire prima "npm run build"`);
    fake = await startFakeNetServer();
    cwd = await mkdtemp(join(tmpdir(), "mcp-zotero-e2e-"));
    s = await spawnServer(fake, cwd, { UNSAFE_OPERATIONS: "all", UNPAYWALL_EMAIL });
  });

  afterAll(async () => {
    await s?.close();
    await fake?.close();
    if (cwd) await rm(cwd, { recursive: true, force: true });
  });

  it("E2E-01 initialize: serverInfo, capability tools e istruzioni", async () => {
    const pkg = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
    expect(s.client.getServerVersion()?.name).toBe("zotero");
    expect(s.client.getServerVersion()?.version).toBe(pkg.version);
    expect(s.client.getServerCapabilities()?.tools).toBeDefined();
    expect(s.client.getInstructions()).toContain("inject_citations");
    // prerequisiti e regole che il modello deve conoscere prima di qualsiasi errore
    expect(s.client.getInstructions()).toContain("needs UNPAYWALL_EMAIL in the server settings");
    expect(s.client.getInstructions()).toMatch(/UNSAFE_OPERATIONS \("Deletions allowed" in the Claude Desktop extension\) allows it \('items': delete_items; 'all': also delete_collection\)\./);
    expect(s.client.getInstructions()).toMatch(/delete_items moves items to the Zotero trash by default \(recoverable\); pass permanent: true to delete for good\. delete_collection is always permanent/);
    expect(s.client.getInstructions()).toMatch(/Never work around a blocked deletion with other tools/);
    expect(s.client.getInstructions()).toMatch(/Errors carry a hint.*tell the user instead of retrying/);
  });

  it("E2E-02 tools/list: 21 tool, ognuno con inputSchema object", async () => {
    const { tools } = await s.client.listTools(undefined, { timeout: CALL_TIMEOUT_MS });
    expect(tools).toHaveLength(21);
    for (const t of tools) {
      expect(t.inputSchema.type).toBe("object");
      expect(t.description).toBeTruthy();
    }
  });

  it("E2E-03 argomenti non validi → isError che cita il campo, per ogni tool con campi obbligatori", async () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ["get_collection_items", {}, "collectionKey"],
      ["get_items_details", {}, "item_keys"],
      ["get_item_fulltext", {}, "item_key"],
      ["get_annotations", {}, "item_key"],
      ["add_items", { items: [] }, "items"],
      ["update_item", {}, "item_key"],
      ["create_note", { parent_item_key: "AAAARRRR" }, "note"],
      ["add_items_by_doi", {}, "dois"],
      ["add_linked_url_attachment", { url: "nope" }, "url"],
      ["create_collection", {}, "name"],
      ["delete_collection", { collection_key: "" }, "collection_key"],
      ["delete_items", { item_keys: [] }, "item_keys"],
      ["import_pdf_to_zotero", { url: "nope" }, "url"],
      ["inject_citations", { file_path: "/x.docx", style: "mla" }, "style"],
      ["search_library", { sort: "bogus" }, "sort"],
      ["get_collections", { include_trashed: "x" }, "include_trashed"],
      ["find_and_attach_pdfs", { dry_run: "x" }, "dry_run"],
    ];
    const before = fake.net.calls.length;
    for (const [tool, args, field] of cases) {
      const out = await call(s, tool, args);
      expect(out.isError, `${tool} dovrebbe fallire`).toBe(true);
      expect(out.text, tool).toContain(field);
    }
    expect(fake.net.calls.length).toBe(before);
  });

  it("E2E-04 get_user_id", async () => {
    expect((await call(s, "get_user_id", {})).json).toMatchObject({ user_id: USER_ID });
  });

  it("E2E-05 search_library", async () => {
    fake.net.on("GET", `${ITEMS}/top`, zLibraryQuery([article("AAAARRRR"), article("BBBB2222")]));
    const out = await call(s, "search_library", { query: "attention" });
    expect(out.isError).toBe(false);
    expect(out.json.items.map((i: { key: string }) => i.key)).toEqual(["AAAARRRR", "BBBB2222"]);
    const req = fake.net.requests("GET", `${ITEMS}/top`).at(-1)!;
    expect(req.url.searchParams.get("q")).toBe("attention");
    expect(req.headers.get("zotero-api-key")).toBe("e2e-fake-key");
    // default senza variabili di libreria: libreria utente /users/{ZOTERO_USER_ID}/
    expect(req.url.pathname.startsWith(`/users/${USER_ID}/`)).toBe(true);
  });

  it("E2E-06 get_collections", async () => {
    fake.net.on("GET", `${ZBASE}/collections`, zList([collection("CPLQQQQR", "ML"), collection("COL00009", "Old", { deleted: true })]));
    const out = await call(s, "get_collections", {});
    expect(out.json.map((c: { key: string }) => c.key)).toEqual(["CPLQQQQR"]);
  });

  it("E2E-07 get_collection_items", async () => {
    fake.net.on("GET", `${ZBASE}/collections/CPLQQQQR/items`, zList([article("AAAARRRR"), pdfAttachment("ATTQQQQR", "AAAARRRR")]));
    const out = await call(s, "get_collection_items", { collectionKey: "CPLQQQQR" });
    expect(out.json).toMatchObject({ total_items: 2, returned_items: 1 });
  });

  it("E2E-08 get_items_details", async () => {
    fake.net.on("GET", ITEMS, zLibraryQuery([article("AAAARRRR", { abstractNote: "abs" })]));
    const out = await call(s, "get_items_details", { item_keys: ["AAAARRRR"], include_abstract: true });
    expect(out.json.AAAARRRR).toMatchObject({ title: "Article AAAARRRR", abstractNote: "abs" });
  });

  it("E2E-09 get_item_fulltext", async () => {
    fake.net.on("GET", `${ZBASE}/items/AAAARRRR`, zSingle(article("AAAARRRR")));
    fake.net.on("GET", `${ZBASE}/items/AAAARRRR/children`, zList([pdfAttachment("ATTQQQQR", "AAAARRRR")]));
    fake.net.on("GET", `${ZBASE}/items/ATTQQQQR/fulltext`, jsonResponse({ content: "Lorem ipsum", indexedPages: 1, totalPages: 1 }));
    const out = await call(s, "get_item_fulltext", { item_key: "AAAARRRR" });
    expect(out.json).toMatchObject({ attachment_key: "ATTQQQQR", text: "Lorem ipsum", truncated: false });
  });

  it("E2E-09b get_annotations", async () => {
    fake.net.on("GET", `${ZBASE}/items/AAAARRRR`, zSingle(article("AAAARRRR")));
    fake.net.on("GET", `${ZBASE}/items/AAAARRRR/children`, zList([pdfAttachment("ATTQQQQR", "AAAARRRR")]));
    fake.net.on("GET", `${ZBASE}/items/ATTQQQQR/children`, zList([
      { key: "ANNQQQQ2", itemType: "annotation", parentItem: "ATTQQQQR", annotationType: "highlight", annotationText: "Lorem", tags: [{ tag: "concept" }] },
    ]));
    const out = await call(s, "get_annotations", { item_key: "AAAARRRR" });
    expect(out.json.annotations).toEqual([{ key: "ANNQQQQ2", attachment_key: "ATTQQQQR", type: "highlight", text: "Lorem", tags: ["concept"] }]);
  });

  it("E2E-10 create_collection", async () => {
    fake.net.on("POST", `${ZBASE}/collections`, zWrite({ keys: ["NEWCPLQR"] }));
    const out = await call(s, "create_collection", { name: "E2E" });
    expect(out.json).toEqual({ collection_key: "NEWCPLQR", name: "E2E" });
  });

  it("E2E-11 add_items", async () => {
    fake.net.on("POST", ITEMS, zWrite({ keys: ["BPPKQQQR"] }));
    const out = await call(s, "add_items", { items: [{ itemType: "book", title: "E2E Book", creators: [{ name: "ACME" }] }] });
    expect(out.json.success).toEqual([{ index: 0, item_key: "BPPKQQQR", title: "E2E Book", item_type: "book" }]);
  });

  it("E2E-12 add_items_by_doi (doi.org + Unpaywall closed)", async () => {
    fake.net.on("GET", /^doi\.org\//, jsonResponse({ type: "article-journal", title: "DOI Paper", DOI: "10.1/e2e", author: [{ family: "Doe", given: "J" }] }));
    fake.net.on("POST", ITEMS, zWrite({ keys: ["DPIPQQQR"] }));
    installUnpaywall(fake.net, {});
    const out = await call(s, "add_items_by_doi", { dois: ["10.1/e2e"] });
    expect(out.json.success).toEqual([{ doi: "10.1/e2e", item_key: "DPIPQQQR", title: "DOI Paper" }]);
    expect(out.json.pdf_results[0]).toMatchObject({ pdf_attached: false, error: "No open access PDF found" });
  });

  it("E2E-13 add_linked_url_attachment", async () => {
    fake.net.on("POST", ITEMS, zWrite({ keys: ["LINKQQQR"] }));
    const out = await call(s, "add_linked_url_attachment", { url: "https://example.org/a.pdf", parent_item: "AAAARRRR" });
    expect(out.json).toMatchObject({ item_key: "LINKQQQR", parent_item: "AAAARRRR", link_mode: "linked_url" });
  });

  it("E2E-14 import_pdf_to_zotero (download + upload + fulltext)", async () => {
    servePdf(fake.net, "https://oa.example.org/e2e.pdf");
    fake.net.on("POST", ITEMS, zWrite({ keys: ["IMPQQQQR"] }));
    installUploadPipeline(fake.net);
    const out = await call(s, "import_pdf_to_zotero", { url: "https://oa.example.org/e2e.pdf" });
    expect(out.isError).toBe(false);
    expect(out.json).toMatchObject({ item_key: "IMPQQQQR", filename: "e2e.pdf", link_mode: "imported_url", fulltext_indexed: true });
  });

  it("E2E-15 find_and_attach_pdfs (dry_run)", async () => {
    fake.net.on("GET", ITEMS, zLibraryQuery([article("AAAARRRR")]));
    fake.net.on("GET", `${ZBASE}/items/AAAARRRR/children`, zList([]));
    installUnpaywall(fake.net, { "10.1000/aaaarrrr": oaGold("https://oa.example.org/a.pdf") });
    const out = await call(s, "find_and_attach_pdfs", { item_keys: ["AAAARRRR"], dry_run: true });
    expect(out.json).toMatchObject({ processed: 1, dry_run: true });
    expect(out.json.results[0]).toMatchObject({ status: "available", pdf_url: "https://oa.example.org/a.pdf" });
  });

  it("E2E-15b find_duplicates: gruppi per DOI e per titolo (accenti/punteggiatura, anno compatibile)", async () => {
    const dupA = article("DUPAAAA2", { DOI: "10.5555/dup", title: "Shared DOI paper" });
    const dupB = article("DUPAAAA3", { DOI: "https://doi.org/10.5555/DUP", title: "Shared DOI paper (v2)" });
    const titA = article("TITAAAA2", { DOI: "10.1/t1", title: "A Study of Café Métabolisme!", date: "2021-03-02" });
    const titB = article("TITAAAA3", { DOI: "10.1/t2", title: "a study of cafe metabolisme", date: "2021" });
    const uniq = article("UNIQAAA2", { DOI: "10.1/u", title: "Totally unique title here", date: "2019" });
    fake.net.on("GET", `${ZBASE}/items/top`, zLibraryQuery([dupA, dupB, titA, titB, uniq]));
    const out = await call(s, "find_duplicates", {});
    expect(out.isError).toBe(false);
    expect(out.json).toMatchObject({ mode: "scan", scanned: 5, truncated: false, duplicate_groups: 2 });
    const doiGroup = out.json.groups.find((g: { match: string }) => g.match === "doi");
    expect(doiGroup.key).toBe("10.5555/dup");
    expect(doiGroup.items.map((i: { key: string }) => i.key)).toEqual(["DUPAAAA2", "DUPAAAA3"]);
    const titleGroup = out.json.groups.find((g: { match: string }) => g.match === "title");
    expect(titleGroup.key).toBe("a study of cafe metabolisme");
    expect(titleGroup.items.map((i: { key: string }) => i.key)).toEqual(["TITAAAA2", "TITAAAA3"]);
    // the top request is used (child notes/attachments and trash excluded server-side)
    expect(fake.net.requests("GET", `${ZBASE}/items/top`).length).toBeGreaterThan(0);
  });

  it("E2E-15c find_duplicates: modo dois (prima di add_items_by_doi)", async () => {
    const present = article("DOIAAAA2", { DOI: "10.7777/present" });
    fake.net.on("GET", `${ZBASE}/items/top`, zLibraryQuery([present]));
    const out = await call(s, "find_duplicates", { dois: ["https://doi.org/10.7777/PRESENT", "10.9999/absent"] });
    expect(out.isError).toBe(false);
    expect(out.json.mode).toBe("dois");
    expect(out.json.dois[0]).toMatchObject({ doi: "https://doi.org/10.7777/PRESENT", normalized: "10.7777/present" });
    expect(out.json.dois[0].existing.map((e: { key: string }) => e.key)).toEqual(["DOIAAAA2"]);
    expect(out.json.dois[1]).toMatchObject({ doi: "10.9999/absent", normalized: "10.9999/absent", existing: [] });
  });

  it("E2E-15d find_duplicates: collezione inesistente → not_found con hint", async () => {
    fake.net.on("GET", `${ZBASE}/collections/ZZZZZZZZ/items/top`, zCollectionNotFound());
    const out = await call(s, "find_duplicates", { collection_key: "ZZZZZZZZ" });
    expect(out.isError).toBe(true);
    expect(out.json).toMatchObject({ status: "not_found", collection_key: "ZZZZZZZZ" });
    expect(out.json.suggestion).toContain("get_collections");
  });

  it("E2E-16 delete_collection (UNSAFE_OPERATIONS=all)", async () => {
    fake.net.on("GET", `${ZBASE}/collections/CPLQQQQR`, zSingle(collection("CPLQQQQR", "ML"), 12));
    fake.net.on("DELETE", `${ZBASE}/collections/CPLQQQQR`, zDeleted());
    const out = await call(s, "delete_collection", { collection_key: "CPLQQQQR" });
    expect(out.json).toEqual({ deleted: true, collection_key: "CPLQQQQR", name: "ML" });
    expect(fake.net.requests("DELETE", `${ZBASE}/collections/CPLQQQQR`)[0].headers.get("if-unmodified-since-version")).toBe("12");
  });

  it("E2E-17 delete_items nel cestino di default, poi permanente (UNSAFE_OPERATIONS=all)", async () => {
    fake.net.on("GET", ITEMS, zLibraryQuery([article("AAAARRRR")], 40));
    fake.net.on("POST", ITEMS, zWrite());
    const trash = await call(s, "delete_items", { item_keys: ["AAAARRRR", "GPNEQQQR"] });
    expect(trash.json).toEqual({ deleted_keys: ["AAAARRRR"], deleted_count: 1, mode: "trash", not_found: ["GPNEQQQR"] });
    const trashPost = fake.net
      .requests("POST", ITEMS)
      .map((r) => r.json<Array<Record<string, unknown>>>())
      .find((b) => Array.isArray(b) && b[0]?.deleted === 1);
    expect(trashPost).toEqual([{ key: "AAAARRRR", version: 40, deleted: 1 }]);

    fake.net.on("DELETE", ITEMS, zDeleted());
    const perm = await call(s, "delete_items", { item_keys: ["AAAARRRR"], permanent: true });
    expect(perm.json).toEqual({ deleted_keys: ["AAAARRRR"], deleted_count: 1, mode: "permanent" });
    expect(fake.net.requests("DELETE", ITEMS)).toHaveLength(1);
  });

  it("E2E-18 inject_citations su un .docx reale", async () => {
    fake.net.on("GET", `${ZBASE}/items/AAAARRRR`, zSingle(article("AAAARRRR")));
    const input = join(cwd, "paper.docx");
    await writeFile(input, await makeDocx(para("See ", zcite({ keys: "AAAARRRR" }))));
    const out = await call(s, "inject_citations", { file_path: input });
    expect(out.json).toMatchObject({ output_path: join(cwd, "paper_cited.docx"), citations_found: 1, citations_injected: 1 });
    const xml = await readDocumentXml(await readFile(join(cwd, "paper_cited.docx")));
    expect(xml).toContain("ADDIN ZOTERO_ITEM CSL_CITATION");
    expect(xml).toContain("(Lovelace, 2023)");
  });

  it("E2E-18c inject_citations su marcatori Pandoc [@KEY] in un .docx senza <zcite>", async () => {
    fake.net.on("GET", `${ZBASE}/items/AAAARRRR`, zSingle(article("AAAARRRR")));
    const input = join(cwd, "pandoc.docx");
    await writeFile(input, await makeDocx(para("As shown [@AAAARRRR] here.")));
    const out = await call(s, "inject_citations", { file_path: input });
    expect(out.json).toMatchObject({ output_path: join(cwd, "pandoc_cited.docx"), citations_found: 1, citations_injected: 1 });
    const xml = await readDocumentXml(await readFile(join(cwd, "pandoc_cited.docx")));
    expect(xml).toContain("ADDIN ZOTERO_ITEM CSL_CITATION");
    expect(xml).toContain("ADDIN ZOTERO_BIBL");
    expect(xml).not.toContain("[@AAAARRRR]");
  });

  it("E2E-18b create_cited_document da markdown su un .docx reale", async () => {
    fake.net.on("GET", `${ZBASE}/items/AAAARRRR`, zSingle(article("AAAARRRR")));
    const out = await call(s, "create_cited_document", { markdown: "# Title\n\nClaim [@AAAARRRR].", output_path: join(cwd, "new.docx") });
    expect(out.json).toMatchObject({ output_path: join(cwd, "new.docx"), citations: 1 });
    const xml = await readDocumentXml(await readFile(join(cwd, "new.docx")));
    expect(xml).toContain("ADDIN ZOTERO_ITEM CSL_CITATION");
    expect(xml).toContain("ADDIN ZOTERO_BIBL");
    expect(xml).toContain("Title");
  });

  it("E2E-24 update_item: patch con version corretta → nuova versione", async () => {
    fake.net.on("GET", `${ZBASE}/items/AAAARRRR`, zSingle(article("AAAARRRR"), 7));
    fake.net.on("PATCH", `${ZBASE}/items/AAAARRRR`, zPatch({ version: 7, newVersion: 8 }));
    const out = await call(s, "update_item", { item_key: "AAAARRRR", version: 7, fields: { title: "Nuovo titolo" } });
    expect(out.isError).toBe(false);
    expect(out.json).toMatchObject({ item_key: "AAAARRRR", version: 8, updated_fields: ["title"] });
    const patch = fake.net.requests("PATCH", `${ZBASE}/items/AAAARRRR`).at(-1)!;
    expect(patch.headers.get("if-unmodified-since-version")).toBe("7");
    expect(patch.json()).toEqual({ title: "Nuovo titolo" });
  });

  it("E2E-25 update_item: version non combacia → version_conflict senza patch", async () => {
    fake.net.on("GET", `${ZBASE}/items/BBBB2222`, zSingle(article("BBBB2222"), 9));
    const before = fake.net.requests("PATCH", `${ZBASE}/items/BBBB2222`).length;
    const out = await call(s, "update_item", { item_key: "BBBB2222", version: 3, fields: { title: "x" } });
    expect(out.isError).toBe(true);
    expect(out.json).toMatchObject({ code: "version_conflict", expected_version: 3, current_version: 9 });
    expect(fake.net.requests("PATCH", `${ZBASE}/items/BBBB2222`).length).toBe(before);
  });

  it("E2E-26 create_note: nota figlia di un item regolare", async () => {
    fake.net.on("GET", `${ZBASE}/items/AAAARRRR`, zSingle(article("AAAARRRR"), 7));
    fake.net.on("POST", ITEMS, zWrite({ keys: ["NOTEQQQR"] }));
    const out = await call(s, "create_note", { parent_item_key: "AAAARRRR", note: "Riga 1\n\nRiga 2" });
    expect(out.isError).toBe(false);
    expect(out.json).toEqual({ item_key: "NOTEQQQR", parent_item_key: "AAAARRRR" });
    const posted = fake.net.requests("POST", ITEMS).at(-1)!.json<Array<Record<string, unknown>>>()[0];
    expect(posted).toMatchObject({ itemType: "note", parentItem: "AAAARRRR", note: "<p>Riga 1</p><p>Riga 2</p>" });
  });

  it("E2E-27 prompts/list: capability e i 4 prompt", async () => {
    expect(s.client.getServerCapabilities()?.prompts).toBeDefined();
    const { prompts } = await s.client.listPrompts(undefined, { timeout: CALL_TIMEOUT_MS });
    expect(prompts.map((p) => p.name)).toEqual([
      "cite_word_document",
      "write_cited_document",
      "import_references",
      "note_from_item",
      "check_bibliography",
    ]);
  });

  it("E2E-28 prompts/get: testo reso con gli argomenti", async () => {
    const r = await s.client.getPrompt({ name: "note_from_item", arguments: { item_key: "AAAARRRR" } }, { timeout: CALL_TIMEOUT_MS });
    const text = (r.messages[0].content as { text: string }).text;
    expect(text).toContain("AAAARRRR");
    expect(text).toContain("create_note");
    expect(text).not.toContain("${arguments.");
  });

  it("E2E-29 check_retractions: DOI ritirato via Crossref", async () => {
    fake.net.on("GET", ITEMS, zLibraryQuery([article("AAAARRRR", { DOI: "10.1016/S0140-6736(97)11096-0" })]));
    fake.net.on("GET", /^api\.crossref\.org\/works\//, jsonResponse({
      message: { "updated-by": [{ type: "retraction", DOI: "10.1016/x", label: "Retraction", source: "retraction-watch", updated: { "date-parts": [[2010, 2, 6]] } }] },
    }));
    const out = await call(s, "check_retractions", { item_keys: ["AAAARRRR"] });
    expect(out.json.summary).toMatchObject({ checked: 1, retracted: 1 });
    expect(out.json.items[0]).toMatchObject({ key: "AAAARRRR", doi: "10.1016/s0140-6736(97)11096-0", status: "retracted" });
  });

  it("E2E-19 errore API Zotero (403) → isError al client", async () => {
    fake.net.on("GET", `${ZBASE}/collections`, jsonResponse({}, { status: 403 }));
    const out = await call(s, "get_collections", {});
    expect(out.isError).toBe(true);
    expect(out.text).toContain("403");
  });

  it("E2E-20 nessuna richiesta del processo figlio è sfuggita alla tabella di route", () => {
    expect(fake.net.unmatched).toEqual([]);
    expect(s.stderr()).not.toContain("fake-net: no route");
  });
});

describe("e2e: configurazione del processo", () => {
  let fake: FakeNetServer;
  let cwd: string;

  beforeAll(async () => {
    fake = await startFakeNetServer();
    cwd = await mkdtemp(join(tmpdir(), "mcp-zotero-e2e-"));
  });
  afterAll(async () => {
    await fake?.close();
    if (cwd) await rm(cwd, { recursive: true, force: true });
  });

  it("E2E-21 senza UNSAFE_OPERATIONS i tool di cancellazione sono bloccati e non toccano la rete", async () => {
    const s = await spawnServer(fake, cwd, {});
    try {
      const di = await call(s, "delete_items", { item_keys: ["AAAARRRR"] });
      expect(di.json.error).toContain("not allowed");
      expect(di.json.current_value).toBe("none");
      expect(di.json.hint).toMatch(/^Do not try to get around this with other tools.*set 'items'.*"Deletions allowed".*UNSAFE_OPERATIONS.*restart the client/);
      const dc = await call(s, "delete_collection", { collection_key: "CPLQQQQR" });
      expect(dc.json.error).toContain("not allowed");
      expect(dc.json.hint).toContain("'all' (allows delete_collection and delete_items");
      expect(fake.net.calls).toHaveLength(0);
    } finally {
      await s.close();
    }
  });

  it("E2E-22 UNSAFE_OPERATIONS=' ITEMS ' (case/spazi) abilita delete_items ma non delete_collection", async () => {
    const s = await spawnServer(fake, cwd, { UNSAFE_OPERATIONS: " ITEMS " });
    try {
      fake.net.on("GET", ITEMS, zLibraryQuery([article("AAAARRRR")]));
      fake.net.on("POST", ITEMS, zWrite());
      expect((await call(s, "delete_items", { item_keys: ["AAAARRRR"] })).json.deleted_count).toBe(1);
      expect((await call(s, "delete_collection", { collection_key: "CCCC2222" })).json.current_value).toBe("items");
    } finally {
      await s.close();
    }
  });

  it("E2E-23 senza ZOTERO_API_KEY/ZOTERO_USER_ID il processo esce con codice 1 e logga l'errore", async () => {
    const { code, stderr } = await runUntilExit(fake, cwd, {});
    expect(code).toBe(1);
    expect(stderr).toMatch(/Missing ZOTERO_API_KEY/); // testo completo può cambiare con nuove variabili di libreria
  });
});
