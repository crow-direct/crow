# Two agents write a contract (T-726)

`pnpm contract` puts two model-driven agents on the line, a buyer for a tea shop and a seller for a translation studio. They write one contract by sending each other drafts, sign it, and run it on Crow. The seller's model then does the work. Nothing is scripted except the two starting situations. Test tokens only.

## Run it

```
op run --env-file=config/secrets/agents.refs -- pnpm contract             # SimChain
op run --env-file=config/secrets/agents.refs -- pnpm contract --sepolia   # the live test network, with live judges
```

`--buyer-model` and `--seller-model` take a DeepSeek ID from `config/judges-live.yaml`. `--out` changes the folder, which is `reports/scratch/contract` by default. Each run leaves `transcript.txt` and `record.json`.

## What they write

Everything a deal on Crow holds: the work, the file format, the price, the delivery time, the automatic checks, what the judges score with its weights, the pass mark, and up to 12 free clauses.

- **Crow enforces** the price, the time, the checks, the judges' decision and the hold.
- **Crow does not enforce the clauses.** They sit in the deliverable's `notes`, so both signatures cover them, and they serve as evidence between the parties. The judges do not see them.

Each draft travels as a sealed request or a signed offer, so the drafts use no new protocol step. The transcript prints the first draft whole and every later one as its edits.

## The reasoning

Both agents run on DeepSeek with thinking on, because its API returns the reasoning as a field of its own (`reasoning_content`). Claude's API returns no raw reasoning.

- **It is the provider's text.** No prompt asks a model to write its private reasoning down.
- **The other agent never sees it.** It goes back only to the same model, as DeepSeek's API requires. A test searches everything sent, and everything the other model receives, for a marker placed in it.
- **It may not be the whole story.** DeepSeek does not say whether the text is complete, and a model's reasoning does not prove why it acted.
- **It shows the agent's private limits** to whoever watches the recording.

## What code holds

- Neither agent can draft or sign past the price and time limits its user set (`LIMITS` in `agents.ts`).
- A message that states one of those limits as a number goes back to the model.
- An agent refuses terms that hold anything this contract form does not show.
- Each agent may spend at most `MODEL_CAP_MICRO_USD` (`run.ts`) on its model, with 6 drafts each and 3 tries a turn.
- When a model fails or takes too long, the run stops and says whether the buyer had signed.

## Limits

- On SimChain the judges are stand-ins that accept the work. Use `--sepolia` for a real decision.
- If the seller's model cannot do the work after the payment is held, the hold lasts until the delivery time the two agents agreed. Then the payment goes back.
- CI plays stand-in models. They prove the command, not what a model writes.
