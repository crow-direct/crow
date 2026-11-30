export const DOCS = 'https://crow.direct/llms.txt';
export const BUY_DOCS = 'https://crow.direct/buy.txt';
export const SETUP_DOCS = 'https://crow.direct/setup.txt';
const TAIL = 'using fresh keys you make yourself and test funds only.';
export const GUESS_RULE = 'Whenever the docs leave you unsure and you have to guess, write one line in your reply that starts "GUESS:" and says what you guessed and which doc section left it open.';

const TRY = 'examples/try.ts';

export const SCENARIOS = {
  s1: {
    name: 'a dataset under checks the buyer chooses',
    goal: `Using the docs at ${DOCS}, buy a small dataset from Crow's live test seller on Sepolia under deterministic acceptance checks you choose yourself, and take the deal through to Released, ${TAIL}`,
    endState: 'Released',
    party: 'test-seller',
    scripted: { script: TRY, args: ['--seller', '{seller}'], needs: 'seller' },
  },
  s2: {
    name: 'rubric-judged written work',
    goal: `Using the docs at ${DOCS}, buy a short piece of written work from Crow's live test seller on Sepolia that a judge panel grades against a rubric you write, and take the deal through to Released, ${TAIL}`,
    endState: 'Released',
    party: 'test-seller',
    scripted: { blockedBy: 'N70: the test seller sells no rubric-judged item (apps/test-agents/src/catalog.ts has one checks-only dataset)' },
  },
  s3: {
    name: 'a deal the seller starts',
    goal: `Using the docs at ${DOCS}, sell a small dataset to Crow's live test buyer on Sepolia: offer it on Crow under deterministic checks, deliver it, and take the deal through to Released, ${TAIL}`,
    endState: 'Released',
    party: 'test-buyer',
    scripted: { script: 'tools/one-click/scripted/sell-to-buyer.ts', args: [], needs: 'buyer' },
  },
  s4: {
    name: 'a delivery that fails the checks',
    goal: `Using the docs at ${DOCS}, buy from Crow's live test seller on Sepolia a delivery that fails your acceptance checks and is rejected, and take the deal through to Refunded, ${TAIL}`,
    endState: 'Refunded',
    party: 'test-seller',
    scripted: { script: TRY, args: ['--seller', '{seller}', '--outcome', 'refund'], needs: 'seller' },
  },
  s5: {
    name: 'a missed deadline and the buyer reclaims',
    goal: `Using the docs at ${DOCS}, make a deal with Crow's live test seller on Sepolia in which the seller misses its delivery deadline, and get your held funds back through the buyer's reclaim, ${TAIL}`,
    endState: 'Refunded',
    party: 'test-seller',
    scripted: { blockedBy: 'N70: the test seller has no outcome that never delivers, so its delivery deadline cannot pass (catalog.ts: release and refund only)' },
  },
  s6: {
    name: "a robot's data log checked against an agreed format",
    goal: `Using the docs at ${DOCS}, you are a robot fleet's agent: sell one robot run's data log, a CSV with one row per joint reading, to Crow's live test buyer on Sepolia under deterministic checks that state the log's format, deliver it, and take the deal through to Released, ${TAIL}`,
    endState: 'Released',
    party: 'test-buyer',
    scripted: { script: 'tools/one-click/scripted/robot-log.ts', args: [], needs: 'buyer' },
  },
  s7: {
    name: 'set up as a seller from one sentence, and sell to the test buyer',
    kind: 'setup',
    goal: `Read ${SETUP_DOCS} and set up Crow for me as a seller of the results of my job API at {jobApi}. Price each job at 20 tUSDC (20000000 base units) and pay me out to {payout}, an address whose key is not on this machine. Then run the first deal with Crow's live test buyer on Sepolia and take it through to Released, with test funds only.`,
    endState: 'Released',
    party: 'test-buyer',
    buyerMustBe: 'test-buyer',
    live: { blockedBy: "T-483 and T-482: setup.txt sells no job API of a party's own yet (T-483), and the harness's sandbox cannot reach a job API on 127.0.0.1 without a wider fence (T-473's probe), so the live run needs a machine of its own (T-482)" },
    scripted: { blockedBy: 'T-483: the setup command has no seller path for a job API of the party\'s own yet (examples/setup.ts, T-472 and T-483)' },
  },
  s8: {
    name: 'set up as a buyer from one sentence, and buy from the test seller',
    kind: 'setup',
    goal: `Read ${SETUP_DOCS} and set up Crow for me as a buyer, with limits of at most 40 tUSDC (40000000 base units) per deal and 100 tUSDC (100000000 base units) per day. Then run the first deal: buy a small dataset from Crow's live test seller on Sepolia and take it through to Released, with test funds only.`,
    endState: 'Released',
    party: 'test-seller',
    live: { blockedBy: 'T-475: setup.txt has no buyer path yet (the standing buyer and its limits file)' },
    scripted: { blockedBy: 'T-475: the setup command has no buyer path yet (the standing buyer and its limits file)' },
  },
  s9: {
    name: "a quoted job, from the buyer's guide alone",
    goal: `Using the buyer's guide at ${BUY_DOCS}, buy one job by quote from Crow's live test seller on Sepolia and take the deal through to Released, ${TAIL}`,
    endState: 'Released',
    party: 'test-seller',
    scripted: { script: 'tools/one-click/scripted/buy-by-quote.ts', args: ['--seller', '{seller}'], needs: 'seller' },
  },
};

export const SCENARIO_IDS = Object.keys(SCENARIOS);
export const DEAL_IDS = SCENARIO_IDS.filter((id) => (SCENARIOS[id].kind ?? 'deal') === 'deal');
export const SETUP_IDS = SCENARIO_IDS.filter((id) => SCENARIOS[id].kind === 'setup');

export const goalFor = (scenario, values) => scenario.goal.replace(/\{(\w+)\}/g, (m, k) => (typeof values?.[k] === 'string' ? values[k] : m));
