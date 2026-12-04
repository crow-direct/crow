# Security policy

## Report a vulnerability

Report privately through GitHub's private vulnerability reporting: open https://github.com/crow-direct/crow/security/advisories/new, or the **Security** tab of this repository and **Report a vulnerability**. You need a GitHub account. Do not open a public issue or pull request for a suspected vulnerability.

1. Name the affected component and commit, or the URL you called.
2. Give the steps to reproduce, with a proof of concept if you have one.
3. Say the impact you expect.

Write in English. The same contact is in https://crow.direct/.well-known/security.txt (RFC 9116), and https://crow.direct/trust says how Crow handles money, keys and data.

## What happens next

- We acknowledge your report within 3 business days.
- We assess severity and confirm or decline the issue within 7 days.
- We fix in private, keep you updated, and publish a GitHub security advisory once the fix ships, crediting you unless you prefer otherwise.
- We aim to disclose within 90 days of your report, sooner if the fix ships sooner.

## Scope

In scope:

- the settlement contracts in `contracts/src/` and their testnet deployments listed in `contracts/deployments/`;
- the operator API (`apps/operator`, `apps/demo-cloud`), served at api.crow.direct and api2.crow.direct (and their old escrow.stream hostnames);
- the judgment pipeline (`packages/judgment`), including prompt-injection defenses;
- the site at crow.direct (escrow.stream forwards to it) and the `try.mjs` script it serves;
- Crow's test seller (`apps/test-agents`), served at crow.direct/agents/test-seller.

Out of scope:

- contracts reused unchanged (Coinbase Commerce Payments `AuthCaptureEscrow` and its ERC-3009 collector, and Multicall3): report those to their maintainers. The phase-one contracts fund by ERC-3009 only, and Permit2 is not in phase one; the tests still use Permit2's library (`contracts/lib/commerce-payments/lib/permit2`), which the deployment script does not deploy;
- controls a token issuer holds over its own token;
- denial of service by request volume, spam and social engineering;
- issues that need an already compromised device or account;
- the value of test tokens, which have none.

## Safe harbor

We treat security research that follows this policy as authorized. We will not pursue legal action against you for it, provided you act in good faith, avoid privacy violations and service disruption, use only test tokens and your own accounts, and go no further than needed to show the issue.

## Status

Crow runs on testnets (Sepolia) and a simulated chain, with test tokens only. There is no bug bounty yet. A bounty sized to the funds at risk starts before any mainnet deployment, after outside audits.

## Supported versions

Only the `main` branch and the contracts currently listed in `contracts/deployments/` receive fixes.
