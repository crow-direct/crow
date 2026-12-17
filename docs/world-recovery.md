# Recovering World, the operators' stored data

World is the one Cloudflare Durable Object behind both operators and the three judges (`apps/demo-cloud/src/world.ts`). Use this page when its stored data is lost or damaged. One person can follow it. That person needs Wrangler access to `holdback-op1` and Rafa's go-ahead.

**The money is not in World.** The contracts hold it and enforce every deadline while World is down. But a deal that no judge decides ends in a refund, also when the seller delivered good work. So time matters to sellers.

**Not rehearsed on Cloudflare yet.** Cloudflare keeps no restore history on a local machine. The steps were rehearsed against a stand-in, and everything after a restore on a local chain (2026-12-17). "The rehearsal on Cloudflare", below, closes that gap.

## The procedure

Run every command from a checkout of `main` with `pnpm install` and `pnpm build` done.

### 1. Notice

```bash
node apps/demo-cloud/scripts/world-check.ts --since 2026-12-10T00:00:00Z
```

It only reads. It compares every deal funded since that time with what the service shows, and exits 1 when they differ. Take a time before the oldest open deal.

| You see | It means |
| --- | --- |
| "The judges' addresses changed" | **World lost everything** and made new keys. `/v1/status` still answers 200, so nothing else shows it. Go to step 2 now |
| Deals are `missing` | World lost some deals, or someone restored it. Go to step 2 |
| `this world … cannot open`, `saved event … is out of order` or `a storage write failed` in the log of `holdback-op1` | World cannot read its data, or cannot write it. Go to step 2 |
| Deals are `behind` | Nothing is lost. The seller posts the delivery again (step 6) |
| Deals `differ` for more than 5 minutes | The sync is stuck. Read the log first; a restore does not help when the RPC node is the cause |

### 2. Stop

1. Pause the "deploy" workflow in GitHub Actions, or the next merge deploys in the middle of this.
2. If a deploy caused the damage, roll back both operators first (`docs/operations.md`, "To roll back by hand"). Otherwise the same code damages the restored data again.
3. Stop the service:

```bash
node apps/demo-cloud/scripts/recover.mjs stop
```

Both operators now answer 503 with "Stopped for recovery". No judge, timeout or deletion runs. The command sets the Worker secret `RECOVERY_KEY` and keeps a copy in your home folder, readable only by you. Work on from the same machine.

### 3. Choose the moment

Choose the **latest** moment before the damage. Everything World stored after it is gone, and the deals accepted after it suffer most (step 6).

```bash
node apps/demo-cloud/scripts/recover.mjs look --at 2026-12-17T09:30:00Z
```

Write down `now` and `before.bookmark`. `stored` describes the data as it is now: `meta` is `null` when everything is lost.

**Do not restore** when `meta` is there and only a few deals are wrong, but many new deals came after the damage. A restore would cost more than it repairs. Go to step 5, then handle the few deals as in step 6.

Before you restore, save the public deletion records and judgment records of deals that ended since that moment, if you still can. A restore removes Crow's copies.

### 4. Restore

```bash
node apps/demo-cloud/scripts/recover.mjs restore --bookmark <before.bookmark>
```

It prints the command that undoes it. Keep that line. Wait 10 s, then look again:

```bash
node apps/demo-cloud/scripts/recover.mjs look
```

`meta.start` must be the same as before the damage, and the open deals must be the ones you expect. If `meta` is `null`, **do not start**: the service would make new judges. Restore a later or earlier moment, or undo.

### 5. Start and check

```bash
node apps/demo-cloud/scripts/recover.mjs start
```

Wait 2 minutes, so the sync reads the chain from the restored moment. Then run step 1's command again and check that:

- it does not say that the judges' addresses changed;
- every deal still open is `ok`, `behind` or `missing`. The last two need a party (step 6);
- `https://crow.direct/agents/test-seller/health` reads `operational`, and one `node examples/try.ts` deal ends Released.

Switch the deploy workflow on again. Record the times, both bookmarks and the deals touched in the deploy records.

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

## What Cloudflare offers

Read in Cloudflare's documentation on 2026-12-17 ([SQLite storage API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api)):

- World is SQLite-backed, so Cloudflare can set its whole storage back to any moment in the last 30 days.
- **Only the object's own code can do it.** The dashboard, Wrangler and `cf` have no command for a Durable Object. `wrangler d1 time-travel` is for D1 databases only. That is why World has a recovery path.
- The documentation does not say whether the history outlives `deleteAll()`, or what happens to the object's alarm. The rehearsal finds out. It also does not say that the history outlives the deletion of the class or the Worker: treat that as final.

**The recovery path** (`apps/demo-cloud/src/recovery.ts`) exists only while the Worker secret `RECOVERY_KEY` is set. Without it, `/recovery` is an unknown route. Setting the secret takes the same Cloudflare access that a deploy takes, so the path gives nobody a new power. It never opens World, so it also works when the stored data is too damaged to open.

## The rehearsal on Cloudflare

It needs Rafa's go-ahead, because it creates a Worker. It uses no key, no chain and none of the live service's data, and refuses any other host. It takes about 15 minutes.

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

It restores to a moment, checks the data and the judges, undoes it, deletes everything stored, restores that too, and runs a whole deal. Then delete the Worker:

```bash
pnpm exec wrangler delete --name crow-recovery-rehearsal
```

Write the result and the times into this page. Rehearse again after a change to `recovery.ts` or to how World stores deals.
