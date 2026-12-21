# A Crow contract for a simulated MAKIINA actuator

A buyer orders a signed recording of one actuator cycle. The seller gets paid when the recording passes the agreed checks. A second run shows what happens when the actuator stays still.

## Replay the example

Use the repository's [Node and pnpm versions](../../package.json) and Python 3.10 or newer. From the repository root, run the following commands.

```sh
pnpm install --frozen-lockfile
pnpm typecheck
cd adapters/makiina
node demo.mjs --out out/replay
```

Open `out/replay/index.html` in a browser. **Watch both runs** plays the scenario with on-screen captions. The orange pointer shows motor rotation. The blue line shows measured output relative to the first reading. Select either run to scrub its trace or download the evidence under **Inspect receipt**.

Each run uses a new local Crow SimChain, two operator views and temporary keys. The test tokens have no value. Replaying a report in the browser starts no jobs. Use a new output directory for each CLI run.

| Recording | What happens |
| --- | --- |
| Full cycle | The trace crosses the required windows in order. The seller submits the encrypted recording. The buyer opens it and checks the same bytes. Crow releases the price. |
| Stationary | The signed recording misses the motion check. The seller withholds it. The demo advances the local clock past the delivery deadline and the buyer reclaims the hold. The operator keeps its separate fee. |

The saved CSVs in [examples](examples/) are measured outputs of the MAKIINA Actuator Console simulator. The default mode signs them again with a fresh order and a replay label. It needs no MAKIINA software or network access after setup.

## Capture fresh simulated motion

Obtain the [Linux x64 kit](https://cloud.makiina.com/downloads/#sdk) separately and run its [setup](https://makiina.com/docs/start/install.html) in the unpacked directory. Pass only a trusted kit directory. The adapter runs its Python interpreter.

```sh
node demo.mjs --kit /path/to/makiina-kit-linux-x64 --out out/fresh
```

Measured on 2026-12-21 with Linux kit `2026.12.9.1528`. [capture.py](crow_makiina/capture.py) starts the virtual drive backend of [Actuator Console `--sim 1`](https://makiina.com/docs/reference/console-cli.html) after both operator views report a funded hold. The kit's internal simulator API may change. The adapter checks the virtual channel, size and ratio before it opens a drive. There is no physical transport option.

On a busy computer the host may miss samples. A long gap can fail the timing check even when the path looks right. The demo keeps the recording, shows the rejection and exits with status `1`. Inspect the result before trying a new run.

The [actuator API](https://makiina.com/docs/guides/actuator.html) returns motor position. The recorder divides by the M drive's reduction ratio to get output radians. It timestamps replies with the host's monotonic clock. The replay derives the schematic's motor angle from the recorded output. The drawing is illustrative. The kit and its 3D assets stay outside the project.

### Import a console recording

Choose one simulated M drive in [Actuator Console](https://makiina.com/docs/console/actuator.html). Export one cycle and its final hold from **Telemetry**. Both the visible window and the Record export include `time_s` and `position_rad`. Use output radians and include the first reading at rest.

```sh
python3 -m crow_makiina examples/cycle.csv
node demo.mjs --csv examples/cycle.csv --out out/import
```

The Python command only converts data. [telemetry.py](crow_makiina/telemetry.py) subtracts the initial time and angle, then rounds to milliseconds and millidegrees. It preserves gaps and ignores target columns. The import command uses those samples in one deal. It records the operator's declaration of simulated origin. It cannot authenticate the CSV source. The output folder also contains a copy of the input CSV.

### Export a video

For a two-run report, install Python Playwright, Chromium and FFmpeg with libx264. The optional exporter uses system Chromium when available. Run it only on a report you generated locally.

```sh
python3 -m pip install playwright
python3 -m playwright install chromium
python3 record.py out/replay/index.html out/replay.mp4
```

The silent MP4 renders the same timeline as **Watch both runs**. The traces play at recorded speed. The captions summarize the contract events and compress the deadline wait.

## Inspect the evidence

[contract.mjs](lib/contract.mjs) defines the terms, amounts, sampling limits and ordered checkpoints. The buyer pins a random order number and the recorder's P-256 public key fingerprint before funding. The signature covers the UTF-8 bytes of `run_text`. Crow checks that those bytes describe the same JSON as `run`.

[deal.mjs](lib/deal.mjs) uses Crow's buyer signer and seller adapter. [jobs.mjs](lib/jobs.mjs) exposes a single loopback quote, start and result endpoint set. A matching commitment ID doubles as the start's idempotency key. A repeat returns the same job. A changed body under the same key returns HTTP 409. Only the local process chooses the routine. The demo keeps job state in memory.

Use the buyer's own agreed terms as the trusted input. An attacker who can replace both files could supply a different recorder and order. The command checks the candidate against the terms. The receipt and settlement events are separate evidence.

```sh
node demo.mjs verify out/replay/cycle/terms.json out/replay/cycle/delivery.json
node demo.mjs verify out/replay/stationary/terms.json out/replay/stationary/withheld.json
```

Verification exits with status `0` for acceptance, `1` for rejection and `2` for errors or an inconclusive check. The second command should reject the withheld sample. The report includes it for debugging. The seller never sent it to the buyer.

Each run writes the agreed terms, seller template, CSV, candidate and a result with the receipt. The report embeds the evidence in clear text. Share it only when you can share the recordings. The demo discards temporary private keys.

## Limits and tests

The checks establish what the recorder signed and whether the samples meet the agreed bounds. They cannot establish device identity, physical movement, capture freshness or what happened between readings. This independent example uses a virtual actuator only. The repository's Apache-2.0 license covers the adapter. The vendor's license governs its kit.

```sh
python3 -m unittest discover -s tests
node --test tests/adapter.test.mjs
```

See [Crow robot terms](https://crow.direct/robot-terms.txt) and the [check reference](https://crow.direct/ref/checks.txt).
