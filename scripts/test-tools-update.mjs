#!/usr/bin/env node
// Versions and sha256 of the programs the CI tests and releases the product with (.github/test-tools.json): the only
// source read by the word-tools, libreoffice-tools and release-tool actions, and the deterministic monthly update of
// it (test-tools-update.yml). No agent, no npm dependencies. The file lives outside .github/workflows because
// GITHUB_TOKEN cannot push changes there.
// Usage:
//   test-tools-update.mjs get <tool> version | sha256 [x86_64|arm64]     validated value (exit 1 if the file is bad)
//   test-tools-update.mjs find [--out plan.json] [tool...]               newer stable releases, downloaded and hashed
//   test-tools-update.mjs apply <tool>... [--plan plan.json]             write them into the JSON (never goes back)
//   test-tools-update.mjs report pr|issue|passed <plan.json> <results-dir> [--run-url URL]   title + Markdown body, or passed tools
// GITHUB_TOKEN, if set, is sent to api.github.com only (rate limit).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const TOOLS_FILE = fileURLToPath(new URL("../.github/test-tools.json", import.meta.url));
export const MIN_RELEASE_AGE_DAYS = 7;
export const WORDCRAFT_KEY_FINGERPRINT = "2B76741B414AAD6CD33E631213A005C0B9D7C3ED";
export const ARCHS = ["x86_64", "arm64"];
const SHA256 = /^[0-9a-f]{64}$/;
const SEMVER = /^\d+\.\d+\.\d+$/;

/** Accepted version format per tool. npm's tarball is the same for every architecture: one sha256. */
export const TOOLS = {
  zotero: { label: "Zotero", version: /^\d+\.\d+(\.\d+)?$/, perArch: true },
  wordcraft: { label: "WordCraft", version: SEMVER, perArch: true },
  libreoffice: { label: "LibreOffice", version: /^\d+\.\d+\.\d+\.\d+$/, perArch: true },
  npm: { label: "npm", version: SEMVER, perArch: false },
  "mcp-publisher": { label: "mcp-publisher", version: SEMVER, perArch: true },
};

// ── pure functions ───────────────────────────────────────────

/** Numeric comparison of dotted versions; missing parts count as 0. */
export function compareVersions(a, b) {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}

/**
 * Newest candidate, majors included, that is a plain release in the tool's format (no prerelease or nightly),
 * published at least MIN_RELEASE_AGE_DAYS ago and strictly newer than `current`. Null if there is none.
 * @param {Array<{ version: string, published: number }>} candidates
 */
export function pickVersion(candidates, current, { pattern = SEMVER, now = Date.now(), minDays = MIN_RELEASE_AGE_DAYS } = {}) {
  let best = null;
  for (const c of candidates) {
    if (!pattern.test(c.version) || !Number.isFinite(c.published)) continue;
    if (now - c.published < minDays * 86_400_000) continue;
    if (compareVersions(c.version, current) <= 0) continue;
    if (!best || compareVersions(c.version, best.version) > 0) best = c;
  }
  return best;
}

function checkEntry(name, entry) {
  const tool = TOOLS[name];
  const bad = (what) => new Error(`test-tools.json: ${name}: ${what}`);
  if (!entry || typeof entry !== "object") throw bad("missing");
  if (typeof entry.version !== "string" || !tool.version.test(entry.version)) throw bad("version missing or malformed");
  if (!tool.perArch) {
    if (typeof entry.sha256 !== "string" || !SHA256.test(entry.sha256)) throw bad("sha256 missing or malformed");
    return;
  }
  for (const arch of ARCHS) {
    const sha = entry.sha256?.[arch];
    if (typeof sha !== "string" || !SHA256.test(sha)) throw bad(`sha256.${arch} missing or malformed`);
  }
}

/** Parses and validates the whole file: any missing or malformed value throws. */
export function parseTools(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Error(`test-tools.json: not valid JSON (${e.message})`);
  }
  for (const name of Object.keys(TOOLS)) checkEntry(name, data?.[name]);
  return data;
}

export function getValue(data, name, field, arch) {
  if (!Object.hasOwn(TOOLS, name)) throw new Error(`unknown tool ${name}`);
  if (field === "version") return data[name].version;
  if (field !== "sha256") throw new Error(`unknown field ${field}`);
  if (!TOOLS[name].perArch) return data[name].sha256;
  if (!ARCHS.includes(arch)) throw new Error(`${name}: sha256 needs an architecture (${ARCHS.join("|")})`);
  return data[name].sha256[arch];
}

/** New copy of the data with one planned update; refuses unknown tools, bad values and older or equal versions. */
export function applyUpdate(data, update) {
  const { tool, to, sha256 } = update ?? {};
  if (!Object.hasOwn(TOOLS, tool)) throw new Error(`unknown tool ${tool}`);
  const entry = { version: to, sha256 };
  checkEntry(tool, entry);
  if (compareVersions(to, data[tool].version) <= 0) throw new Error(`${tool}: ${to} is not newer than ${data[tool].version}`);
  return { ...data, [tool]: entry };
}

/** "Changes in X.Y[.Z] (Month D, YYYY)" headings of a Zotero changelog page; the day counts from its end (UTC). */
export function parseZoteroChangelog(html) {
  const re = /Changes in (\d+\.\d+(?:\.\d+)?) \(([A-Z][a-z]+ \d{1,2}, \d{4})\)/g;
  return [...html.matchAll(re)].map(([, version, date]) => ({ version, published: Date.parse(`${date} 23:59:59 GMT`) }));
}

/** Released versions of download.documentfoundation.org/libreoffice/stable/ with the listing's date. */
export function parseLibreOfficeListing(html) {
  const re = /href="(\d+\.\d+\.\d+)\/">[^<]*<\/a><\/td><td[^>]*>\s*(\d{2}-[A-Z][a-z]{2}-\d{4} \d{2}:\d{2})/g;
  return [...html.matchAll(re)].map(([, version, date]) => ({ version, published: Date.parse(`${date.replaceAll("-", " ")} GMT`) }));
}

/** sha256 of `file` in a "<hex>  <name>" checksum list, or null. */
export function checksumOf(text, file) {
  for (const line of text.split("\n")) {
    const m = /^([0-9a-f]{64})\s+\*?(\S+)\s*$/.exec(line);
    if (m && m[2] === file) return m[1];
  }
  return null;
}

/** True if gpg's --status-fd output holds a good signature whose primary key is exactly `fingerprint`. */
export function signedBy(status, fingerprint) {
  const lines = status.split("\n").map((l) => l.trim().split(" "));
  return lines.some((f) => f[0] === "[GNUPG:]" && f[1] === "VALIDSIG" && f.at(-1) === fingerprint);
}

const cell = (v) => String(v).replace(/[|\r\n]+/g, " ");
const day = (ms) => new Date(ms).toISOString().slice(0, 10);

/** Title (first line) and body of the update PR, for the updates that passed their trial. */
export function prReport(updates) {
  const rows = updates.map((u) => `| ${cell(TOOLS[u.tool].label)} | ${cell(u.from)} | ${cell(u.to)} | ${day(u.published)} | ${cell(u.verification)} |`);
  const lines = [
    `Strumenti di test: ${updates.map((u) => `${TOOLS[u.tool].label} ${u.to}`).join(", ")}`,
    "Aggiorna `.github/test-tools.json`, e solo quello. Ogni strumento è stato provato da solo, con le altre versioni invariate; l'insieme è provato dai workflow avviati su questo ramo.",
    "",
    "| Strumento | Da | A | Pubblicata | Verifica degli sha256 |",
    "|---|---|---|---|---|",
    ...rows,
  ];
  if (updates.some((u) => u.tool === "zotero")) {
    lines.push("", "Zotero non pubblica impronte: gli sha256 sono quelli degli archivi scaricati dal sito ufficiale in HTTPS e non hanno un confronto indipendente.");
  }
  lines.push("", "Nessun merge automatico.");
  return lines.join("\n") + "\n";
}

/** Title and body of the issue (or comment) for the tools that could not be checked or did not pass the trial. */
export function issueReport(failures, runUrl = "") {
  const lines = ["Strumenti di test: aggiornamenti non riusciti", "Questi strumenti restano alla versione attuale."];
  for (const f of failures) {
    const label = TOOLS[f.tool]?.label ?? f.tool;
    lines.push("", `### ${cell(label)}${f.to ? ` ${cell(f.from)} → ${cell(f.to)}` : ""}`, "", cell(f.reason));
    // indented block: a log cannot close it, and nothing inside it is rendered or notifies anyone
    if (f.log) lines.push("", ...f.log.split("\n").slice(-60).map((l) => `    ${l.slice(0, 300)}`));
  }
  if (runUrl) lines.push("", `Run: ${runUrl}`);
  return lines.join("\n") + "\n";
}

/**
 * Splits the planned updates by trial result. A tool passed only if <dir>/tool-result-<tool>/status reads "success";
 * a missing result is a failure.
 */
export function trialResults(plan, dir) {
  const passed = [];
  const failed = (plan.errors ?? []).map(({ tool, message }) => ({ tool, reason: `Ricerca della versione non riuscita: ${message}` }));
  for (const u of plan.updates) {
    const base = join(dir, `tool-result-${u.tool}`);
    const read = (name) => (existsSync(join(base, name)) ? readFileSync(join(base, name), "utf8").trim() : "");
    if (read("status") === "success") passed.push(u);
    else failed.push({ ...u, reason: "La prova non è passata.", log: read("log.txt") });
  }
  return { passed, failed };
}

// ── network ──────────────────────────────────────────────────

/** GET over HTTPS (after redirects too) with a timeout and two retries; 404 is returned, other failures throw. */
async function request(url, { method = "GET", timeout = 60_000, consume = (res) => res.text() } = {}) {
  const headers = { "User-Agent": "test-tools-update" };
  if (new URL(url).host === "api.github.com" && process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { method, headers, signal: AbortSignal.timeout(timeout) });
      if (new URL(res.url).protocol !== "https:") throw new Error(`redirected to ${res.url}`);
      if (res.status === 404) return { status: 404 };
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return { status: res.status, body: method === "HEAD" ? "" : await consume(res), url: res.url };
    } catch (e) {
      if (attempt === 3) throw new Error(`${method} ${url}: ${e.cause?.message ?? e.message}`);
      await new Promise((r) => setTimeout(r, attempt * 10_000));
    }
  }
}

async function text(url) {
  const res = await request(url);
  if (res.status === 404) throw new Error(`GET ${url}: HTTP 404`);
  return res.body;
}

const json = async (url) => JSON.parse(await text(url));

/** sha256 (and sha512, base64) of a download, hashed while streaming: nothing is written to disk. */
async function download(url) {
  const res = await request(url, {
    timeout: 600_000,
    consume: async (r) => {
      const a = createHash("sha256");
      const b = createHash("sha512");
      for await (const chunk of r.body) {
        a.update(chunk);
        b.update(chunk);
      }
      return { sha256: a.digest("hex"), sha512: b.digest("base64") };
    },
  });
  if (res.status === 404) throw new Error(`GET ${url}: HTTP 404`);
  return res.body;
}

async function perArch(urlOf) {
  const out = {};
  for (const arch of ARCHS) out[arch] = (await download(urlOf(arch))).sha256;
  return out;
}

function expectSha(name, actual, expected) {
  if (actual !== expected) throw new Error(`${name}: sha256 ${actual} does not match the official ${expected ?? "(not listed)"}`);
}

async function githubReleases(repo, current) {
  const out = [];
  for (let page = 1; page <= 10; page++) {
    const list = await json(`https://api.github.com/repos/${repo}/releases?per_page=100&page=${page}`);
    for (const r of list) {
      if (r.draft || r.prerelease) continue;
      const m = /^v(\d+\.\d+\.\d+)$/.exec(r.tag_name);
      if (m) out.push({ version: m[1], published: Date.parse(r.published_at) });
    }
    if (list.length < 100 || out.some((c) => compareVersions(c.version, current) <= 0)) break;
  }
  return out;
}

function some(candidates, source) {
  if (!candidates.length) throw new Error(`no release found in ${source} (format changed?)`);
  return candidates;
}

/** gpg verification of `sums` against the detached signature, in a throwaway keyring. */
function verifySignature(sums, signature, key, fingerprint) {
  const home = mkdtempSync(join(tmpdir(), "gpg-"));
  try {
    writeFileSync(join(home, "key.asc"), key);
    writeFileSync(join(home, "sums"), sums);
    writeFileSync(join(home, "sums.asc"), signature);
    const gpg = (...args) => execFileSync("gpg", ["--homedir", home, "--batch", "--quiet", "--no-autostart", ...args], { cwd: home, encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });
    gpg("--import", "key.asc");
    if (!signedBy(gpg("--status-fd", "1", "--verify", "sums.asc", "sums"), fingerprint)) {
      throw new Error(`SHA256SUMS.txt is not signed by the pinned key ${fingerprint}`);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** One finder per tool: null when there is nothing newer, otherwise { to, published, sha256, verification }. */
const FINDERS = {
  async zotero(current, opts) {
    const site = "https://www.zotero.org/support";
    const page = await text(`${site}/changelog`);
    let candidates = parseZoteroChangelog(page);
    // older majors have their own page, linked from the current one
    for (const major of new Set([...page.matchAll(/href="\/support\/(\d+)\.0_changelog"/g)].map((m) => m[1]))) {
      if (+major >= +current.split(".")[0]) candidates = candidates.concat(parseZoteroChangelog(await text(`${site}/${major}.0_changelog`)));
    }
    const pick = pickVersion(some(candidates, "the Zotero changelog"), current, opts);
    if (!pick) return null;
    const sha256 = await perArch((a) => `https://download.zotero.org/client/release/${pick.version}/Zotero-${pick.version}_linux-${a}.tar.xz`);
    return { to: pick.version, published: pick.published, sha256, verification: "nessuna impronta ufficiale" };
  },

  async wordcraft(current, opts) {
    const pick = pickVersion(some(await githubReleases("storytold/wordcraft", current), "the WordCraft releases"), current, opts);
    if (!pick) return null;
    const base = `https://github.com/storytold/wordcraft/releases/download/v${pick.version}`;
    const sums = await text(`${base}/SHA256SUMS.txt`);
    verifySignature(sums, await text(`${base}/SHA256SUMS.txt.asc`), await text(`${base}/release-signing-key.asc`), WORDCRAFT_KEY_FINGERPRINT);
    const file = (a) => `wordcraft-${pick.version}-linux-${a === "arm64" ? "aarch64" : a}.tar.gz`;
    const sha256 = await perArch((a) => `${base}/${file(a)}`);
    for (const a of ARCHS) expectSha(file(a), sha256[a], checksumOf(sums, file(a)));
    return { to: pick.version, published: pick.published, sha256, verification: "SHA256SUMS.txt con firma GPG della chiave fissata" };
  },

  async libreoffice(current, opts) {
    const stable = "https://download.documentfoundation.org/libreoffice/stable";
    const short = current.split(".").slice(0, 3).join(".");
    const released = some(parseLibreOfficeListing(await text(`${stable}/`)), "the LibreOffice stable listing");
    // same three-part version included: its final build may be newer than the pinned one
    const pick = pickVersion(released.filter((c) => compareVersions(c.version, short) >= 0), "0", { ...opts, pattern: SEMVER }); // the listing has no build number
    if (!pick) return null;
    const dir = (a) => (a === "arm64" ? "aarch64" : a);
    const fileArch = (a) => (a === "arm64" ? "aarch64" : "x86-64");
    const name = (v, a) => `LibreOffice_${v}_Linux_${fileArch(a)}_deb.tar.gz`;
    const archive = (v, a) => `https://downloadarchive.documentfoundation.org/libreoffice/old/${v}/deb/${dir(a)}/${name(v, a)}`;
    // the permanent archive has one directory per build: the released one is the highest
    let to = null;
    for (let build = 9; build >= 1 && !to; build--) {
      if ((await request(archive(`${pick.version}.${build}`, "x86_64"), { method: "HEAD" })).status !== 404) to = `${pick.version}.${build}`;
    }
    if (!to) throw new Error(`LibreOffice ${pick.version}: no build in the download archive`);
    if (compareVersions(to, current) <= 0) return null;
    const sha256 = await perArch((a) => archive(to, a));
    for (const a of ARCHS) {
      const url = `${stable}/${pick.version}/deb/${dir(a)}/${name(pick.version, a)}.sha256`;
      expectSha(name(to, a), sha256[a], checksumOf(await text(url), name(pick.version, a)));
    }
    return { to, published: pick.published, sha256, verification: "file .sha256 di The Document Foundation" };
  },

  async npm(current, opts) {
    const doc = await json("https://registry.npmjs.org/npm");
    const latest = doc["dist-tags"]?.latest;
    // nothing above the `latest` tag: a new major is published under next-N first
    const candidates = Object.keys(doc.versions ?? {})
      .filter((v) => SEMVER.test(v) && !doc.versions[v].deprecated && compareVersions(v, latest) <= 0)
      .map((version) => ({ version, published: Date.parse(doc.time?.[version]) }));
    const pick = pickVersion(some(candidates, "the npm registry"), current, opts);
    if (!pick) return null;
    const got = await download(`https://registry.npmjs.org/npm/-/npm-${pick.version}.tgz`);
    if (doc.versions[pick.version].dist?.integrity !== `sha512-${got.sha512}`) throw new Error(`npm ${pick.version}: the tarball does not match the registry integrity`);
    return { to: pick.version, published: pick.published, sha256: got.sha256, verification: "integrity sha512 del registro npm" };
  },

  async "mcp-publisher"(current, opts) {
    const repo = "modelcontextprotocol/registry";
    const pick = pickVersion(some(await githubReleases(repo, current), "the MCP registry releases"), current, opts);
    if (!pick) return null;
    const base = `https://github.com/${repo}/releases/download/v${pick.version}`;
    const sums = await text(`${base}/registry_${pick.version}_checksums.txt`);
    const file = (a) => `mcp-publisher_linux_${a === "x86_64" ? "amd64" : a}.tar.gz`;
    const sha256 = await perArch((a) => `${base}/${file(a)}`);
    for (const a of ARCHS) expectSha(file(a), sha256[a], checksumOf(sums, file(a)));
    return { to: pick.version, published: pick.published, sha256, verification: "file checksums della release" };
  },
};

/** Looks for updates of the given tools; a tool that cannot be checked becomes an error and does not stop the others. */
export async function find(data, names = Object.keys(TOOLS), { finders = FINDERS, now = Date.now() } = {}) {
  const plan = { updates: [], errors: [] };
  for (const tool of names) {
    if (!Object.hasOwn(TOOLS, tool)) throw new Error(`unknown tool ${tool}`);
    const from = data[tool].version;
    try {
      const found = await finders[tool](from, { pattern: TOOLS[tool].version, now });
      if (found) plan.updates.push({ tool, from, ...found });
      console.error(found ? `${tool}: ${from} → ${found.to} (${day(found.published)})` : `${tool}: ${from}, nothing newer`);
    } catch (e) {
      plan.errors.push({ tool, message: e.message });
      console.error(`${tool}: ${e.message}`);
    }
  }
  return plan;
}

// ── command line ─────────────────────────────────────────────

function option(args, name) {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args.splice(i, 2)[1];
}

async function main([command, ...args]) {
  const read = () => parseTools(readFileSync(TOOLS_FILE, "utf8"));
  if (command === "get") {
    console.log(getValue(read(), ...args));
  } else if (command === "find") {
    const out = option(args, "--out");
    const plan = await find(read(), args.length ? args : undefined);
    const body = JSON.stringify(plan, null, 2) + "\n";
    if (out) writeFileSync(out, body);
    else process.stdout.write(body);
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, `tools=${JSON.stringify(plan.updates.map((u) => u.tool))}\nerrors=${plan.errors.length > 0}\n`);
    }
  } else if (command === "apply") {
    const file = option(args, "--plan");
    if (!args.length) throw new Error("apply: no tool given");
    let data = read();
    const plan = file ? JSON.parse(readFileSync(file, "utf8")) : await find(data, args);
    for (const tool of args) {
      const update = plan.updates.find((u) => u.tool === tool);
      if (!update) throw new Error(`${tool}: no update in the plan`);
      data = applyUpdate(data, update);
    }
    writeFileSync(TOOLS_FILE, JSON.stringify(data, null, 2) + "\n");
  } else if (command === "report") {
    const runUrl = option(args, "--run-url");
    const [kind, file, dir] = args;
    const { passed, failed } = trialResults(JSON.parse(readFileSync(file, "utf8")), dir);
    if (kind === "pr" && passed.length) process.stdout.write(prReport(passed));
    else if (kind === "issue" && failed.length) process.stdout.write(issueReport(failed, runUrl));
    else if (kind === "passed") console.log(passed.map((u) => u.tool).join(" "));
    else if (kind !== "pr" && kind !== "issue") throw new Error("report: pr|issue|passed <plan.json> <results-dir>");
  } else {
    throw new Error("usage: test-tools-update.mjs get|find|apply|report …");
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`::error::test-tools-update: ${e.message}`);
    process.exit(1);
  });
}
