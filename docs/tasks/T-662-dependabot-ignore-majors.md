# T-662: Dependabot stops proposing two major versions

- **Lane:** infra
- **Phase:** 2
- **Depends on:** T-661
- **Paths this task may touch:** `.github/dependabot.yml`, this file
- **Human gate:** yes: a `.github/` change. Rafa approved opening it on 2026-12-03. The merge is Rafa's to approve (change kind 11).
- **Status:** review
- **Agent/session:** deps-december, 2026-12-03; branch `t-662-dependabot-ignore-majors`
- **Roadmap row:** none

## What exists

- `.github/dependabot.yml` groups every npm package into one pull request and allows one open at a time.
- T-661 found that `@noble/curves` 2 breaks the typecheck and `typescript` 7 breaks lint and 2 test files. Dependabot's pull request 892 carried both and was closed.

## Intent

Keep the weekly npm pull request free of the two major versions that need a migration first.

- **Inputs:** T-661's results.
- **Outputs:** 2 `ignore` entries in the npm block.
- **Non-goals:** no change to the group, the 14-day cooldown, the GitHub Actions block or any workflow. No ignore entry for `rolldown`, `viem` or `wrangler`.

## Acceptance criteria

- [x] The npm block ignores major updates of `@noble/curves` and `typescript`, and nothing else.
- [x] The file parses as YAML.
- [ ] GitHub accepts the file (its own check on the pull request).

## What this does not fix

The next grouped npm pull request can still fail:

- `wrangler`: a newer version fails `tests/install-rules.test.ts` until every pin moves with it (measured in T-661 with 4.164.0).
- `rolldown` and `viem`: newer versions change published site bundles, which the pull request would not rebuild (measured in T-661). That CI then fails is inferred from T-652's stale-bundle check.

## Limits

- Dependabot keeps proposing minor and patch versions of both packages.
- Dependabot alerts and the dependency scan are separate from this file's version updates and keep reporting both packages (inferred). Whether an `ignore` entry with `update-types` also holds back a security update pull request is not settled: GitHub's options reference states "only version updates" for `allow`, not for `ignore` (read 2026-12-03).

## Evidence

- Measured on 2026-12-03 at `origin/main` `be7c5771`: the file parses as YAML (`ruby -ryaml`), and the npm block holds the 2 `ignore` entries with its group, cooldown and limit unchanged.
- Measured: `scripts/id-check.mjs` passes for this branch. The 5 test files that read task files, comments and install rules: 278 tests passed.
- Change kind 11 asks for one CI run showing the gate still fails a bad change. This change edits no workflow, ruleset or check, so no such run was made.

## Decisions

- **Ignore majors only.** A fix within `@noble/curves` 1.x or `typescript` 6.x still arrives.

## Handoff

- **State:** in a pull request, waiting for Rafa's merge approval.
- **Remove the entries** in the task that moves each package to its new major. T-661 lists what each needs.
