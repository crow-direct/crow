# T-636: Strip comments from the code, except the smart contracts

- **Lane:** infra
- **Phase:** 2
- **Depends on:** none
- **Paths this task may touch:** source, test, script and config files outside `contracts/`, `formal/`, `spec/schemas/`, `docs/`, `fixtures/` and `config/`; `.github/` and `infra/party/cloud-init.yaml` (Rafa's yes, 2026-11-30); the site bundles and `site/index.html` that `node site/build.mjs` regenerates, and `examples/seller-worker-pin.ts`; `tests/cut-feature-alignment.known.json`; `scripts/strip-comments.mjs`, `scripts/strip-hash-comments.mjs`, `tests/strip-comments.test.ts`; this file
- **Human gate:** no for this pull request. The deploy that carries the changed Workers and bundles is Rafa's.
- **Status:** in review
- **Agent/session:** N263 comment strip, 2026-11-30; branch `claude/t-n263-comment-strip-5eb1dc`
- **Roadmap row:** N263

## What exists

Nothing strips comments today. Every session reads the explanatory comments in the TypeScript and JavaScript, which costs tokens on each read. Rafa decided on 2026-11-26 to strip them before the next wave of work ("We should do this before we begin next wave of work so we are more token efficient") and said on 2026-11-30 to do it now ("Do the code comment strip (do not change smart-contracts though)").

## Intent

Remove the comments that only explain from the code, and change nothing else.

- **Inputs:** the tracked TypeScript, JavaScript, shell, Python and config files outside the excluded paths.
- **Outputs:** the same files without explanatory comments; the rebuilt site bundles and their pin; the two strip tools and their tests.
- **Non-goals:**
  - no behaviour change, refactor or rename;
  - no change under `contracts/`;
  - no deploy.

## Context

Roadmap row N263. `docs/team.md` (Change recipes). The pin pattern of PR 853 (`examples/seller-worker-pin.ts`).

## Acceptance criteria

- [x] Comments are found by a parser, never a regular expression over the code: the TypeScript compiler's tokens for TypeScript, JavaScript and JSONC; Python's `tokenize`; the `yaml` package for YAML.
- [x] Each changed TypeScript or JavaScript file prints the same syntax tree without comments before and after, has the same token sequence, and keeps every line break between tokens; the tool refuses a file otherwise.
- [x] Each changed Python file has the same `ast.dump`; each changed YAML file parses to the same value; each changed JSONC file parses to the same value.
- [x] Every comment a tool reads is kept, and each kind kept is listed below.
- [x] `site/try.mjs` and `site/buy.mjs` change only after Rafa's yes (2026-11-30), and then only in comments.
- [x] `pnpm typecheck`, `pnpm test`, `pnpm lint`, `pnpm validate:spec`, `pnpm snap` and `node site/check.mjs` pass.

## Out of scope

- `contracts/`, its tests, scripts and libraries: the deployed contracts' comments serve the human audit, and Rafa said not to change the smart contracts.
- `formal/`: the TLA+ model's comments carry the model's reasoning.
- `spec/schemas/`: the API contract changes only through an ADR.
- `docs/`, Markdown, `fixtures/` (data), and vendored code and submodules.

## Evidence

All measured on 2026-11-30 against `origin/main` `29814a5` (after PRs 853 and 856 merged), unless labelled otherwise.

**What was removed (measured).** Against main, 777 source, test, script and config files change. Their diff removes 2,021,778 bytes (18 % of those files' 11,084,052 bytes) and 22,665 lines. That covers 756 TypeScript and JavaScript files, 6 JSONC configs, 6 shell scripts, 6 YAML files (4 workflows, `dependabot.yml` and `pnpm-workspace.yaml`), `infra/party/cloud-init.yaml`, `.github/CODEOWNERS` and one Python generator. The table leaves out the generated bundles, the strip tools and this file.

| Package | Files changed | Bytes before | Bytes after | Bytes removed | Lines removed |
| --- | --- | --- | --- | --- | --- |
| examples | 154 | 3181174 | 2597767 | 583407 | 6371 |
| packages/settlement | 53 | 1092267 | 859930 | 232337 | 2629 |
| apps/demo-cloud | 46 | 717030 | 554578 | 162452 | 1739 |
| packages/judgment | 82 | 885220 | 730354 | 154866 | 1801 |
| apps/adjudicator | 34 | 579671 | 476326 | 103345 | 1143 |
| apps/operator | 53 | 598864 | 495789 | 103075 | 1168 |
| scripts | 28 | 358354 | 272000 | 86354 | 1060 |
| packages/core | 49 | 480139 | 401848 | 78291 | 946 |
| tests | 60 | 691388 | 618076 | 73312 | 746 |
| site | 19 | 378472 | 305617 | 72855 | 886 |
| apps/test-agents | 27 | 394411 | 322894 | 71517 | 763 |
| tools/duet | 21 | 414333 | 351036 | 63297 | 686 |
| apps/demo | 33 | 275256 | 228688 | 46568 | 568 |
| packages/testkit | 28 | 323860 | 277742 | 46118 | 555 |
| tools/one-click | 13 | 162155 | 121775 | 40380 | 436 |
| apps/hosted-sellers | 15 | 138703 | 113138 | 25565 | 272 |
| infra | 15 | 85551 | 67746 | 17805 | 209 |
| tools/sim | 12 | 99157 | 88937 | 10220 | 111 |
| apps/early-access | 4 | 24310 | 14903 | 9407 | 112 |
| apps/own-seller | 8 | 49408 | 40428 | 8980 | 97 |
| apps/site | 5 | 17924 | 9781 | 8143 | 96 |
| packages/sdk | 6 | 50933 | 43707 | 7226 | 86 |
| .github | 6 | 25435 | 18853 | 6582 | 67 |
| root files | 3 | 15352 | 10455 | 4897 | 45 |
| spec | 2 | 39723 | 36402 | 3321 | 55 |
| tools/envelope-proof | 1 | 4962 | 3504 | 1458 | 18 |
| **Total** | 777 | 11084052 | 9062274 | 2021778 | 22665 |

The table counts each package's source, test and script files; lines removed are deletions minus insertions, since a trailing comment shortens its line rather than removing it.

- **Comments (measured):** 17,882 removed and 481 kept in TypeScript, JavaScript and JSONC; 181 comment lines removed in the shell, YAML, Python and CODEOWNERS files.
- **Kept, by kind (measured):** 273 eslint directives, 152 phase-one marks, 54 TypeScript directives, 1 bundler annotation, 7 shebangs, 5 `# shellcheck` directives, 36 lines of the two dev-host usage headers, 28 pinned-action version comments, 22 comment lines inside workflow run scripts, `#cloud-config`, and 1 record-copies anchor.
- **Phase-one marks are tool input.** `tests/cut-feature-alignment.test.ts` exempts a use of a cut feature when a line within 3 lines above it says "not in phase one" or "SimChain only". The first pass stripped these marks and the test flagged files it had not flagged before, so the tool keeps them. With the marks kept, the known list only loses three files whose only uses were in comments: `packages/settlement/evm/encode.ts`, `sync.ts` and `world.ts`.
- **Generated bundles (measured):** the 10 rebuilt site bundles shrink by 433,750 bytes, from 12,518,859 to 12,085,109. Rolldown already drops most line comments, so they shrink less than the sources.
- **Token saving (guessed):** about 500,000 tokens per full read of the changed files, taking 4 bytes per token for English comment text. A session that reads one 100 KB file saves about 18 % of it.

**Proof that only comments changed (measured).**
- `scripts/strip-comments.mjs` refuses a file unless, before and after: the TypeScript printer's output without comments is equal; the token sequence (kind and text) is equal; the line break before each token is the same, so automatic semicolon insertion cannot change; and the comments left are exactly the kept ones.
- **The SEPOLIA anchor is tool input.** `scripts/record-copies.mjs`, which rewrites `examples/deployments.ts` after a redeploy, finds the constant by its doc comment (`/**` then ` * Ethereum Sepolia`). The second wave stripped it and `tests/record-copies.test.ts` failed. The comment is restored word for word, and the tool keeps it.
- An independent pass from the git blobs (`reports/scratch/prove.mjs`, not committed) checked every changed TypeScript, JavaScript and JSONC file of each source commit: all have the same tree, tokens and line breaks. After the merge of main, the 9 code files PRs 853 and 856 changed were taken whole from main and stripped again; each keeps main's tree, tokens and line breaks (9 of 9).
- The same pass over each bundle rebuild: every bundle has the same tree, `site/try.mjs` and `site/buy.mjs` included, except the two below. `examples/seller-worker-pin.ts` and `site/setup.mjs` differ only in the seller Worker's sha256, the pin itself. `site/index.html` changes only in the sha256 of `try.mjs` in its one command.
- JSONC: each of the 6 files parses to the same value (`ts.parseConfigFileTextToJson`).
- Python: `ast.dump` is equal before and after. YAML: the parsed value is equal, and each pinned action keeps its `# vX.Y.Z` comment. Shell: the diff removes only lines whose first character other than a space is `#`, none inside a heredoc, and `bash -n` passes on each script. The three `osv-scanner.toml` files are left to PR 858 (T-639), which rewrites their entries; this pull request keeps main's copies.

**Bundles whose sha256 changed (measured).** The partner pages that pin these need republishing after the deploy.

Before is `origin/main` `29814a5`; after is this branch.

| File | sha256 before | sha256 after |
| --- | --- | --- |
| `examples/seller-worker-pin.ts` | `9048fa4cdc39f202f4b1f17a6b6b0e84dc312026a5eb807889fe66e14a406193` | `ff0a5c16b27b95568d34bca19877f12602471941e3d6d85cf3575036cf864e2a` |
| `site/buy.mjs` | `fe575234599b4af21f4da0bbd649cb56cf830a663c6438f48303334ed87a1a17` | `61c56161350635ab3821ffc99ab9d112e3e5d5b1535d0bee8d17c8f1b0aa47d1` |
| `site/preflight.mjs` | `044690302f8ab755a334f8686552d5cb16ecf5d1cd0b6a24041b52adc430c23b` | `393c9a914c102359b0a6a66d6d3592d0749ad0289e819d7bdd05c5d126878d52` |
| `site/seller-worker.mjs` | `917856d6bf32140e7bd4edbc8d2c7539d7ee5ae4f0ca1796184e73eb01dccce0` | `b821a04b49057ed972caf2a315d08a291d022fb4abc530874560dcf8384075fb` |
| `site/serve.mjs` | `cea88fa3fc4c19ed4cb4a1ddcc0256b1dca1df0334e9a2cdabda91d37df163e5` | `a454c8f66cf67dbf24f30d6ed92bb04783b713ad6b31cb60a3f881d1ecfcdba0` |
| `site/setup.mjs` | `803cd40057de47b7d4abbfcf2ea4808e79fb0e7c7caf198206b1391dc63de5d6` | `646ea83aa7c19edbd7c5d1cc8ab122a49994329f20a7051a8d04e9317677326c` |
| `site/take.mjs` | `bed4ae7186f88386d750d615723371b465abdc45bd8a67e795aefe703e31def2` | `ad5200f034ab8bdecfc1da93d93f0f98829c814853ab67610d51185b8ddcf816` |
| `site/try-judged.mjs` | `7057801fec53e739f4775d6b9123fbd1e1b7667ff215d63eaf010708a4625100` | `8bb3f82ca79d3fe9159d6d0a20daf6770df9c1ec12d25151dc15464555910862` |
| `site/try-reclaim.mjs` | `4d611e10931670bb44e74d6806b8a39f4c25019587ae830d6f463626b0f755fd` | `4ece3af4adfc1fbd6de5b4641d87cd72a408f4cb8d364200980edd54601101fc` |
| `site/try-sell.mjs` | `08b607434e8f2ecf717f3c6dd3e92e44d477803da0d409fa299c88d809903228` | `09388cbe487d20422388d6debbcd8e09a92355c35b66d94314fc74245ed5426d` |
| `site/try.mjs` | `71634a9021fff0e31bc88b338d942c3e95a46fe698e223b68ba73a09c4fbdfa3` | `b2837a99b3b9b87ec673df495f37b22348c5b58b34f6584f6e49b4f6ff488d80` |

`site/try.mjs` now names source commit `89d866531a1196024d54f94c87ead4f8dcb3c384`. A merge commit keeps it valid; a rebase of this branch needs `node site/build.mjs` again, and `site/check.mjs` says so.

**Checks (measured):**
- `pnpm typecheck`: passes.
- `pnpm lint`: passes.
- `pnpm validate:spec`: 40 of 40 examples valid; `spec/openapi.json` fresh.
- `pnpm snap`: 73 passed, 0 failed.
- `node site/check.mjs`: no failure.
- `pnpm test`, after the merge of main: 6,981 passed, 1 failed, 334 skipped, 5 expected fail, across 361 files. The one failure is `apps/own-seller/src/frozen.test.ts`, the local-only T-478 freeze that every branch changing `packages/` fails; CI's shallow checkout skips it, and PR 855 (T-637) removes it. Measured after the last rebuild.
- Anvil suites (recipe 5): not run locally, since this worktree has no `contracts/out` or submodule. CI's two anvil legs run them and fail on any skip. The comment-free tree check covers every changed file in those suites.
- Snapshot diffs: none. `pnpm snap` changed no `.expect.md`. The one file snapshot that moved is `tests/cut-feature-alignment.known.json`, which drops three files whose only uses of a cut feature were in comments.
- `npx vitest run tests/strip-comments.test.ts`: 13 passed.

## Decisions

- **Comments kept, by kind** (measured counts in Evidence):
  - shebangs;
  - `eslint-disable*`, `eslint-enable`, `/* eslint … */`, `/* global … */`;
  - `@ts-expect-error`, `@ts-ignore`, `@ts-nocheck`, `@ts-check`;
  - `/// <reference …>`;
  - `prettier-ignore`, `biome-ignore`, `oxlint-disable`, `/* @vite-ignore */`, `webpack…` magic comments, `/* @__PURE__ */` and the other bundler annotations;
  - `istanbul`, `c8` and `v8` ignores;
  - `@license`, `@preserve`, `/*! … */` and SPDX headers;
  - `@vitest-environment` and JSX pragmas;
  - `sourceMappingURL` lines;
  - `# shellcheck` directives;
  - the usage headers of `infra/dev-host/setup-admin.sh` and `infra/dev-host/setup-user.sh`, which their own error message points to ("Read the header of this file for the usage");
  - YAML comment lines that sit inside a block scalar, such as a shell comment in a run script: they are part of the string.
- **No JSDoc carries types here.** No tsconfig sets `checkJs` or `allowJs`, so no type check reads a JSDoc tag, and JSDoc is stripped like any other comment.
- **Generated files are rebuilt, not edited:** the site bundles (`node site/build.mjs`), `examples/seller-worker-pin.ts`, `packages/core/src/validators.generated.ts` and `packages/settlement/evm/standing-seller-code.ts`. The last two come from their generators unchanged; their comment text is part of the generator's output.
- **Rafa's yes, 2026-11-30 ("Agree to all your recommendations. Go for it"):** the strip also covers `site/try.mjs`, `site/buy.mjs` and the 13 sources they bundle, `.github/` (recipe 11) and `infra/party/cloud-init.yaml`. The first pass had left these out to wait for his yes.
- **Left unchanged, with the reason:**
  - `config/*.yaml`, the judge registries: deals bind a registry by its hash, so a changed byte moves the hash.
  - `pnpm-lock.yaml` (generated), the Rust prototype in `tools/envelope-proof/` (`.rs`, `Cargo.toml`; not in the brief's languages), CSS and HTML.
  - Trailing `# …` comments in shell scripts: without a shell parser, a `#` inside a quoted word cannot be told apart safely. Full-line comments outside heredocs are removed, and `bash -n` passes on each script.

## Handoff

See Evidence for the measurements. What remains is outside this pull request:
- The deploy that carries the changed Workers and bundles is Rafa's. Behaviour is unchanged; only comments differ.
- After that deploy, republish the pages that pin a changed bundle: the homepage and `llms.txt` (`try.mjs`), the buyer guide (`buy.mjs`), and the pages for the other 8 bundles. Evidence lists each file with both hashes.
- `apps/own-seller/src/frozen.test.ts` fails locally on this branch. PR 855 (T-637) removes it.
- Main was merged in, not rebased, so `site/try.mjs`'s source commit stays an ancestor and no force push was needed. If main moves again, do the same: merge, take main's version of each code file it changed, strip it with `node scripts/strip-comments.mjs <files>`, run `tsc -b` and `node site/build.mjs`, and commit.
- Merge PR 858 (the scan fix) first, then this one.
- The `osv-scanner.toml` files keep their comments; strip them after PR 858 merges if wanted.
