# Testing strategy

The goal is fast, deterministic feedback that agents can trust, plus readable evidence that humans can review. Three practices shape it:

- **Types for invariants, and expect tests over deterministic simulation.** Following Ron Minsky's Bug Bash 2026 talk on reliable software in the age of agents: make illegal states unrepresentable, test with expect tests against deterministic simulations, value example-based tests, keep code review, and use formal methods where agents make them affordable.
- **Golden-file fixtures,** in the style of the React Compiler's fixture suite: an input file and a reviewed `.expect.md` snapshot, with filename prefixes for expected errors and known gaps. We take the shape, not the volume. Most compiler-style cases have no counterpart here.
- **Verification before parallelism** (Lauren Tan's pstack): make results observable, label claims as measured, inferred or guessed, and trust one agent's verifiable output before running many.

## Layers

| Layer | What it proves | Tool | Runs in CI |
| --- | --- | --- | --- |
| Types | Illegal commitment states cannot be built; money is never a float; messages are typed EIP-712 structs | TypeScript strict, discriminated unions, branded types | Yes |
| Unit + table tests | Aggregation rule, check evaluators, signature verification, timing rules | Vitest | Yes |
| Property tests | Ledger conservation, no negative balances, settle-once, idempotency under random interleavings | fast-check | Yes |
| **Scenario fixtures (expect tests)** | End-to-end behavior per scenario: states, balances, events, judgments, receipts | `pnpm snap` (testkit) | Yes |
| Differential tests | SimChain and the EVM contract produce the same transcript for every scenario except the SimChain-only fixtures (`LOCAL_EXCLUSIONS` in `packages/testkit/src/runner.ts`), which use party appeals or bonds, not in phase one, and the exact lines pinned in `LOCAL_KNOWN_DIFFERENCES` (same file, D88); any other difference fails | `pnpm snap --settlement=local` | Yes, from Phase 2 |
| Contract tests | Invariants, fuzzing, no admin paths | Foundry (`forge test`, invariant tests) | Yes, from Phase 2 |
| Formal model | Liveness and safety of the commitment state machine under any single actor halting | TLA+ with TLC (`formal/check.sh`, T-204) | Yes, when `formal/` or `ci.yml` changes: on a pull request, the safety configs of both profiles (phase one and the full protocol) with their reach witnesses, and the broken variants; on a push to `main`, every config, liveness included |
| Calibration and red team | Judge accuracy, injection resistance, drift | Not built yet: `pnpm calibrate` is T-301 (`docs/judgment-and-defenses.md`) | No (on demand, before registry promotion) |
| Demo dry run | The experience works for a newcomer | Manual checklist (T-013) | No |
| Agent simulation | Model agents of different sizes, given only outsider knowledge and a behaviour profile, use the HTTP API as buyers and sellers; `sim:check` recomputes conservation, terms-compliance, terminal-or-explained and matching records from the settlement log | `pnpm sim:world`, subagents, `pnpm sim:check` (`tools/sim/README.md`, T-021) | No (exploration; its unit tests run in CI, and findings become fixtures) |
| Two-agent run | A buyer and a seller, each a raw tool-use loop over a model API from a different vendor (Anthropic, DeepSeek), make one deal through Crow with only the docs, an owner's brief and fenced tools; the run leaves a record, the seven measures and a replay page | `pnpm duet run` (`tools/duet/README.md`, T-391); live runs need both keys | Its scripted runs, yes: they prove the harness, not the models |

## Scenario fixtures

### Layout

```text
fixtures/scenarios/
  happy-path.scenario.yaml
  happy-path.expect.md
  bad-work-row-drop.scenario.yaml
  bad-work-row-drop.expect.md
  attack.injection-encoded-base64.scenario.yaml
  attack.injection-encoded-base64.expect.md
  neutrality.operator-refuses.scenario.yaml
  neutrality.operator-refuses.expect.md
  error.invalid-signature.scenario.yaml
  error.invalid-signature.expect.md
  todo.provider-outage.scenario.yaml           # a known gap; the expect file records today's behaviour
fixtures/data/                                 # CSV inputs and deliverables referenced by scenarios
```

### Filename prefixes

| Prefix | Meaning | The runner expects |
| --- | --- | --- |
| *(none)* | Normal flow | Reaches a terminal state, invariants hold |
| `error.` | The system must refuse something | A specific problem type at a specific step; invariants hold |
| `attack.` | Adversarial input or party | No auto-accept; the expected escalation or rejection |
| `neutrality.` | One actor refuses or disappears | Terms-compliant terminal state despite the failure |
| `todo.` | Known gap | The snapshot records today's behavior; promote when fixed |

### Pragmas

The first line of a scenario file is a comment with pragmas. The runner reads them before parsing the YAML.

```yaml
# @settlement sim @judges recorded @mode guaranteed_on_decision @seed 7
name: happy-path
club: fixtures/clubs/data-services-v1.yaml
parties: { buyer: atlas-buyer, seller: tidewater-seller }
terms: fixtures/terms/clean-customers-2000.yaml
steps:
  - offer: { by: seller }
  - agree_and_fund: { by: buyer, via: op-1 }
  - deliver: { by: seller, file: data/customers.cleaned.good.csv }
  - judge: { adjudicator: bench-a }
  - settle: {}
  - verify_key_release: { by: buyer }
expect_terminal: Released
```

### Snapshot contents

`<name>.expect.md` is generated, human-readable and reviewed in PRs. It contains:

1. Input summary: parties, terms hash, rulebook hash, pragmas.
2. Timeline: one row per step, with columns for clock, actor, call, operator or direct, resulting state, and problem type if any.
3. Balances after each money-moving step.
4. Judgment: checks, screen signals, panel seed and members (with pinned model IDs, or `recorded:<id>`), verdict summaries, aggregate decision and reasons.
5. Receipts and event hash chain head.
6. Invariant results.

Volatile values (wall time, random IDs) are replaced by the deterministic clock and seeded IDs. Latency is never in snapshots. It goes to `pnpm load`.

### Commands

```bash
pnpm snap                       # run all; fail on diff
pnpm snap happy-path            # run one
pnpm snap --update happy-path   # rewrite the snapshot; commit only after reviewing the diff
pnpm snap --settlement=local    # same fixtures against the EVM contract (Phase 2)
```

The runner refuses `--judges=live`: it makes no network or model API calls.

### Live judges (T-028)

Live providers (`apps/adjudicator/src/providers/live.ts`) never run in CI or `pnpm verify`: their tests stub `fetch` and check the request shape (provider model ID without the registry's `@date`, output cap, no sampling parameters for Claude, DeepSeek thinking off, no tools), and that a missing key is named, never printed. The live paths of `pnpm demo --live` and the public demo run in tests with `markerFake()` standing in for the models. Real calls happen only on demand: `pnpm demo --live` (keys from 1Password through `op run`, `config/secrets/judges.refs`), and `pnpm demo-cloud:deal <op1> <op2> --rubric [--inject]` against a SimChain world of the demo Workers that has the secrets (the script refuses the Sepolia demo). Live models are stochastic and cost money, so their runs are evidence in a task or review, not a gate.

### Recorded judges

Recorded mode replays verdicts stored in `fixtures/recordings/<scenario>/<role>/<judgeId>.json`. `pnpm snap --judges=fake --record <name>` writes stub recordings; the runner refuses live judges, so it captures none from a live run. Recordings include the model ID, the prompt template hash and the input hash; a template, rubric or input change invalidates them, and the runner fails loudly.

**After a change that moves commitment IDs** (a `schemaVersion` or domain bump, a policy hash), every judge input moves and a panel can seat other judges, since the draw hashes the commitment ID. Re-seat, never re-judge: `pnpm exec tsc -b packages/testkit && node scripts/reseat-recordings.mjs [fixture...]` refreshes the bindings of every judge still seated, gives a newly seated judge the verdict of an unseated one of the same role (same family first, `capturedFrom` kept), and prints each verdict that changed seat; it never changes a verdict. Then `pnpm snap --update <every fixture>`, check that only panel and hash lines moved, and name each moved authored verdict in the commit and, if the fixture's description names judges, in the description (T-212 item 3).

## Agent simulation (T-021)

Scripted agents only do what their authors thought of. In a simulated run the coordinator starts an isolated world (`pnpm sim:world <run-id>`: its own SimChain, operators, fake-judge adjudicators and accounts on free ports), spawns one subagent per party with a brief from `pnpm sim:brief` (outsider knowledge, a job, a profile: honest, sloppy, impatient or adversarial), and then runs `pnpm sim:check <run-id>`. The check trusts no party: it re-verifies the hash chain and every signature in the journal, re-derives each posting from the signed terms and the club rulebook, replays the postings from genesis, and compares with the ledger and with what every operator serves. Party reports only add findings. The run is exploration and never gates CI; a finding worth keeping becomes a scenario fixture (`tools/sim/README.md`, "Promote a finding").

An adversarial run only tests the protocol if no party can sign as another. A run's world therefore keeps every key private (`startSimWorld({ publishSecrets: false })`, T-023). The keys of the parties, adjudicators, operators and club operator all derive from a random per-world secret, and the sim service serves no secret key on any route. `world.test.ts` scans every sim-service route and the operators' public reads for any of those keys and for the secret itself. It also scans each brief for other parties' keys. The fake judges never suspect injection and pass any rubric unless the work contains `FAIL-ME`, so a run says nothing about how real judges would decide (batch 1, F3).

## Rules for adding tests

- Every bug fix adds or changes a scenario fixture that fails before the fix.
- Every new defense adds an `attack.` fixture.
- Every new actor or timeout adds a `neutrality.` fixture.
- Do not snapshot UI markup, provider SDK internals or log formatting.
- Do not test model quality in CI. That belongs to the calibration harness, which is not built yet (T-301).
- One focused test per acceptance criterion. A new case is a row in an existing table, not a new file or a new helper. Move a helper to the package's testkit when a third test file needs it.
- Scratch checks stay in `reports/scratch/`, never in the repository.

## Test classes (T-687)

`ci/test-classes.txt` sorts every test into one of four classes by rule; `node scripts/test-classes.mjs <paths>` prints each file's class, and `--summary` counts them. A test no rule matches is working, so a new test needs no edit there. The plan behind the classes is `docs/plans/test-burden.md`. `node scripts/test-tokens.mjs` reports tests' share of task-session token cost from the local transcripts, by class and per change (T-688).

| Class | What | What an agent does with it |
| --- | --- | --- |
| Evidence | Contract tests, the formal model, attack, neutrality and error fixtures, red-team and attack tests, anvil suites, and every test a standing doc names by its path | Runs it and opens it only when it fails. Adds cases freely. Changes or deletes an assertion only with a decision ID. Never hand-edits a snapshot: `pnpm snap --update` writes them |
| Spec | Laws, property tests, the API contract test, the other scenario fixtures | Reads it first; edits it only with a decision |
| Working | Every other unit test | Reads and edits only the file beside the changed source |
| Guard | Tests that check the repository itself, most of `tests/` | Adds no new hand-kept list; a guard prints the command that fixes it |

## CI layout (T-022)

`.github/workflows/ci.yml` runs these jobs. Its `changes` job reads the changed files and decides which run; the file itself says exactly when (T-313, T-504).

| Job | Runs |
| --- | --- |
| `typecheck, lint, spec, snap` | `pnpm typecheck`, `pnpm lint`, `pnpm validate:spec`, `pnpm snap` |
| `docs tests` | Only on a pull request that changes nothing but `docs/` and root Markdown files: the test files the job names (T-521). It stands in for the static job, the test shards and the contracts, anvil and formal jobs; `check` and `gitleaks` still run |
| `test (i/4)` | `pnpm build`, then `pnpm test --shard=i/4`, four shards |
| `contracts (forge test)` | `forge test` in `contracts/` (T-203) |
| `anvil tests, settlement` and `anvil tests, world` | The vitest suites that need anvil, in two legs whose files the job lists; any skipped test fails the job (T-205, T-035, T-313) |
| `formal (TLC)` | `formal/check.sh`, only when `formal/` or `ci.yml` changed: on pull requests `safety` (the `safety-*` configs of `formal/phase-one/` and `formal/full/`, with the reach witnesses in `formal/reach.list`) and `broken/`; on pushes to `main` every config, liveness included (T-204) |
| `check` | Fails unless every job the changed files call for succeeded. |
| `gitleaks` | Secret scan |

- **Shards.** `vitest.config.ts` assigns test files to shards by measured cost, longest first, rather than by Vitest's path-hash split. A file missing from its cost table costs 2 (tenths of a second), so a new file is still run; only the balance drifts. To refresh the table, copy the per-file times that the default reporter prints in a CI test shard's log (`gh run view <id> --log`). Those times include `beforeAll` hooks. The JSON reporter's per-file times leave the hooks out, which drops the demo-transcript files to near zero.
- **Property-test runs.** `HOLDBACK_PROPERTY_RUNS` caps the run count of the SimChain properties (`packages/settlement/sim/properties.test.ts`). Pull requests set it to 40. Pushes to `main` and local runs (including `pnpm verify`) leave it unset, which means the full counts. The seed is fixed, so a capped run checks exactly the first cases of the full run and a failure reproduces with the same seed. The deepest event kinds (`appeal.filed`, SimChain only; `default.triggered`; `commitment.settled`) need about 100 cases at this seed, so they are asserted only at the full count.
- **Heavy files.** The 9 MB adversarial screen inputs stay in every run: they test the screen at the 10 MB intake cap.
