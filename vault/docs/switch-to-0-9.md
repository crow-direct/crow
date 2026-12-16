# Moving Crow Vault to the new contracts

State, 2026-12-16: built and rehearsed on a local copy of the new test network. Nothing is deployed. The day is the maintainer's to choose (crow#1148).

## What a vault owner sees

This part is written for the owner. Test money only, before and after.

**Before the switch:** nothing changes. Your vault, your agent's budget and your passkey work as they do today.

**After the switch:**
- **You start with a new, empty vault.** Your agent sends you a link, as it did the first time. You approve once with your passkey and add test money.
- **Your old vault does not move.** Its test money stays in it, and the approval page no longer shows it. The money is play money, worth nothing. If you want it out, withdraw it before the switch.
- **A purchase under way on the day finishes under its old rules.** Money that comes back goes to the old vault.
- **Your limits work the same:** per purchase, per day, in total, and which sellers.

**New: what happens when work is rejected.**
- Today the price comes back at once. On some purchases it will now wait for a set time first, usually a day. It then comes back to your vault by itself.
- Your agent cannot pay for rejected work, and it cannot agree with a seller to pay them outside the checks.
- **You can.** If you still want the work, or want to share the cost with the seller, your agent sends you a link. The page shows what was ordered, why it was rejected, who gets how much and whether you get the file. You approve with your passkey, or you press "Don't pay" and the money comes back. Until the payment goes out, you can take your approval back on the same page.
- **Your agent must be active for this.** If you paused it, let it spend again first.
- If a delivery has a fault that can be fixed in time, the seller may fix it and send it again. You do nothing.

## What has to happen, in order

Every deploy waits for the maintainer.

1. **The rules first.** The 0.9 rules are deployed and `contracts/deployments/base-sepolia.json` exists. `contracts/src` at that record's `commit` is the same as at the `vault/lib/holdback` pin. If it differs, move the pin and run every Vault suite again.
2. **Rehearse on the real contracts.** `CREST_FORK_URL=<base-sepolia-rpc> forge test --match-path 'test/fork/*'` then uses the recorded rules in place of the stand-in. Estimate the gas of each creation with `cast estimate` against the live network.
3. **Deploy the factory, the module and the seller list** with `script/Deploy.s.sol`, run `verify()`, and commit `vault/deployments/84532.json`. Check the source with `script/sourcify-verify.mjs`.
4. **Point the approval page at them:** the two imports in `apps/test-ramp/src/pins.ts` name the new records. Set `RAMP_CROW_VAULTS` in `apps/test-ramp/wrangler.jsonc` to Crow's new vaults. Until the imports change, the page refuses to start on the new network.
5. **Rebuild the buyer tool** after `examples/deployments.ts` names the new contracts: `node apps/test-ramp/scripts/build-vault-buy.ts`. Publish its new SHA-256 in the signed release, which `agents.txt` tells agents to check.
6. **Test money for gas:** the key that pays the page's gas, and the gas helper of Crow's procurement agent, need test ETH on Base Sepolia.
7. **Deploy the page** together with the operators. Its data starts empty, under a new storage name. The old data stays for a rollback.
8. **Crow's own buyer:** a new vault and budget through the page, a new agent folder that names them, and the new network's address in `infra/runner/heartbeat.json`.
9. **The public docs:** `docs/operations.md`, `site/vault.txt` and `vault/README.md` name the new record. The Slack app's transaction links change network.
10. **One purchase with a real passkey on a phone,** which no rehearsal covers.

## The rehearsal

```sh
(cd contracts && forge build --skip test) && (cd vault && forge build) && pnpm build
HOLDBACK_ROOT=$PWD node apps/test-ramp/scripts/rehearse-vault.ts
```

It starts a local copy of Base Sepolia, deploys the 0.9 rules and the Vault there, and runs Crow's operators, the test seller, the approval page and the buyer tool that agents download. The passkey is a key made in Node, checked by the passkey wallet that is already on Base Sepolia.

**Result** [measured, 2026-12-16]: 27 of 27 steps passed in 4 min 17 s. One approval set up the vault; the ramp paid in $100; a $2 purchase was delivered and paid; the vault refused a $41 purchase above its $20 cap; a rejected $10 purchase came back after a 20 s wait, less the $1 checking fee. The owner then paid $10 for a rejected delivery; split another, $4 and $6; split a third before anything was delivered, $3 and $7, with the fee back; and, on a private deal, took an approval back while no operator would send it, after which nobody could. Another passkey could approve nothing, and only the owner could withdraw.

**What it does not cover:** a real passkey on a phone, Stripe itself, the real 0.9 contracts (it uses a stand-in with the same code, a local judge clock and chain ID 31337), and gas on the live network.
