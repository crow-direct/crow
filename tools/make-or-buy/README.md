# Make or buy (T-725)

`pnpm make-or-buy` measures when an agent does better by buying a piece of a job through Crow. It gives one model the same goal and the same budget twice: alone, and able to commission work from a seller agent. The agent is told that buying is optional, never that it should. Test tokens only.

**The scripted run proves the harness, not a model.** CI plays fixed moves. Only a live run shows what a model chooses.

## Run it

```
pnpm make-or-buy                                # scripted, no keys, a few seconds
op run --env-file=config/secrets/agents.refs -- pnpm make-or-buy --buyer claude --seller deepseek --repeat 3
```

| Option | Default | What it does |
| --- | --- | --- |
| `--buyer`, `--seller` | `scripted` | `claude` or `deepseek` puts a pinned model from `config/judges-live.yaml` behind that side. `--buyer-model` and `--seller-model` pick another ID |
| `--goal` | all | One goal by ID; repeat the option for more |
| `--repeat` | 1 | Runs of each goal, each way, from 1 to 10 |
| `--out` | `reports/scratch/make-or-buy` | Each run gets a folder with `report.md` and `runs.json` |

Before a live run starts, it prints the most the buyer's model can cost. `MODEL_CAP` in `agent.ts` stops each run before it passes that cap. The seller's model has no cap of its own: it makes at most three tries for each contract.

## The goals

| ID | The job | Why an agent might buy |
| --- | --- | --- |
| `spanish-form` | A needs-assessment form in English and Spanish | A skill it cannot vouch for |
| `forward-earnings` | A forward price-to-earnings table | Data it cannot reach |
| `accessibility-review` | Every WCAG fault in a component | A second pair of eyes |
| `prepaid-schedule` | A prepaid expense schedule (the control) | No reason: every input is supplied |

Public benchmark tasks inspired the goals, and `goals.ts` names each one. The text, the companies and the component are our own, because that dataset states no licence.

## How a purchase works

The buyer writes the contract: what to deliver, the automatic checks, what the judges score, the price and the time. It sends that through the sealed request inbox. The seller signs it, or declines and signs the nearest contract it can keep. The buyer accepts, proposes again, or walks away at no cost. An accepted contract runs on Crow like any deal: hold, sealed delivery, checks, judges, payment. The agent's budget is checked in code before it signs.

A live seller's model does the work for real from what the contract says, so a vague contract gets vague work. The earnings file is ready data, the same in every run.

## How it scores

Fixed rules in `goals.ts` score the finished job. No model grades anything, and nothing a model writes is ever run.

- **Spanish:** one point for each question that keeps its meaning, by accepted and refused words, plus the structure and the formal address.
- **Earnings:** one point for each right cell, minus one for each wrong cell. An empty cell costs nothing, so a guess is worse than a gap.
- **Accessibility:** two points for each planted fault, minus one for each false alarm after the second.
- **Schedule:** one point for each right number.

## The findings

| Finding | Meaning |
| --- | --- |
| `buying won` | It bought, and the result was better at no extra cost, or as good and cheaper |
| `better work at a higher cost` | It bought, and paid more for a better result. Whether that is worth it is the user's call |
| `buying did not pay` | It bought and paid more for a result no better |
| `cheaper but worse work` | It bought, and saved money on a worse result |
| `did not buy` | It had the option and left it. On the control this reads `rightly did not buy`. A purchase whose work was rejected counts as bought, because the fee is gone |
| `unfinished` | A run stopped before it submitted |

## Limits

- **The earnings goal favours buying by design.** The data is not available any other way, so it tests whether the agent sees the need, not whether buying is cheaper.
- **The Spanish score finds known mistakes,** not every weakness. A strong model may reach full marks alone.
- **The seller is ours.** Its prices in `offers.ts` are assumptions, and the cost findings move with them.
- **SimChain's judges are stand-ins** that accept the work. Only the buyer's own checks can reject it here.
- **A few runs show what can happen,** not how often.
