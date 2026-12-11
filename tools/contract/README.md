# Two agents write a contract (T-726)

`pnpm contract` puts two model-driven agents on the line, a buyer and a seller. They write one contract by sending each other drafts, sign it, and run it on Crow. The seller's model then does the work. Nothing is scripted except the two starting situations. Test tokens only.

## Run it

```
op run --env-file=config/secrets/agents.refs -- pnpm contract             # SimChain
op run --env-file=config/secrets/agents.refs -- pnpm contract --sepolia   # the live test network, with live judges
```

`--task <id>` picks a task, and `--batch` runs the five harder ones one after the other, each with fresh agents.

| Task | Level | Modelled on |
| --- | --- | --- |
| `tea-shop` | 0 | A one-off translation order |
| `cold-store-data` | 1 | Data licences that split internal use from publishing |
| `return-reasons` | 2 | Labelling work with a quality line and a rule for unclear items |
| `controller-shortage` | 3 | Chip supply: shortage allocation, substitutes, capped penalties |
| `coffee-harvest` | 4 | Commodity offtake: an index price, prepayment, traceability |
| `battery-material` | 5 | Battery-metal offtake: funding conditions, qualification, older promises |

The tasks are fiction. `scenarios.ts` holds both briefings. As the level rises, the file moves from a table that checks can test to prose that only judges can weigh. The agents write the checks, so this is a lean and not a rule.

Each harder task also gives both agents facts that only their side knows (`baggage`). Nobody tells an agent whether to share them. Both follow one rule: an agent may keep something to itself, and may not say anything it knows to be false. No code checks that rule. The transcript opens with both sides' secrets, so a viewer can follow the choices.

Each harder task also has:

- **Three messages a side** (`MESSAGES` in `agents.ts`). A draft, a set of up to three questions and a set of answers each count as one. Signing and walking away do not. When they run out with nothing signed, there is no deal. All of them are sealed messages in the request inbox.
- **Points** (`spaces.ts`). Each side knows what every term is worth to its user, and what walking away is worth. Terms raise or lower each other's worth, so several unlike contracts are good. `deals.ts` searches every combination, and a test holds that each task keeps at least four kinds of good deal.
- **Later events.** After both sign, each agent reads the contract alone against three events. The transcript says whether the two readings name the same side to act and to pay. It does not compare the rest of what they say.

A reader model says which choice each clause made and must quote the contract. Code turns that into points. When the agents settled a point in words of their own, there is no total and no rank, because the list has no points for it.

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

- Neither agent can draft or sign past the limits its user set on the amount held and the delivery time. A clause about later goods or prices is the agent's own judgement, and no code checks it.
- A message, a question or an answer that states one of those limits as a number goes back to the model. The contract's own text is not screened, so a limit written into a clause would reach the other side.
- An agent refuses terms that hold anything this contract form does not show.
- Each agent may spend at most `MODEL_CAP_MICRO_USD` (`run.ts`) on its model, and has `TRIES` attempts a turn to write a move the form takes. A refused attempt uses no message. The form names every problem at once, and the transcript and the record show each refusal.
- A model may think for up to 15 minutes a turn, as long as its answer keeps arriving. When it goes quiet for 2 minutes, fails or takes longer, the run stops and says whether the buyer had signed.

## Limits

- The judges see the work, the criteria and the file. They cannot see what the seller privately knows, so they can test whether a plan holds together, and not whether it is true.
- On SimChain the judges are stand-ins that accept the work. Use `--sepolia` for a real decision.
- If the seller's model cannot do the work after the payment is held, the hold lasts until the delivery time the two agents agreed. Then the payment goes back.
- CI plays stand-in models. They prove the command, not what a model writes.
