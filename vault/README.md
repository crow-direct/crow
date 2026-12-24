# Crow Vault

Spend controls for AI agents, enforced on chain.

Crow Vault, formerly `crest`, lives in the folder `vault/` of `github.com/crow-direct/crow`, with its history and its `vault-*` tags. It was its own repository, `crow-agent-vault`, until 2026-12-04. Commit IDs from that time, the deployments' included, are the same here. Run the commands below from `vault/`.

A principal's vault holds the money. Each agent, and each agent's short-lived sub-agents, gets a grant with limits no wider than its parent's: the most per deal and per period, a total, how many deals may be open at once, approved merchants tied to their payout addresses, an expiry and a stop. Every payment is checked and counted at every level up to the principal, in the transaction that commits the money, so no agent can spend past any level above it. The principal takes back any money not yet committed and stops any agent at once.

Crow Vault knows how to pay; it knows nothing of what it pays for. A module per venue says what a payment is. The first module pays a hold in Holdback, the escrow behind Crow, whose contracts Crow Vault uses unchanged.

**State:** design and first build, on test networks only. No real money. AI security reviews only: not audited.

**Built for Holdback 0.9 and Base Sepolia, not deployed there.** On this branch the Holdback module serves the 0.9 contracts only, and the deploy script takes only Base Sepolia or a local chain (`docs/design.md`, section 21). The deployment below is the 0.8 module's and stays as it is.

**Deployed on Sepolia, a test network, since 2026-11-26: the vault as the buyer.** The addresses are in `deployments/11155111.json`. Its Holdback module takes only the vault as a deal's buyer (`VAULT_IS_BUYER`) and pays holds in the Holdback rules contract that record names. Nowhere else.
- **The code:** `main` at `8decee3`. It includes the fixes found after the stable tag `vault-stable-1`: RT-2 and SF-4 (`docs/design.md`, section 20).
- **Source verified on Sourcify:** an exact match for the runtime and the creation code of all four contracts [measured, 2026-11-26]. `node script/sourcify-verify.mjs` checks the chain against this checkout's build, and with `--submit` sends the sources through Sourcify's API v2, with no key.
- **`main` is one constant ahead of the deployed code** since the fix for finding VA-11 (`docs/audit/known-issues.md`): `CrestVault._listAllows` leaves room for two cold addresses, so a merchant list that is an account with delegated code (EIP-7702) always gets its whole 30,000 gas. Vaults from the deployed factory keep the old margin, which is safe for any list that is a contract, the default list included. A new factory carries the fix; deploying one waits for the maintainer. The Sourcify check and `verify()` for the deployed addresses run from `8decee3`.
- **No fee.** The factory charges a rate of 0 and names no sweeper (address 0), so no fee can ever be owed. A factory with a real rate needs the maintainer's sweeper address first, and is a new factory at a new address. `verify()` for this one runs from commit `8decee3`, the deployed code, with `CREST_FEE_BPS` and `CREST_FEE_SWEEPER` unset.
- **Create new vaults only from this factory.** Its address is the `factory` field of `deployments/11155111.json`. `deployments/README.md` keeps the record of every deployment, the retired ones included. A retired factory is history, not a choice for a new vault.

- `docs/design.md`: the design record and the decisions still open.
- `docs/audit/README.md`: the package for an outside audit, starting there: scope, threat model, state model, invariants mapped to tests and symbolic properties, every finding and known limit, and the recorded runs. `docs/audit/readiness.md` is the dated record of 2026-11-25 that came before it.
- `docs/research/`: the research behind it.
- `src/`: the vault, its factory and the Holdback module, with descriptions in their interface files.
- `test/`: the tests, attack tests included: each limit is proven by an attempt to break it that fails.
- `script/Deploy.s.sol`: deploys the factory, the Holdback module and the default list on Base Sepolia or a local chain, and refuses any other chain and any rules contract that is not Holdback 0.9. It asks the RPC which chain it is on, and on Base Sepolia it takes the rules contract from `contracts/deployments/base-sepolia.json`, which the rules' own deploy writes first. `run` deploys whatever is missing and checks it; `verify`, run without `--broadcast` after the deploy, checks the chain and writes `deployments/<chain id>.json`. Deploys wait for the maintainer.
  - **Gas on Sepolia.** Contract creation costs about seven times what forge's local simulation estimates, and a fork rehearsal does not show it. The first deploy needed `--gas-estimate-multiplier 900` [measured, 2026-11-19].

```sh
git submodule update --init --recursive lib/holdback
forge test
CREST_FORK_URL=<base-sepolia-rpc-url> forge test --match-path 'test/fork/*'   # the deploy rehearsal on a fork of Base Sepolia
CREST_CHAIN1_URL=<rpc-url-of-anvil---chain-id-1> forge test --match-contract DeployOnChainOneTest   # the mainnet refusal
```
