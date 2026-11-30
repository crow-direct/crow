# The Holdback Protocol: standards

- **For:** `protocol.md` v0.20007.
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
| A funding authorization anyone can relay | 5.7 |
| A verifiable public randomness beacon | 5.10 |
| Encryption of the work under a fresh content key, and a key sealed to each recipient | 8.1, 8.2 |
| An atomic step for a replacement, where the binding offers one | 7.6 |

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
| ERC-20 | The settlement token | 5.1, 11.1 |
| ERC-3009, transfer with authorization (`ReceiveWithAuthorization`) | The funding authorization | 5.7, 11.1 |
| Commerce Payments Protocol, `AuthCaptureEscrow` and its ERC-3009 collector | Custody, with the settlement program as the escrow's only operator | 5.8, 11.1 |
| drand quicknet beacon, scheme `bls-unchained-g1-rfc9380`: BLS signatures on BLS12-381, hashed to G1 per RFC 9380 | The public randomness beacon for the fallback's and the appeal adjudicator's seeds | 5.10, 7.3, 11.1 |
| EIP-2537, BLS12-381 precompiles (in the Prague upgrade) | Verifying a beacon round on chain | 5.10, 11.1 |
| Unix time in seconds; RFC 3339 for the latest representable instant, 9999-12-31T23:59:59-23:59 | The clock and the deadline width | 5.9, 6.6, 11.1 |

## 3. Choices of the reference implementation

The reference implementation (https://github.com/rafaeldavid/crow) uses these. `protocol.md` does not require them; another implementation may choose others that meet the same properties.

| Standard | Used for |
| --- | --- |
| AES-256-GCM (NIST SP 800-38D) | Encrypting the work under the content key, and the sealed private terms |
| `x25519-xsalsa20poly1305`, the NaCl box construction (X25519 key agreement with XSalsa20-Poly1305) | Sealing the content key to each adjudicator and to the buyer |
| Multicall3 | Making a replacement atomic on an EVM chain |
| Solady `SignatureCheckerLib` | Checking ECDSA and ERC-1271 signatures in the settlement contract |
| RFC 6901, JSON Pointer | Locating values in a delivery for deterministic checks |
| ECDSA P-256 and Ed25519 (RFC 8032) | Deterministic checks that verify a signature inside a delivery |
| HTTP semantics (RFC 9110) and the Idempotency-Key header (IETF draft) | The operator API around the protocol |

## 4. Gaps

- **Encryption is not named as a property.** `protocol.md` requires the work to be encrypted under a fresh content key (8.1), but does not say how strong the encryption must be. A rule like the content hash's, "authenticated encryption secure by current industry standard, named by the binding and recorded in each delivery", would close it. The delivery already records its cipher (`cipher`, section 13).
- **The key-sealing scheme is not recorded per recipient as a requirement.** The delivery's `adjudicatorKeys` carries a `scheme` field (section 13), but `protocol.md` does not require one.
