# The Holdback Protocol: standards

- **For:** `protocol.md` v0.20011.
- **Status:** Informative. This document is not part of the protocol. It lists the external standards the protocol and its EVM binding use, and the ones the reference implementation chose on its own.

`protocol.md` asks for properties, such as a hash secure by current industry standard. A binding names the standard that meets each property. So a standard in sections 2 and 3 below can be replaced by a later binding without changing `protocol.md`; a standard in section 1 cannot.

## 1. Standards the core names

| Standard | Used for | `protocol.md` |
| --- | --- | --- |
| BCP 14: RFC 2119, as clarified by RFC 8174 | The requirement keywords MUST, SHOULD and MAY | 1 |
| RFC 8785, JSON Canonicalization Scheme | The canonical form of a body before its body hash | 5.5 |
| RFC 8259, JSON | The format of the bodies the terms bind by hash (implied by RFC 8785) | 5.5 |

Everything else in the core is a property a binding meets:

| Property in `protocol.md` | Section |
| --- | --- |
| A domain-separated typed signature | 5.3 |
| Program-account authorization | 5.2 |
| A collision-resistant structure hash and body hash | 5.4, 5.5 |
| A content hash secure by current industry standard | 5.6 |
| Authenticated encryption and a key-sealing scheme secure by current industry standard, recorded in each delivery | 8.2 |
| A funding authorization anyone can relay | 5.7 |
| A verifiable public randomness beacon | 5.10 |
| Encryption of the work under a fresh content key, and a key sealed to each recipient | 8.1, 8.3 |
| An atomic step for a replacement, where the binding offers one | 7.6 |
| A public, append-only event log anyone can read and filter by commitment ID | 5.13, 6.10 |

## 2. Standards the EVM binding names

| Standard | Used for | `protocol.md` |
| --- | --- | --- |
| Ethereum Virtual Machine, as specified by the Ethereum execution specifications | The settlement platform | 11.1 |
| EIP-155, chain ID | The network identifier in the signing domain | 5.3, 11.1 |
| EIP-712, typed structured data hashing and signing | Typed signatures, the domain `{name, version, chainId, verifyingContract}`, and the structure hash (`hashStruct`) | 5.3, 5.4, 11.1 |
| ECDSA over secp256k1 (SEC 1 and SEC 2) | Signatures by accounts without code | 5.2, 11.1 |
| ERC-1271, standard signature validation for contracts | Signatures by program accounts | 5.2, 11.1 |
| Keccak-256 (the original Keccak padding, not FIPS 202 SHA3-256) | The body hash, and EIP-712's hashing | 5.5, 11.1 |
| SHA-256 (FIPS 180-4) | The content hash of plaintext and ciphertext | 5.6, 11.1 |
| AES-256-GCM (NIST SP 800-38D) | Authenticated encryption of the work under the content key | 8.2, 11.1 |
| `x25519-xsalsa20poly1305`, the NaCl box construction (X25519 key agreement with XSalsa20-Poly1305) | Sealing the content key to each adjudicator and to the buyer | 8.2, 11.1 |
| ERC-20 | The settlement token | 5.1, 11.1 |
| ERC-3009, transfer with authorization (`ReceiveWithAuthorization`) | One funding authorization, for tokens that implement it | 5.7, 11.1 |
| Permit2 (Uniswap Labs), `permitWitnessTransferFrom` with a witness, https://github.com/Uniswap/permit2 | The other funding authorization, for every ERC-20, after a one-time approval of the canonical Permit2 contract; in the v0.2 reference contracts, not in phase one | 5.7, 11.1 |
| Commerce Payments Protocol, `AuthCaptureEscrow` and its ERC-3009 collector | Custody in the phase-one contracts, with the settlement program as the escrow's only operator; the v0.2 contracts hold custody themselves | 5.8, 11.1 |
| drand quicknet beacon, scheme `bls-unchained-g1-rfc9380`: BLS signatures on BLS12-381, hashed to G1 per RFC 9380 | The public randomness beacon for the fallback's and the appeal adjudicator's seeds | 5.10, 7.3, 11.1 |
| EIP-2537, BLS12-381 precompiles (in the Prague upgrade) | Verifying a beacon round on chain | 5.10, 11.1 |
| Solidity event ABI: logs with indexed topics, the commitment ID first | The public event log | 5.13, 6.10, 11.1 |
| Unix time in seconds, as `uint64` | The clock and the deadline width; no calendar limit beyond the integer's | 5.9, 6.6, 11.1 |

## 3. Choices of the reference implementation

The reference implementation (https://github.com/rafaeldavid/crow) uses these. `protocol.md` does not require them; another implementation may choose others that meet the same properties.

| Standard | Used for |
| --- | --- |
| AES-256-GCM (NIST SP 800-38D) | Also the sealed private terms, around the seed |
| Multicall3 | Making a replacement atomic on an EVM chain |
| Solady `SignatureCheckerLib` | Checking ECDSA and ERC-1271 signatures in the settlement contract |
| RFC 6901, JSON Pointer | Locating values in a delivery for deterministic checks |
| ECDSA P-256 and Ed25519 (RFC 8032) | Deterministic checks that verify a signature inside a delivery |
| HTTP semantics (RFC 9110) and the Idempotency-Key header (IETF draft) | The operator API around the protocol |
| RFC 3339 timestamps | The operator API's time format; its four-digit years limit the API, not the protocol |

## 4. Events beyond the chain

These suit the operator API and other services around the protocol. The reference implementation does not use them yet; they are the recommended standards for an implementation that adds them.

| Standard | Used for |
| --- | --- |
| CloudEvents 1.0 (CNCF) | The envelope for webhooks and event streams, so agents meet one shape |
| Standard Webhooks | Signing and verifying pushed notices |
| OpenTelemetry | An operator's own telemetry, kept apart from deal events |
| A hash-chained log, each entry hashing the one before | Making an operator's event feed tamper-evident; the reference keeps one today |

## 5. ERC-8183, the agent job-escrow draft

ERC-8183 ("Agentic Commerce", Draft, read on 2026-11-30 at https://eips.ethereum.org/EIPS/eip-8183) asks implementations to emit job events (a SHOULD). Its jobs are numbered by a `uint256 jobId`; a Holdback deal is named by a `bytes32` commitment ID, so the events are not the same. A tool built for ERC-8183 can follow a Holdback deal through this mapping:

| ERC-8183 event | Holdback event |
| --- | --- |
| `JobCreated`, `JobFunded`, `BudgetSet` | `Funded` |
| `ProviderSet` | none: the seller is fixed in the terms |
| `JobSubmitted` | `Delivered` |
| `JobCompleted` | `Decided` with outcome accept, or `Accepted` |
| `JobRejected` | `Decided` with outcome reject |
| `JobExpired` | `Closed` with stage `Refunded`, after a reclaim |
| `PaymentReleased`, `Refunded`, `EvaluatorFeePaid` (reference contract only) | `Paid` |

## 6. Gaps

None open. Encryption strength and the sealing scheme became required properties in v0.20007 (`protocol.md` 8.2).
