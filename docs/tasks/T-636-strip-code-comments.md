# T-636: Strip comments from the code, except the smart contracts

- **Lane:** infra
- **Phase:** 2
- **Depends on:** none
- **Paths this task may touch:** source, test and script files outside `contracts/`, `formal/`, `spec/schemas/`, `docs/` and `fixtures/`; the site bundles that `node site/build.mjs` regenerates and `examples/seller-worker-pin.ts`; `tests/cut-feature-alignment.known.json`; `scripts/strip-comments.mjs`, `scripts/strip-hash-comments.mjs`, `tests/strip-comments.test.ts`; this file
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
  - no change to `site/buy.mjs`, `site/try.mjs` or the sources they bundle;
  - no deploy.

## Context

Roadmap row N263. `docs/team.md` (Change recipes). The pin pattern of PR 853 (`examples/seller-worker-pin.ts`).

## Acceptance criteria

- [x] Comments are found by a parser, never a regular expression over the code: the TypeScript compiler's tokens for TypeScript, JavaScript and JSONC; Python's `tokenize`; the `yaml` package for YAML.
- [x] Each changed TypeScript or JavaScript file prints the same syntax tree without comments before and after, has the same token sequence, and keeps every line break between tokens; the tool refuses a file otherwise.
- [x] Each changed Python file has the same `ast.dump`; each changed YAML file parses to the same value; each changed JSONC file parses to the same value.
- [x] Every comment a tool reads is kept, and each kind kept is listed below.
- [x] `site/buy.mjs` and `site/try.mjs` are byte for byte unchanged.
- [x] `pnpm typecheck`, `pnpm test`, `pnpm lint`, `pnpm validate:spec`, `pnpm snap` and `node site/check.mjs` pass.

## Out of scope

- `contracts/`, its tests, scripts and libraries: the deployed contracts' comments serve the human audit, and Rafa said not to change the smart contracts.
- `formal/`: the TLA+ model's comments carry the model's reasoning.
- `spec/schemas/`: the API contract changes only through an ADR.
- `docs/`, Markdown, `fixtures/` (data), and vendored code and submodules.

## Evidence

All measured on 2026-11-30 at `origin/main` `2d57a7ed`, unless labelled otherwise.

**What was removed (measured).** The source commit changes 758 files: 741 TypeScript and JavaScript files, 6 JSONC configs, 6 shell scripts, 3 TOML files, `pnpm-workspace.yaml` and one Python generator. Its diff removes 1,924,099 bytes (18 % of those files' 10,707,595 bytes) and 21,562 lines.

| Package | Files changed | Bytes before | Bytes after | Bytes removed | Lines removed |
| --- | --- | --- | --- | --- | --- |
| examples | 142 | 2857773 | 2365404 | 492369 | 5338 |
| packages/settlement | 53 | 1090465 | 858128 | 232337 | 2629 |
| apps/demo-cloud | 46 | 717030 | 554578 | 162452 | 1739 |
| packages/judgment | 80 | 855109 | 701186 | 153923 | 1790 |
| apps/adjudicator | 34 | 579626 | 476281 | 103345 | 1143 |
| apps/operator | 53 | 598864 | 495789 | 103075 | 1168 |
| scripts | 28 | 358354 | 272000 | 86354 | 1060 |
| packages/core | 49 | 480139 | 401848 | 78291 | 946 |
| tests | 60 | 691388 | 618076 | 73312 | 746 |
| site | 18 | 377090 | 305033 | 72057 | 876 |
| apps/test-agents | 27 | 394411 | 322894 | 71517 | 763 |
| tools/duet | 21 | 414333 | 351036 | 63297 | 686 |
| apps/demo | 33 | 275256 | 228688 | 46568 | 568 |
| packages/testkit | 28 | 323860 | 277742 | 46118 | 555 |
| tools/one-click | 13 | 162155 | 121775 | 40380 | 436 |
| apps/hosted-sellers | 15 | 138703 | 113138 | 25565 | 272 |
| infra | 14 | 84061 | 66931 | 17130 | 200 |
| tools/sim | 12 | 99157 | 88937 | 10220 | 111 |
| apps/early-access | 4 | 24310 | 14903 | 9407 | 112 |
| apps/own-seller | 8 | 49408 | 40428 | 8980 | 97 |
| apps/site | 5 | 17924 | 9781 | 8143 | 96 |
| packages/sdk | 6 | 50933 | 43707 | 7226 | 86 |
| root files | 4 | 16155 | 10772 | 5383 | 52 |
| tools/envelope-proof | 3 | 11368 | 8039 | 3329 | 38 |
| spec | 2 | 39723 | 36402 | 3321 | 55 |
| **Total** | 758 | 10707595 | 8783496 | 1924099 | 21562 |

The table counts each package's source, test and script files; lines removed are deletions minus insertions, since a trailing comment shortens its line rather than removing it.

- **Comments (measured):** 17,171 removed and 462 kept in TypeScript and JavaScript; 131 removed in the shell, TOML, YAML and Python files.
- **Kept, by kind (measured):** 261 eslint directives, 146 phase-one marks, 54 TypeScript directives, 1 bundler annotation, 7 shebangs, 5 `# shellcheck` directives, 36 lines of the two dev-host usage headers.
- **Phase-one marks are tool input.** `tests/cut-feature-alignment.test.ts` exempts a use of a cut feature when a line within 3 lines above it says "not in phase one" or "SimChain only". The first pass stripped these marks and the test flagged files it had not flagged before, so the tool keeps them. With the marks kept, the known list only loses three files whose only uses were in comments: `packages/settlement/evm/encode.ts`, `sync.ts` and `world.ts`.
- **Generated bundles (measured):** the rebuilt site bundles shrink by 268,405 bytes, from 11,925,610 to 11,657,205. Rolldown already drops most line comments, so they shrink less than the sources.
- **Token saving (guessed):** about 480,000 tokens per full read of the changed files, taking 4 bytes per token for English comment text. A session that reads one 100 KB file saves about 18 % of it.

**Proof that only comments changed (measured).**
- `scripts/strip-comments.mjs` refuses a file unless, before and after: the TypeScript printer's output without comments is equal; the token sequence (kind and text) is equal; the line break before each token is the same, so automatic semicolon insertion cannot change; and the comments left are exactly the kept ones.
- An independent pass from the git blobs (`reports/scratch/prove.mjs`, not committed) checked all 747 changed TypeScript, JavaScript and JSONC files of the source commit: 747 have the same tree, tokens and line breaks, and 0 differ.
- The same pass over the rebuilt bundles: 7 of 9 files have the same tree. `examples/seller-worker-pin.ts` and `site/setup.mjs` differ only in the seller Worker's sha256, the pin itself (2 tokens in `site/setup.mjs`).
- JSONC: each of the 6 files parses to the same value (`ts.parseConfigFileTextToJson`).
- Python: `ast.dump` is equal before and after. YAML: the parsed value is equal. Shell: the diff removes only lines whose first character other than a space is `#`, none inside a heredoc, and `bash -n` passes on each script. TOML: the diff removes only full comment lines, and the files have no multi-line strings.

**Bundles whose sha256 changed (measured).** The partner pages that pin these need republishing after the deploy.

| File | sha256 before | sha256 after |
| --- | --- | --- |
| `examples/seller-worker-pin.ts` | `4c89290c779ce138a24ca36a5f2232553df6eb1c588fbd8a67f7a5c417302ede` | `9f587c5d98cf2bc8da473cdbe06b20af26e56ea7e55571e1d06f211e683fd33b` |
| `site/preflight.mjs` | `044690302f8ab755a334f8686552d5cb16ecf5d1cd0b6a24041b52adc430c23b` | `d59cca5bbb81421691ae7279e939ee3a0d37fc2d7c3d941dd581f266ba48fca0` |
| `site/seller-worker.mjs` | `1bd55a19d588f9f2582fca228277e9c8b7ce5eaa4d0815dd4329132f452054b1` | `fbec05378b249d12411db118d8f2af589a067ee009c9e22f41df873cb8f81f6e` |
| `site/serve.mjs` | `772d4f2a053189787d670b662abeb6950483a24d2372c46d7790c3f24cd770c8` | `cb0af5648d326571cf80e1b12612d6c613eed584612fdb92f9ce046e6ccfd3d5` |
| `site/setup.mjs` | `1f87f7e68e975d42ad207f13b338242938785a4afa86eae556c36ba5146d711f` | `1045bc634e1e40141191d030156f3bcb2dd0c0c865fad25e7d44189e12a2b7d2` |
| `site/take.mjs` | `bed4ae7186f88386d750d615723371b465abdc45bd8a67e795aefe703e31def2` | `d4a72eebcc1755c2b0e3ea850e1bba1bb2072b085a0c9d6c655093cfa31d7bf6` |
| `site/try-judged.mjs` | `7057801fec53e739f4775d6b9123fbd1e1b7667ff215d63eaf010708a4625100` | `9cadd4de27ff2a49a9a1e5b87a670a6beca424e821038a8b075294b85e4dd03e` |
| `site/try-reclaim.mjs` | `4d611e10931670bb44e74d6806b8a39f4c25019587ae830d6f463626b0f755fd` | `ddcd0273b3044a2a5b247dbf456b779370737b6dfc74688c2495257729a5073f` |
| `site/try-sell.mjs` | `08b607434e8f2ecf717f3c6dd3e92e44d477803da0d409fa299c88d809903228` | `a57a02b8a845179ea2ed466deb6b19d82757dfa20627abb38e38037e0c5c6107` |

`site/try.mjs` (`71634a9021fff0e31bc88b338d942c3e95a46fe698e223b68ba73a09c4fbdfa3`) and `site/buy.mjs` (`fe575234599b4af21f4da0bbd649cb56cf830a663c6438f48303334ed87a1a17`) are byte for byte unchanged.

**Checks (measured):**
- `pnpm typecheck`: passes.
- `pnpm lint`: passes.
- `pnpm validate:spec`: 40 of 40 examples valid; `spec/openapi.json` fresh.
- `pnpm snap`: 73 passed, 0 failed.
- `node site/check.mjs`: no failure.
- `pnpm test`: 6,908 passed, 1 failed, 334 skipped, 5 expected fail, across 359 files. The one failure is `apps/own-seller/src/frozen.test.ts`, the local-only T-478 freeze that every branch changing `packages/` fails (see Handoff); CI's shallow checkout skips it.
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
- **Left unchanged, with the reason:**
  - `site/try.mjs`, `site/buy.mjs` and the sources they bundle: the homepage and guides pin both by hash, and they change only on Rafa's per-change yes. `site/try.mjs` names a source commit for its bundled files, so stripping any of them changes its banner. The sources: `examples/agent.ts`, `examples/buy-with-signer.ts`, `examples/buyer-signer.ts`, `examples/deal-files.ts`, `examples/deal-record.ts`, `examples/deployments.ts`, `examples/entry.ts`, `examples/finality.ts`, `examples/help.ts`, `examples/pay-from-wallet.ts`, `examples/try.ts`, `examples/verify.ts` and `site/buy-entry.mjs`.
  - `.github/` (workflows, Dependabot, issue forms, CODEOWNERS): change recipe 11 makes a `.github/` change Rafa's to approve. Dependabot also reads the `# vX.Y.Z` comment beside each pinned action.
  - `infra/party/cloud-init.yaml`: its header says Rafa reviews every change to it.
  - `config/*.yaml`, the judge registries: deals bind a registry by its hash, so a changed byte moves the hash.
  - `pnpm-lock.yaml` (generated), the Rust prototype in `tools/envelope-proof/` (`.rs`, `Cargo.toml`; not in the brief's languages), CSS and HTML.
  - Trailing `# …` comments in shell scripts: without a shell parser, a `#` inside a quoted word cannot be told apart safely. Full-line comments outside heredocs are removed, and `bash -n` passes on each script.

## Handoff

See Evidence for the measurements. What remains is outside this pull request:
- The deploy that carries the changed Workers and bundles is Rafa's. The behaviour is unchanged; the code differs only in comments.
- The partner pages that pin a changed bundle need republishing after that deploy (Evidence lists each file and both hashes).
- `apps/own-seller/src/frozen.test.ts` (T-478) fails locally on any branch that changes `packages/`, this one and PR 853 included, because it diffs against `origin/main`. CI's shallow checkout skips it. This pull request leaves it as it is; whether T-478's freeze still holds is the coordinator's call.
- `.github/`, `infra/party/cloud-init.yaml`, `site/try.mjs`, `site/buy.mjs` and their sources still carry comments. Each can be stripped with the same tools once Rafa says yes: `node scripts/strip-comments.mjs <files>` and `node scripts/strip-hash-comments.mjs <files>`.
