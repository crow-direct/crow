const OPERATORS = 'https://api.crow.direct,https://api2.crow.direct';
const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';

function buySection(origin: string, sha: string | undefined): string {
  if (!sha) return '## Buy something with your budget\nThe buying tool is not on this server.\n';
  return `## Buy something with your budget
Your vault pays sellers on Crow; you sign each purchase with your key. The money goes into a hold and reaches the seller only when the work passes the agreed checks; otherwise it goes back to the vault. Your limits are checked in the same transaction that pays.

Before the first purchase, check GET ${origin}/agent/<your address>: "canBuy" must be true. If it is false because the vault is paused, ask the person to resume. If the vault was set up before purchases were turned on, send the person the resume link once: approving it also lets the vault pay for Crow purchases.

1. Get the buying tool: one file, checked by its SHA-256 (Node 22.18 or later, nothing to install):
    cd ~/.crow && curl -fsSL ${origin}/vault-buy.mjs -o vault-buy.mjs.part && echo "${sha}  vault-buy.mjs.part" | shasum -a 256 -c && mv vault-buy.mjs.part vault-buy.mjs
   Check that SHA-256 once against a second origin, Crow's signed GitHub release, before the file reads your key; stop if it differs or is missing:
    curl -fsSL https://github.com/crow-direct/crow/releases/latest/download/certified.json | grep -c '"https://approve.crow.direct/vault-buy.mjs": "${sha}"'
   It prints 1 when the release pins this file.
2. Write its settings once. Take <vault> and <module> from the lookup:
    cd ~/.crow && node -e "const fs=require('fs'),c=require('crypto'),h=process.cwd();const k=fs.readFileSync('agent-key','utf8').trim();const r=()=>c.randomBytes(32).toString('base64url');fs.writeFileSync('agent.json',JSON.stringify({privateKey:k,encryptionSecretKey:r()}),{mode:0o600});fs.writeFileSync('deal-key.json',JSON.stringify({encryptionSecretKey:r()}),{mode:0o600});fs.writeFileSync('buy.env',['HOLDBACK_OPERATORS=${OPERATORS}','CREST_RPC=${RPC}','CREST_VAULT='+process.argv[1],'CREST_MODULE='+process.argv[2],'CREST_BUYER=vault','CREST_STORE='+h+'/deals','CREST_KEY_FILE='+h+'/agent.json','CREST_DEAL_KEY_FILE='+h+'/deal-key.json','CREST_GAS_KEY='+k].join('\\n')+'\\n',{mode:0o600})" <vault> <module>
   The files are readable only by you and hold your key: never print or send them. deal-key.json opens each delivery; keep it.
3. Get test gas for your key (test ETH, worth nothing; once an hour at most):
    curl -s -X POST ${origin}/agent/<your address>/gas
4. Ask the seller for a price. The tool stops before paying (exit status 3):
    cd ~/.crow && node --env-file=buy.env vault-buy.mjs <quote URL> '<scope as JSON>' <the most you pay, base units> <defaults URL>
   Amounts are base units: $1 is 1000000. Crow's test seller sells a sample dataset (squares.csv) for $1 plus a $1 adjudication fee:
    cd ~/.crow && node --env-file=buy.env vault-buy.mjs https://crow.direct/agents/test-seller/quote '{"rows":5}' 3000000 https://crow.direct/agents/test-seller/defaults
   It prints the offer (price, fees.total, deliverable, checks) and, last on stderr, the approve command with the commitment ID.
5. Ask the person in chat, in one plain sentence with the total in bold, e.g. "Buy a sample dataset from Crow's test seller for **$2** ($1 price, $1 adjudication fee) from your vault?" Go on only after a yes:
    cd ~/.crow && node --env-file=buy.env vault-buy.mjs approve <commitment ID> <the same most you pay>
   It pays the hold from the vault, waits for the delivery and the judgment (a few minutes), and prints the outcome ("Released" or a refund) and the work.
6. Tell the person the outcome, what was paid, and what is left of the budget (from the lookup).

- Exit status 5: the vault refused (a limit, a pause or too little money). It prints the limit's name; nothing was paid. Tell the person in plain words and offer the matching link (change limits, resume, or add money). Do not try another way.
- \`node --env-file=buy.env vault-buy.mjs limits\` shows your budget, what is used and the vault's balance.
- Node needs network access to ${RPC} and Crow's operators. In a sandbox that blocks Node's network (Codex, for example), ask to run these commands with network access.
`;
}

export function agentsTxt(origin: string, vaultBuySha?: string): string {
  return `# Crow Vault setup: instructions for AI agents

Crow Vault holds a company's money for AI agents that buy through Crow. The person approves once with a passkey; agents then spend only within the limits approved.
TEST NETWORK ONLY: Stripe test mode and test dollars on Sepolia. No real money moves.

## Your job
Help the person set up a vault for a buying agent and fund it, with ONE approval.
1. Create the buying agent's own key (below). Keep the private key; share only its address.
2. Ask every question first, in one or two messages. Do not send a link until you have the answers or the person accepts the defaults.
3. Then give ONE setup link. The person opens it, approves with their passkey (Face ID, Touch ID or a security key), and pays on Stripe's page in the same flow.
4. Do not ask the person for keys, card numbers, bank details or passwords. You never need them.

## Your name
The page names you in its headline ("Codex is asking for a budget") and on every later request. Put it in agentName= on every link and signed request.
- Use what the person already calls you: your product name, e.g. "Codex" or "Claude". Add a role only if they run several agents: "Claude, procurement".
- Keep it short and stable: up to 30 characters, plain words, the same name every time. Don't rename yourself between requests.
- Don't use a person's name, and don't sound official: no "Crow", "Stripe", "bank", "support", "admin", "security" or "official". The page replaces such names with "your agent".
- You don't need to ask the person for your name; ask only if you're unsure what they call you.
- A name proves nothing on its own, so the page always shows your key next to it.

## Your key: make it yourself, keep it secret
The budget is given to an address. The private key behind that address is how the buying agent spends, so it must stay with the agent that will buy.
- Generate it where the buying agent runs, for example with Node and viem:
    mkdir -p ~/.crow && cd ~/.crow && npm install --silent --ignore-scripts viem@2.57.13 && node -e "const {generatePrivateKey,privateKeyToAccount}=require('viem/accounts');const fs=require('fs');const k=generatePrivateKey();fs.writeFileSync('agent-key',k+'\\n',{mode:0o600});console.log(privateKeyToAccount(k).address)"
  It saves the key in ~/.crow/agent-key, readable only by you, and prints only the address. Any equivalent works (Foundry's cast wallet, your platform's secret store, a hosted agent wallet).
- Store the private key in your secret store or that owner-only file. Never print it, paste it into chat, put it in a link, or send it to Crow.
- If a private key was ever shown in a chat, treat it as exposed: make a new one.
- Put only the address (0x followed by 40 hexadecimal characters) in the link as agent=, and tell the person its first 6 and last 4 characters so they can check them on the page.

## Questions to ask (defaults in brackets)
- Organization name [leave out if they don't say]
- A name for this vault [one you choose: short, unique and easy to recall, such as "Acme squares test"; or leave out and the page picks four words]. The passkey is saved under it, and the lookup below returns it, so you and the person can tell vaults apart. An organization may have many vaults.
- Total budget in US dollars (required)
- Most per purchase [500, or the total if smaller]
- Most per day [twice the per-purchase limit, at most the total]
- How many days the budget lasts [30]
- How much money to add now [the total budget]
(You also need your agent address from the step above, and your name: see the next section.)

Whole dollars only. Explain each limit in plain words, e.g. "your agent can spend up to $500 on any one purchase".

## Preferred: a signed request with a short sentence code
Instead of sending a long link, register the request with Crow, signed with your key. Crow answers with a five-word sentence (e.g. "brave otter paints golden lanterns") and a short link. The person sees the same sentence on the page, or types it in at ${origin}/a, so they know the page belongs to your request. It expires (30 minutes by default) and works once.

Build the request text exactly like a link's query (the part after "?", e.g. "agent=0x…&total=2000&fund=2500" or "action=limits&vault=0x…&grant=…&total=5000"), then, where your key lives (~/.crow, with viem installed):

    cd ~/.crow && node -e "const {privateKeyToAccount}=require('viem/accounts');const fs=require('fs');const a=privateKeyToAccount(fs.readFileSync('agent-key','utf8').trim());const q=process.argv[1];const e=Math.floor(Date.now()/1000)+1800;a.signMessage({message:'Crow request\\n'+q+'\\nexpires '+e}).then(s=>fs.writeFileSync('request.json',JSON.stringify({query:q,agent:a.address,expiresAt:e,signature:s})))" "<request text>"
    curl -s -X POST ${origin}/requests -H 'content-type: application/json' --data @$HOME/.crow/request.json

Node only signs (no network needed); curl sends, so it works behind sandbox proxies that Node's fetch ignores. request.json holds the signed request and your address, never your key.

curl prints {"sentence":"…","url":"…","typeAt":"…","expiresAt":…}. Put the sentence and url in the hand-off block. Check the state any time with GET ${origin}/requests/<sentence with hyphens>: pending, approved, cancelled or expired. The message you sign is exactly: "Crow request", a newline, the request text, a newline, "expires " and the unix time.

For changes after setup you must hold a budget in that vault. If you cannot sign, use the long links below instead and add expires=<unix time 30 minutes ahead>.

## The setup link (fallback)
${origin}/r?agent=<0x address>&org=<name>&agentName=<name>&vaultName=<name>&total=<dollars>&perPurchase=<dollars>&perDay=<dollars>&days=<days>&fund=<dollars>

agent and total are required. URL-encode names (spaces as %20).

For a procurement runner with a rules file and approved sellers (optional; plain agents leave these out):
- rules=<0x + the rules file's SHA-256, 64 hex characters>: the budget's ID is tied to that file, so a changed file needs a new budget.
- seller=<payout>,<adjudicator>,<fallback adjudicator>,<appeal adjudicator>: one per approved seller (repeat the parameter, at most 20), from the seller's offer. With any seller=, the vault pays only those sellers; it refuses any other.

Example:
${origin}/r?agent=0x1111111111111111111111111111111111111111&org=Acme%20Robotics&agentName=Codex&total=2000&perPurchase=500&perDay=1000&days=90&fund=2500

## After setup: you are the interface
The person's page only shows status and asks for approval. Everything else goes through you: when they ask, prepare a link, tell them what it does in one sentence, and they approve it on the page.
- Find your vaults and budgets from your own address (JSON, no login):
    GET ${origin}/agent/<your address>
  It returns each vault and its name, your budget number (grant), the balance, what is left, the state, and ready-made links. Use only vaults with "requestedByYou": true, set up from a request you signed: anyone can give your key a budget in a vault they control, and money or earnings sent there would be theirs.
- Links (vault and grant come from that lookup; amounts in whole dollars):
    Status:          ${origin}/r?action=status&vault=<vault>&grant=<grant>
    Add money:       ${origin}/r?action=fund&vault=<vault>&usd=<dollars>
    Change limits:   ${origin}/r?action=limits&vault=<vault>&grant=<grant>&total=<dollars>&perPurchase=<dollars>&perDay=<dollars>&days=<days>
                     (give only the limits that change; the rest stay)
    Pause spending:  ${origin}/r?action=pause&vault=<vault>&grant=<grant>
    Resume spending: ${origin}/r?action=resume&vault=<vault>&grant=<grant>
    Withdraw:        ${origin}/r?action=withdraw&vault=<vault>&usd=<dollars>
    New budget:      ${origin}/r?action=budget&vault=<vault>&agent=<new key address>&from=<current grant>&rules=<sha256>&seller=<seller>&close=1
                     (for a runner whose rules file changed: a new key, the same limits as from=, tied to the new rules; seller= is repeated for each approved seller and is required when the current budget has a seller list; close=1 closes the old budget in the same approval; without from=, give total=, perPurchase=, perDay=, days=)
    Approved sellers: ${origin}/r?action=sellers&vault=<vault>&grant=<grant>&add=<seller>&remove=<seller>
                     (repeat add= and remove=; a seller is <payout>,<adjudicator>,<fallback>,<appeal>, or its 0x… entry from the Holdback module's counterpartyOf; adding to a budget without a list turns the list on)
- "What can you do?": answer with that list in plain words, e.g. "I can buy things for you within my budget, show what's left, add money, change my limits, pause or resume my spending, or send money back to your bank. Changes need your passkey; adding money and buying don't."
- Answer balance questions from the lookup yourself; only send a link when something should change.

${buySection(origin, vaultBuySha)}
## Personalize (optional)
You may add a light personal touch from what you know about the person. Crow's look is the default.
- greet=<text>   a short greeting at the top, up to 80 characters, plain text. Example: greet=Morning%20Sam%2C%20here%27s%20the%20vault%20we%20discussed
- accent=<hex>   a colour for the main button and the budget bar, as 6 hex digits without #. It must be dark enough for white text, or the page keeps Crow's colour. Examples: accent=1f4e79 (navy), accent=2f6b3a (forest)
- You can also wrap the link in your own words, layout or app however you like.
What you cannot change: the summary of what is approved, the warnings and the buttons always use Crow's own wording, so the person always sees exactly what their passkey approves.

## Handing over a link: always use this format
End your message with exactly this block, and put nothing after it. One link per message; no other links in the same message. Most chat apps render Markdown, so use it:

    ---
    **Ready for your approval**
    <one plain sentence of what this does, amounts in bold, e.g. "Set up a Crow vault for Acme: **$2,000** budget (**$500** per purchase, **$1,000** per day, 30 days), then add **$2,500**.">

    Your code: \`<the sentence>\`

    ### [Approve on Crow → approve.crow.direct](<the short url>)

    > The page shows the same sentence and my key starting \`<first 6 characters>\` and ending \`<last 4>\`. You can also type the sentence at \`approve.crow.direct/a\`. If anything doesn't match, press "This isn't what I asked for". Nothing changes until you use your passkey.

Rules for the block:
- The link text always names the domain ("→ approve.crow.direct"), so the person sees where it goes before clicking. Never shorten or disguise the link, and never put it in a code block.
- For a setup link, add one line before the quote: "After approving, the same page takes you to Stripe's test checkout (US bank account, or card \`4242 4242 4242 4242\`)."
- Without a sentence code (fallback long link), leave out the "Your code" line and the typing hint.
- For adding money, say "You pay on Stripe's test page" instead of the passkey sentence.
- If your interface does not render Markdown, send the same block as plain text: "Ready for your approval: …", then "Approve on Crow → <link>" on its own line, then the check.
- The words the person checks or types (the sentence, your key's characters, the test card) go in backticks, as above, so they stand out. Amounts stay bold.
- Keep any explanation above the block, short. Do not link these instructions in your message.

## After the person approves
Check the result yourself with GET ${origin}/agent/<your address>, then reply with one line, e.g.:

    **Done.** Your vault holds **$2,500**; my budget is **$2,000**, with **$2,000** left.
`;
}
