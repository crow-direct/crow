# T-680: The bundles that change with package code leave git

- **Lane:** site (shipping)
- **Phase:** 2 (roadmap stage 2)
- **Depends on:** none
- **Paths this task may touch:** `site/build.mjs`, `site/check.mjs`, `site/certified.mjs`, `.gitignore`, `package.json` (the `build` script only), `examples/setup-cloudflare.ts`, `examples/seller-worker-pin.d.mts`, `scripts/comment-guard.mjs`, `apps/own-seller/README.md`, tests that read the removed files, this file. Not `site/try.mjs`, `site/buy.mjs` or the goal bundles.
- **Human gate:** no `.github/` change. The certified release steps change, and they stay Rafa's to run. Rafa approved the CI rehaul on 2026-12-04 ("ok fix it across all github repos of this project").
- **Status:** review
- **Agent/session:** the CI rehaul session, 2026-12-04
- **Roadmap row:** N173
- **Change kind:** 1, `site/` (its build and bundles)

## What exists

- `site/build.mjs` writes the site's bundles and pages, and most of them were committed. Four bundles (`seller-worker.mjs`, `setup.mjs`, `take.mjs`, `serve.mjs`), the seller-worker pin and `certified.json` change whenever `packages/settlement`, `packages/judgment`, `packages/core` or the examples they import change.
- Since T-652 (2026-12-02), CI fails a PR that leaves them stale. From 2026-11-26 to 2026-12-03, stale bundles failed 8 `ci` runs on PRs 893, 920, 921, 922, 924, 925 and 927, and each merge made every other open package PR stale (`docs/plans/ci-rehaul.md`, PR 931) [measured].
- The site deploy already builds from source and only copied the committed bundles after checking they equal a fresh build. It writes its own pages, so the committed pages were never deployed [measured from `site/build.mjs --out`].

## Intent

1. `pnpm build` runs `tsc -b`, then `node site/build.mjs --generated`, which writes the fast-moving bundles, the pin, `certified.json` and the pages, and leaves the committed one-command tools as they are.
2. Git ignores those files. Every CI job that runs `pnpm build` has them, so the tests that run or compare them need no workflow change.
3. The seller-worker pin becomes `examples/seller-worker-pin.mjs` (generated) with a committed type declaration, `examples/seller-worker-pin.d.mts`, so `tsc -b` passes before the build writes the pin.
4. `node site/build.mjs --out` (the deploy) writes the bundles it just built into the upload folder. It still refuses stale committed one-command tools.
5. `node site/certified.mjs release` refuses a dirty checkout, runs `pnpm build`, and prints the release steps for the `certified.json` built from that commit.

Non-goals: changing `try.mjs`, `buy.mjs` or the goal bundles; any deploy.

## Acceptance criteria

- [ ] A PR that changes `packages/settlement` alone passes `ci`.
- [ ] `pnpm build` on a fresh checkout writes every ignored file; `node site/build.mjs` then leaves no tracked file changed.
- [ ] Building twice gives the same bytes (the tests that compare each bundle with a fresh build keep checking it).
- [ ] `node site/check.mjs` passes after `pnpm build`.

## Evidence

Measured on this Mac, 2026-12-04, at `20a03f14` plus this change:

- `pnpm build` takes 18.5 s; `node site/build.mjs` afterwards changes no tracked file.
- `seller-worker.mjs`, `take.mjs` and `serve.mjs` built here equal `main`'s committed copies byte for byte. `setup.mjs` changes once, because its pin module is now `.mjs` with no banner.
- `pnpm typecheck`, `pnpm lint` and `node site/check.mjs` pass.
- `pnpm test`: 7,440 passed, 5 failed, 348 skipped. The 5 failures are in `apps/adjudicator/src/hung-read.test.ts` and `packages/judgment/src/screen.test.ts` (9 MB inputs). Neither file reads a site file. Both depend on timing, and both failed again alone while the Mac's load average stood at 157 with five sessions running. CI on this PR is the check for them [measured; cause inferred].
- The tests this change touches pass alone: `examples/setup-bundle.test.ts`, `examples/serve.test.ts`, `examples/setup-cloudflare.test.ts`, `examples/try.test.ts`, `tests/cut-feature-alignment.test.ts`, `tests/site-deploy.test.ts`.

## What it cuts

- 17 committed generated files, about 160,000 lines (`site/setup.mjs`, `site/take.mjs` and `site/serve.mjs` are 78,000 lines each).
- The deploy's six stale checks on files it now builds itself, and the matching checks in `site/check.mjs` and three tests that rebuilt a 3 MB bundle only to compare it with the copy the same build wrote.
- `tests/cut-feature-alignment.known.json` loses the four bundles it listed.

## Handoff

- **Deploy:** the next site deploy serves a new `setup.mjs` hash, so partner C's page needs its `setup.mjs` pin updated (deploy plan step 5, `control/check-pinned-pages.mjs`). The certified release after that deploy runs `node site/certified.mjs release` from a clean checkout of `main`.
- **Open PRs** that still carry the removed files: merge `main`, then `git rm --cached` any of them that come back, or accept the deletion in the merge.
