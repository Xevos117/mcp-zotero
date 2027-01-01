# CLAUDE.md — instructions for agents working on mcp-zotero

MCP server for the Zotero Web API (TypeScript, ESM, Node >= 22), published on npm as
`@xevos117/mcp-zotero`. Source in `src/`, compiled to `build/` with `tsc` (TypeScript 7).
The product skill lives in `skills/zotero-skill-mcp-integrations/` (standalone `inject.js`,
shipped as a release zip, not in the npm package). `inject.js` is **generated** from
`scripts/skill/inject-cli.ts` by `npm run build:skill` (esbuild bundle of the shared citation core in
`src/citation-injector`); never edit it by hand — change the source and regenerate. The `inject-bundle`
test fails if the committed file is out of sync.

## Hard rules

- **Timeouts everywhere.** Every command that can hang runs under `timeout N` (git network ops,
  npm, vitest, node scripts, gh). Every CI job and step has `timeout-minutes`. Every test has a
  timeout; every network call in code uses `AbortSignal.timeout`. A bound that is hit is a failure
  to investigate, not something to retry blindly.
- **Never merge, publish or release.** No `gh pr merge`, `npm publish`, `gh release create`, tag
  pushes or version bumps unless the owner asks for that specific action. Do not change repository
  settings (rulesets, environments, secrets, workflow permissions).
- **Never print secrets.** Zotero / Anthropic / npm keys are read only from the environment or from
  files passed inline (`VAR="$(cat file)" cmd`); never echo them, log them, commit them or paste
  them in PRs, issues or reports. Scrub keys, user ids and emails from anything you publish.
- **Real Zotero libraries are someone's data.** Live runs only create items/collections prefixed
  `mzt-` and tagged `mzt-run:<runId>`, and delete only what that run created.
- **Never commit run outputs.** `agent-out/`, `agent-audit/`, `.vitest/` and `live-artifacts/` hold
  library content (titles, keys, collection names, user ids). They are gitignored, `test.yml` fails if
  any is tracked (`scripts/check-tracked-artifacts.mjs`), and on a branch whose `.gitignore` predates
  them (e.g. a lower layer of a stack) stage files by name, never with `git add -A` after a live run.

## Conventions

- Commit messages, PR titles/descriptions and `test/TEST_CASES.md` are written in **Italian**.
  Code comments and identifiers are in English. Keep diffs focused; match the surrounding style.
- Never edit `build/` by hand; it is gitignored and produced by `npm run build`.
- Tool errors go through `formatErrorResponse` (`isError: true`); empty results through
  `formatEmptyResult` (no `isError`). Deletions are gated by `UNSAFE_OPERATIONS` (`none|items|all`).
- Distribution metadata lives in `package.json`, `server.json` (MCP Registry) and `manifest.json` (Claude Desktop
  extension, built by `npm run bundle` with `scripts/build-mcpb.mjs`); `test/utils/release-metadata.test.ts` keeps
  versions, environment variables and the tool list in sync, so a new env var or tool means updating both files.
- `.claude/` is ignored except `.claude/skills/` (versioned project skills). `.npmignore` keeps
  `.claude/` and `CLAUDE.md` out of the npm package; `package.json` `files` is `["build"]`.

## Tests

| Command | What runs | Network |
|---|---|---|
| `npm test` | unit + per-tool suites: `src/**/*.test.ts`, `test/**/*.test.ts` (excluding `test/e2e`) | none (fetch faked) |
| `npm run test:e2e` | builds, then `test/e2e/**` against `build/server.js` over stdio | none (fetch redirected to a local fake) |
| `npm run smoke` | `scripts/smoke-stdio.mjs`: built server, user + group library, stubbed fetch; `-- --bundle dist/mcp-zotero.mcpb`: the unpacked Claude Desktop bundle, started from its manifest | none |
| `npm run test:live` | builds, then `test/live/**/*.live.test.ts` against the real Zotero Web API | real (needs `ZOTERO_TEST_API_KEY`, skipped otherwise) |

Run `npm run build`, `npm test`, `npm run test:e2e` and `npm run smoke` (each under a timeout)
before declaring a change done. Test cases are documented per tool in `test/TEST_CASES.md`; add
rows there when you add cases. Every test that produces a .docx (inject_citations, `inject.js`)
should pass it through `expectValidDocx` from `test/helpers/docx-validate.ts` (structure, CSL schemas,
URIs, citeproc rendering with the vendored styles in `test/fixtures/csl/`). `scripts/smoke-stdio.mjs`
has its own lightweight structural docx check (plain .mjs, no citeproc): keep it in sync with the
validator when the field format changes. A manual Word + Zotero
plugin checklist for releases is in `test/WORD_CHECKLIST.md`.

The live suite only ever uses `ZOTERO_TEST_*` variables (see the LIVE section of `test/TEST_CASES.md`).
Against a personal library run it with `ZOTERO_LIVE_SAFE_MODE=1`. Assertions must be relative to what
the run creates (never absolute library counts), and every created key must carry the run markers so
the global teardown can remove it. After an interrupted run: `npm run test:live:cleanup -- [runId]`.

The agent smoke test (`.github/workflows/claude-agent-smoke.yml`, the same workflow as the live suite; skill
`.claude/skills/test-mcp-zotero`)
gets its environment from whoever starts the session, never from the agent: MCP server from
`test/live/agent/mcp.template.json`, built-in tools, permission mode `dontAsk` (in CI from
`.github/agents/agent-smoke.json`) and the hooks of
`.claude/agent-smoke/settings.json` (Bash allowlist, delete policy, audit log used as evidence by
`test/live/verify-claims.mjs`, audit of the rendered pages the agent reads and a Stop hook, `visual-gate.mjs`, that
sends it back to the pages it skipped, at most twice; the audit hook numbers every call and the exploratory claims reference calls by
that `call_no`; on pull requests the agent runs the base branch's hooks, so the first numbered run after the change
that introduced numbering is a manual run on `main` after the merge). Local runs use the same pieces:
`test/live/agent/README.md`.

The test account must never be identifiable in public logs, artifacts, summaries or comments (user id, username,
group id and name, `users|groups/<id>` URIs). Every job that talks to it starts with
`test/live/mask-group-name.mjs` (reads the group name in-process, `::add-mask::`, exports
`ZOTERO_TEST_GROUP_NAME`), and `scrub-report.mjs`, `agent/redact.mjs` and `agent/summary.mjs` fail closed when
an identifier survives (or the group name is missing); an artifact is uploaded only after a successful scrub.

## CI workflows and agents

| Workflow | Trigger | What it does |
|---|---|---|
| `test.yml` | every PR (any base, so stacked PRs too), push to `main` | build, unit, smoke, e2e, packaging, `.mcpb` bundle (`mcpb validate`, `npm run bundle`, smoke of the unpacked bundle) on Node 22/24/26; `word-proxy` (not required; only when the server sources, the skill, the corpus or the job change, by `scripts/word-proxy-scope.mjs`): Zotero desktop + `wordcraft-cli` (versions and sha256 in `.github/test-tools.json`, cached archives checked on every run, composite action `.github/actions/word-tools`) refresh the injected corpus documents under Xvfb, checked against `test/word-proxy/expect.json`; no secrets, placeholder libraries only, failure artifact after `check-artifacts.mjs`, kept 1 day. `lo-proxy` (not required, by the `lo=` output of the same scope script): the same corpus injected as `.odt` and refreshed by the official LibreOffice (TDF, sha256 per arch in `.github/test-tools.json`, `.github/actions/libreoffice-tools`) through the Zotero LibreOffice `.oxt` (from `word-tools`) over UNO, checked against the same `expect.json`, plus a docx→LibreOffice→docx round trip (#37) |
| `claude-agent-smoke.yml` ("Live tests + agent smoke"; the file keeps this name because the agent's federation rule names it) | same-repo PRs (live + agent, by changed files); push to `main` and weekly Friday `23 3 * * 5` (live only); manual (`scope`: `live+agent`, default, or `live`) | `changes` (`scripts/live-scope.mjs`) → `live-tests-run`: `npm run test:live` in environment `zotero-live`, always cleans up (`npm run test:live:cleanup`), uploads a scrubbed report → `word-render` (same conditions as the agent, no secrets: the word-proxy run of `test/word-proxy/ci.sh`, then every refreshed page rendered to PNG by `test/word-proxy/render.mjs`, plus a few LibreOffice pages — `lo-apa`, `lo-ieee`, `lo-group` — refreshed via `test/lo-proxy/run.sh` and rendered by `test/lo-proxy/render.mjs` into the same artifact and `index.json` with `app: "libreoffice"`, so one agent pass reviews both; temporary artifact after `check-artifacts.mjs`, deleted at the end by `word-render-cleanup`, the only job with `actions: write`) → only if the live suite passed, and only for the owner or `github-actions[bot]` (the agent costs API credits: other people's changes only by hand, after review): `agent-smoke-prepare` (no id-token: install without scripts, build, account checks, lock) → `agent-smoke-run` (only job with id-token; needs `word-render`: the agent reviews the pages with Read only and writes `agent-out/visual-review.md`) → `agent-smoke-verify` (`test/live/verify-claims.mjs`, with `--render`: every visual problem must reference a rendered page and a corpus item; then the Job Summary from the scrubbed output with `test/live/agent/summary.mjs`) → `agent-smoke-comment` (same-repo PRs, only `pull-requests: write`, no checkout: one sticky PR comment with the same summary). Required checks `live-tests` and `agent-smoke` decide from the jobs (`agent-smoke` passes as not applicable on push, schedule and live-only runs, and fails when the live suite failed); `agent-smoke-cleanup` (always, also after a cancellation) cleans up the agent's run and releases the lock; `live-tests-weekly-issue` (only `issues: write`) opens/updates one issue for scheduled failures |
| `deps-update.yml` | 1st of the month, manual | agent (no GitHub token, no install scripts, Context7 MCP for library docs, leaves a patch and optionally an issue text) → open-pr (no npm, no id-token: pushes `deps/<date>` and opens the PR labelled `dipendenze` with `GITHUB_TOKEN`, then starts `test.yml` and `claude-agent-smoke.yml` (live + agent) on the branch with `workflow_dispatch`) → merge-gate (no npm, main's copy of `scripts/deps-merge-gate.mjs`, waits for those checks on the exact SHA, `--match-head-commit`); issue (majors and postponed updates: opens or comments the open issue labelled `dipendenze`). Published agent text goes through `scripts/check-public-text.mjs` |
| `test-tools-update.yml` | 1st of the month (after deps), manual | no agent, `scripts/test-tools-update.mjs`: find (newest stable Zotero, WordCraft, LibreOffice, npm, mcp-publisher at least 7 days old; sha256 of both architectures against the official checksums, Zotero publishes none) → try (one tool at a time, no secrets: word-proxy/lo-proxy, or install + validate) → open-pr (one PR `tools/<date>` touching only `.github/test-tools.json`, starts `test.yml` and `claude-agent-smoke.yml`; no auto-merge) and issue (label `strumenti-di-test`, never `dipendenze`). Nothing while a `tools/*` PR is open |
| `release.yml` | GitHub release published, manual | tests, npm publish, then `server.json` to the MCP Registry (`mcp-registry`: only job with id-token besides npm-publish, GitHub OIDC login; npm and `mcp-publisher` at the version and sha256 of `.github/test-tools.json`, composite action `.github/actions/release-tool`), skill zips, `.mcpb` (`mcpb-build` read-only, `mcpb-upload` the only write job: no checkout, no npm); `npm-publish`, `mcp-registry` and `mcpb-build` check out the release tag and fail unless it equals the `package.json` version (owner only) |

The agents authenticate to the Claude API with Anthropic Workload Identity Federation (environment
variables `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`, `ANTHROPIC_SERVICE_ACCOUNT_ID`,
`ANTHROPIC_WORKSPACE_ID` in `zotero-live` / `claude-deps`, job permission `id-token: write`); there is no
Anthropic API key secret. Zotero secrets stay in `zotero-live`.

The deps and test-tools workflows use only `GITHUB_TOKEN` on GitHub. The `pull_request` runs of a PR opened with
it wait for a maintainer's approval (`action_required`), so open-pr also starts the required workflows with
`workflow_dispatch` on the branch. Those runs test the same commit but the ruleset does not count them (seen on
PR #97): to merge, a maintainer reads the diff and approves the waiting runs, which then skip the live suite
because that commit already passed it. Until then the auto-merge set by the deps gate stays pending; once the
approved runs are green it merges. A merge made by the gate produces a push to `main` that triggers no workflows:
every required check already ran on the PR, and the weekly live run of `claude-agent-smoke.yml` (Friday) covers `main`.

Required checks to set in the ruleset after the stack merges (names as GitHub shows them):
`test (node 22)`, `test (node 24)`, `test (node 26)`, `live-tests`, `agent-smoke`.

Live runs are serialized on the Zotero side by `test/live/lock.mjs` (lock collection
`mzt-lock <runId>`, wait up to 25 min locally and 70 min in CI, then "test account busy"; an agent smoke
run holds the account for up to about 80 min); workflow concurrency is per PR/ref,
so stacked PRs never cancel each other's required checks.

Every workflow installs with `npm ci --ignore-scripts`; Zotero secrets are set only on the steps that
need them, never at job level.

Path filters are a `changes` job, not `on.paths` (a workflow filtered by `on.paths` would leave a
required check pending). The required-name jobs (`live-tests`, `agent-smoke`) are never skipped, since
a skipped required check counts as passed: they run with `!cancelled()`, fail when `changes` or the
real jobs failed or timed out, and pass without testing only when nothing relevant changed, when an earlier run
on the same PR head commit already passed every job in scope (`scripts/duplicate-run.mjs`: a force-push of the
base of a stacked PR re-sends `synchronize`; the Job Summary links that run), or for
fork PRs and Dependabot, which get no secrets (the agent smoke test also skips runs started by anyone
other than the owner or `github-actions[bot]`, and its notice names the condition). Fork PRs need the owner's
approval before any workflow runs (repository setting: approval for all external contributors). `test.yml` cancels a superseded run (cancelled,
not red); `claude-agent-smoke.yml` never cancels a running run (a cancel mid-suite left
data on the test account): a newer push queues.
Verified with a scratch workflow: a job that hits `timeout-minutes` concludes `cancelled`, and a dependent
job with `if: !cancelled()` still runs and sees `needs.<job>.result == 'cancelled'`, so a timeout turns
the verdict red instead of skipping it. Actions in the new workflows are pinned by
SHA; Dependabot updates them. On pull requests the agent job restores `.claude/` and
`CLAUDE.md` from the base branch, so a PR cannot change the instructions its own agent run follows.

The CI agents run with the Claude Agent SDK (`scripts/run-agent.mjs`, one JSON config per agent in
`.github/agents/`).

## Maintainer-side skills

Three project skills are run by a watcher outside GitHub Actions (headless Claude Code), never by CI:
`deps-major-upgrade` (majors from a `dipendenze` issue written by the deps workflow: upgrade and adapt the
code in a worktree; the watcher commits, pushes and opens the PR), `ci-failure-review` (failed checks on a
`dipendenze` PR: a public comment with the probable cause) and `triage-external` (issues and PRs by other
users: a private summary, untrusted input, no tools beyond reading the prepared text).

## Scheduled workflows

GitHub disables `schedule:` triggers after 60 days without repository activity on public repos.
If a scheduled workflow stopped running, re-enable it (owner action):

```sh
timeout 30 gh workflow list --all
timeout 30 gh workflow enable <workflow-file.yml>
```
