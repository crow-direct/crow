# T-703: The spec repository holds the one copy of the protocol, and crow pins it

- **Lane:** infra
- **Phase:** 9. Task S5 of the GitHub organization plan (crow-private `research/2026-12-04-github-organization-and-repo-layout.md`).
- **Depends on:** crow-v0.2 PR 6 (v0.20013, merged and tagged)
- **Paths this task may touch:** `spec/protocol.md`, `spec/protocol-lineage.md`, `spec/protocol-standards.md`, `spec/protocol.pin.json`, `spec/protocol-sources.md`, `spec/README.md`, `scripts/protocol-pin.mjs`, `tests/protocol-pin.test.ts`, `.github/workflows/protocol-pin.yml`, `tests/cut-feature-alignment.known.json`, ADR-0053, ADR-0054, this file
- **Human gate:** no
- **Status:** review
- **Agent/session:** org-spec-split
- **Roadmap row:** none

## What exists

- `rafaeldavid/crow-v0.2` holds the protocol prose; `spec/protocol.md`, `spec/protocol-lineage.md`, `spec/protocol-standards.md` and `spec/protocol-sources.md` here were byte-identical copies of its v0.20012 files [measured, `diff`].
- ADR-0053 section 2 planned this step: replace the copy with a pinned version and a check that the two match.

## Intent

Keep one copy of the protocol's prose, in the spec repository (renamed `crow-spec` on transfer day). This repository drops its copies of the prose, pins the spec by tag, commit and SHA-256, and checks the pin in its own workflow, since the check needs the network and `pnpm test` runs offline. The map from rules to this repository's ADRs and code (`spec/protocol-sources.md`) and the machine-readable files (schemas, OpenAPI, test vectors, examples) stay here. Non-goals: renaming or transferring repositories, changing settings, moving the test vectors.

## Acceptance criteria

- [x] crow-v0.2 v0.20013 names itself as the canonical copy, drops `sources.md` for a list of implementations' maps, links section 11.1 to the test vectors at a tag, and adds `CONTRIBUTING.md`; tag `v0.20013` exists.
- [x] The three prose copies are removed here; `spec/protocol.pin.json` names the tag, commit and each file's SHA-256.
- [x] `node scripts/protocol-pin.mjs` passes against the live spec repository and fails on a changed hash.
- [x] `.github/workflows/protocol-pin.yml` runs it; `ci.yml` is untouched; the check is not required.
- [x] ADR-0053 is amended; ADR-0054, `spec/README.md` and the cut-feature known list are updated.

## Out of scope

- Repository settings, the transfer and the rename: transfer day.
- The ADR copies in crow-v0.2 `decisions/` (byte for byte from `58de63ac`): the doc-trim wave B re-copies them.

## Evidence

- `node scripts/protocol-pin.mjs`: "Protocol pin: pass: rafaeldavid/crow-v0.2 v0.20013 at d080593afa538d6d5a4d6d769d09cfdd259b006a; 3 files match their SHA-256." [measured]
- With one hex digit of `protocol.md`'s hash changed: "Protocol pin: fail: protocol.md at d080593afa53 has SHA-256 cbafe8da…, the pin names cbafe8db…", exit 1 [measured].
- `node scripts/protocol-pin.mjs --update v0.20013` rewrites the pin byte-identically [measured, `diff`].
- crow-v0.2 `sources.md` at v0.20012 equals `spec/protocol-sources.md` at `282b8aaf` [measured, `diff`, no output].
- `pnpm exec vitest run tests/`: 61 files pass, 2 skipped, after `node site/build.mjs`; without the build, 10 site-bundle tests fail on main too, since the bundles left git in T-680 [measured]. `pnpm typecheck`, `eslint` on the new files and `scripts/comment-guard.mjs` pass [measured].
- Readers of the removed files, searched with `git grep`: ADR-0053, ADR-0054, `tests/cut-feature-alignment.known.json`, `docs/research/2026-11-30-seller-retry.md` and `docs/tasks/T-638-protocol-spec.md` [measured]. The research note's line is a "read at" record, and open PR 945 deletes the note; T-638 is a closed record. Neither changes.

## Decisions

- **All three prose files leave, not only `protocol.md`.** The plan puts `lineage.md` and `standards.md` in the spec repository too, and copies here would drift as `protocol.md` could. The pin covers all three.
- **The pin checks the tag as well as the hashes.** `git ls-remote` resolves the tag (peeled for an annotated tag), so a moved tag fails the check as a changed file does.
- **The workflow runs daily as well as on changes,** so a tag moved or deleted in the spec repository shows up within a day.

## Handoff

Done in one PR here and crow-v0.2 PR 6. On transfer day, `node scripts/protocol-pin.mjs --update v0.20013` is not enough: set `repository` in `spec/protocol.pin.json` to the new owner and name, then run the check, and update the URLs in ADR-0053's amendment, `spec/README.md` and `spec/protocol-sources.md`. To move to a new spec version: merge the spec PR, tag it, then `node scripts/protocol-pin.mjs --update v0.2NNNN` here in a PR that also updates `spec/protocol-sources.md` if a rule moved.
