import { describe, it, expect, afterAll, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error plain .mjs script without type declarations
import { pickVersion, compareVersions, parseTools, getValue, applyUpdate, find, parseZoteroChangelog, parseLibreOfficeListing, checksumOf, signedBy, prReport, issueReport, trialResults, TOOLS_FILE, WORDCRAFT_KEY_FINGERPRINT } from "../../scripts/test-tools-update.mjs";

const NOW = Date.parse("2027-01-01T12:00:00Z");
const DAY = 86_400_000;
const rel = (version: string, daysAgo: number) => ({ version, published: NOW - daysAgo * DAY });
const SHA = (c: string) => c.repeat(64);
const both = (c: string) => ({ x86_64: SHA(c), arm64: SHA(c) });
const tools = () => ({
  zotero: { version: "10.0.6", sha256: both("a") },
  wordcraft: { version: "0.22.0", sha256: both("b") },
  libreoffice: { version: "26.2.7.1", sha256: both("c") },
  npm: { version: "11.21.0", sha256: SHA("d") },
  "mcp-publisher": { version: "1.8.1", sha256: both("e") },
});

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
afterEach(() => vi.unstubAllGlobals());

describe("test-tools-update: scelta della versione", () => {
  it("TTU-01 la più recente tra quelle pubblicate da almeno 7 giorni, major comprese", () => {
    const pick = pickVersion([rel("10.0.7", 60), rel("11.0.0", 11), rel("11.0.1", 2)], "10.0.6", { now: NOW });
    expect(pick?.version).toBe("11.0.0");
    expect(pickVersion([rel("1.1.0", 7)], "1.0.0", { now: NOW })?.version).toBe("1.1.0");
    expect(pickVersion([rel("1.1.0", 6.9)], "1.0.0", { now: NOW })).toBeNull();
  });

  it("TTU-02 mai prerelease o nightly, mai tornare indietro o restare fermi, mai senza data", () => {
    const candidates = [rel("0.23.0-nightly.20261224.1.gabc", 8), rel("0.23.0-rc.1", 30), rel("0.23.0b1", 30), rel("0.21.0", 40), rel("0.22.0", 9), { version: "0.24.0", published: NaN }];
    expect(pickVersion(candidates, "0.22.0", { now: NOW })).toBeNull();
  });

  it("TTU-03 confronto numerico, non alfabetico", () => {
    expect(compareVersions("1.8.42", "1.8.9")).toBe(1);
    expect(compareVersions("11.0", "11.0.0")).toBe(0);
    expect(compareVersions("26.2.7.1", "26.8.4.1")).toBe(-1);
  });
});

describe("test-tools-update: test-tools.json", () => {
  it("TTU-04 il file del repository è valido", () => {
    expect(() => parseTools(readFileSync(TOOLS_FILE, "utf8"))).not.toThrow();
  });

  it.each([
    ["non è JSON", () => "{", /not valid JSON/],
    ["null", () => "null", /zotero: missing/],
    ["manca uno strumento", () => JSON.stringify({ ...tools(), npm: undefined }), /npm: missing/],
    ["manca una versione", () => JSON.stringify({ ...tools(), zotero: { sha256: both("a") } }), /zotero: version/],
    ["versione con testo di shell", () => JSON.stringify({ ...tools(), wordcraft: { version: "0.22.0; id", sha256: both("b") } }), /wordcraft: version/],
    ["manca lo sha256 di una architettura", () => JSON.stringify({ ...tools(), libreoffice: { version: "26.2.7.1", sha256: { x86_64: SHA("c") } } }), /libreoffice: sha256\.arm64/],
    ["sha256 corto", () => JSON.stringify({ ...tools(), npm: { version: "11.21.0", sha256: "abc" } }), /npm: sha256/],
  ])("TTU-05 %s → errore", (_label, text, message) => {
    expect(() => parseTools(text())).toThrow(message);
  });

  it("TTU-06 get restituisce il valore o fallisce", () => {
    expect(getValue(tools(), "zotero", "sha256", "arm64")).toBe(SHA("a"));
    expect(getValue(tools(), "npm", "sha256")).toBe(SHA("d"));
    expect(() => getValue(tools(), "zotero", "sha256")).toThrow(/architecture/);
    expect(() => getValue(tools(), "word", "version")).toThrow(/unknown tool/);
  });

  it("TTU-07 apply cambia un solo strumento e non torna mai indietro", () => {
    const before = tools();
    const after = applyUpdate(before, { tool: "zotero", to: "11.0", sha256: both("f") });
    expect(after).toEqual({ ...before, zotero: { version: "11.0", sha256: both("f") } });
    expect(() => applyUpdate(before, { tool: "zotero", to: "10.0.5", sha256: both("f") })).toThrow(/not newer/);
    expect(() => applyUpdate(before, { tool: "zotero", to: "10.0.6", sha256: both("f") })).toThrow(/not newer/);
    expect(() => applyUpdate(before, { tool: "zotero", to: "11.0", sha256: { x86_64: SHA("f") } })).toThrow(/sha256\.arm64/);
    expect(() => applyUpdate(before, { tool: "__proto__", to: "1.0.0", sha256: SHA("f") })).toThrow(/unknown tool/);
  });
});

describe("test-tools-update: fonti ufficiali", () => {
  it("TTU-08 changelog di Zotero: la data vale dalla fine del giorno", () => {
    const html = '<h2 id="a">Changes in 11.0.1 (December 30, 2026)<a></a></h2><h2>Changes in 11.0 (December 21, 2026)</h2>';
    expect(parseZoteroChangelog(html)).toEqual([
      { version: "11.0.1", published: Date.parse("2026-12-30T23:59:59Z") },
      { version: "11.0", published: Date.parse("2026-12-21T23:59:59Z") },
    ]);
  });

  const row = (v: string, date: string) => `<tr><td><a href="${v}/">${v}/</a></td><td align="right">${date}  </td></tr>`;

  it("TTU-09 elenco stable di LibreOffice", () => {
    expect(parseLibreOfficeListing(row("26.8.4", "18-Dec-2026 19:11"))).toEqual([{ version: "26.8.4", published: Date.parse("2026-12-18T19:11:00Z") }]);
  });

  const stubLibreOffice = (officialSha: (file: string) => string) => {
    vi.stubGlobal("fetch", async (input: string, init: { method: string }) => {
      const url = String(input);
      let body = "bytes";
      let status = 200;
      if (url.endsWith("/stable/")) body = row("26.2.7", "28-Oct-2026 20:57") + row("26.8.4", "18-Dec-2026 19:11");
      else if (url.endsWith(".sha256")) body = `${officialSha(url)}  ${url.split("/").pop()!.replace(/\.sha256$/, "")}\n`;
      else if (init.method === "HEAD") status = url.includes("/old/26.8.4.1/") ? 200 : 404;
      const res = new Response(body, { status });
      Object.defineProperty(res, "url", { value: url });
      return res;
    });
  };
  // sha256 of "bytes"
  const REAL = "277089d91c0bdf4f2e6862ba7e4a07605119431f5d13f726dd352b06f1b206a9";

  it("TTU-10 LibreOffice: versione a tre parti dell'elenco, build dall'archivio, sha256 confrontati", async () => {
    stubLibreOffice(() => REAL);
    const plan = await find(tools(), ["libreoffice"], { now: NOW });
    expect(plan.errors).toEqual([]);
    expect(plan.updates).toMatchObject([{ tool: "libreoffice", from: "26.2.7.1", to: "26.8.4.1", sha256: { x86_64: REAL, arm64: REAL } }]);
  });

  it("TTU-11 impronta ufficiale diversa → errore, nessun aggiornamento", async () => {
    stubLibreOffice(() => SHA("0"));
    const plan = await find(tools(), ["libreoffice"], { now: NOW });
    expect(plan.updates).toEqual([]);
    expect(plan.errors[0].message).toMatch(/does not match the official/);
  });

  it("TTU-12 uno strumento che fallisce non ferma gli altri", async () => {
    const finders = {
      zotero: async () => {
        throw new Error("HTTP 503");
      },
      wordcraft: async () => null,
      npm: async () => ({ to: "12.0.0", published: NOW - 30 * DAY, sha256: SHA("f"), verification: "x" }),
    };
    const plan = await find(tools(), ["zotero", "wordcraft", "npm"], { finders, now: NOW });
    expect(plan.errors).toEqual([{ tool: "zotero", message: "HTTP 503" }]);
    expect(plan.updates).toMatchObject([{ tool: "npm", from: "11.21.0", to: "12.0.0" }]);
  });

  it("TTU-13 checksum per nome di file esatto; firma solo della chiave fissata", () => {
    const list = `${SHA("1")}  mcp-publisher_linux_amd64.tar.gz.sbom.json\n${SHA("2")}  mcp-publisher_linux_amd64.tar.gz\n`;
    expect(checksumOf(list, "mcp-publisher_linux_amd64.tar.gz")).toBe(SHA("2"));
    expect(checksumOf(list, "altro.tar.gz")).toBeNull();
    const status = (primary: string) => `[GNUPG:] GOODSIG 006DAF6BB0EF334E x\n[GNUPG:] VALIDSIG ${"5".repeat(40)} 2026-12-23 1 0 4 0 22 10 00 ${primary}\n`;
    expect(signedBy(status(WORDCRAFT_KEY_FINGERPRINT), WORDCRAFT_KEY_FINGERPRINT)).toBe(true);
    expect(signedBy(status("F".repeat(40)), WORDCRAFT_KEY_FINGERPRINT)).toBe(false);
    expect(signedBy("[GNUPG:] BADSIG 006DAF6BB0EF334E x\n", WORDCRAFT_KEY_FINGERPRINT)).toBe(false);
  });
});

describe("test-tools-update: PR e issue", () => {
  const update = (tool: string, from: string, to: string) => ({ tool, from, to, published: NOW - 10 * DAY, sha256: both("f"), verification: "v" });

  it("TTU-14 passa solo chi ha status success; risultato mancante = fallito", () => {
    const dir = mkdtempSync(join(tmpdir(), "ttu-"));
    dirs.push(dir);
    const result = (tool: string, status: string, log = "") => {
      mkdirSync(join(dir, `tool-result-${tool}`));
      writeFileSync(join(dir, `tool-result-${tool}`, "status"), `${status}\n`);
      writeFileSync(join(dir, `tool-result-${tool}`, "log.txt"), log);
    };
    result("zotero", "success");
    result("npm", "failure", "npm ERR! boom");
    const plan = { updates: [update("zotero", "10.0.6", "11.0"), update("npm", "11.21.0", "12.0.0"), update("wordcraft", "0.22.0", "0.23.0")], errors: [{ tool: "libreoffice", message: "HTTP 503" }] };
    const { passed, failed } = trialResults(plan, dir);
    expect(passed.map((u: { tool: string }) => u.tool)).toEqual(["zotero"]);
    expect(failed.map((f: { tool: string }) => f.tool)).toEqual(["libreoffice", "npm", "wordcraft"]);
    expect(failed[1].log).toBe("npm ERR! boom");
  });

  it("TTU-15 la PR dice che Zotero non pubblica impronte", () => {
    expect(prReport([update("zotero", "10.0.6", "11.0")])).toContain("Zotero non pubblica impronte");
    const other = prReport([update("npm", "11.21.0", "12.0.0")]);
    expect(other).not.toContain("Zotero");
    expect(other.split("\n")[0]).toBe("Strumenti di test: npm 12.0.0");
  });

  it("TTU-16 il log nella issue resta dentro un blocco indentato", () => {
    const body = issueReport([{ tool: "npm", from: "11.21.0", to: "12.0.0", reason: "x", log: "```\n@someone ciao" }], "https://example.test/run");
    expect(body).toContain("    ```\n    @someone ciao");
    expect(body).toContain("Run: https://example.test/run");
  });
});
