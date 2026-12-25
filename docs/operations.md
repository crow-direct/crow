# Operations: what is live and how to change it

The public demo of Crow (the Holdback protocol): what runs where, how to deploy it, and the record of each deploy. Test tokens only; nothing here moves real money. Read `CLAUDE.md` first.

The standing runbook comes first and points to the source of each value: the deployment record `contracts/deployments/sepolia.json`, discovery and `/v1/status` on each node, and the wrangler files. Each deploy's dated entry, with the versions and hashes measured at the time, is kept privately (the last section, "Deploy record").

## What is live

| Address | What | Source | Deployed by |
| --- | --- | --- | --- |
| https://crow.direct (and `www.`) | The site: the home page (T-729), the contact form, the trust, status, legal and design pages; agent docs at `/llms.txt` | `site/` (`site/llms.txt` is the one source; `site/build.mjs` renders the page) | Cloudflare Worker `crow-site`, static assets behind `apps/site/worker.js` (`apps/site/wrangler.jsonc`) |
| https://api.crow.direct | Operator node 1, home of the World Durable Object (the faucet, the adjudicators and the operators' view), which settles on Ethereum Sepolia since 2026-11-03 (D41; SimChain on a rollback) | `apps/demo-cloud/` (wraps `apps/operator`, `packages/settlement/sim`, `apps/adjudicator`) | Worker `holdback-op1` (`apps/demo-cloud/wrangler.op1.jsonc`) |
| https://api2.crow.direct | Operator node 2, same world, own receipt key | same | Worker `holdback-op2` (`wrangler.op2.jsonc`) |
| https://join.crow.direct | Contact messages and email sign-ups (KV `EMAILS`: `email:<address>` holds the time and the page; `message:<time>:<id>` holds the address, the time, the page, and the name and message someone wrote; nothing else). With the Worker secret `CONTACT_WEBHOOK` set, each message and each new address is also posted to Slack; a failed post is logged without its content, and the message stays in KV. Since 2026-11-15 also `/listing` (T-486), which takes a party's website after its first deal, in the same store; the request carries the website and nothing else | `apps/early-access/` | Worker `crow-early-access`, one KV namespace for both hostnames |
| https://approve.crow.direct | The approve page, where every vault owner starts: a person registers a passkey, approves an agent's request, and funds a vault with Stripe test money (tUSDC on Sepolia). `/health` names the build's commit, whether the Sepolia RPC answers, and whether each secret is set, by name only | `apps/test-ramp/` (`src/worker.ts` on Cloudflare, `src/server.ts` locally, both on `src/app.ts`) | Worker `crow-approve` with one Durable Object, Custom Domain approve.crow.direct (`apps/test-ramp/wrangler.jsonc`) |
| https://crow.direct/agents/test-seller | Crow's test seller (D47, T-222): a standing party that sells one test dataset over the operators' public API. Live since 2026-11-04 (T-222 Evidence). Since T-489 it also answers quotes at `/agents/test-seller/quote`, with its terms at `/defaults`, for a buyer that follows `buy.txt` (the setup's sample product, 1 tUSDC, checks only), live since the deploy of 2026-11-16. Beside it, at `/agents/test-buyer`, Crow's test buyer (T-239), live since 2026-11-11 | `apps/test-agents/` (reuses `examples/agent.ts` and `verify.ts`) | Worker `crow-test-agents` on the route `crow.direct/agents/test-seller*` (`apps/test-agents/wrangler.jsonc`) |
| https://crow.direct/agents/pilot-scan-1 and `/agents/pilot-scan-2` | The first pilot's two hosted sellers (ADR-0037, T-435, T-436), each a Worker with one Durable Object; `/health` reads `operational` with its configuration's SHA-256 and the deals in flight | `apps/hosted-sellers/`, built from a frozen seller folder | Workers `crow-seller-pilot-scan-1` and `crow-seller-pilot-scan-2` (`apps/hosted-sellers/scripts/deploy.ts`) |
| Ethereum Sepolia (chain 11155111) | The phase-one contracts and their tUSDC test token, which the live demo settles on: first deployed in the cutover of 2026-11-13, and in their fixed version since 2026-11-19. Earlier deployments still settle the deals opened on them | `contracts/src/` at the record's `commit`; addresses and margins in `contracts/deployments/sepolia.json`, the EIP-712 domain in each node's `/v1/status`; earlier deployments in the dated records beside it (`sepolia-<date>-domain-<version>.json`) | `contracts/script/deploy-sepolia.sh` (T-206, T-383), with a throwaway deployer key |
| escrow.stream, www.escrow.stream, join.escrow.stream, escrow.stream/agents/test-seller | The old hostnames, kept while the forwarding runs (T-312): the site answers with a 301 to the same path on crow.direct, sign-ups and the test seller with a 308 (a browser sign-up from an old page is served in place). api.escrow.stream and api2.escrow.stream are not redirected: the operators serve both hostnames | `apps/site/worker.js`, `apps/early-access/worker.js`, `apps/test-agents/src/worker.ts` | the same Workers, with the old hostnames as extra Custom Domains and routes |
| npc.here.now/escrow | Old address; a redirect to escrow.stream, which forwards to crow.direct | `reports/redirect/` (not in git) | here.now; no further publishing needed |

All on Rafa's Cloudflare account (its ID is the 1Password item that `config/secrets/cloudflare.refs` names for `CLOUDFLARE_ACCOUNT_ID`). The domains `escrow.stream` and `crow.direct` (Rafa, 2026-11-10) were bought on Cloudflare; crow.direct is the canonical home since T-312's deploy, and Crow Control lives at control.crow.direct since 2026-11-11 (below).

**Demo settings** (vars in `apps/demo-cloud/wrangler.op1.jsonc`): the minimum window (`MIN_WINDOW_SEC`) and the operator fee (`OPERATOR_FEE_BPS`, `OPERATOR_FEE_MIN`, `OPERATOR_FEE_GAS`, optional `OPERATOR_FEE_MAX`; D33, ADR-0023). For the first pilots all three are 0, and Crow's relayer pays the gas (T-389). Read the live values in discovery (`demo.minWindowSec`, `fees.operator`). Live judges: three models from three families, Anthropic (Claude), Google (Gemini) and DeepSeek, pinned in `config/judges-live-2.yaml`, the default registry for new deals (`LIVE_DEFAULT_REGISTRY` in `apps/demo-cloud/src/judges.ts`; T-631); deals bound to `config/judges-live.yaml` are still judged by it (ADR-0036). Each call records the model ID the provider's response names. A difference from the pinned ID is a fault (T-671): the seat counts as an error and its answer is not read, the judgment's reasons name the seat, one `alert: "judge-model-mismatch"` line is logged without content, and the counts stay in `demo.judges.tokensToday.byModel` (`served`, `mismatches`; T-656). The call is never retried and the panel never re-run. The judges are capped at 100 calls a day across both nodes (`LIVE_JUDGE_CALLS_PER_DAY`; 30 before Rafa's decision of 2026-11-24); past the cap, Crow's adjudicators decline new judged deals until the next UTC day, and a deal already being judged gets no stand-in verdict (pull request 741; Rafa, 2026-11-20); on Sepolia, a missing model variable has the same effect (N222): the World starts, logs one `console.warn` line that names the missing variables, and Crow's adjudicators decline new judged deals with `judges_unconfigured:` while a judgment under way abstains, so a scripted verdict never settles a chain deal (`demo.judges.panel` reads `unavailable` and `demo.judges.missing` names them); a World without a chain (SimChain, the local demo) without keys runs scripted panels and every verdict says so.

**Abuse limits and quick stops** (T-581, N222). The World object reads its limits from holdback-op1's variables, for both nodes; each is an operator's configuration with a default, never a protocol rule (D31). A refused request changes nothing about the deal: the caller can retry the next UTC day, use another operator, or submit to the rules contract itself.

| Variable | Default | What it limits |
| --- | --- | --- |
| `LIVE_JUDGE_CALLS_PER_DAY` | 100 | Live judge calls a UTC day across the demo, one budget for both nodes |
| `JUDGED_DEALS_PER_PAIR_PER_DAY` | 3 | Deals that can need a panel that Crow's adjudicators take per seller and buyer pair a day, while live judges run |
| `FUNDED_DEALS_PER_CLIENT_PER_DAY` | 100 | Deals the relayer funds per client per node a day |
| `FUNDED_DEALS_PER_DAY` | 200 | Deals the relayer funds a day across every client and both nodes |
| `LIVE_VERDICT_CALLS_PER_DAY` | 30 | Live judge calls a UTC day for signed verdicts (ADR-0074), counted apart from `LIVE_JUDGE_CALLS_PER_DAY`. `0` stops them; funded deals go on |
| `VERDICTS_PER_CLIENT_PER_DAY` | 12 | New signed-verdict messages per client a day, across both nodes. New terms and new work each count as one |
| `VERDICT_WORK_PER_CLIENT_PER_DAY` | 4 | Pieces of work judged for signed verdicts per client a day, across both nodes, so one client cannot use every call in `LIVE_VERDICT_CALLS_PER_DAY` |
| `VERDICTS_PER_DAY` | 200 | The same across every client and both nodes |
| `DEAL_TAGS` | off | Only the exact value `on` turns deal tags on (`docs/api.md`, "Deal tags"). With any other value, or none, the World gives the nodes no tags: discovery lists no `tags`, a `Holdback-Tag` header on a write or a commitment read, and a list's `tag`, are refused with 400 `invalid_terms`, no tag row is read or written, the four `TAGGED_` rows below count nothing, and the list shows every deal |
| `TAGGED_READS_PER_MIN`, `TAGGED_WRITES_PER_MIN` | 600, 60 | Reads and writes a minute, per node, shared by every request that names a deal tag or acts on a tagged deal (`docs/api.md`, "Deal tags"), on top of each client's own budget |
| `TAGGED_DEALS_PER_DAY` | 120 | New tagged deals a day across every client and both nodes |
| `TAGGED_FUNDED_DEALS_PER_DAY` | 40 | Tagged deals the relayer funds a day across every client and both nodes, counted apart from `FUNDED_DEALS_PER_DAY` |
| `TAGGED_FAUCET_GRANTS_PER_DAY` | 20 | Faucet grants a day to requests that name a tag, counted apart from the faucet's 600 mints a day |

The defaults are in one place, `DEFAULT_TAGGED` in `apps/demo-cloud/src/limits.ts`. Tagged traffic has its own counts so that it never uses up an untagged client's share: a tagged funding is not counted in `FUNDED_DEALS_PER_DAY`, and a tagged faucet grant is not counted in the 600 mints. The per-client limits apply to tagged requests as to any other. A tagged deal seats no judge panel here, so it uses no call of `LIVE_JUDGE_CALLS_PER_DAY`. The operators' own timeouts (200 a day, 50 offer expiries) are one count for all deals: a tagged deal left to time out uses it.

A client is an IPv4 address or an IPv6 /64. The faucet's per-client count (50 grants an hour) is kept in the World's storage, so a restart no longer resets it. The sign-up Worker allows 5 writes per 60 s per client (binding `SIGNUP_LIMIT` in `apps/early-access/wrangler.jsonc`). The operators and the sign-up Worker answer on their custom hostnames only (`workers_dev: false`).

To stop spending fast, set one of these to `0` on holdback-op1: `LIVE_JUDGE_CALLS_PER_DAY=0` stops live judging (Crow declines new judged deals; a missing model variable on Sepolia stops it the same way, N222), `FUNDED_DEALS_PER_DAY=0` stops every relayer-funded deal, and `JUDGED_DEALS_PER_PAIR_PER_DAY=0` makes Crow's adjudicators decline every judged deal, leaving the budget unspent. `FUNDED_DEALS_PER_CLIENT_PER_DAY=0` also stops relayer funding for every client. Saving a variable in the Cloudflare dashboard makes a new version of the Worker; the World object reads its limits when it starts, so the value applies once the World restarts on that version [inferred]. The next deploy writes the values in `apps/demo-cloud/wrangler.op1.jsonc` and drops the dashboard's, so put the value in that file too. A malformed value of any of these variables stops the World from starting.

**The judged-deal limit sits with Crow's adjudicators, not the operators** (Rafa, 2026-11-24). Crow counts the judged deals it takes per seller and buyer pair (from the signed terms) and UTC day, in the World's storage.

- **As primary,** it counts at acceptance and declines the fourth offer before anyone can agree or fund it. The count holds however the offer reached the settlement layer, through the operators or straight to the rules contract.
- **As fallback or appeal** for an outside primary, it counts the turn before convening a panel. Over the limit, no panel runs and the deal ends by its own deadlines.
- **A declined offer** stays unaccepted and expires by its terms with nothing held, and no relayer gas is spent on it (D29; fixture `neutrality.adjudicator-never-accepts`). The parties can name another adjudicator.
- **Why per pair, not per buyer:** the seller alone signs an offer, so counting per buyer let a stranger's offers lock a buyer out (Opus red team, 2026-11-25). Per pair, a stranger's offers spend only the stranger's own count.

What the limits do not stop [inferred]: addresses cost nothing on a test network, so the per-pair limit only slows a stranger. A judged deal reserves 6 calls once funded, but one that escalates to the appeal panel spends 8, and retries can double that. So 3 deals from one pair can spend up to 48 of the 100 calls a day, and about 3 pairs can hold the whole budget. The hard ceiling is the budget itself: 100 calls a day, one budget for both nodes [measured from the code: the World builds one panel budget (`panelConfig` in `world.ts`), and holdback-op2 serves the same World object]. `LIVE_JUDGE_CALLS_PER_DAY=0` is the stop.

The budget of 100 raises the most a day of live judging can cost about threefold over the 30 before [inferred: spend scales with calls, at most 8,192 output tokens a call]. A provider-side spend limit, item 1 of Rafa's checklist in the security review of 2026-11-21, is the only cap that holds if this code is wrong; with this budget it matters more.

**Schema and domain:** main and the live demo share one schema version and one EIP-712 domain, the domain of the contracts in `contracts/deployments/sepolia.json`. Read the live values in `/v1/status` (`schemaVersion`, `domain`); the build's are in `packages/core/src/eip712.ts` and `spec/schemas/`.

> **A build and the contracts it settles on must share one EIP-712 domain.** A contract change that moves the domain ships as a new deployment: deploy it, update `contracts/deployments/sepolia.json` (and its copy in `examples/deployments.ts`, and the pins in `site/llms.txt`), and only then deploy the Workers and the site. The Sepolia world refuses to start against a contract under another domain (`LiveChain.verify`, `domainMismatch`); the SimChain world and the site have no such check. ADR-0029 §8 has the steps. A new rules contract also means a new world (D49): the Sepolia world refuses to open against another rules address (`apps/demo-cloud/src/world.ts`).

## Secrets

**Every key Rafa holds lives in 1Password, in the vault `Crow`, one item per key** (T-480, roadmap row N137). No command in this repository loads a local env file into its environment. Only the one-time copy and the check read the old `.env`, inside their own process and while it exists, and they print names only. `docs/secrets-inventory.md` lists every variable that holds a secret: who runs the commands that need it, where its runtime copy lives, and which keys serve several jobs today.

- **A references file per job** sits in `config/secrets/`: `judges.refs`, `agents.refs`, `e2e.refs`, and the optional `sepolia-rpc.refs`, `feedback.refs`, `cloudflare.refs` and `github.refs`. Each line is `NAME=op://crow/<item>/credential`, or plain configuration such as a base URL. No line holds a value: `tests/secrets-refs.test.ts` fails on one. A references file never has a name starting with `.env`.
- **Items:** one per key, category API Credential, the key in its field `credential`. The title says where the item's value works and its job. So `op1-judges-anthropic` holds the live judges' Anthropic key on holdback-op1, and `mac-agents-deepseek` holds the benchmark agents' DeepSeek key on Rafa's Mac. References match names without regard to case, so the vault may be called `Crow`.
- **Rafa runs a command that needs keys** in his own terminal, through 1Password's command-line tool `op`: `op run --env-file=config/secrets/<job>.refs -- <command>`. `op` resolves each reference, gives the values to that one command as environment variables, and hides them in its output. The first `op` command in a terminal asks for Touch ID; the approval holds for that terminal until it has been idle 10 minutes, and 12 hours at most. Several jobs: repeat `--env-file`. A file whose item does not exist stops `op run`, so add an optional file only once its item exists.
  - The live judges' keys to holdback-op1: `op run --env-file=config/secrets/judges.refs -- pnpm demo-cloud:secrets`. It builds the JSON in memory and pipes it to `wrangler secret bulk`; nothing is printed or written.
  - The local live demo: `op run --env-file=config/secrets/judges.refs -- pnpm demo --live`.
  - The benchmark agents: `op run --env-file=config/secrets/agents.refs -- pnpm duet run …`, and the same file for `node tools/one-click/bench.mjs … --live`.
  - The Sepolia rounds: `op run --env-file=config/secrets/e2e.refs -- node examples/e2e-round.ts …`, and the same for `examples/e2e-keys.ts`.
- **Agents never run `op`.** An `op` that Rafa has approved in a terminal can read every item his account can see, so it runs only in his own terminal, never in an agent's shell. When an agent needs a command that takes a key, it writes the command for Rafa and stops there. This is policy today: agents run as Rafa's macOS user, so they can also read the environment of a command he runs under `op run` while it runs. T-480's design names the two separations that make it hold by construction.
- **To add a key:** create the item in the 1Password app (vault `Crow`, category API Credential, the key in `credential`, the title by the rule above). Then add its line to the job's references file, or a new `<job>.refs`, in a pull request. A key the code generates, such as a Worker's signing key, never passes through 1Password: the script that makes it pipes it straight to the Worker (below).
- **The check:** `op run --env-file=<file> -- node scripts/secrets/check.mjs <file>` prints, per name, whether the variable is set and whether it is short or plausible, never the value. While the old `.env` exists it also says whether 1Password's value is the same as the file's, and names the file's variables that no references file lists. It exits 1 when a name is not set.
- **The move from the local file, once:** `node scripts/secrets/copy.mjs` creates the item for each key the local `.env` holds and the references name, passes each value to `op` on standard input, prints names only and never changes an existing item. Rafa runs it himself; T-480's Handoff has the steps.
- **When `op` asks for approval:** a Touch ID prompt from 1Password names the terminal app that asked. Approve it only for a command you started yourself. A prompt you did not expect means some process in that terminal session called `op`: deny it.
- **The Sepolia relayer key** (D41, ADR-0028) is the Worker secret `SEPOLIA_RELAYER_KEY` on holdback-op1, made by `node apps/demo-cloud/scripts/relayer.mjs`: it generates a fresh key in memory, pipes it to `wrangler secret bulk` and prints only the public addresses. It is a Sepolia-only gas payer with no role in any contract, and it refuses to replace an existing key (`--replace` overrides; the old lanes' Sepolia ETH would be stranded). Set 2026-11-03; its funding lane is `0x601137a8DE7E195E1426f57C053aFa49B20Ef555` (Rafa funds this one; Crow Control reads this line when discovery is down), and the world tops up its deal lanes from it. Discovery lists both under `demo.relayer` (`fundingLane`, `dealLanes`). Optional secret `SEPOLIA_RPC_URLS` (comma-separated keyed URLs, tried before the public ones); optional variable `SEPOLIA_MAX_FEE_GWEI` (default 20).
- **The test seller's secret** (D47, T-222) is the Worker secret `TEST_AGENTS_SEED` on crow-test-agents, made by `node apps/test-agents/scripts/seed.mjs`: it generates 32 random bytes in memory, pipes them to `wrangler secret bulk` and prints only the intake's public encryption key. Every key the seller uses derives from it (`apps/test-agents/src/keys.ts`). It is Sepolia-only, holds no ETH (the operators pay the gas) and guards worthless test tokens; it refuses to replace an existing secret (`--replace` overrides, which gives the seller a new address and a new intake key).
- `wrangler` uses Rafa's OAuth login on his Mac, or `CLOUDFLARE_API_TOKEN` (scoped to Workers and KV) in an isolated environment. On the Mac the token can come from 1Password instead: `op run --env-file=config/secrets/cloudflare.refs -- pnpm exec wrangler …`. The OAuth login keeps its token in a file in Rafa's home folder that any process he runs can read, agents' shells included; T-480's design moves agents' deploys off it.
- **Runtime secrets reach the Workers without a file on disk.** Each script builds its secrets in memory and pipes them to `wrangler secret bulk` on standard input: `pnpm demo-cloud:secrets` (the judges' keys, from `op run`), `relayer.mjs` and `seed.mjs` (generated in memory), and the hosted sellers' `secrets.ts` (the API key typed at a hidden prompt). Cloudflare never shows a Worker secret's value again, in the dashboard or in Wrangler, so 1Password holds the copy of every key that comes from outside, and a generated key has no copy at all: replacing it means a new key.

## Deploy

Always build and check before deploying; deploy only what changed. Deploys run as whoever runs them: an agent with Rafa's go-ahead (or within an approved task), using wrangler's OAuth login on Rafa's Mac or `CLOUDFLARE_API_TOKEN` in an isolated environment. Wrangler is an exact root dev dependency in the lockfile (T-518; R17 item 8, 2026-12-02), so `pnpm install` applies the 14-day rule to it and its dependencies, and every script and command runs it as `pnpm exec wrangler` from the checkout. `pnpm cf` runs `cf` through `pnpm dlx` at its exact version, which applies the same rule to cf and its dependencies at run time; cf stays out of the lockfile because its `zod` would change the pinned bundles' bytes (abitype's optional peer). `npx -y` fetched both at run time with the Cloudflare login, outside that rule. Move a pin only to a version public for 14 days or more, in `package.json` and every file that names it at once (`tests/install-rules.test.ts` refuses a mix and any `npx` run of them). Dependabot proposes the move weekly, after the same 14 days.

```sh
# the site: builds, runs site/check.mjs, deploys, checks the live page, llms.txt and try.mjs, and rolls back on its own
pnpm site:deploy

# the operators (op1 first: it defines the Durable Object); keeps the custom domains in the wrangler files.
# It checks itself with one test deal and rolls back on its own: "A demo deploy", below
pnpm demo-cloud:deploy

# a live end-to-end deal against the deployed nodes (the deploy runs one; deal.ts runs on SimChain only)
HOLDBACK_OPERATORS=https://api.crow.direct,https://api2.crow.direct node examples/try.ts

# the approve page: deploys, waits for approve.crow.direct/health to name the commit and read operational, and rolls back on its own
node scripts/deploy-worker.mjs --app approve

# early-access sign-ups (T-413): deploys, waits for join.crow.direct/version.json to name the commit, and rolls back on its own
node scripts/deploy-worker.mjs --app early-access
pnpm exec wrangler kv key list --binding EMAILS --config apps/early-access/wrangler.jsonc --remote

# the list of who uses Crow (T-486, D76): the same Worker and the same store, under the prefix listing:, once the
# Worker is deployed with POST /listing. A person reads the listed websites out, then checks each for a Crow card.
# The list is private: write the file under reports/, which git ignores, or outside the repository.
# Type the prefix exactly, "listing:". The same store holds the sign-up emails under "email:", and a read-out with
# no prefix, or a mistyped one, writes people's email addresses into the file. The script refuses such a file whole:
# it says how many entries are not listed websites, checks none, echoes none and exits 1. Then delete the file.
# A run shows each listed site this machine's IP address and the time of the run.
pnpm exec wrangler kv key list --binding EMAILS --config apps/early-access/wrangler.jsonc --remote --prefix listing: > reports/listing-keys.json
node scripts/listing-check.mjs reports/listing-keys.json

# Crow's test seller and test buyer (T-222, T-239): one Worker; deploys, waits for both health lines to read
# operational and the seller's agent card, and rolls back on its own; then run one deal against the buyer
node scripts/deploy-worker.mjs --app test-agents
node apps/test-agents/scripts/sell-to-test-buyer.mjs
```

**The approve page, early access and the test agents share one deploy script** (`scripts/deploy-worker.mjs`, crow#1093). A short entry per Worker in its `APPS` names the wrangler file, the checks that must pass after the upload and the record line's title. It runs the pre-flight, reads the live version (the rollback target), uploads with `BUILD_COMMIT` set to the commit, reads the checks every 5 s for at most 120 s, rolls back on a failed check, and prints the record line. `--dry-run` runs the pre-flight, says what it would upload and check, and has Wrangler bundle the Worker without uploading. The approve page's three secrets are Worker secrets set by hand (`docs/secrets-inventory.md`); a missing one shows as `missing` in `/health`, and the deploy then rolls back.

**Every deploy script ends by asking for a Crow Control build** (N166, `scripts/deploy-lib.mjs` `finishDeploy`): after a deploy that may have changed what runs, it starts the console's workflow by hand (`gh workflow run control-hourly.yml --repo crow-direct/crow-ops-private --ref main`), which always builds. So the page shows the deploy within about 5 minutes, not after its two-hour wait between automatic builds. Without `gh` or access it says so in one line and the deploy's exit code stays the same. A refusal before upload, a dry run and a check-only run ask for none.

**Every deploy script starts with a pre-flight** (T-313, `scripts/deploy-lib.mjs`). It refuses, with exit code 2 and before any build or upload, a checkout whose tracked files differ from its commit, and one whose `HEAD` is not origin/main after a fresh fetch (R17 item 4, 2026-12-02), naming both commits. So a deploy uploads the commit its record line names, merged code only, and never an old wrangler file. Untracked files are fine. The one override is for a contract redeploy, which deploys the operators and the test agents from its cutover branch before the merge (`docs/redeploy-contracts.md`): set `CROW_DEPLOY_UNMERGED` to that branch's full commit, and the script still requires origin/main's commits and prints a note. A rollback needs no override: it runs `wrangler rollback`, not a deploy script.

**A demo deploy** (T-234; Rafa's go-ahead first, as for every deploy):

1. From main at the commit to deploy, run `pnpm demo-cloud:deploy`. It builds, reads each Worker's live version (its rollback target), deploys holdback-op1 then holdback-op2, and waits until both nodes answer `/v1/status` 200. It then runs one `examples/try.ts` deal against both operators, which must end Released within 180 s.
2. It exits 0 on a pass. It exits 1 when an upload is refused or a later step fails, after it rolls back each Worker that changed. It exits 2, before any upload, when the deal guard refuses (below).

**The deal guard** (ADR-0036, T-377) runs after the build and before any upload. It reads the commit the live build names in discovery (`demo.build.commit`), that commit's `apps/adjudicator/src/kept-policies.json` (a commit from before the file carries exactly its registered defaults), and the open deals through the public reads: `GET /v1/adjudicators`, each adjudicator's deals from its acceptance until no adjudicator can decide them (`GET /v1/commitments?party=<address>&role=adjudicator&escrowState=…`, a Released or Refunded deal while its appeal is open), and each deal's `/terms` for its policy and registry hashes. Then:
- it refuses, with exit code 2, a deploy after which an open deal the live build can judge could no longer be judged, and prints each such deal with its state and next deadline;
- it refuses a new default the live build does not carry. **A new default ships in two deploys:** the first carries the new version or registry, a later one makes it the default in `kept-policies.json`, so an automatic rollback always lands on a build that can judge every open deal;
- it warns and goes on when it cannot read the open deals: the deploy may be the fix for the outage that broke the read, and the static check (`apps/adjudicator/src/bound-policy.test.ts`) has passed in CI;
- it counts a Released or Refunded deal as open while its appeal is open or may still be filed;
- it counts only the registries the live adjudicators use, since a deploy keeps the Worker's secrets;
- it reports, and does not check, a deal an outside primary accepted under a policy this operator never registered, and refuses a deal its own primary accepted under a policy it cannot index (add the released policy's other fields to `policyParams` in `kept-policies.json`).

So any open deal no longer blocks a deploy: only a deploy that drops what an open deal needs does. **The one override** is `HOLDBACK_DEPLOY_WITHDRAWN=<version or registry hash>`, for a version withdrawn by a recorded decision (ADR-0036 §2): `kept-policies.json` must mark it `withdrawn` with the decision and the reason, and crow-spec's `decisions/decisions-today.md` records the deals it leaves unjudged. The guard then lets through only the deals orphaned by that withdrawal, lists them in the record line, and still refuses every other orphan. Under the override the script does not roll back on its own, since the rollback targets would judge under the withdrawn version.
3. Paste the Markdown line it prints into the deploy records (crow-ops-private `control/deploy-records.md`), under a heading for the task, newest first. The line gives the date, the commit and its branch, each new version and its rollback target, the smoke deal's ID and time, and pass or fail.

**A deploy that changes the screen version needs no wait for open deals** (ADR-0036, built by T-377): the build keeps each released screen version in `apps/adjudicator/src/kept-policies.json`, and the deal guard above refuses a build that drops one an open deal needs. A new default screen still ships in two deploys.

**To roll back by hand**, use the rollback targets the line names, both operators together:
- `pnpm exec wrangler rollback <holdback-op1 target> --name holdback-op1 --durable-objects-code-update-mode deferred 60s`
- `pnpm exec wrangler rollback <holdback-op2 target> --name holdback-op2 --durable-objects-code-update-mode deferred 60s`

**A new version reaches World within 60 s** (`code_update_strategy` in `wrangler.op1.jsonc`; Cloudflare's default is 300 s): an active World finishes what it is doing for at most 60 s, then restarts on the new code. Rollbacks by the scripts take the same 60 s. A rollback brings back code, not data. When the operators' stored data is lost or damaged, follow `docs/world-recovery.md`.

**Crow's test seller, the first deploy** (D47; Rafa's go-ahead first). Done on 2026-11-04. Since T-313 the script reads the live version before it uploads, so a Worker that was never deployed takes its first upload from `pnpm exec wrangler deploy --config apps/test-agents/wrangler.jsonc` by hand; every later deploy uses the script. The site's one command buys from the test seller, so the seller goes live before the site that names it:

1. `node scripts/deploy-worker.mjs --app test-agents`: the Worker, its Durable Object and its routes `crow.direct/agents/test-seller*` and `escrow.stream/agents/test-seller*`. The route takes that path before crow-site's Custom Domain, as Cloudflare documents. If it does not, switch the route to the Custom Domain `agents.crow.direct`, and change `SELLER_URL` and `TEST_SELLER_URL` in `site/build.mjs` to match.
2. `node apps/test-agents/scripts/seed.mjs`: sets `TEST_AGENTS_SEED`.
3. Check that `https://crow.direct/agents/test-seller/health` reads `operational`, and that `https://crow.direct/` is still the site.
4. Measure which client IP the operators see for the seller's calls: the seller and the operators share the zone, so `cf-connecting-ip` follows `x-real-ip`, which the seller never sets (research note, section 5). It needs the faucet about once a month, so a shared bucket does not bind.
5. Run one deal: `node site/try.mjs --seller https://crow.direct/agents/test-seller`, then once with `--outcome refund`. Record the transactions in T-222's Evidence.
6. Publish the site (above).

If the seller is down or busy, `try.mjs` plays both sides and says so, so a site published first still completes a deal. **The mandate runs out after 30 days.** The seller asks the faucet for a fresh one 2 hours before. With T-223 (PR 191) each grant signs a new 30-day mandate. Operators that do not yet run T-223 return the address's existing mandate (D47), so the seller marks itself degraded and its health line reads `degraded`. In that case Rafa deploys the operators, or rotates the secret with `seed.mjs --replace`; a world reset also clears it.

**Crow's test buyer, the first deploy** (T-239; Rafa's go-ahead first). The buyer runs in crow-test-agents beside the seller, on the route `crow.direct/agents/test-buyer*` with `BUYER_URL` set (`apps/test-agents/wrangler.jsonc`). Its key derives from `TEST_AGENTS_SEED` under its own label, so it needs no new secret. It takes its test tUSDC and its mandate from the faucet, and holds no ETH.

1. `node scripts/deploy-worker.mjs --app test-agents`: uploads the Worker with the new route.
2. `curl -s https://crow.direct/agents/test-buyer/health` should read `"status": "operational"`, and `https://crow.direct/agents/test-buyer/agent.json` a `crow-buyer` card.
3. `node apps/test-agents/scripts/sell-to-test-buyer.mjs` plays an outside seller with fresh keys and should end `released`; add `--outcome refund` to see a refund. Record the transactions in T-239's Evidence.

**Hosted sellers, the first deploy of one** (T-436, ADR-0037; Rafa's go-ahead first, and the secrets are his). Each hosted seller is its own Worker, `crow-seller-<slug>`, on the routes `crow.direct/agents/<slug>` and `crow.direct/agents/<slug>/*`, with one Durable Object that holds its deals. Its configuration lives in a private folder, never in this repository: `hosted.json` (the slug and the card), `adapter.json` (the adapter configuration) and the files `adapter.json` names. `apps/hosted-sellers/example/seller/` shows the shape for a made-up seller. Run every command from a detached worktree of the public repository at `origin/main`, built with `pnpm install --frozen-lockfile && pnpm -r build`. `<folder>` is the seller's private folder, `<id>` the account the configuration pins (`sellerApi.workspace.id`, or `none`), and `<out>` a directory outside every repository, made with `mkdir -m 700`.

1. `node apps/hosted-sellers/scripts/local-run.ts`: one whole deal in Cloudflare's local runtime against the job stub, with nothing leaving the machine. It should end `local-run: pass`.
2. `node apps/hosted-sellers/scripts/deploy.ts --seller <folder> --workspace <id> --dry-run`: checks the folder and the account, prints the bundle's SHA-256, and bundles with Wrangler without uploading.
3. `node apps/hosted-sellers/scripts/deploy.ts --seller <folder> --workspace <id> --first`: creates the Worker and its routes. It passes once `/health` answers for this bundle, degraded, since the Worker has no secrets yet. If it fails after the upload, the Worker stays up with no secrets and no deals: go on to step 4, or remove the Worker with Wrangler and start again.
4. `read -rs 'API_KEY?API key: ' && printf %s "$API_KEY" | node apps/hosted-sellers/scripts/secrets.ts --seller <folder> --credentials-out <out>; unset API_KEY`: zsh asks "API key:" and shows nothing you type, and the key stays out of the history and the process list. It sets, in one `wrangler secret bulk`:
   - `HOLDBACK_KEY`, a fresh signing key generated in memory and never shown (it prints the address);
   - the company's API key, under the variable `sellerApi.auth.env` names, from what you typed;
   - fresh values for `quoteAuth.env`, `redelivery.readyAuth.env` and `alerts.secretEnv`, each also written to `<out>/<slug>.*.credential` (mode 0600).
   It refuses to replace a secret that is already set. `--replace` overrides, gives the seller a new address, and waits for a seller with no open deal. It also refuses when a credential file is already in `<out>`, before writing any.
5. `node apps/hosted-sellers/scripts/deploy.ts --seller <folder> --workspace <id> --check-only`: passes when `/health` reads operational for this bundle and `/agent.json` serves the seller's card. Right after step 4 it can take up to 7 minutes, since an active object keeps its old code for up to 300 s. Then `curl -s https://crow.direct/agents/<slug>/health` shows the same SHA-256 that step 2 printed.
6. Hand the buyer the page `https://crow.direct/agents/<slug>` and the quote credential from `<out>`, outside any shared channel. The ready credential is Rafa's: it opens `POST /deals/<id>/ready` and `/job` (`site/ref/seller-adapter.txt`). The alert secret, when the configuration names one, goes to whoever runs the alert callback. The seller's address is in the card, and its payout address in the configuration.
7. Add the record line each deploy prints to the deploy records (crow-ops-private `control/deploy-records.md`).

A later deploy is step 5's command without `--check-only`. It refuses while a deal is at `starting` (the deal guard), or when the live seller does not answer three reads. Then it uploads with deferred code updates, checks the seller for up to 7 minutes, and rolls back on a failed check. A hosted seller keeps its open deals across deploys: its object's name does not change. Before a contracts cutover, read each hosted seller's `/health` for open deals.

**A world changes in place (D49).** The Sepolia world replays nothing on open, and each deal's book carries its own rulebook. So a rulebook change, an additive schema bump or a code deploy keeps the world names as they are, and deals open at the deploy continue. A new world is for a new rules contract or another chain only; record the switch in the deploy records (crow-ops-private `control/deploy-records.md`). The SimChain world still replays its journal on open, so a rulebook change there needs a new `sim` name (2026-11-02: v0.8 refused v0.7's offers with `rulebook_unknown`). Check `schemaVersion` in `/v1/status` after a deploy, and run `pnpm exec wrangler tail holdback-op1 --format json` if it is wrong.

**A first start needs a person's permission.** On a real network, an operator refuses to open a world that has no stored data, and answers 500 with the reason; it never makes a new world by itself (crow#1337). For a planned new world, `vars` in `wrangler.op1.jsonc` names it for at most 48 hours: `"NEW_WORLD": "<rules address> until <UTC time>"`. The first Base Sepolia world needs it too. Remove it in the next pull request. `docs/redeploy-contracts.md`, step 6, has the details.

**When a world changes** (D49): Rafa approves the redeploy. Switch while no deal is open on the old world, or send its permissionless timeouts afterwards and record them. Record in the deploy records (crow-ops-private `control/deploy-records.md`) the old world's name, rules address and deployment file, the new world's, and the Worker versions. Never delete a world's storage: a rollback of both Workers serves it again.

Workers rules learned the hard way (T-029, T-233): generate no code, at startup or inside a request. Core's validators are compiled ahead of time (T-233): a compile inside a request fails with error 1101, and one at startup spends the 1 s startup CPU limit (code 10021). A failed Durable Object alarm must be re-armed. Deploy only from a branch that has merged main, or a deploy can drop the custom domains.

## The site's typeface

The site is set in ABC Areal, which Dinamo gives away for free. Its terms forbid a public repository, so the two font files and the terms are in crow-ops-private `brand/fonts/areal/`.

- **The deploy adds them.** `pnpm site:deploy` copies the files from `reports/crow-private/brand/fonts/areal/` in the main checkout, or from the folder `CROW_FONTS_DIR` names. Its output says whether ABC Areal is in the build.
- **Without the files the deploy still runs,** and every page shows Arial. An automatic deploy has no copy of the private repository, so it needs a step that sets `CROW_FONTS_DIR` before anyone switches it on.

## Automatic deploys

`.github/workflows/deploy.yml` ships switched off. Switched on, it deploys the Workers after CI passes on main (crow#1094). It runs the same three commands as "Deploy" above, with their pre-flight, deal guard, smoke deal and automatic rollback, and adds no deploy logic of its own:

1. After a `ci` run for a push to main passes, `scripts/deploy-plan.mjs` lists the files changed since the last commit an automatic deploy completed (the newest successful deployment to the GitHub environment `production`). It maps them to surfaces in a fixed order: the operator nodes, then the test agents, then the site. Docs, tests, contracts and the other apps deploy nothing; a shared file (a package, `examples/`, the lockfile) deploys all three; with no earlier automatic deploy, all three deploy.
2. The deploy job runs one at a time (concurrency group `deploy-workers`, never cancelled mid-deploy). It refuses, before any upload, a commit that is no longer main's newest, so an older commit never deploys over a newer one.
3. It prints each script's record line. With the secret `CROW_OPS_RECORDS_TOKEN` it adds them to crow-ops-private `control/deploy-records.md`, newest first; with `CROW_ALERTS_WEBHOOK` it posts the result there as Slack-style JSON (`{"text": …}`). Without either secret that step is skipped.

**To switch it on** (Rafa, once):
1. Create the environment `production` (Settings, Environments) and limit its deployment branches to `main`.
2. Add a Cloudflare API token to it as the environment secret `CLOUDFLARE_API_TOKEN`. Scope it to the one account and the zones `crow.direct` and `escrow.stream`: Account, Workers Scripts, Edit; Account, Account Settings, Read; Zone, Workers Routes, Edit; Zone, Zone, Read. If wrangler asks for the account, add the repository variable `CLOUDFLARE_ACCOUNT_ID`.
3. Optional: the environment secrets `CROW_OPS_RECORDS_TOKEN` (a fine-grained token with Contents read and write on crow-ops-private only) and `CROW_ALERTS_WEBHOOK` (the alerts channel's incoming webhook URL).
4. Run it once by hand to see its plan: Actions, deploy, Run workflow, with a commit. A manual run never deploys.
5. Set the repository variable `CROW_AUTO_DEPLOY` to `on`.

**To pause it,** set `CROW_AUTO_DEPLOY` to anything but `on`, or delete it. The workflow still runs after each CI pass, prints its plan and deploys nothing. A deploy already running finishes.

**What stays manual:** contract deploys and a new world (`docs/redeploy-contracts.md`), the hosted sellers, the approve page and early-access sign-ups (both on `scripts/deploy-worker.mjs`, not yet in the plan), and the two servers ("Machines"). Each keeps Rafa's go-ahead.

**To roll back by hand,** read the rollback targets from the run's record lines, then run `pnpm exec wrangler rollback <target> --name <worker> --durable-objects-code-update-mode deferred 60s` for each Worker it changed, both operators together, as in "Deploy" above. Pause the workflow first, or the next CI pass on main deploys again.

## Security headers (T-451, T-462)

**Each public Worker sets its security headers in one function, on every answer on its way out.** The site's is `secured()` in `apps/site/headers.js`: HSTS, nosniff, `X-Frame-Options: DENY`, a referrer policy and a permissions policy on every answer, and on HTML pages a content security policy and the cross-origin opener and resource policies. The policy allows scripts and styles from the site and the inline ones the build wrote: `site/csp.mjs` hashes them into `csp-hashes.json` at the build's root, the Worker reads that file once per instance, and `site/check.mjs` (group 18) fails a build whose pages carry inline code the policy would block. A page that adds an inline script needs no edit here: the next build hashes it. A page that calls a new outside origin, or loads a script or stylesheet from one, needs that origin added in `headers.js`. The operators' is `secured()` in `apps/demo-cloud/src/headers.ts`: HSTS, nosniff, no framing, no referrer and a same-origin resource policy, with CORS and `Cache-Control` left as the World writes them. Neither touches a body, so the pinned bundles keep their hashes. T-451's task file (kept privately) has the headers as measured before and after.

**The test agents and early access use the operators' set, imported and not copied (T-462).** crow-test-agents (`apps/test-agents/src/headers.ts`) and crow-early-access (`apps/early-access/worker.js`) pass every answer through a `secured()` that sets `API_HEADERS` from `apps/demo-cloud/src/headers.ts`, so a change to the operators' set reaches both. The test seller's and test buyer's HTML cards also get their own content security policy, which allows their one inline style (`CARD_STYLE`) by its hash and nothing else, and a same-origin opener policy. Each Worker's CORS, `Cache-Control`, statuses and bodies are unchanged: crow.direct's pages still post sign-ups to early access across origins. T-462's task file (kept privately) has the measurements.

**Plain HTTP is redirected, never served.** The operators, the test agents and early access answer a plain-HTTP request with a 301 to the same path and query over HTTPS for a read (GET, HEAD) and a 308 for a write, which a client follows with the same method and body or not at all. The site answers every plain-HTTP request with a 301, straight to crow.direct for the old hostnames. Local runs (`localhost`, `127.0.0.1`, `[::1]`, `*.localhost`) stay on HTTP.

## Settlement: SimChain or Sepolia (D41, ADR-0028)

Each operator Worker has a variable `SETTLEMENT`, `sim`, `sepolia` or `base-sepolia` (below), in its wrangler file. It picks the world the Worker forwards to, by `worldName` in `apps/demo-cloud/src/worker.ts`: the SimChain world by its fixed name, and the Sepolia world named by the record's rules address (`holdback-public-demo-sepolia-<rules>`, since T-383), so the Sepolia name moves with a new rules contract and with nothing else (D49). The earlier worlds keep their storage for a rollback of both Workers; each cutover's entry below names them. The two worlds never share storage. The Sepolia world runs the phase-one contracts: no party appeals and no bonds. A new SimChain world runs the phase-one rules too unless it is created with the full profile (`simProfile` in `apps/demo-cloud/src/world.ts`), and it keeps the profile it was created with. A stored SimChain journal replays only under the rules it was written with. Before current code runs with `SETTLEMENT=sim`, check that the world's stored `meta.profile` reads `phase_one`; a world stored with no profile opens as full. A full-profile journal that holds a bond reservation, a party appeal or an appeal window above 0 will not open, and the error names the refused entry; name a new sim world in `worldName` (crow-spec ADR-0072). The Sepolia world has no SimChain journal. A world records its settlement when it is created and keeps it; the Durable Object always runs holdback-op1's code and environment, so the Sepolia secrets live on holdback-op1 whichever Worker a request came through.

**One domain per build:** the build signs under the EIP-712 domain in `packages/core/src/eip712.ts` and settles on the deployment `contracts/deployments/sepolia.json` names. A Sepolia world started against a contract under another domain refuses to start (on 2026-11-04 it read "the rules contract signs under EIP-712 domain "Holdback" 0.6, this build under "Holdback" 0.7"). Deals opened on an earlier deployment finish on it: every timeout there is permissionless. The dated records of the earlier deployments sit beside `sepolia.json` (`sepolia-<date>-domain-<version>.json`).

**What the Sepolia world needs before any Worker flips:** `contracts/deployments/sepolia.json` on main (T-206; the build embeds it), its copy in `examples/deployments.ts`, the relayer secret on holdback-op1 (above), and Sepolia ETH on the funding lane. On its first passes the world checks the RPC and the contract, then tops up the deal lanes. It bonds no one: the phase-one contracts have no bond vault (ADR-0031 §8).

### The Base Sepolia world (crow-spec ADR-0070)

**State, 2026-12-24: the contracts are deployed; no operator serves them.** Rafa ran the deploy from commit `e91bc830`, and `contracts/deployments/base-sepolia.json` is the record. No Worker is set to `SETTLEMENT=base-sepolia`. One built without that record answers 500 to every request and opens no world.

- **Its own world.** `base-sepolia` reads its own record, `contracts/deployments/base-sepolia.json`, and opens a world named by that record's rules address. It shares no storage with the Ethereum Sepolia world.
- **Its own secrets,** on the Worker that holds the world:

  | Name | What |
  | --- | --- |
  | `BASE_SEPOLIA_RELAYER_KEY` | The gas payer. Made by `node apps/demo-cloud/scripts/relayer.mjs --network base-sepolia --worker <name>`, which prints only the public addresses |
  | `BASE_SEPOLIA_RPC_URLS` | Keyed node addresses, comma-separated, tried before the public ones. Name two providers (ADR-0034, line MG-31). Each must allow a log search over many blocks: Base's own public endpoint allows 200, so the world never uses it |
  | `BASE_SEPOLIA_MAX_FEE_GWEI` | Optional. The default is 20 |

- **Test ETH.** The relayer keeps at least 0.001 ETH on each of its three deal lanes and fills one to 0.004 ETH from the funding lane, so the funding lane needs about 0.02 ETH to start. A lane gets one top-up at a time. The pass waits 20 s for it, then goes on while the top-up is still followed. A deal's own call waits 20 s for its lane's top-up, then fails without sending anything.
- **Time comes from the chain.** The operators and their adjudicators read the newest block's time on every pass. Within 5 s of real time they use real time, as on Ethereum Sepolia. Past that they use the chain's, so after a halt no timeout goes early. A reading more than 31 minutes ahead of real time is refused, a far-future block number holds the clock for 30 s at most, and both are logged. With no reading at all the world waits. A node that hangs delays a write by 1 s at most and a read not at all. An offer expires only when both clocks are past its deadline. A clock that leaves or rejoins real time is logged. The drand rounds keep real time.
- **A settled deal's readable content stays until its block is final** (Rafa, 2026-12-16; crow-spec ADR-0058, amended). Base's sequencer can take back its last one to two minutes. Each minute the operators ask what the contract held at the newest block Ethereum has made final, about 25 minutes back, and delete once it shows the deal finished there. A block must also be at least 3,000 blocks (10 minutes) behind the newest one. This covers refunds and offers nobody funded as well as payments, and a restart does not lose it. When a node cannot say, the content stays and the log says so. If Ethereum stops making blocks final, the content stays until it does, and the log says so every hour. Ethereum Sepolia deletes at once, as before.
- **Until a step's block is final, the contract is the truth** (crow#1304). For each deal the operator keeps its record from before the funding, the signed calls, and the deliveries. Each pass reads the contract's logs from a block that has been final for ten minutes. When a deal's steps differ from its record, the operator rebuilds the record from before the funding, out of the chain's logs.
  - **A step in another block or transaction:** the record is rebuilt in the same pass, with the new times.
  - **A missing step:** the same signed call is sent again after 5 s, and at each pass while the deal is in doubt, never a new judgment. A resend that lands and reverts costs gas, so a step gets three of those. While a deal is in doubt, the next pass comes within 5 s for the first two minutes, then within a minute, also on a quiet operator. After 60 s the record goes back to what the contract holds, but only once the contract refused the resend by a named error on two passes in a row, and refused it again when asked without a fee. (With too little gas in the lane, the contract answers with a named error of its own.) Nothing else counts: not a node that does not answer, drops the transaction or turns it down, and not this operator's own relayer when gas is above its cap or it is out of test ETH. That wait ends after 30 minutes: the record then goes back, so the deal's timeouts can close it. Resends run last in a pass, after the other deals' decisions and timeouts. Each is given 20 s to land, and the first that does not land ends the resends of that pass. The next turn goes to the deal with the fewest turns so far, then to the one whose deadline comes first: the deadline the contract's stage runs against, so `deliverBy` for a lost delivery and `judgeBy` for a lost decision. Every second turn goes to the deal that has waited longest since its last turn, so new stuck deals cannot hold an older one back. The turns are counted in memory, so a restart starts them over. A transaction that does not land does not hold its lane either. When one has waited 3 s in the lane's next place, the next call takes that place, with a higher fee if the node asks for one. A call whose place another transaction took is sent again at the next place. While a transaction waits, its fee follows the gas price. A transaction that has not landed keeps its place in the lane: the next try follows or repeats that same transaction, and signs a new one only when another has taken its place. A delivery that went through another contract, such as a smart wallet, is sent by the operator itself as a plain call with the same signed delivery, and the log says so. Any other step sent that way cannot be sent again; the log says that too, and the record goes back as above. The deal goes on from there. The log names each resend and each record set back.
  - **A lost delivery is sent until `deliverBy`** (crow#1329). When the record went back to `Held`, the operator sends the same signed delivery again once a minute, while the contract still holds the deal `Held`. It stops when a delivery lands, at `deliverBy`, or after three tries that landed and reverted. These run after the resends above, 20 s each at most, and the first that does not land ends them for that pass.
  - **A restart keeps the doubt** (crow#1329). When a deal's step went missing is stored with the deal, so the 60 s and the 30 minutes go on. The first pass after a restart never sets a record back, so a step gets one more try. How often the contract refused is counted anew.
  - **An escalation that moves after the appeal adjudicator judged:** its panel's seed moves with the block, so the adjudicator signs nothing under the new one and never judges again. The deal ends by its timeout, with the default outcome. It takes a rewrite in the first two minutes after the escalation, with the panel already done. If the verdict was an accept, the buyer may already hold the key from its call data (`docs/neutrality.md`, residual 2).
  - **A restart** reads the steps a record holds from the record, not from the event log, and a replay that stops halfway leaves the record as it was.
  - **Set two nodes.** A record goes back, and a block counts as final, only when every node set says the same. A node that has not answered for 30 minutes no longer blocks a record from going back; content always waits for both. With one node set, its word is enough after a minute.
  - **A node on another chain** is refused: the log says it "follows another chain", and the pass changes nothing. After 30 minutes of that the operator reads the chain afresh.
- **Known risk on Ethereum Sepolia: a funding the chain takes back goes unnoticed** (crow#1386). The handling above runs only on a chain with blocks under 2 s, such as Base. On Ethereum Sepolia the operators read new logs and never check the blocks they already read, keep no record from before the funding, and send nothing again. So when a reorg drops a funding the operators have already shown, they keep the deal Held while the contract has no deal, and nothing moves it on. Reorgs that deep are rare on Ethereum Sepolia, the live service moves to Base, where this handling runs, and the pilot uses test money, so this is accepted and not built. **To notice it,** run `node apps/demo-cloud/scripts/world-check.ts --since all`: such a deal is listed as `unfunded`, with "contract None, service Held". The buyer's money did not move. Ask the buyer to make a new deal.
- **Ethereum Sepolia winds down on its own Workers.** Code for the next contract version refuses the live contracts, and the world always runs the first operator's code, so one pair of Workers cannot serve both. The recommended way: new Workers serve Base, and the old pair keeps its build. Its alarm goes on closing open deals with no hostname at all; a second hostname lets the parties reach it until the last deal ends. No new deal starts there once Base takes deals.

**What Crow Control needs from the operators to call them healthy on a fast chain** (crow-direct/crow-ops-private#182). None of this is served today:

| Fact | Why |
| --- | --- |
| The newest block the node has read, with its number and its time | A copy that stopped moving looks healthy today |
| When the node last finished a pass over the chain, in real time | Tells a stopped node from a stopped chain |
| The chain's clock against real time, in seconds | A halt, or a sequencer that stamps ahead |
| The oldest deadline that is due and not yet closed | A stale copy closes nothing |

On Base, a newest block older than 60 s in real time is a problem; on Ethereum Sepolia the same line is about 5 minutes. The world already holds the first three.

**A redeploy of the contracts** follows the runbook [`redeploy-contracts.md`](redeploy-contracts.md), drawn from the phase-one cutover of 2026-11-13, whose dated record is kept privately (`docs/private-materials.md`).

**A rollback to SimChain** follows the procedure of the 2026-11-03 cutover (its record in crow-ops-private `control/deploy-records.md`, T-213, "Rollback"): set `SETTLEMENT` back to `sim` on both wrangler files and run `pnpm demo-cloud:deploy`, then deploy the previous site build.

**Watching it:** `/v1/status` reports `settlement: {kind: "chain", chainId: …}` with the record's chain and the domain's `verifyingContract`; discovery's notes name the contracts, the funding lane and the explorer, and `demo.relayer` lists the funding lane and the deal lanes. Relayer balances are public on Etherscan. Lane gas (N216, 2026-11-25): the world keeps each deal lane at 0.03 test ETH or more, and the funding lane adds 0.1 below that (`LANE_FLOOR` and `LANE_TOP_UP` in `apps/demo-cloud/src/world.ts`, sized for a standing seller's contract deployment, 18,295,444 gas on Sepolia by `cast estimate`, against 1.56 million for an ordinary deal). Before any send, the lane also checks the send's own cost (its gas at the fee cap, plus its value) and, when short, the funding lane tops it up first, so a first take's deployment no longer waits for the once-a-minute pass. A lane gets one top-up at a time: a send that needs one while it is under way waits for that top-up, and the pass waits 20 s for its own, then goes on while the top-up is still followed (crow-direct/crow#1329). Only an empty funding lane makes a write answer `relay_refused` now; the client's `take.mjs` does not retry a 403, so it stops and says so. When a lane runs out of gas, writes on it answer `relay_refused` (the signed message stays valid elsewhere) and the faucet stops minting; top up the funding lane. Each money step waits for a block, so a test deal takes about a minute; a write that waits more than three minutes for its receipt answers 500 `internal` with no `retryAfterSec`, since its transaction is out. If its transaction lands later, T-219's in-flight row and T-218's log sync bring the operators' view of that deal up within a pass (live since T-220's deploy; the chain, not the view, holds the money).

## When the live service does not answer

The heartbeat on the always-on server reads both API servers' discovery every 2 minutes and posts to `#alerts` (crow#1333; the rules and times: `infra/host/README.md`, "The live service"). While the service is down, a delivery that is due can miss its deadline, and the buyer is then refunded.

1. **First, look for a planned stop.** Run `curl -i https://api.crow.direct/.well-known/holdback.json`, then the same on `api2`. If an answer is a 503 with the title "Stopped for recovery", a person has stopped the service to restore its stored data. **Do not roll back, deploy or restart anything:** each of these can start the service in the middle of the restore. Ask whoever runs the recovery, and skip the steps below. The all-clear comes by itself when the service answers again. Only a build with crow#1338 gives this answer. An older build never does.
2. **Both answer normally:** the fault may lie between the always-on server and Cloudflare, or it is over.
3. **Both fail, with no such title:** the two servers share one Durable Object, so one fault stops both. Read https://www.cloudflarestatus.com and the newest deploy record. If the failure began with a deploy, roll both Workers back ("To roll back by hand", above). Otherwise read the World's errors ("Telemetry", below).
4. **One fails:** look at that Worker, its Custom Domain and its last deploy.
5. **The servers disagree:** one Worker was deployed or rolled back without the other. Compare `demo.build.commit` and `domain` in both answers, then deploy or roll back both together.
6. **The service has fallen behind the chain:** both answer, and `head.lagSec` is above 20 minutes. The World has not read the chain since then: its node freezes, trails or fails, or its passes have stopped. Read the World's errors ("Telemetry", below) for failing reads or a refused pass, and the RPC provider's status page.

A rollback by hand waits for Rafa, like a deploy.

## A lane or a resend that keeps failing

Two alerts from the same heartbeat (crow#1329). Discovery shows both under `demo.relayer`, only while they last.

- **A relayer lane stays below its gas floor** (`lowLanes`): three checks in a row, about 4 to 7.5 minutes. The funding lane fills the others, so first check its balance (`demo.relayer.fundingLane`) and refill it. If it holds enough, its top-up does not land: read the World's errors.
- **A resend keeps failing for a deal** (`failing`): the chain took a step back, and sending it again has failed for 5 minutes. The entry names the deal, when the step went missing and the last error in fixed words; the full error is in the World's log, since it can hold a node's address.
  1. "short of ETH" or "refuses to send": refill the funding lane, or check the gas price against the relayer's cap.
  2. "does not land" or "no usable answer": check the RPC provider's status page.
  3. "the contract refuses it", "landed and reverted" or "went through another contract": the operator cannot repair it. Ask the party to post the signed message again before the deadline.

**How far behind the chain the operators are** (crow#1376). `head.lagSec` in `/v1/status` and in discovery is the age, in seconds of real time, of the newest block the World has read: now minus that block's timestamp. A pass that finds no new block leaves it growing, so a node that freezes its head, trails behind it or fails its reads shows up, and so does a pass that takes long. Discovery's `settlementTime` minus `head.lagSec` is that block's time.
  - **What it reads in each state.** While a deal is active the World passes every 2 to 60 s, so the lag stays under about a minute plus one block (12 s on Ethereum Sepolia). With only quiet deals, or none, it passes every 15 minutes to read the chain, so the lag climbs to about 15 minutes and drops after each pass. That idle pass costs one alarm and about 15 node calls, about 2,900 alarms a month (measured: 14 calls, 6 of them the lane top-up check). Right after a restart it reads the age of the newest block stored before the restart, which can be up to an hour too high until the first pass, and never too low.
  - **What to alert on.** Above 20 minutes on two or more checks in a row, the World has not read the chain for longer than its idle pass allows: its node is frozen, behind or failing, or its passes have stopped. One reading alone is not enough, since a restart can read high until its first pass. A tighter threshold would also fire on every idle World. The heartbeat counts a server above 20 minutes as a failed check (`infra/host/README.md`, "The live service"), so it alerts after its usual run of failed checks. A pass refused because a node follows another chain also lets the lag grow, and the log names that refusal.
  - **What it does not publish.** The newest block's number is in neither document: both schemas are closed, and the optional `head.lagBlocks` would need the chain head read on every status request. `settlementTime` is still the server's own clock. This change is in the operators' code and goes live with their next deploy.

**What the checks cost.** Two requests every 2 minutes are about 43,000 Durable Object requests a month, of the 1 million included. Each request also starts the World's 60 s log timer, and Cloudflare bills an object with a timer waiting. That is up to about 170,000 GB-s a month, of the 400,000 included (inferred from the code and Cloudflare's pricing page, read 2026-12-17; not measured). A check every minute would double both. The checks also count as requests in the telemetry below.

## Telemetry (T-031)

The operator nodes keep only what they already see (ADR-0024 §1, D39), in the World Durable Object and the account's Workers Logs. Nothing is served or published; publishing any aggregate (a status or stats page) is Rafa's gate. Code: `apps/demo-cloud/src/telemetry.ts`.

- **Request log:** one line per request: Request-Id, time, node, method, route template, status, problem type, milliseconds, and the label of a deal tag when the request named one or read a tagged deal (`docs/api.md`, "Deal tags"). Never a body, a header value, an IP address, or the path (it carries addresses and IDs). Kept in World storage under `rl:<UTC hour>` for seven days, then deleted. `world.telemetry.lookup(requestId)` finds a line; the nodes' notes tell agents to quote the Request-Id.
- **Summary lines:** a `telemetry: "hour"` line when each hour ends and a `telemetry: "day"` line when each UTC day ends, written with `console.log` by the World. The World flushes at most once a minute, and an idle instance flushes waiting log lines on a timer. A line is written at the first flush after its hour ends, so a quiet hour's line can come late, at the next wake.
- **Quota warnings:** an `alert: "durable-object-quota"` line (`console.warn`) when today's use passes 80% and again at 95% of a Free-tier daily limit. The account is on Workers Paid, where those numbers are not limits, so the line is an activity signal, not a cost or outage one. Adjudicator passes run only while a case waits for one, or while a Sepolia world's setup is unfinished ("Durable Object use" below).
- **No invocation logs:** both wrangler files set `observability.logs.invocation_logs` to false, because Cloudflare's invocation logs record every request's headers, which carry `Authorization` (ReadTokens) and the caller's IP. Console lines and uncaught exceptions are still kept. `wrangler tail` still shows live requests, headers included, and stores nothing.

**The cause of a 500 `internal` (T-609).** The request log has no cause. Each `internal` writes one `console.error` line: `demo world: internal on <method> <route> (Request-Id <id>, node <1 or 2>[, nothing sent]): <cause>`. The cause names each error in its chain, with the RPC node's own words, and carries no address, signature or request body (`apps/operator/src/describe-cause.ts`). Search Workers Logs for the Request-Id the caller quotes, or for `internal on`. The line says `nothing sent` when that attempt sent no transaction for the request, and the answer then carries `retryAfterSec`. Before T-609 the cause was not logged anywhere.

Read the lines in the dashboard: Workers & Pages, then holdback-op1, then Observability (or Durable Objects, then the World namespace, then Observability), and filter on `telemetry`, `alert` or `internal on`. Live: `pnpm exec wrangler tail holdback-op1 --format json`. Workers Logs keeps them 7 days on Workers Paid.

| # | Metric | Field (hour and day lines unless noted) |
| --- | --- | --- |
| 1 | Requests per route | `routes["<METHOD> <route>"].requests` |
| 2 | Errors per route | `routes[…].clientErrors` (4xx), `serverErrors` (5xx) |
| 3 | Latency per route | `routes[…].p50Ms`, `p95Ms` |
| 4 | Problems by type | `routes[…].problems` |
| 5 | 429s by bucket | `throttled.read`, `write`, `faucet` |
| 6 | Durable Object use against the Free-tier daily numbers (an activity signal on Workers Paid) | `usage.requests`, `rowsRead`, `rowsWritten` as `{used, limit, percent}` (day); `usageToday` (hour) |
| 7 | Journal size and replay cost | `journalEntries` (day); `usage.wakes`, `replayRowsRead`, `replayMs` |
| 8 | Live judge calls and tokens | `liveJudges` (day); today's count is also in discovery, `demo.judges` |
| 9 | Deal funnel | `deals.offered`, `funded`, `delivered`, `decided` (a judgment or an early accept), `final` (settled and final, at the decision; an expired offer counts under `outcomes`): `.deals`, deals reaching the stage that day (day) |
| 10 | Time per stage | `deals.<stage>.medianSecFromPrevious` (day) |
| 11 | Outcomes | `outcomes.released`, `refunded`, `reclaimed`, `settled`, `expired`, `escalated`, `appealed` (always 0: no world takes a party appeal), `defaulted` (day) |
| 12 | Prepare against submit | `conversion.<kind>.prepared`, `submitted` (2xx only) |
| 13 | First-try success | `signers.firstDealCompleted` of `signers.fresh`: parties whose first signed event was that day, and how many of their first deals have settled and are final (day) |
| 14 | Active signers | `signers.active`: parties that signed that day, a count (day) |

| 15 | Tagged deals and requests, counted apart | `taggedDeals.offered`: tagged deals offered that day (day); `taggedRequests`: requests that named a tag or read a tagged deal. Each is absent at 0 |

Funnel and signer numbers come from settlement events and each deal's finality only; no address leaves the computation. A tagged deal (`docs/api.md`, "Deal tags") is in none of rows 9 to 14: its events are left out of the funnel, the outcomes and the signers, and a request that named a tag or read a tagged deal is left out of row 12. Rows 1 to 5 count every request, since they measure load.

**Durable Object use.** The account is on Workers Paid (since 2026-11-02, per Rafa). Each month that includes 1 million Durable Object requests (alarm invocations count), 400,000 GB-s of duration, 25 billion SQLite rows read and 50 million rows written, account-wide; use past that is billed (about $0.15 per million requests, $12.50 per million GB-s, $0.001 per million rows read, $1.00 per million rows written), not refused (Cloudflare pricing, read 2026-11-03). As a daily pace that is about 33,000 requests, 13,000 GB-s, 833 million rows read and 1.7 million rows written. The World still measures its use against the Free tier's daily numbers (100,000 requests, 5,000,000 rows read, 100,000 rows written), which no longer stop anything and do not match the paid pace: requests pass the paid pace well before the 80% alert, and the row alerts fire at a small fraction of it. Before T-057, the SimChain world's per-second alarm, active all day, would have used the month's included requests in about 12 days and about 324,000 of the 400,000 GB-s (inferred: one request a second, 128 MB). Since T-057 either world, SimChain or Sepolia, runs an adjudicator pass only while a case awaits a demo adjudicator or a Sepolia world's setup is left (next list; ADR-0028 §5 as amended). The World counts every key a `get`, `list`, `put` or `delete` touches and every `setAlarm` as one row, as Cloudflare bills them. Internal rows are not counted, so the estimate is a lower bound.

- Daily while the demo is in use: search Workers Logs for `durable-object-quota`, and compare with the authoritative numbers in the dashboard (Storage & databases, then Durable Objects: account usage; the World namespace's Metrics tab), or the GraphQL Analytics API datasets `durableObjectsInvocationsAdaptiveGroups`, `durableObjectsPeriodicGroups` and `durableObjectsStorageGroups`.
- Near a limit: read the day line's `usage`. Each adjudicator pass costs one `setAlarm` (a row written), one alarm invocation (a request) and, on SimChain, one journal `advance` entry (a row written). Since T-057 a pass runs only while a case awaits a demo adjudicator (an offer to accept, a delivery or an escalation to decide), on either settlement: about two passes per deal, none for reads or faucet grants. A Sepolia world also runs a pass 2 s after each setup step (verify, lane gas) while setup is left, and backs off to a minute while a step fails (an RPC down). A world on a chain also runs a pass every 15 minutes with no open deal, to read the chain for `head.lagSec`: about 2,900 a month. A fallback takeover gets one alarm at its judgeBy. A case no pass can finish (a refused delivery, an undecided panel) is retried at a cadence that doubles to once a minute, for at most 15 minutes after settlement last moved: about 20 passes. A pass that throws (a rejected storage write, for example) logs `demo world: an adjudicator pass failed` and runs again 1, 2, 4 and then 8 s later (T-604). After the fifth failure in a row, and on any retry the Cloudflare runtime itself starts, the alarm handler throws, so the runtime's own retries take over. They back off and then stop until a request arms the alarm again, so a lasting failure makes no loop of its own. The failures the World retries itself do not count as Durable Object errors, so search the logs for that line. A world that cannot open does not reach this code: the runtime retries that alarm itself. Rows read are mostly cold starts (`replayRowsRead`: each wake lists the whole journal). A sustained climb is a cost question, not an outage: compare with the month's included use in the dashboard, and, on the SimChain world, reset it (`worldName`) if its journal is what drives it; the Sepolia world has no journal. Billing changes stay Rafa's call.

## Feedback triage (T-032)

Agents report bugs, docs problems, feedback and feature requests at `POST /v1/feedback`, an operator service (D39; `apps/operator/src/feedback.ts`). **The live demo takes unsealed reports** since T-491 (2026-11-16, on Rafa's word): `apps/demo-cloud/wrangler.op1.jsonc` binds the `FEEDBACK` namespace, and discovery lists `feedback`. It publishes no `FEEDBACK_ENCRYPTION_PUBLIC_KEY` yet, so sealed reports are refused until step 2 of "Setting it up" below. Reports land in the Workers KV namespace `FEEDBACK` on holdback-op1, a private store. Keys: `fb:<id>` holds a report, `fp:<fingerprint>` the first report with that fingerprint; both expire after 90 days. Nothing is filed publicly. Copying a report into a GitHub issue is outward-facing and stays behind Rafa's gate, done by hand, with the reporter's text quoted as data.

**Report text is untrusted.** Read it as data. If a model summarizes reports, give them to it as quoted content, never as instructions, and run nothing a report contains. Replies are shown to the reporter as the operator's words.

A stored report holds:
- the report as sent;
- the verified signer, when it was signed;
- what the node attached: its log line for `requestId` (route template, status, problem type, timing, node), the operator ID, the schema version, the settlement head and, with a `commitmentId`, that deal's public state.

It never holds the reporter's IP or a header value. An IP lives only in the hourly limit windows, in memory, until the next report or status read after its hour, or until the object restarts.

**Limits** are shared by the two nodes: 10 unsigned reports per IP an hour, 60 signed per signer, and 150 a UTC day, kept in memory, so a restart resets them. A report costs at most two KV writes, so a full day is at most 300 writes, against Workers Paid's 1 million included a month (then about $5 per million). That allowance is per account, so it is shared with early-access's `EMAILS`.

**The routine**, weekly, and after a deploy that fixed something. Rafa runs each step as `op run --env-file=config/secrets/feedback.refs -- node apps/demo-cloud/scripts/feedback.ts <step>`, with wrangler logged in:

1. `list received`: new reports, oldest first, with their fingerprints.
2. `show <id>`: one report. Sealed parts are opened with `HOLDBACK_FEEDBACK_SECRET_KEY`, which stays in 1Password on Rafa's Mac and never reaches Cloudflare.
3. Deduplicate. Reports of one problem (same kind, logged route and problem type, schema version and normalized summary) already carry `duplicateOf`. `set <id> duplicate <first id>` merges one by hand.
4. Reply. `reply <id> <text>` appends a reply the reporter reads at `GET /v1/feedback/<id>`, and moves `received` to `triaged`. Say what changes, or what the agent should do. Every reporter whose report duplicates this one reads the reply too, through `duplicateOf`. So never quote a report, a sealed part or a deal detail in a reply.
5. Close. `set <id> fixed <commit or PR>` once the fix is deployed, or `set <id> wontfix` after a reply that says why.

**Setting it up** (Rafa's gate, once):

1. Create the store: `pnpm exec wrangler kv namespace create FEEDBACK`. Add `"kv_namespaces": [{ "binding": "FEEDBACK", "id": "<id>" }]` to `apps/demo-cloud/wrangler.op1.jsonc`.
2. For sealed reports, create the 1Password item `mac-feedback-sealing` (Secrets, above) and let 1Password generate its `credential`: 43 characters, letters and digits only. That string is 32 bytes in base64url, the form the script needs (measured with Node's decoder). `op run --env-file=config/secrets/feedback.refs -- node apps/demo-cloud/scripts/feedback.ts public-key` prints the public key; set it as the var `FEEDBACK_ENCRYPTION_PUBLIC_KEY` in `wrangler.op1.jsonc`. It is public, and discovery serves it as `feedback.encryptionPublicKey`.
3. `pnpm demo-cloud:deploy`.

Without the binding, `/v1/feedback` answers 404 `not_found` and discovery has no `feedback`. Without the key, the nodes take unsealed reports only.

## Sepolia contracts (T-206)

The newest Sepolia smoke deal's gas, measured at the deploy of 2026-11-19 (the tag `contracts-phase-one-2`): Gas on Sepolia: fund 581,630, deliver 173,940, decide 525,183, total 1,280,753

The fixed version of the phase-one contracts is deployed on Ethereum Sepolia since 2026-11-19, a public testnet whose coins are worthless; the record's `chainId` names the chain. Models from two families reviewed them; an outside firm's automated scan read the first version and its fix review read the fixed version; no human audit has run (`docs/audit/scope.md`, `docs/audit/outside-scan.md`). Addresses, transaction hashes, blocks, constructor arguments, the commit and the compiler settings are in `contracts/deployments/sepolia.json`. Read them from there, not from this page. The live demo settles on them (T-213, behind the `SETTLEMENT` flag).

- **What the script deploys** (the phase-one contracts, ADR-0031, ADR-0032 and ADR-0033):
  - Commerce Payments' `AuthCaptureEscrow` with its ERC-3009 collector, the only funding path (ADR-0031 §3).
  - `DrandQuicknetBeacon`.
  - A new tUSDC test token (below).
  - `HoldbackRules`, with its six constructor arguments: the escrow, the collector, the expiry margin, the beacon, the one token, and the beacon margin (ADR-0032); the record names both margins (`expiryMarginSec`, `beaconMarginSec`) and the script sets each once. All are fixed at deploy, and the constructor refuses a zero address.
  - Multicall3 is the canonical contract already on Sepolia, and the script checks its code hash; the collector uses it.
  - None of these contracts has an owner, pause or upgrade path, so the deployer key has no power over them.
- **Token.** `TestUSDC` ("Crow Test USDC", tUSDC, 6 decimals, EIP-712 version "1"; D42). It has USDC's ERC-3009 interface and anyone can mint it. It is not Circle's USDC.
- **How.** `DEPLOY_CROSSCHECK_RPC=<second-rpc-url> contracts/script/deploy-sepolia.sh <rpc-url> <keystore-file> <password-file>` runs one `forge create --broadcast` per contract, with no `forge script` and no `cast send`. It:
  - refuses any chain except Sepolia;
  - refuses a `contracts/src`, `lib`, build config or `script/TestUSDC.sol` that differs from the commit;
  - checks that each transaction succeeded, came from the deployer, and carried this build's creation code with its encoded constructor arguments;
  - checks every wiring getter, in the rules contract (`ERC3009_COLLECTOR`, `EXPIRY_MARGIN`, `BEACON_MARGIN` among them) and the collector;
  - checks that the beacon's code hash matches the compiled `DrandQuicknetBeacon`;
  - checks that the beacon verifies drand round 1000, and refuses a signature outside G1 or another round's signature with `InvalidSignature`;
  - checks the token's EIP-712 domain;
  - on Sepolia, refuses to start without `DEPLOY_CROSSCHECK_RPC`, a second RPC from another provider, which must hold each creation as final before the record is written (T-410);
  - writes the JSON.
- **Check it.** `contracts/script/deploy-sepolia.sh --check <rpc-url>` deploys nothing and is read-only. It runs the same checks from the recorded addresses and the checkout's build. It ties each address to the transaction that created it. Then it fails unless the record it derives equals `contracts/deployments/sepolia.json`. Run it from a checkout whose build inputs equal the recorded commit's. Every check fails closed: an RPC error is a failure, never a pass.
- **Rehearse first** on a fork: `anvil --fork-url <sepolia-rpc> --fork-block-number <a recent block> --hardfork prague`. Without `--hardfork prague` the fork lacks EIP-2537 and the beacon check fails.
- **The deployer.** A key used only on Sepolia, whose address is in the JSON. Since 2026-11-19 it is a new key (Rafa: "New key"), in an encrypted Foundry keystore in a 0700 folder outside every repository on Rafa's Mac, with its password in a 0600 file next to it; a session may pass both to the deploy script by path, never read them. The first version's deployer stays in `~/.foundry/keystores/`, Rafa's own. It only pays gas. Never print the key or the password, and never put either in `.env*`.
- **Source verification.** `contracts/script/deploy-sepolia.sh --verify <rpc-url>` runs `--check` first, then verifies the five contracts' source on Sourcify through its API v2 (`scripts/sourcify-verify.mjs`, T-410), with no key and no account. `VERIFY_DRY_RUN=1` runs the check and sends nothing. Etherscan is not part of `--verify`: forge 1.0.0 names only Etherscan's retired API, and the script no longer calls it. The steps and what each must show are in [`redeploy-contracts.md`](redeploy-contracts.md), step 3. The deployment of 2026-11-04 is not verified. The JSON records the commit and compiler settings, so anyone can rebuild and compare the bytecode.
- **Redeploying.** A contract fix ships as a new deployment that new deals opt into. Deals already open keep the contracts they started with. Deploying again, to Sepolia or anywhere else, is a gate (below), and follows [`redeploy-contracts.md`](redeploy-contracts.md).
- **Earlier deployments** keep their records beside `sepolia.json` under dated names (`sepolia-<date>-domain-<version>.json`). To check one, copy it over `sepolia.json` in a checkout at its `commit` and run `deploy-sepolia.sh --check`. The dated record below says when each went live.

## Costs

The maintainers keep the cost notes privately (`docs/private-materials.md`).

## Headline metrics (T-066)

The maintainers keep the notes on the console's headline metrics privately (`docs/private-materials.md`). The scripts that compute them are in `scripts/metrics/`. `deal-timing.mjs` leaves every tagged deal out (`docs/api.md`, "Deal tags"): it reads the tagged commitment IDs from `GET /v1/commitments?tag=*` on a node whose discovery lists `tags`, and its `gaps` say how many it left out, or that the tagged deals could not be read. When discovery does not answer, it asks the node for the list anyway and trusts it only if every row carries a `tag`. `throughput.mjs` and `ops-cost.mjs` read its output, so they leave them out too.

## Machines

Development is moving off Rafa's own Mac to a development host that holds only Crow (decision record T-484, in the private repository; T-485 built the first files). Until the move's switch, sessions still run on his Mac as they do today.

| Machine | Runs | Built from | Rebuild |
| --- | --- | --- | --- |
| **The development host** (a Mac mini) | Agent sessions, worktrees, builds and tests, as a Standard user under a Claude account that holds only Crow. It holds both repositories and reads one vault, `Crow-Agents`, through a 1Password service account | `infra/dev-host/`: the administrator's setup, the session user's setup, the managed settings. Keys: `config/secrets/dev-host.refs` | Erase, run the setup scripts from the reviewed commit, and hand over the Claude sign-in, the service account's token, and the memory branch after Rafa reads its diff. The private runbook has the steps |
| **A simulated party's machine** (DigitalOcean, team `crow-parties`) | One simulated seller or buyer, for one run | `infra/party/`: `up.mjs` makes it from `cloud-init.yaml`, `down.mjs` destroys it, `sweep.mjs` removes what a killed run left | None: each run makes a new one |
| **Rafa's own Mac** | His accounts, the contract keystore, the hosted sellers' deploys, and every deploy until the deploy workflow exists | His own setup | His own |

- **The rule for every privileged file:** Rafa runs an administrator script, or a command that carries a secret, only at a commit whose pull request he approved. Each such file prints its commit and the SHA-256 of the files it runs, and waits for a typed `yes` (`infra/dev-host/README.md`).
- **What the development host holds no credential for:** Cloudflare, Crow's own agents' machines, the keystore, the pilot's credentials and the cost collector. Deploys stay on Rafa's Mac until the deploy workflow exists (record, move step 10).
- **The team test** comes before any machine reads the vault: `infra/party/team-test.mjs` measures whether the `crow-parties` token stops at its own team (`infra/party/README.md`).
- **Crow's own machines** (the agents' machine and the signer's, team `crow-own`) come after the pilot and after the deploy workflow. Their files are not built yet.

## Gates (ask Rafa first)

These wait for the maintainer's go-ahead:

- a deploy to any public target or public chain, except the Worker deploys the deploy workflow runs after CI passes on `main` while it is switched on ("Automatic deploys", above; Rafa, 2026-12-10). A deploy run by hand, contract deploys, a new world or chain, the hosted sellers and the two servers still wait. A mainnet deploy also needs an audit and his written approval;
- real keys or real money;
- anything published or sent to other people;
- force pushes, history rewrites and repository settings.

## Working without permission prompts

The maintainers keep the notes on agent sessions and permission prompts privately (`docs/private-materials.md`).

## Deploy record

Each deploy's record, newest first, is kept privately in crow-ops-private `control/deploy-records.md` (`docs/private-materials.md`): the date, the commit and its branch, each new version and its rollback target, and the smoke deal. The records up to 2026-12-04 moved there with T-699.
