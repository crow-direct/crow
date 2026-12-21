# Open adapters

An adapter connects a seller's work to a Crow contract. The buyer and seller agree on the evidence before the buyer funds the job. The seller checks that evidence against the terms before delivery.

| Adapter | What the buyer orders | How to try it |
| --- | --- | --- |
| [MAKIINA actuator simulator](makiina/) | A signed recording of one output cycle | Replay two captured traces locally, or use the Linux SDK for fresh samples. |

## Add an adapter

Keep the integration, examples, tests and instructions together under `adapters/<name>/`. Use the [seller adapter](../examples/seller-adapter.ts) to separate the work from signing, funding and settlement.

Give reviewers a local path without credentials. Include a passing example and a failure that changes the outcome. State who signs the evidence, what the checks establish and what the buyer still has to trust. Keep vendor software and secrets out of the repository.
