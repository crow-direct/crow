# T-642: The procurement agent's architecture note

- **Lane:** research
- **Phase:** 2
- **Depends on:** none for the note; the build depends on row N233 (the vault client signs as the vault)
- **Paths this task may touch:** `docs/procurement-agent.md`, `docs/decisions/ADR-0055-procurement-agent.md`, this file
- **Human gate:** no
- **Status:** done with the merge of pull request 872 on 2026-11-30
- **Agent/session:** r16-procurement-agent-note (2026-11-30)
- **Roadmap row:** N262

## What exists

- The buyer tools check, fund, follow, reclaim and record a deal (`site/buy.txt`, `examples/buyer-signer.ts`).
- The expected-terms check (`checkTermsFile` in `examples/own-buyer.ts`, `CROW_EXPECT`).
- A fenced model loop over Anthropic and OpenAI-compatible APIs (`tools/duet/`).
- The vault and its owner's guide (`site/vault.txt`), and the vault client in `rafaeldavid/crow-agent-vault`.

None takes a job in plain words or calls a model inside the buyer's path, so the note is still needed.

## Intent

Decide, before any code, what the procurement agent of R16 is: who runs it, whose keys it holds, which model key it uses, where it runs, what it can spend and how the owner sets rules it cannot override, and how it finds sellers, asks for quotes, refuses offers, funds from the vault and accepts or disputes. Output: a design note, an ADR with open points for Rafa, and a sketch of the `examples/` command. Non-goals: any code, any change to the API, schemas, contracts or pinned bundles.

## Context

- R16 and rows N262, N257 and N233 in the private roadmap; the Machine Commerce Controls pillar.
- ADR-0038, ADR-0041, `site/vault.txt`, `site/buy.txt`, `tools/duet/README.md`.

## Acceptance criteria

- [x] `docs/procurement-agent.md` answers each of N262's questions.
- [x] ADR-0055 records the decision, the alternatives, the litmus tests and the open points, one line each with a recommendation; all are now decided.
- [x] The `examples/procure.ts` command is sketched, not built.
- [x] The attack tests the build must pass are listed.
- [x] Rafa decides the open points: "Accept all", 2026-11-30, each as recommended.

## Out of scope

- Building `examples/procure.ts`; it waits for row N233.
- The selling agent, hosting, a Slack app and billing.

## Evidence

- Measured: reads at `c8285d43` of the files cited in the note and the ADR.
- No code changed, so no test or snapshot ran for the change itself.

## Decisions

All decisions are in ADR-0055, accepted by Rafa on 2026-11-30 ("Accept all").

## Handoff

- **Done:** the note, the ADR and this file.
- **Next:** the build starts when row N233 merges: one `examples/procure.ts` with its attack tests, then one live Sepolia run by a cold organisation.
- **Not done:** no entry in `docs/decisions-today.md`; the coordinator records the decision there, as with ADR-0054.
