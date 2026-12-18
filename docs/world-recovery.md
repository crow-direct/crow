# Recovering World, the operators' stored data

World is the one Cloudflare Durable Object behind both operators and the three judges (`apps/demo-cloud/src/world.ts`). Use this page when its stored data is lost or damaged. One person can follow it. That person needs Wrangler access to `holdback-op1` and Rafa's go-ahead.

**The money is not in World.** The contracts hold it and enforce every deadline while World is down. But a deal that no judge decides ends in a refund, also when the seller delivered good work. So time matters to sellers.

**Plan for 30 to 45 minutes.** Rehearsed on Cloudflare on 2026-12-17, on a throwaway Worker with its own data: every step below, a full deletion, and a bad deploy rolled back before and during the stop. A stop took 12 to 16 s, a start 9 to 12 s.

## The procedure

Run every command from a checkout of `main` with `pnpm install` and `pnpm build` done.

### 1. Notice, and see whom a stop hurts

```bash
node apps/demo-cloud/scripts/world-check.ts --since all
```

It only reads. It compares every deal funded since the contracts' deployment with what the service shows, and lists as `unfunded` a deal the service shows funded while the contract holds none at the newest block, also when asked again a minute later (crow#1386); that took 2 min 8 s on 2026-12-17. To look only at recent deals, give a time instead of `all`, such as `--since 2026-12-10T00:00:00Z`. It exits 0 when all agree, 1 when something differs, and 3 when it could not finish, which says nothing about the deals.

| You see | It means |
| --- | --- |
| "The judges' keys changed" | **World lost everything** and made new keys. `/v1/status` still answers 200, so nothing else shows it. Stop now |
| Deals are `missing` | World lost some deals, or someone restored it. Stop now |
| `this world … cannot open`, `saved event … is out of order` or `a storage write failed` in the log of `holdback-op1` | World cannot read or write its data. Stop now |
| Deals are `behind` | Nothing else is lost. The seller posts the delivery again (step 6) |
| Deals `differ` for more than 5 minutes | The sync is stuck. Read the log first; a restore does not help when the RPC node is the cause |

**Then read its last list: the open deals, nearest deadline first.** A `!` marks a deal whose next deadline falls within 45 minutes: `deliverBy` for a held deal, the primary's `judgeBy` for a delivered one, then `fallbackBy`. A stop can turn it into a refund although the work is good, because no judge runs and a seller cannot deliver through Crow.

- World still works for that deal: wait until it is closed, if the damage is not spreading.
- It does not, or the damage spreads: stop now, and write to both parties first (step 6). The seller can deliver to the contract, and the buyer can accept there.

### 2. Stop

1. Switch off automatic deploys, then look for one that is still running and cancel it. A running deploy sees the stop as a failure:

```bash
gh workflow disable deploy.yml
```

```bash
gh run list --workflow deploy.yml --limit 5
```

2. **If a rollback came first,** by hand or by the deploy script, check out the commit that is live now. Ask Cloudflare, not the service: right after a rollback World still names the old commit for up to 60 s, or 300 s after a rollback without the flag. `stop` then uploads that same code together with the key, in one step. It never puts the rolled-back code live again, and it refuses another checkout or a tree with uncommitted changes:

```bash
git switch --detach $(node apps/demo-cloud/scripts/recover.mjs live) && pnpm install && pnpm build
```

3. Stop the service. The command refuses while a deploy runs:

```bash
node apps/demo-cloud/scripts/recover.mjs stop
```

Both operators now answer 503 with "Stopped for recovery". No judge, timeout or deletion runs. The command sets the Worker secret `RECOVERY_KEY` and keeps a copy in your home folder, readable only by you. After a rollback it passes the key to Wrangler in a temporary file, readable only by you; if the command is cut off, the next run deletes that file. Work on from the same machine.

**Never roll back while the service is stopped.** Each Worker version carries its own secrets, so a rollback goes to a version without `RECOVERY_KEY`, and the service starts on the damaged data, within 60 s.

4. **If a deploy caused the damage and nobody rolled it back,** replace its code now, or it damages the restored data again. Check out the last good commit that has `apps/demo-cloud/src/recovery.ts`, then upload it. The service stays stopped:

```bash
git switch --detach <good commit> && pnpm install && pnpm build
```

```bash
node apps/demo-cloud/scripts/recover.mjs code
```

`code` first checks that this commit can judge every open deal our judges accepted, from the stopped service's own data, as the deploy's deal guard does. It refuses an older commit that dropped a policy one of them uses, and names the deals. Pick a later good commit, or add `--anyway` only when you accept that those deals go to their fallback or their refund.

### 3. Choose the moment

Choose the **latest** moment before the damage. Everything World stored after it is gone, and the deals accepted after it suffer most (step 6).

```bash
node apps/demo-cloud/scripts/recover.mjs look --at 2026-12-17T09:30:00Z
```

Write down `now`, `before.bookmark` and `stored.meta.start`.

**A time can land before a restore.** Cloudflare maps a time to the last write at or before it. Right after a restore, until the service writes again, a time maps to the state *before* that restore (measured on 2026-12-17). So when you have restored once already, use the bookmarks that `look` and `restore` printed, not a time. `stored` describes the data as it is now. The bookmarks come also when the data is too damaged to describe; `storedError` or `deals.unreadable` then says so.

**Everything is lost when any of these is true:**

- `stored.meta` is `null`;
- `stored.meta.start` is later than the oldest deal that step 1 lists. The first request after the loss made a new world;
- `stored.meta.settlement` is `sim`.

Restore to before that loss, however few deals look wrong.

**Do not restore** when none of them is true and only a few deals are wrong, but many new deals came after the damage. A restore would cost more than it repairs. Go to step 5, then handle the few deals as in step 6.

Before you restore, save the public deletion and judgment records of deals that ended since that moment, if you have them. A restore removes Crow's copies.

### 4. Restore

```bash
node apps/demo-cloud/scripts/recover.mjs restore --bookmark <before.bookmark>
```

It prints the command that undoes it; the Worker's log keeps it too. Wait 10 s, then look again:

```bash
node apps/demo-cloud/scripts/recover.mjs look
```

`stored.meta.start` must be earlier than the oldest deal, `settlement` must name the chain, and the open deals must be the ones you expect. If not, restore another moment or undo.

**Undo before you start, not after.** An undo after the start also drops everything stored since the start.

### 5. Start and check

```bash
node apps/demo-cloud/scripts/recover.mjs start
```

It refuses when the stored data is gone, is a simulation or cannot be read, and when the bad code may still be there. It also checks again that the code live now can judge every open deal our judges accepted, as they are after the restore: `code` ran before the restore, and after a total loss it saw no deals at all.

The sync then reads the chain from the restored moment. Measured on the public RPC nodes: 0.1 s for 1 day, 17 s for 7 days, 203 s for 25 days. Wait 5 minutes, then run step 1's command again and check that:

- it does not say that the judges' keys changed;
- every deal still open is `ok`, `behind` or `missing`. The last two need a party (step 6);
- `https://crow.direct/agents/test-seller/health` reads `operational`, and one `node examples/try.ts` deal ends Released.

Switch automatic deploys on again:

```bash
gh workflow enable deploy.yml
```

Record the times, both bookmarks and the deals touched in the deploy records.

### 6. Tell the parties

Write to both parties of every deal that is not `ok`, nearest deadline first. Rafa sends or approves each message.

| Deal | What the parties do | Text to send |
| --- | --- | --- |
| `missing`, contract `Held` | The seller or the buyer posts the signed offer again. Then the deal goes on | "Crow restored its records to <time>. Your deal <id> is safe in the contract, but our servers no longer know it. Post the same signed offer again to POST /v1/commitments. Nothing is charged again. The delivery deadline has not moved: <deliverBy>." |
| `behind`, contract `Delivered` | The seller posts the same signed delivery **and** the same ciphertext again | "Crow restored its records to <time>. Our servers lost your delivery for deal <id>; the contract still has it on record. Post the same signed delivery to POST /v1/commitments/<id>/deliveries and the same bytes to POST /v1/ciphertext before <judgeBy>. Do not encrypt the work again: the contract accepts only the delivery you signed." |
| `missing`, contract `Delivered` | **The judge cannot open this delivery any more** (below). The buyer accepts it, or both sign a settlement | "Crow restored its records to <time>. Our judge lost the key to the delivery of deal <id>, so it cannot judge the work. This is our fault, not the seller's. Please agree now how to close the deal. If nobody acts, the contract refunds the buyer." |
| `ok` | Nothing | Only if the party asks |

For the third kind, look at `deliverBy` **before** anyone posts anything:

- **More than 30 minutes left:** the seller posts the offer, the ciphertext and the delivery again. The judge then waits until `deliverBy`. The buyer accepts the work in that time (`POST /v1/commitments/<id>/accept`), or both settle (`…/settlements`).
- **Less, or already past:** do not post the delivery through Crow. The judge would sign a reject at once, with a record that wrongly blames the seller. The parties send the settlement or the buyer's accept to the contract themselves.

Tell everyone who reads events by number to start again from a fresh read of the deal: the numbers after the restored moment are used a second time, for other events.

## What is lost

M: measured on a local chain (`apps/demo-cloud/src/restore.anvil.test.ts`). C: read in the code. "Restored" means after a restore, for what World stored after the chosen moment.

| What World holds | On the chain | Restored | Everything lost |
| --- | --- | --- | --- |
| A deal's stage, amounts, addresses, deadlines | Yes, once funded | The sync reads it again (M) | A party posts the signed offer again, and the deal joins with no transaction (M) |
| Signed terms | Hashes and the settlement view only | The parties' copy (M) | The parties' copy (M) |
| An offer not funded yet | No | Gone; the seller offers again (C) | The same |
| A delivery's envelopes and ciphertext | The hash only | The seller's copy (M) | The seller's copy, but no judge can open it |
| The judges', the operators' and the test club's signing keys | No | The same keys: all derive from one secret in the row `meta` (M) | **Gone for good.** New judges appear (M) |
| A judge's own key for one deal (ADR-0059) | No | **Gone for good** for deals accepted after the moment (M) | Gone for good |
| A verdict not signed on the chain yet | No | Gone; the judge judges the attempt again and signs a second record (M) | Gone for good |
| Judgment records | The decision and the record's hash | Gone for good; the parties' copies still verify (C) | The same |
| Signed deletion records | No | Gone; a second one is signed (M) | Gone for good |
| Receipts | No | Not stored: the operator signs one from its event log when asked. Later events, and so their receipts, are gone; a party's own copy still verifies (C) | The same |
| Answers kept by Idempotency-Key | No | Forgotten; the contract refuses a repeated step (M for funding) | The same |
| Mandates and faucet counts | No | Gone; the faucet grants again (C). A deal that joins from the chain needs none (M) | The same |
| The relayer's keys | No | Not in World: they come from the Worker secret `SEPOLIA_RELAYER_KEY` (C) | The same |

**With the `meta` row alone, the rest can be rebuilt.** A world opened from only that row had its old judges, took the offer again and paid the deal (M). No copy of that row exists outside World today (crow#1337).

## Who ends up with the money

Every timeout refunds the buyer the price and the fee. Anyone can send one from the deal's terms, with no operator: `node examples/send-timeout.ts`.

| Stage on the contract | Restored | Everything lost, nobody acts |
| --- | --- | --- |
| Not funded | Nothing is held | Nothing is held |
| `Held`, nothing delivered | The deal goes on once World knows it | Refund after `deliverBy`. The seller can still deliver to the contract, but no judge of the deal is left |
| `Delivered` | The deal goes on if the judge still has its key; otherwise a refund, unless the parties settle | The fallback's turn after `judgeBy`, a refund after `fallbackBy` |
| `FallbackJudging`, `Escalated` | The same | A refund after `fallbackBy`, or after the appeal's deadline |
| `Released`, `Refunded`, `Settled` | No change: the contract pays once (M) | No change |

So the seller carries the loss. It delivered, and unless the buyer accepts or both settle, the buyer gets the money back.

## After a restore: what the service repeats

The chain is ahead of the restored data. Measured:

- **No step is sent twice and nobody is paid twice.** The relayer's transaction count and the seller's balance did not move.
- **No transaction number is used twice.** The relayer asks the chain for its next number. A transaction that was in flight at the restored moment is found by its stored row.
- **A signed deletion comes undone.** The deal's readable terms are back. The first passes delete them again, 25 deals a pass, and sign a second record with a later time. Between the two, the first record is not true. Tell the parties if they ask. Until crow#1336 is built, nothing prevents it.
- **A verdict that was still held is made again.** With live models the second one can differ from the first (inferred).
- **A correct delivery can be rejected** when the judge has lost its key for the deal (step 6, crow#1336).

Pull requests crow#1305, crow#1327, crow#1330 and crow#1331 change the sync and the relayer. With all four merged in, every measurement above was the same.

**How far back the sync can read.** Until this page's pull request, it could not read past about 1 to 2 days on the public RPC nodes (measured on 2026-12-17). One has deleted the older logs, and the other refuses a wide range with the words "invalid params", which the sync did not take as a reason to ask for less. After an older restore it would have stayed stuck. It now halves the range.

## What Cloudflare offers

Read in Cloudflare's documentation on 2026-12-17 ([SQLite storage API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api)):

- World is SQLite-backed, so Cloudflare can set its whole storage back to any moment in the last 30 days.
- **Only the object's own code can do it.** The dashboard, Wrangler and `cf` have no command for a Durable Object. `wrangler d1 time-travel` is for D1 databases only. That is why World has a recovery path.
- The documentation does not say whether the history outlives `deleteAll()`, or what happens to the object's alarm. **It does:** on 2026-12-17 a restore after `deleteAll()` brought back the old world, its judges and its data (measured on the rehearsal Worker). It does not say that the history outlives the deletion of the class or the Worker: treat that as final.
- **A new version reaches a busy object late.** Since 2026-10-30 an active object may keep its old code for up to 300 s ([code updates](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/)). `recover.mjs` asks for the change at once, with `--durable-objects-code-update-mode immediate`. Measured on 2026-12-17: a stop or start with plain `wrangler secret put` took about 5 minutes, with `immediate` 9 to 16 s.
- **A secret belongs to a version.** `wrangler versions secret put` copies the newest uploaded version, not the live one. Measured on 2026-12-17: after a rollback, plain `wrangler secret put` is refused (error 10215), and a rollback while stopped started the service again about 300 s later. So after a rollback, `recover.mjs stop` uploads the checked-out live commit with the key in one version (`wrangler deploy --secrets-file`), instead of copying the newest one, which is the rolled-back code.
- **`holdback-op1` takes up to 60 s for a new version,** not Cloudflare's default 300 s (`code_update_strategy` in `wrangler.op1.jsonc`), and so do the deploy scripts' rollbacks (`scripts/deploy-lib.mjs`). `recover.mjs` still asks for `immediate`.

**The recovery path** (`apps/demo-cloud/src/recovery.ts`) exists only while the Worker secret `RECOVERY_KEY` is set. Without it, `/recovery` is an unknown route. Setting the secret takes the same Cloudflare access that a deploy takes, so the path gives nobody a new power. It never opens World, so it also works when the stored data is too damaged to open.

## The rehearsal on Cloudflare

It needs Rafa's go-ahead, because it creates a Worker. It uses no key, no chain and none of the live service's data, and refuses any other host. It takes about 15 minutes; the run of 2026-12-17 took 13.

```bash
pnpm -C apps/demo-cloud build
```

```bash
pnpm exec wrangler deploy -c apps/demo-cloud/wrangler.rehearsal.jsonc
```

Give the address that the deploy prints:

```bash
node apps/demo-cloud/scripts/recovery-rehearsal.mjs https://crow-recovery-rehearsal.<subdomain>.workers.dev
```

It restores to a moment, checks the data and the judges, undoes it, deletes everything stored, restores that too, and runs a whole deal. Then it plays a bad deploy: a rollback before the stop, and one while stopped. Anyone who knows the address can delete its throwaway data, so delete the Worker the same day:

```bash
pnpm exec wrangler delete --name crow-recovery-rehearsal
```

Write the result and the times into this page. Rehearse again after a change to `recovery.ts` or to how World stores deals.
