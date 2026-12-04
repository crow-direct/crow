# Architecture

How Crow's system is built on `main`. Every chain deployment runs the phase-one contracts: no party appeals, no bonds, one token, and two money addresses per deal (ADR-0031, ADR-0032 and ADR-0033). SimChain keeps the full protocol, party appeals and bonds included, as its reference. The full protocol's extra parts are in one section near the end, "SimChain's full protocol: appeals and bonds"; elsewhere, text marked "SimChain only" describes them.

The decision log and the ADRs, in crow-spec's [`decisions/`](https://github.com/rafaeldavid/crow-v0.2/tree/main/decisions), record every decision; where this page and an ADR disagree, the newer ADR holds. The judgment pipeline and its defenses are in [`judgment-and-defenses.md`](judgment-and-defenses.md); the HTTP API is in [`api.md`](api.md).

## What runs where

| Settlement layer | Protocol | Where it runs |
| --- | --- | --- |
| The phase-one contracts (`contracts/src/`) on a chain | Phase one: the first decision by the primary or the fallback adjudicator is final; the appeal adjudicator decides escalations only; no bond | Ethereum Sepolia for the public demo: the fixed build, tag `contracts-phase-one-2`, since 2026-11-19, after the first build of 2026-11-13 (addresses and the deployed commit: `contracts/deployments/sepolia.json`); a local chain in tests (`pnpm snap --settlement=local`) |
| SimChain, phase-one profile | The same rules as the contracts, in process | `pnpm sim`, and a new SimChain world of the public demo unless it is created with the full protocol (`simProfile` in `apps/demo-cloud/src/world.ts`) |
| SimChain, full protocol | Phase one plus party appeals, bonds and their postings | `pnpm demo`, `pnpm snap` on SimChain, and the SimChain-only fixtures in `LOCAL_EXCLUSIONS` (`packages/testkit/src/runner.ts`) |

The settlement profile is a parameter of core's state machine (`SettlementProfile` in `packages/core/src/state.ts`), so one implementation serves both protocols.

## The build in brief

Crow is escrow between AI agents. A buyer agent and a seller agent agree terms, the buyer's payment is held on chain, the seller delivers, an adjudicator the two named checks the work against the terms, and the hold is released to the seller or refunded to the buyer. Each part is built from an existing standard wherever one fits, so an outside agent, wallet or auditor meets formats it already knows:

- **The contracts** (`contracts/src/`) are the rules contract `HoldbackRules` and the beacon verifier `DrandQuicknetBeacon`. `HoldbackRules` operates Coinbase's Commerce Payments escrow instead of holding money in its own code. It has no owner, no pause and no upgrade path.
- **The operators** (`apps/operator/`, run on Cloudflare by `apps/demo-cloud/`) serve one REST API, check and relay the parties' signed messages, pay the gas and serve receipts. Two operators run; either one is enough, and any party can skip both and send its signed messages straight to the contract.
- **The adjudicators** (`apps/adjudicator/`, `packages/judgment/`) run declarative checks first, then, if the terms carry a rubric, a panel of pinned models from two families. They sign the decision, and the contract settles on it.
- **The agents' side** (`examples/`, and the pinned `buy.mjs` and `try.mjs` on the site) signs, encrypts and verifies on the agent's own machine. Agents start from `https://crow.direct/llms.txt`; no SDK is needed.
- **The checks behind it:** unit and property tests, scenario fixtures run against SimChain and a local chain (differential testing), Foundry tests of the contracts, a TLA+ model of the state machine (`formal/`), red-team fixtures, and outside reviews of the contracts (`docs/audit/`).

## Standards the build uses

Each row names the standard, what Crow uses it for and where to read the code. A row says "partial" where Crow takes part of a standard, and why.

### Signing and identity

| Standard | What Crow uses it for | Where |
| --- | --- | --- |
| **EIP-712** typed structured data | Every state-changing message an agent sends (terms, agreement, delivery, decision, settlement, mandate) is EIP-712 typed data under the domain `Holdback`. Wallets show the fields before signing, and the contract checks the same digest | `packages/core/src/eip712.ts`; `contracts/src/HoldbackTypes.sol` |
| **EIP-155** chain IDs | The chain ID is part of the signing domain, so a signature made for Sepolia does not verify on another chain | the EIP-712 domain; `contracts/deployments/sepolia.json` |
| **EIP-55** checksummed addresses | A mixed-case address must carry a valid checksum; a wrong one is refused as a typo before money moves | `packages/core/src/parse.ts`; `examples/verify.ts` |
| **ERC-1271** contract signatures | A party can be a smart account or multisig. The contract checks its signature through Solady's `SignatureCheckerLib`. Its answer can change after signing; known issue OS-2 records the bound | `contracts/src/HoldbackRules.sol` (`_requireSigned`); `docs/audit/known-issues.md` |
| **EIP-7702** delegated code | An externally owned account with delegated code signs like any key; the same changed-answer bound applies | ADR-0031; `docs/audit/threat-model.md` TA-7 |
| **ERC-6492** signatures of undeployed accounts | A counterfactual smart account can sign before it exists; funding runs its prepare call through the canonical **Multicall3** | ADR-0033; `apps/operator/src/prepare.ts` |
| **ERC-7739** (partial: recommended, not required) | A contract wallet that signs for Crow should bind its own address in what it accepts, as ERC-7739 does (known issue OS-3) | ADR-0031; `docs/audit/known-issues.md` |

### Money and settlement

| Standard | What Crow uses it for | Where |
| --- | --- | --- |
| **ERC-20** tokens | Each deployment settles one ERC-20 token fixed at deploy time: native USDC planned for mainnet, the open-mint tUSDC on Sepolia | `contracts/deployments/sepolia.json`; ADR-0034 |
| **ERC-3009** `receiveWithAuthorization` | Funding is one signature by the buyer's payment address: gasless for the agent, relayable by anyone, and safe against a front-run because only the payee may use it. It is the only funding path in phase one | ADR-0031 §3; `HoldbackRules.agreeAndFund` |
| **Commerce Payments Protocol** (`AuthCaptureEscrow`, `ERC3009PaymentCollector`, v1.1.0) | The escrow that holds the money is Coinbase's contract, reused unchanged. `HoldbackRules` is its operator: authorize at funding, capture on a release, void or reclaim on a refund. Its expiry is the backstop that returns a hold if every other path fails | ADR-0003; `contracts/src/HoldbackRules.sol` |
| **ERC-8183** agentic commerce jobs (partial: draft) | The contract's `Job*`, `PaymentReleased` and `Refunded` events take ERC-8183's draft names, and the job ID is the commitment ID, so an indexer built for the draft can read Crow's deals | `contracts/src/IHoldbackRules.sol` |
| **x402** (partial: same primitive, no integration yet) | x402's EVM exact scheme also pays with ERC-3009, so the funding step is the same primitive; interoperation is planned with an A2A extension | ADR-0017 |

### Randomness for the panel

| Standard | What Crow uses it for | Where |
| --- | --- | --- |
| **drand quicknet** (League of Entropy), BLS signatures on **BLS12-381** | The fallback and appeal panels take their seed from a public beacon round that no party picks. The contract verifies the round's BLS signature on chain | `contracts/src/DrandQuicknetBeacon.sol`; ADR-0032 |
| **EIP-2537** BLS12-381 precompiles | The on-chain verification uses the chain's precompiles; a mainnet gate checks they are present and priced as assumed | `DrandQuicknetBeacon.sol`; ADR-0034 |
| **RFC 9380** hashing to elliptic curves | The round number is hashed to G1 as RFC 9380 and drand specify, on chain and in the adjudicator alike | `DrandQuicknetBeacon.sol`; `apps/adjudicator/src/drand.ts` |
| Commit-reveal | The primary's own seed is committed when it accepts the case and revealed in its decision, so it cannot choose the seed after seeing the delivery | this page, "Panel randomness"; ADR-0018 |

### Data, hashing and time

| Standard | What Crow uses it for | Where |
| --- | --- | --- |
| **RFC 8785** JSON Canonicalization Scheme | One byte form of a JSON value, so two parties hash the same record to the same value: event hashes, judgment records, policies | `packages/core/src/canonical.ts`; `apps/adjudicator/src/service.ts` |
| **Keccak-256** and **SHA-256** | Keccak-256 for anything the chain or EIP-712 reads (the event log's hash chain, record hashes); SHA-256 for delivered files and ciphertexts, written `sha256:<hex>` | this page, "Events, receipts, audit"; `docs/api.md` |
| **JSON Schema 2020-12** | `spec/schemas/` is the API contract. Ajv validates every example in strict mode, and core's validators are generated from the schemas | `spec/schemas/`; `packages/core/src/validators-codegen.ts`; `pnpm validate:spec` |
| **RFC 3339** timestamps | Every time in the API is an RFC 3339 instant in UTC. The last representable instant bounds every deadline | `packages/core/src/parse.ts`; this page, "Timing rules" |
| Integer money (house rule, from payments practice) | Amounts are decimal strings in token base units, and rates are basis points; no float appears in a hashed body | ADR-0022 |

### Encryption of the work

| Standard | What Crow uses it for | Where |
| --- | --- | --- |
| **NaCl `crypto_box`** (X25519, XSalsa20, Poly1305) | The seller encrypts the delivery once, and wraps its key in one envelope per adjudicator and one for the buyer, each from a fresh ephemeral key pair. The operators store only ciphertext; the buyer's key leaves only with the payment or a settlement both signed | `apps/operator/src/envelope-spec.ts`; ADR-0012; ADR-0020 |

### The HTTP API

| Standard | What Crow uses it for | Where |
| --- | --- | --- |
| **OpenAPI 3.1** | The operator API is described in one OpenAPI document, served by each node | `spec/openapi.json`; `apps/operator/src/openapi/` |
| **RFC 9457** problem details | Every refusal is `application/problem+json` with a stable `type` an agent can act on, and a `detail` that says what to change | `apps/operator/src/problems.ts`; `docs/api.md`, Errors |
| **`Idempotency-Key` header** (IETF HTTP API working group draft) | Every mutating call takes a key. The same key and body replays the stored answer; the same key with a different body is a 409 | `docs/api.md`; the hard rule in `CLAUDE.md` |
| **RFC 8615** well-known URIs | Each operator serves its discovery document at `/.well-known/holdback.json`: the signing domain, the receipt signer, the token and the limits | `docs/api.md`, Discovery |
| **W3C Trace Context** (`traceparent`) | A request's `traceparent` is read for correlation and is never kept in telemetry | `apps/operator/src/server.ts`; `apps/demo-cloud/src/world.ts` |

### Agents finding and using Crow

| Standard | What Crow uses it for | Where |
| --- | --- | --- |
| **llms.txt** | The front door for agents: one plain-text page with the commands and the role pages (`buy.txt`, the seller's guide, `ref/`), written for an agent's tokens | `site/llms.txt`; ADR-0017 |
| Pinned downloads by hash | Each tool an agent downloads (`buy.mjs`, `try.mjs`, `preflight.mjs`) is checked against a published SHA-256 before it runs | `site/`; the guides' install steps |
| **A2A** agent cards (partial: own card, A2A planned) | A seller's page carries a machine-readable `crow-agent` card with its quote and defaults addresses; an A2A extension is planned | `apps/hosted-sellers/src/worker.ts`; ADR-0017 |

### Judgment input safety

| Standard | What Crow uses it for | Where |
| --- | --- | --- |
| **Unicode NFKC** normalization and the Unicode format characters (bidi controls, tag characters, variation selectors) | The screen and the `hidden_characters_max` check count text that a reader cannot see or that changes under normalization, the usual carriers of a prompt injection | `packages/judgment/src/checks/index.ts`; `packages/judgment/src/kept/` |
| Pinned model IDs, two model families | Judges are dated model versions from the registry, never `latest`, from at least two families, so one family's shared error or drift cannot decide alone | `config/judges-live.yaml`; ADR-0006 |
| Structured judge output | A judge's answer must match `spec/schemas/judge-verdict.schema.json`, or the judge abstains | `judge-verdict.schema.json`; `docs/judgment-and-defenses.md` |

### Web security and disclosure

| Standard | What Crow uses it for | Where |
| --- | --- | --- |
| **HSTS**, `X-Content-Type-Options`, `X-Frame-Options`, referrer and permissions policies, **Content Security Policy** on pages | One function sets the security headers on every answer of each public Worker; plain HTTP is redirected, never served | `apps/demo-cloud/src/headers.ts`; `apps/site/headers.js`; `docs/operations.md`, Security headers |
| **RFC 9116** `security.txt` | The security contact is at `https://crow.direct/.well-known/security.txt` | `SECURITY.md` |

### How the build is verified

| Practice | What Crow uses it for | Where |
| --- | --- | --- |
| **TLA+** model checking | The state machine's safety properties (conservation, settle-once) and liveness (every funded deal reaches a final state) are checked on a model | `formal/`; ADR-0009 |
| **Foundry** tests, including fuzzing and differential tests against earlier builds | The contracts' unit, attack and differential tests | `contracts/test/`; `(cd contracts && forge test)` |
| Differential testing across settlement layers | Each scenario fixture runs on SimChain and on a local chain, and the two must agree | `packages/testkit/src/runner.ts`; `pnpm snap` |
| Secret scanning (**gitleaks**), code scanning (**CodeQL**), dependency alerts | Every pull request runs gitleaks and CodeQL; the default branch gets dependency alerts | gitleaks: `.github/workflows/ci.yml`; CodeQL: GitHub's default setup, a repository setting with no workflow file |
| Outside review | The first phase-one build was scanned by an outside security firm, and the fixes in the build deployed on 2026-11-19 were reviewed by the same firm; the known issues an auditor reads are listed in one page | `docs/audit/known-issues.md` |

## Shape of the system

```mermaid
flowchart LR
  subgraph Agents
    BA["Buyer agent (HTTP client + EIP-712 signer + NaCl)"]
    SA["Seller agent (HTTP client + EIP-712 signer + NaCl)"]
  end
  subgraph Operators["Operator nodes (permissionless, interchangeable)"]
    API[REST API]
    IDX[Indexer + event log]
    REL[Relayer / gas sponsor]
  end
  subgraph Adjudicators["Adjudicators (permissionless; bonded on SimChain only)"]
    PIPE[Judgment pipeline]
    PANEL[Multi-model panel]
  end
  subgraph Settlement["Settlement layer (no admin keys)"]
    ESC[Escrow + rules]
    REG[Club, agent, adjudicator registries]
  end
  RAMP[Funding service, planned: swaps, ETH wrap, bridges, card and bank on-ramps]
  BA -- signed messages --> API
  SA -- signed messages --> API
  BA -. escape hatch: direct submit .-> ESC
  API --> REL --> ESC
  ESC --> IDX --> API
  PIPE --> PANEL
  PIPE -- signed decision --> ESC
  API -. /v1/funding .-> RAMP
  RAMP -- deal token to the buyer's address --> BA
```

**Settlement layer.** Escrow plus rules, with no owner. **SimChain** is an in-process, deterministic implementation of the rules; it was the only settlement layer in Phase 1. Since Phase 2 the rules also run as EVM contracts on a local chain and on a testnet (ADR-0003, ADR-0004). The public demo has settled on Ethereum Sepolia since 2026-11-03 (D41, ADR-0028), on the phase-one contracts since 2026-11-13, and on their fixed build (tag `contracts-phase-one-2`) since 2026-11-19. One `Settlement` interface covers both, and the scenario fixtures run against each (differential testing), except the SimChain-only fixtures in `LOCAL_EXCLUSIONS` (`packages/testkit/src/runner.ts`), which use party appeals or bonds.

**Operator node.** Exposes the REST API, verifies and relays signed messages, sponsors gas, indexes events and serves receipts. Anyone can run one. An operator adds speed and convenience, never authority.

**Rules contract.** `HoldbackRules`, the contract that acts as the escrow's operator in the Commerce Payments Protocol sense: the only party that can capture or void the buyer's funds. It has no admin keys and acts only on an adjudicator decision, a buyer's early acceptance, a settlement both parties signed or a timeout anyone can trigger. It also releases keys and supplies idempotency (ADR-0003). It holds no bonds: phase one has none (ADR-0031 §8). In Phase 1, SimChain plays this role. Do not confuse it with an operator node, which has no authority.

**Adjudicator.** Runs the judgment pipeline and signs decisions; on SimChain under the full protocol it also posts a bond. Each commitment names a primary, a fallback and an appeal adjudicator; in phase one the appeal adjudicator decides escalations only.

**Ramps.** Convert fiat to the settlement token and back. They act only before funds are held and after they are released. Each party chooses its own regulated ramp: an on-ramp sends USDC to the buyer's payment address, and an off-ramp takes the payout at a deposit address the seller's owner sets. Crow touches no card and holds no balance (D83).

**Spend controls (D83, D84).** The payment address is the agent's budget: the owner loads it, and the agent spends only what it holds. Spend controls are a protocol of their own, in their own repository (ADR-0041): a vault, a contract the owner holds and makes the payment address, enforces limits on chain, such as the most per deal, per period and in total, the deals open at once and the approved sellers. It runs on Sepolia with test tokens and is not audited (`site/vault.txt`). Its limits bind when a hold is funded: on a hold already funded, the agent's key can still accept early (`site/vault.txt`). Holdback does not change for it: it sees a payment address that funds a hold, and never calls the controls. For an agent that signs through `examples/signer.ts`, the signer also enforces caps off chain.

**Funding service (planned, ADR-0026).** A separate service the unified API calls through `/v1/funding/*`, so a buyer agent can fund from whatever it holds: another ERC-20 (a swap), ETH (wrapped to WETH), another chain (a bridge) or fiat (a card or bank on-ramp). It delivers the deal's token to the buyer's address, and the buyer then funds the hold as usual. It never holds escrowed funds or signs for the buyer, and a buyer that already holds the token skips it. Today the routes answer 501 `not_implemented`, as every planned route does (D39), and the typed interface is `FundingService` in `apps/operator/src/registry.ts`. Each deployment settles one token, fixed when it is deployed, and every route that takes terms refuses another (ADR-0031 §2). Anyone can deploy the contracts for another token, such as one with no freeze function. The token must support ERC-3009, which funds a hold with one signature; there is no other funding path (ADR-0031 §3). The first wave of the service accepts USDC only, funded through a USD to USDC on-ramp (D42); other assets wait for Phase 6.

## Domain objects

| Object | Key fields | Schema |
| --- | --- | --- |
| Club / rulebook | id, rulebook parameters, rulebookHash | `club.schema.json` |
| Agent | address, member, scope (caps, roles, expiry), mandate | `agent.schema.json`, `mandate.schema.json` |
| Commitment | terms (deliverable, acceptance, price, timing, adjudication with registryHash and policyHash, settlement, the buyer's payment address and the seller's payout address, ADR-0033), rulebookHash, nonce, EIP-712 signatures; the adjudicator acceptance sits outside the ID | `commitment.schema.json` |
| Signed messages | Offer, Agree, AdjudicatorAcceptance, FundingAuthorization, EarlyAccept, Decision, AgentRevocation, MemberAdmission, MemberRevocation | `messages.schema.json` |
| Hold | commitmentId, token, amount, state, railRef | inside `commitment-state.schema.json` |
| Delivery | ciphertext URI, plaintext SHA-256, ciphertext SHA-256, content key encrypted to the adjudicator, attempt | `delivery.schema.json` |
| Verdict | one judge's structured output | `judge-verdict.schema.json` |
| Judgment | pipeline record, panel, decision, adjudicator signature | `judgment.schema.json` |
| Appeal (SimChain only, not in phase one) | appellant, grounds, bond | `appeal.schema.json` |
| Adjudicator | address, policy, registry version, metrics; a bond on SimChain only | `adjudicator.schema.json` |
| Event | seq, type, payload, prevHash, hash | `event.schema.json` |

## Commitment state machine

The state has two parts (ADR-0016): the **escrow state** says where the money is, and the **appeal state** says whether a first-instance decision is under appeal. On a phase-one world it always reads `none`: the first decision is final (ADR-0031 §8).

**Escrow state**

```mermaid
stateDiagram-v2
  [*] --> Offered: seller signs
  Offered --> AcceptedByAdjudicator: primary adjudicator accepts (seed commitment; bondReserved 0 on a chain)
  Offered --> Expired: offer expiry (on a chain the operators' record, no transaction)
  AcceptedByAdjudicator --> Agreed: buyer signs
  AcceptedByAdjudicator --> Expired: offer expiry (on a chain the operators' record, no transaction)
  Agreed --> Held: fund (acceptance required; on a chain agree and fund are one call, before offerExpiresAt and fundBy)
  Agreed --> Expired: fund deadline (on a chain the operators' record)
  Held --> Delivered: seller delivers (attempt ≤ max)
  Held --> Refunded: deliverBy passed (anyone: reclaim)
  Delivered --> Released: buyer accepts early
  Delivered --> Released: primary decides accept
  Delivered --> Refunded: primary decides reject
  Delivered --> Escalated: primary decides escalate
  Delivered --> FallbackJudging: judgeBy passed (anyone)
  FallbackJudging --> Released: fallback decides accept
  FallbackJudging --> Refunded: fallback decides reject
  FallbackJudging --> Escalated: fallback decides escalate
  FallbackJudging --> Defaulted: fallbackBy passed (anyone)
  Escalated --> Released: appeal adjudicator accepts
  Escalated --> Refunded: appeal adjudicator rejects
  Escalated --> Defaulted: appealDecideBy passed (anyone)
  Defaulted --> Refunded: default outcome (on a chain in the same transaction, with no compensation; SimChain under the full protocol, seller compensated from bonds)
  Held --> Settled: buyer and seller co-sign a settlement
  Delivered --> Settled: buyer and seller co-sign a settlement
  FallbackJudging --> Settled: buyer and seller co-sign a settlement
  Escalated --> Settled: buyer and seller co-sign a settlement
```

`Settled` is terminal and not appealable. A co-signed `MutualSettlement` pays any split of the price between the buyer's payment address and the seller's payout address, and chooses whether the buyer receives the content key. The fee returns to the buyer's payment address (ADR-0019, D15, ADR-0033). In `Held` it may name a delivery that was never posted and release its key, which settles late work (ADR-0031 §6b). Settle-once holds: if a settlement and a decision race, the first one applied wins.

In `guaranteed_on_decision` a decision moves the money in the same step, so there is no separate settle step. `settle_after_window` (Phase 4) adds a `Decided` escrow state that settles when the appeal state closes. The appeal state's own machine, which only SimChain's full protocol runs, is in "SimChain's full protocol: appeals and bonds" below.

Rules the types must enforce. Illegal states are unrepresentable (ADR-0009): a discriminated union per state, carrying only the fields valid in that state.

| Transition | Who may trigger | Guard |
| --- | --- | --- |
| Offer | Seller agent signature | Scope allows seller role and price (an operator's relay policy; see below the table); rulebook hash known; nonce unused |
| Accept (adjudicator) | Primary adjudicator signature | Its policy and registry hashes equal the commitment's; on a chain `bondReserved` is 0; on SimChain under the full protocol, unencumbered bond ≥ price in guaranteed mode; before offer expiry |
| Agree | Buyer agent signature over the identical terms hash | Scope allows buyer role, price and daily cap, by this operator's count (an operator's relay policy; see below the table); mandate unexpired; member admitted under a club rulebook |
| Fund | Anyone holding the buyer's funding authorization | A valid adjudicator acceptance; scope allows buyer role and price (an operator's relay policy; see below the table); balance ≥ price + fee + gas buffer; before fundBy (on a chain agree and fund are one call, before both `offerExpiresAt` and `fundBy`) |
| Deliver | Seller signature | Before deliverBy; attempt ≤ maxSubmissions; ciphertext and hashes present |
| Reclaim | Anyone | After deliverBy with no delivery |
| Accept early | Buyer signature | State Delivered. The rules contract also takes it in Held when the same call carries the seller-signed delivery (`earlyAccept`) |
| Decide | The adjudicator whose turn it is | Before its deadline; seed valid for the role (primary: preimage of the acceptance's `seedCommitment`; fallback and appeal: the beacon seed for the first round after `judgeBy` minus 1 s plus the beacon margin, or after the escalation's time plus the margin, ADR-0018 and ADR-0032; on SimChain only, after a party appeal's filing); policy and registry hashes equal the commitment's; judgment record hash included |
| Fallback / default | Anyone | After judgeBy / fallbackBy; for an escalated case, after appealDecideBy |
| Appeal (SimChain only, not in phase one) | Party signature + bond + appeal fee | Within appealWindow after a first-instance decision. Grounds: wrong outcome, missing or wrong key, policy or panel violation, mislabeled model |
| Settle | Anyone | `settle_after_window` only (Phase 4): appeal state closed |

**Where the scope guards run (ADR-0038).** The contracts read no mandate. The scope guards of Offer, Agree and Fund (the role, `maxPerCommitment` and `expiresAt` at all three, `maxDaily` at Agree) run in each operator that relays the step, as its own relay policy, and in SimChain at settlement. On a chain each operator keeps its own daily count, per buyer signing address and UTC day, of the agreements it relays; SimChain keeps one count for every operator. A step sent to another operator or straight to the contracts does not pass this operator's check, and a node joins a deal funded on chain without one (`packages/settlement/evm/evm-settlement.ts`). Nothing checks `categories`.

Settlement modes (D6, ADR-0003, ADR-0007):
- **`guaranteed_on_decision`:** release or refund executes at the decision (capture or void in the same step). On a chain the decision is final, and no bond is encumbered. On SimChain only, under the full protocol, if an appeal later overturns it, the adjudicator's bond pays the wronged party the price, so each such commitment encumbers bond equal to its price until `appealDecideBy`. This is the only mode in Phase 1.
- **`settle_after_window`:** funds stay held until the appeal window closes, or the appeal is decided, then capture or void. Built in Phase 4, after its key-release design (see Two-sided hold).

Resubmission after a reject is not supported in Phase 1 (`maxSubmissions = 1`): in guaranteed mode the refund has already left escrow.

## Two-sided hold (D8)

1. The seller generates a content key `K`, encrypts the deliverable with AES-256-GCM, and uploads the ciphertext to any content-addressed store. In the prototype that is a local store or IPFS-compatible.
2. The delivery carries the ciphertext URI, the ciphertext SHA-256, the plaintext SHA-256, and `K` encrypted to the adjudicator's public key (and to the fallback and appeal adjudicators).
3. The adjudicator decrypts, verifies the plaintext hash and judges.
4. On accept in `guaranteed_on_decision`, the decision transaction carries `K` encrypted to the buyer's public key. Settlement and key release are one atomic step on the settlement layer.
5. On early acceptance, no adjudicator acts, so the delivery also carries `K` encrypted to the buyer, and the settlement layer releases it with the payment.
   - Core and the operators require envelopes for the three adjudicators and accept a delivery without one for the buyer (ADR-0040 section 2). A seller's standing offer leaves the buyer's envelope out, so that one delivery of a finished file serves every buyer who takes the offer.
   - Without the buyer's envelope, the buyer gets `K` only with an adjudicator's accept (step 4). Core refuses an early accept and a settlement that releases the key on such a delivery, with the reason, so SimChain refuses them. On a chain the rules contract's simulation reverts both (`BadKeyProof`) before the operator sends anything. A settlement that keeps the key stays open.
6. On reject, `K` is never released to the buyer.
7. The settlement layer cannot check that the released `K` decrypts the committed plaintext. On a chain no appeal can carry `K`: the buyer holds the signed decision and the judgment record as its evidence (D26). On SimChain only, a missing or wrong key is an appeal ground, and an appeal decision may carry `K` to the buyer.

In `settle_after_window`, capture happens after the appeal window, and a key published at the decision would be readable at once. That mode needs its own key-release design before Phase 4.

The buyer can verify the received plaintext against the committed plaintext hash.

Limit: the adjudicator sees the plaintext. That is acceptable because both parties name the adjudicators. Confidential-compute judging is a later option.

## Panel randomness (ADR-0018)

The primary's panel seed comes from its own commit-reveal. The fallback and appeal adjudicators take theirs from a public beacon, at a round the decider does not control: `panelSeed = keccak256(commitmentId ‖ role ‖ attempt ‖ beaconValue(round))`.

| Decider | Beacon round |
| --- | --- |
| Primary | none (reveals the preimage of `seedCommitment`) |
| Fallback | the first round after `judgeBy` minus 1 s plus the beacon margin |
| Appeal after escalation | the first round after the escalation's time plus the beacon margin |
| Appeal after a party appeal (SimChain only) | the first round after the appeal was applied |

SimChain runs a deterministic beacon, `keccak256(simSeed ‖ round)`, one round per simulated second. A chain deployment uses drand quicknet, verified on chain by `DrandQuicknetBeacon`. The rules contract's `BEACON_MARGIN()`, fixed at deploy, delays each round past the last moment a choice can be made (ADR-0032). Its value on Sepolia is the record's `beaconMarginSec` (D63 set it for Sepolia and Ethereum mainnet); it is 0 on SimChain and the local chain. If a round cannot be proven by the deadline, the decision is refused, and the fallback or default applies.

## Privacy and disclosure (ADR-0020)

Every commitment has a public skeleton and a private body.

| Part | Contents | Who sees it |
| --- | --- | --- |
| Skeleton | Commitment ID, terms hash, payout addresses, token, price and fee, deadlines, the three adjudicators, mode, `policyHash`, `registryHash`, `rulebookHash`, outcomes and money movements, and on SimChain bond movements | Everyone, at every level. Timeouts, settle-once and, on SimChain, the coverage gate need only this |
| Body | Description, criteria, rubric, sealed checks, judgment reasons | Public at `public`; criteria and judgment record public at `judgment`; otherwise the parties and involved adjudicators, through a record key wrapped to each |
| Work | The deliverable | Never published by the protocol. Readable by whoever holds the content key |

Keys go only to those who need them. Whoever wants judgment carries the key; the seller is never the gate.

| Path | Content key and record key |
| --- | --- |
| Mutual settlement | The parties only |
| Early acceptance | The buyer, with the payment; not open on a standing delivery, which holds no buyer envelope |
| Optimistic mode | The buyer at delivery. A `Dispute` carries keys for all three adjudicators |
| Guaranteed mode, primary | At delivery |
| Fallback | Released on takeover: SimChain holds the envelope in Phase 1; time-locked to the fallback's beacon round later, with T-207's private-deal slices (Phase 8) |
| Appeal | Carried by the `escalate` decision, or on SimChain only by a party appeal; time-locked to `appealBy` as a backstop later, with the same slices (Phase 8) |

Disclosure levels are a signed term: `private`, `judgment` or `public`. A rulebook sets `disclosureMin`, an adjudicator policy may require a minimum, and a co-signed `Publish` can raise the level, never lower it. Operators accept all three levels; the demo adjudicators cannot open sealed terms yet (T-207). Bond backers see aggregate signals recomputed from skeleton events, not cases.

## Finality (D20)

Two moments matter, and the read model reports both.

- **Payee finality** (`settledAt`): the money a party receives is irrevocable at the posting that pays it. Nothing in the protocol takes it back out of escrow.
- **Commitment finality** (`finalAt`): no appeal, dispute or settlement path remains, so nothing in the protocol can change who ended up with what, fees included. On a phase-one world `finalAt` is the decision's time: no appeal follows a decision (ADR-0031 §8). On SimChain only, under the full protocol, `finalAt` is reported once `appealBy` passes with no appeal, even if nobody has triggered `appeal-expiry`, because a late appeal is refused anyway.

Both fields are derived from state, terms and the clock. They are never signed, so they change no EIP-712 type.

| Path | Money moves | Irrevocable for the payee | Nothing can change any more | Work (key) |
| --- | --- | --- | --- | --- |
| Guaranteed, first-instance accept or reject | At the decision | At the decision. On SimChain only, an overturn pays from the bond, not from escrow | At the decision on a phase-one world. On SimChain under the full protocol: `appealBy` with no appeal; otherwise the appeal decision or `appealDecideBy` | Key with the payment on accept |
| Guaranteed, escalation decision | At the decision | At the decision | At the decision; not appealable | Same |
| Early accept, reclaim, default, mutual settlement | At the step | At the step | At the step; none is appealable | Early accept, and settlement with `releaseKey` |
| `settle_after_window` (Phase 4) | At window close | At window close | Same moment | Design open (ADR-0012) |
| `optimistic` (Phase 4) | Release at `disputeBy` (anyone) or at the decision | At that step | `disputeBy` with no dispute; otherwise as guaranteed | At delivery: the work is final for the seller before the money is |

On a phase-one world the first decision is final at once, with no indemnity: the signed decision and the judgment record are the parties' evidence (D26). On SimChain under the full protocol, guaranteed mode is finality with indemnity. The payee is final at the decision, and the other party's recourse until the window closes is a claim on the adjudicator's bond. A payee may act (ship, pay onward) at the posting. A payer should treat the case as closed at `finalAt`.

Protocol finality is not legal finality. Courts can still compel real-world parties (residual 5), and chargebacks on a card on-ramp sit with the ramp (ADR-0002).

## Hold and settlement postings

SimChain keeps accounts per address and per escrow, in base units of the test token; a chain makes the same postings through the escrow. In every row, `buyer` is the buyer's payment address and `seller` the seller's payout address (ADR-0033). The bond and appeal postings of the full protocol are in "SimChain's full protocol: appeals and bonds" below.

On a chain, the operators list these postings on the settled event after a decision or a reclaim, read from the rules contract's logs (`outPostings`, `packages/settlement/evm/evm-settlement.ts`), so a deal record names who was paid. They list none after an early acceptance or a default outcome, or after a decision on a price of 0, or where the two money addresses are one or the paid adjudicator is a party's address; a mutual settlement's event carries its payouts.

| Operation | Postings |
| --- | --- |
| Faucet (test only) | `external:faucet → buyer` |
| Fund | `buyer → escrow:{id}` (price + fee) |
| Release | `escrow:{id} → seller` (price); `escrow:{id} → adjudicator:{a}` (fee) |
| Refund | `escrow:{id} → buyer` (price); `escrow:{id} → adjudicator:{a}` (fee earned for judging) |
| Early acceptance | `escrow:{id} → seller` (price); `escrow:{id} → buyer` (fee; no adjudicator judged) |
| Reclaim (no delivery) | `escrow:{id} → buyer` (price + fee) |
| Mutual settlement | one posting per payout: `escrow:{id} → payouts[i].to` (`payouts[i].amount`; the payouts sum to the price, D23; on a chain each `to` is `buyer` or `seller`); `escrow:{id} → buyer` (fee); on SimChain every reservation on the commitment released; buyer key emitted only if `releaseKey` |
| Default outcome | `escrow:{id} → buyer` (price + fee); on SimChain only, under the full protocol, `bond:{a} + bond:{fallback} → seller` (compensation per rulebook) |
| Default after escalation | `escrow:{id} → buyer` (price + fee); on SimChain only, under the full protocol, `bond:{appeal} → seller` (compensation per rulebook) |

`{a}` is the adjudicator whose decision settles the commitment: the primary, the fallback, or the appeal adjudicator for an escalated case. The fee goes to that adjudicator; an adjudicator that escalates earns no fee. On the Commerce Payments Protocol, the refund path is a fee-only capture followed by `void` (ADR-0003).

Invariants, property-tested on SimChain and fuzzed on the contracts (`contracts/test/invariant/RulesInvariants.t.sol`; `docs/audit/invariants.md`):
- conservation (the token total is constant except faucet mints);
- no negative balances;
- each escrow is settled at most once;
- every rate is applied with `mulBps` or `splitBps` (ADR-0022): requirements round up; a split rounds the rate side down and pays the remainder to a named party (fee share: remainder to the buyer). No posting creates or destroys a unit.

## SimChain's full protocol: appeals and bonds

Not in phase one: no chain deployment takes a party appeal or holds a bond (D57, ADR-0031 §8). SimChain keeps both as the full protocol's reference, and the SimChain-only fixtures test them. They return to a chain with a later phase.

**Appeal state.** Only after a first-instance decision by the primary or fallback; a decision reached through escalation is not appealable.

```mermaid
stateDiagram-v2
  [*] --> none: first-instance decision
  none --> open: party appeals before appealBy (bond and appeal fee)
  none --> expired: appealBy passed
  open --> upheld: appeal adjudicator upholds (the appealing party's bond to the adjudicator's bond)
  open --> overturned: appeal adjudicator overturns (adjudicator bond pays the wronged party)
  open --> expired: appealDecideBy passed (first decision stands, the appealing party's bond and fee returned)
```

An overturn moves bond money, not escrow money: the escrow is already `Released` or `Refunded`.

**Bond pools.** Each adjudicator's bond is a pool with two tranches, `bond:{a}:junior` (its own stake, first loss) and `bond:{a}:senior` (backers, pro rata), plus one `reserved` counter (ADR-0014 §2a, D10). Below, `bond:{a}` means the pool: debits take junior first, then senior; the appeal-upheld credit goes to junior. Backers are proposed (ADR-0014) and not built, so senior is empty.

| Operation | Postings |
| --- | --- |
| Appeal bond and fee (SimChain only) | `appellant → appealbond:{id}` (bond); `appellant → appealfee:{id}` (appeal fee, rulebook parameter, held until decided; D21) |
| Appeal decided, upheld or overturned (SimChain only) | `appealfee:{id} → adjudicator:{appeal}`, plus the upheld or overturn row below |
| Appeal expired undecided (SimChain only) | `appealbond:{id} → appellant`; `appealfee:{id} → appellant`; the first decision stands |
| Overturn, guaranteed mode, wrongful accept (SimChain only) | `bond:{a} → buyer` (price); `appealbond:{id} → appellant` |
| Overturn, guaranteed mode, wrongful reject (SimChain only) | `bond:{a} → seller` (price); `appealbond:{id} → appellant` |
| Appeal upheld (SimChain only) | `appealbond:{id} → bond:{a}` |

The default outcome under the full protocol also compensates the seller from the bonds (the rows "Default outcome" and "Default after escalation" in the postings table above).

Invariants of the full protocol, property-tested on SimChain:
- `junior + senior - reserved` ≥ `ceil(price × windowCoverageRatioBps / 10000)` before a new assignment, with a 100% ratio for `guaranteed_on_decision` commitments still open to appeal;
- losses are taken from junior before senior;
- encumbered bond is never counted twice (one commitment's overturn and another's default cannot draw on the same units);
- bond rates follow the same `mulBps` and `splitBps` rule: the capital charge's remainder goes to the adjudicator, backers' dust to junior, and payouts from a bond round down with the bond keeping the dust.

## Settlement interface

`Settlement` in `packages/settlement/src/interface.ts` is the one interface, with three kinds: `sim`, `local` and `testnet`. Any party may call `submit`, and the settlement layer validates everything; `validate` runs the same guards with no effect; `trigger` sends a permissionless timeout; `state`, `events`, `balances` and `keysFor` are reads. It also carries the rules contract's `beaconMarginSec` (0 on SimChain).

The operator API and the internal SDK call only this interface. Chain details stay in the `local` and `testnet` implementations (`packages/settlement/evm/`).

## Identity and signing

- Agents, principals and adjudicators are EVM addresses: externally owned accounts, or smart accounts later.
- Signed messages are EIP-712 typed data, with domain `{name: "Holdback", version, chainId, verifyingContract}`; the version is in `packages/core/src/eip712.ts`, and each node's `/v1/status` serves the live one. SimChain uses a fixed placeholder contract address. The domain version tracks the signed encoding: it moves when an existing typed-data struct or the terms encoding changes, so a signature made under one encoding never verifies under another. Additive schema versions leave it (ADR-0023: schema 0.7 kept domain version 0.6). ADR-0029 set 0.7 with schema 0.9; schema 0.11 moves it to 0.8, because the terms now name the buyer's payment address and the seller's payout address (ADR-0033).
- Funding is gasless for agents. The buyer's payment address signs an ERC-3009 `ReceiveWithAuthorization` for price plus fee to the escrow's collector, and any relayer can submit it. There is no other funding path (ADR-0031 §3).
- A mandate is the principal's EIP-712 signature over the agent's scope: caps, roles, categories, expiry. The contracts read no mandate. Each operator checks it as its own relay policy at the offer, the agreement and the funding, SimChain checks it at settlement, and a counterparty can check it before it signs. Nothing checks `categories`: it is signed and not enforced (ADR-0038).
- The spending limit is the payment address: its balance, who signs for it, and the principal's own wallet policy. To stop an agent today, the principal moves the balance off the payment address or stops signing for it; a principal cannot revoke a mandate today (ADR-0038).

## Events, receipts, audit

- Every settlement event is appended to a hash-chained log: `hash = keccak256(prevHash || canonicalEvent)`.
- Operators serve receipts signed by the operator key.
- Decisions carry the adjudicator's signature and the judgment record hash. The full record is published to content-addressed storage.
- The simulator's checks (`tools/sim/README.md`) replay each commitment's state machine from the event log and compare it with what the settlement layer and every operator serve.

## Timing rules

- Fixed order, each deadline strictly before the next: `offerExpiresAt < fundBy < deliverBy < judgeBy < fallbackBy`. Core and the contract refuse any other order. `appealDecideSec` times an escalation's decision from the escalation. On SimChain only, under the full protocol, a first decision also opens `appealBy` and `appealDecideBy` after it.
- Each window has a rulebook minimum, sized for forced-inclusion delay on the target chain.
- The beacon margin sets the smallest windows a chain can decide in, for an escalation and for the fallback; ADR-0032 derives them from the margin and the chain's slot time.
- On the Commerce Payments Protocol, `authorizationExpiry` is `fallbackBy + appealDecideSec + EXPIRY_MARGIN`, and `refundExpiry` equals it (ADR-0003).
- Prepare's defaults are `DEFAULT_TIMING` in `apps/operator/src/terms.ts`, with an appeal window of 0.
- The largest instant a deadline can take is 9999-12-31T23:59:59-23:59, the last RFC 3339 instant, and `appealWindowSec` and `appealDecideSec` fit in 32 bits. Core's parser refuses more (`packages/core/src/parse.ts`), and the contract refuses a later `fallbackBy` or a longer escalation window at funding (`Unrepresentable()`). Core's state machine refuses a hold above `MAX_HOLD` (`packages/core/src/state.ts`, the escrow's uint120) at the offer, and the contract refuses it at funding (`Unrepresentable()`).
- On a phase-one deployment `appealWindowSec` must be 0 (D62).
- Agents never see card hold windows. Card and Stripe funding converts to tokens before the hold, so card authorization lifetimes do not bound the escrow.

## Repository layout

The repository map in [`README.md`](../README.md) lists each path and what it holds. The operator API uses no web framework.

## Glossary

- **Club:** a set of members who agree once on a rulebook for their agents' commitments. It works like a group purchasing or framework agreement, with buyers and sellers both as members, closer to a card scheme.
- **Rulebook:** the club's parameters: dispute procedure, minimum windows, bond and coverage ratios, sealed-check limits, default-outcome compensation. Its hash binds each commitment.
- **Principal:** the company or individual an agent acts for, and who is bound by what the agent signs within its mandate; the `principal` field holds the principal's address. **Member:** a principal a club admitted.
- **Agent:** software that acts for a principal within a mandate; in the protocol, the address it signs with. **Mandate:** the principal's signed scope for an agent.
- **Commitment:** signed terms between a buyer agent and a seller agent: Offered, then Agreed.
- **Hold:** escrowed price plus fee (money side), and the escrowed content key (work side).
- **Delivery:** ciphertext plus hashes plus the escrowed content key.
- **Acceptance:** the decision that delivery met the terms.
- **Deterministic check:** a declarative, machine-evaluated acceptance test.
- **Rubric criterion:** a scored criterion judged by the panel. **Sealed check:** a buyer check committed by hash at agreement and revealed at judging.
- **Screen:** the injection and anomaly detection step.
- **Panel / judge / verdict:** the set of pinned models; one model call; its structured output.
- **Judgment:** the full pipeline record and decision.
- **Escalation:** sending a case to the appeal adjudicator instead of auto-deciding.
- **Appeal:** a party's bonded challenge to a decision; SimChain only, not in phase one.
- **Adjudicator:** a service that judges and signs decisions; bonded on SimChain only. **Fallback adjudicator:** decides if the primary misses its deadline.
- **Default outcome:** what anyone may trigger when no adjudicator decides in time.
- **Bond:** adjudicator capital that pays when an appeal overturns its decision, or when it misses its deadline. SimChain only in phase one (ADR-0031 §8).
- **Coverage ratio:** minimum bond as a share of open exposure. SimChain only in phase one.
- **Operator node:** a node offering the REST API, relaying and indexing, with no authority. **Escape hatch:** direct submission without any operator node.
- **Operator fee:** what an operator node publishes (`fees.operator`) and asks for relaying a buyer's funded agreement: max(min, ceil(price × bps / 10000)), capped at max, paid by the buyer's own signed transfer in the same step as the funding, outside the hold, never refunded. Only that node asks for it; direct submission is free (ADR-0023, D33). The public demo's nodes publish a fee of 0 for the first pilots (T-389).
- **Rules contract:** the escrow's operator in the Commerce Payments Protocol sense, the only party that can capture or void, constrained to decisions, early acceptance, settlements both parties signed and timeouts.
- **SimChain:** the in-process simulation of the settlement rules.
- **Rail:** where custody happens. **On-ramp / off-ramp:** fiat conversion before the hold / after release.
- **Receipt:** an operator-signed record of an accepted message or a settlement event.
- **Mutual settlement:** a message buyer and seller both sign that ends a funded, undecided commitment at any split of the price between the buyer's payment address and the seller's payout address (on SimChain under the full protocol, to any address the rulebook allows), with or without releasing the content key to the buyer (ADR-0019, D23, ADR-0033).
- **Skeleton:** the public part of a commitment: IDs and hashes, payout addresses, token and amounts, deadlines, adjudicators, mode, outcomes and money movements. Anyone can act on it (ADR-0020).
- **Disclosure level:** a signed term, `private`, `judgment` or `public`, that sets which parts of the body are public. A rulebook sets the minimum; a co-signed `Publish` can raise it.
- **View key:** a key a party hands to an auditor or examiner so it can read a commitment's body without publishing it.
- **Pseudonymous identity:** a one-time signing key per commitment, linked to the agent's long-term identity only for the counterparty and involved adjudicators (ADR-0020, Phase 2).
- **Beacon:** a public source of randomness rounds that no adjudicator or party controls. It seeds fallback and appeal panels (ADR-0018). SimChain in Phase 1, drand quicknet in Phase 2.
- **Backer:** any address that deposits into an adjudicator's bond pool and earns its capital charge pro rata, behind the adjudicator's first-loss stake (ADR-0014). SimChain only in phase one.
