# T-639: Pass the dependency scan again: RUSTSEC-2026-0620 and three stale ignores

- **Lane:** infra
- **Phase:** 2
- **Depends on:** none
- **Paths this task may touch:** `osv-scanner.toml`, `tools/envelope-proof/osv-scanner.toml`, `tools/envelope-proof/methods/guest/osv-scanner.toml`, this file
- **Human gate:** no
- **Status:** done with the merge of pull request 858 on 2026-11-30
- **Agent/session:** N263 comment strip session, 2026-11-30; branch `t-639-scan-curve25519`
- **Roadmap row:** none

## What exists

The dependency scan (`.github/workflows/dependency-scan.yml`, osv-scanner 2.7.0) failed on PR 854 on 2026-11-30 (measured, from the job log):
- **One finding:** RUSTSEC-2026-0620, curve25519-dalek 4.1.3 in `tools/envelope-proof/methods/guest/Cargo.lock`. The advisory was published on 2026-11-29: a scalar multiplication bug in the AVX-512 backend, fixed in 5.1.0.
- **Three unused ignores:** GHSA-fc5q-39xc-vjpf in the root file, and RUSTSEC-2025-0055 in both of the prototype's files.

## Intent

Make the scan pass without hiding a finding that could matter.

- An upgrade is not possible today. curve25519-dalek 5.1.0 was published on 2026-11-29, inside Crow's 14-day wait for new releases. The guest also reaches the crate through x25519-dalek 2, which requires curve25519-dalek ^4. The fixed line needs x25519-dalek 3.0.0, a major version, in the zkVM guest of a prototype Rafa stopped on 2026-11-19 (measured, from the crates.io index on 2026-11-30).
- So the advisory gets an ignore entry with its reason and the file's usual end date, 2027-01-18, when the scan asks again.
- The three unused ignores are removed. GHSA-xwfj-jgwm-7wp5 used to point to the removed RUSTSEC entry for its reason, so it now carries that reason itself.

## Acceptance criteria

- [ ] The dependency scan passes on this pull request.
- [x] Each new or changed entry names the advisory, the reason and an end date.

## Evidence

- The scan log on PR 854 (measured): 1 known vulnerability, curve25519-dalek 4.1.3 → 5.1.0, plus the three unused ignores listed above.
- crates.io (measured): curve25519-dalek 5.1.0 was published on 2026-11-29; x25519-dalek 3.0.0 requires curve25519-dalek ^5.0.0.
- Reachability (inferred): the guest builds for the zkVM's RISC-V target, and curve25519-dalek builds its AVX-512 backend only for x86_64. Not tested by a build here.

## Decisions

- An ignore entry, not an upgrade: the fixed release is inside the 14-day wait, and it needs a major bump in a stopped prototype.

## Handoff

Done when the scan passes and the pull request merges. When the entry ends on 2027-01-18, or if the prototype restarts first, move to x25519-dalek 3 and curve25519-dalek 5.1.0 or later.
