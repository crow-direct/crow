const RPC = 'https://sepolia.base.org';

function toolSteps(origin: string, sha: string | undefined): string {
  if (!sha) return 'The buying tool is not on this server.\n';
  return `Get the tool once: one file, vault-buy.mjs, checked by its SHA-256 (Node 22.18 or later, nothing to install). It makes your key, signs your requests and buys; you write no code:
    mkdir -p ~/.crow && cd ~/.crow && curl -fsSL ${origin}/vault-buy.mjs -o vault-buy.mjs.part && echo "${sha}  vault-buy.mjs.part" | shasum -a 256 -c && mv vault-buy.mjs.part vault-buy.mjs
Check that SHA-256 once against a second origin, Crow's signed GitHub release, before the file reads your key; stop if it differs or is missing:
    curl -fsSL https://github.com/crow-direct/crow/releases/latest/download/certified.json | grep -c '"https://approve.crow.direct/vault-buy.mjs": "${sha}"'
It prints 1 when the release pins this file. Run every command below in ~/.crow. Behind a proxy (a sandboxed agent such as Codex), run Node with NODE_USE_ENV_PROXY=1 so its fetch uses the proxy, or ask to run with network access.
`;
}

function buySection(origin: string, sha: string | undefined): string {
  if (!sha) return '## Buy something with your budget\nThe buying tool is not on this server.\n';
  return `## Buy something with your budget
Your vault pays sellers on Crow; you sign each purchase with your key, after the person's yes. The vault checks every limit, and the seller list, in the same transaction that pays. The money goes into a hold and reaches the seller only when the adjudicators the operators name, which ready pins in buy.env, accept the work against the agreed checks.

1. Once, after the setup approval: \`node vault-buy.mjs ready\` (wait runs it for you). It finds the vault you requested, checks your budget there on chain, pins the adjudicators every operator names, writes buy.env, agent.json and deal-key.json (readable only by you; they hold your key: never print or send them; deal-key.json opens each delivery), and gets test gas for your key.
2. Ask the seller for a price. The tool stops before paying (exit status 3). Amounts are base units: $1 is 1000000.
    node --env-file=buy.env vault-buy.mjs <quote URL> '<scope as JSON>' <the most you pay, base units> <defaults URL>
   Crow's test seller sells Crow's dataset of agent payment protocols for $1 plus a $1 adjudication fee:
    node --env-file=buy.env vault-buy.mjs https://crow.direct/agents/test-seller/protocols/quote '{}' 2000000 https://crow.direct/agents/test-seller/protocols/defaults
   It prints the offer (price, fees.total, deliverable, checks), the vault's dry run, and, last on stderr, the approve command with the commitment ID.
3. Ask the person with the purchase text under "Ready-made text". Go on only after a yes:
    node --env-file=buy.env vault-buy.mjs approve <commitment ID> <the same most you pay>
   It pays the hold from the vault, waits for the delivery and the judgment (a few minutes), and prints the outcome ("Released" or a refund), the work (over 4 KB: its size, its start and the file it is saved in), the transactions and the deal's record.
4. Tell the person the outcome, what was paid, Basescan links (https://sepolia.basescan.org/tx/<hash>) and what is left (\`node --env-file=buy.env vault-buy.mjs limits\`).

- Exit status 5: the vault refused (over a limit, a seller not on the list, too little money, or a pause). Nothing was paid. Tell the person with the refusal text under "Ready-made text", and send the one link that fixes it (change limits with money, approved sellers, add money, or resume). Do not try another way.
- If the work is rejected, the price stays held until the offer's grace period ends, then returns to the vault by itself. Tell the person, and say you cannot pay for it. Only if they want the work anyway: \`node --env-file=buy.env vault-buy.mjs pay-rejected <commitment ID>\`. To share the cost, also for late or part-finished work: \`node --env-file=buy.env vault-buy.mjs split <commitment ID> <base units to the seller>\` (add --no-file if the seller keeps the file), then have the seller sign the file it writes, and run split again with the signed file. Each prints a link for the hand-off block: send the whole link, with the part after the #. It holds the order, which Crow does not see. Do not urge them to pay. Then run \`node --env-file=buy.env vault-buy.mjs resume <commitment ID>\`.
- Node needs network access to ${RPC} and Crow's operators.
`;
}

export function agentsTxt(origin: string, vaultBuySha?: string): string {
  return `# Crow Vault setup: instructions for AI agents

Crow Vault holds a company's money for AI agents that buy through Crow. The person approves once with a passkey; agents then spend only within the limits approved.
TEST NETWORK ONLY: Stripe test mode and test dollars on Base Sepolia. No real money moves.

## Your job
Help the person set up a vault for a buying agent and fund it, with ONE approval.
1. Get the tool (below).
2. Propose the vault with the ready-made text, filling in the answers or the defaults (below), in one message. Wait for the person's yes.
3. Run \`node vault-buy.mjs setup\` with those answers. It makes your key, signs the request and prints a sentence code and a short link. Send them in the hand-off block. The person approves with their passkey (Face ID, Touch ID or a security key) and pays on Stripe's test page in the same flow.
4. Do not end your turn after sending the link. Run \`node vault-buy.mjs wait\` at once: in the foreground, or in the background and check it. It returns as soon as the vault is approved and funded (at most until the link expires, plus 15 minutes), runs ready for you, and you go straight on to the purchase (see "Buy something with your budget"). If you can only act in turns, end the message with: "Tell me when you're done and I'll finish the purchase." 
5. Do not ask the person for keys, card numbers, bank details or passwords. You never need them.

${toolSteps(origin, vaultBuySha)}
## Your name
The page names you in its headline ("Codex is asking for a budget") and on every later request. Put it in agentName= on every link and signed request.
- Use what the person already calls you: your product name, e.g. "Codex" or "Claude". Add a role only if they run several agents: "Claude, procurement".
- Keep it short and stable: up to 30 characters, plain words, the same name every time. Don't rename yourself between requests.
- Don't use a person's name, and don't sound official: no "Crow", "Stripe", "bank", "support", "admin", "security" or "official". The page replaces such names with "your agent".
- You don't need to ask the person for your name; ask only if you're unsure what they call you.
- A name proves nothing on its own, so the page always shows your key next to it.

## Your key: the tool makes it, keep it secret
The budget is given to an address. The private key behind that address is how the buying agent spends, so it must stay with the agent that will buy.
- \`node vault-buy.mjs setup\` makes it in ~/.crow/agent-key, readable only by you, the first time, and prints only the address (keyStart and keyEnd are its first 6 and last 4 characters). Run it where the buying agent runs.
- Never print the key, paste it into chat, put it in a link, or send it to Crow.
- If a private key was ever shown in a chat, treat it as exposed: make a new one.
- Put only the address (0x followed by 40 hexadecimal characters) in the link as agent=, and tell the person its first 6 and last 4 characters so they can check them on the page.

## Questions to ask (defaults in brackets)
- Organization name [leave out if they don't say]
- A name for this vault [one you choose: short, unique and easy to recall, such as "Acme research budget"; or leave out and the page picks four words]. The passkey is saved under it, and the lookup below returns it, so you and the person can tell vaults apart. An organization may have many vaults. A name with "Crow", "Stripe", "bank", "support", "admin", "security", "official", "verified" or "checked" in it, or with characters other than plain ASCII, is not used: setup's "warnings" says so and names the vault it chose. Tell the person.
- Total budget in US dollars (required)
- Most per purchase [500, or the total if smaller]
- Most per day [twice the per-purchase limit, at most the total]
- How many days the budget lasts [30]
- How much money to add now [the total budget]
(setup supplies your address; your name is in the next section.)

Whole dollars only. Explain each limit in plain words, e.g. "your agent can spend up to $500 on any one purchase".

## Signed requests with a short sentence code
The tool registers each request with Crow, signed with your key. Crow answers with a five-word sentence (e.g. "brave otter paints golden lanterns") and a short link. The person sees the same sentence on the page, or types it in at ${origin}/a, so they know the page belongs to your request. It expires (30 minutes by default) and works once.

- Setup: \`node vault-buy.mjs setup --total <dollars> [--per-purchase <dollars>] [--per-day <dollars>] [--days <days>] [--fund <dollars>] [--vault-name <name>] [--agent-name <name>] [--org <name>] [--seller <payout>,<adjudicator>,<fallback>,<appeal>]...\`
- Any change after setup: \`node vault-buy.mjs request '<request text>'\`, the request text exactly like a link's query (the part after "?"), e.g. "action=limits&vault=0x…&grant=…&total=20&fund=10".

Each prints JSON: sentence, url, keyStart, keyEnd, and for setup vaultName and any warnings. Put the sentence and url in the hand-off block. The tool sends a POST to ${origin}/requests; the message it signs is exactly "Crow request", a newline, the request text, a newline, "expires " and the unix time. Check the state any time with GET ${origin}/requests/<sentence with hyphens>: pending, approved, cancelled or expired. 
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
  A vault your person set up before vaults recorded who asked reads "requestedByYou": false. If your person tells you it is theirs, run node vault-buy.mjs request 'action=claim&vault=<vault>&grant=<grant>' and send them the link. Once they approve it with that vault's passkey, it reads "requestedByYou": true, but only if the vault answers to that one passkey alone. Only a signed claim counts: a resume or any other request never marks a vault. A vault already marked as another key's stays theirs.
- Links (vault and grant come from that lookup; amounts in whole dollars):
    Status:          ${origin}/r?action=status&vault=<vault>&grant=<grant>
    Add money:       ${origin}/r?action=fund&vault=<vault>&usd=<dollars>
    Change limits:   ${origin}/r?action=limits&vault=<vault>&grant=<grant>&total=<dollars>&perPurchase=<dollars>&perDay=<dollars>&days=<days>&fund=<dollars>
                     (give only the limits that change; the rest stay. fund= adds money in the same visit: after the passkey, the page goes on to Stripe's test page, so a top-up is one link)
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
## Ready-made text
Keep every message to the person short: one to three lines, plain words, what is happening now and what you need from them. Fill in the numbers and use these as written:
- The offer and the vault (one message, then wait for the yes): "<Seller> sells <what> for **$<total>** (<price> plus a <fee> checking fee), with play money on a test network. To pay, I'll set up a vault named **<name>**: **$<total budget>** in all, at most **$<per purchase>** a purchase<, only this seller>. You approve it once with your passkey. OK?"
- The link (with the hand-off block): "Tap the link, approve with your passkey, then add **$<fund>** of play money. I'll keep going on my own."
- A purchase: "Buy <what> now for **$<total>** from your vault? If it fails its checks, the <price> comes back<, after a wait of <grace period> if the offer's rejectGraceSec is above 0>."
- Paying: "Paid **$<total>** into a hold. The seller delivers, the checks decide; a minute or two."
- Done: "Done: <what> received, checks passed. **$<left>** left in your budget. <Basescan link>"
- A purchase the vault refuses: "That's **$<total>**, over your <limit> / more than the vault holds / not an approved seller. One tap fixes it:" and the link.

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
    <one short line of what this does, amounts in bold, e.g. "A vault for Acme: **$2,000** budget, **$500** a purchase, then add **$2,500**.">

    Your code: \`<the sentence>\`

    ### [Approve on Crow → approve.crow.direct](<the short url>)

    > The page shows the same words and my key starting \`<first 6 characters>\` and ending \`<last 4>\`. If not, press "This isn't what I asked for". Nothing changes without your passkey.

Rules for the block:
- The link text always names the domain ("→ approve.crow.direct"), so the person sees where it goes before clicking. Never shorten or disguise the link, and never put it in a code block.
- For a setup link, add one line before the quote: "After approving, the same page takes you to Stripe's test checkout (US bank account, or card \`4242 4242 4242 4242\`)."
- Without a sentence code (fallback long link), leave out the "Your code" line.
- For adding money, say "You pay on Stripe's test page" instead of the passkey sentence.
- If your interface does not render Markdown, send the same block as plain text: "Ready for your approval: …", then "Approve on Crow → <link>" on its own line, then the check.
- The words the person checks or types (the sentence, your key's characters, the test card) go in backticks, as above, so they stand out. Amounts stay bold.
- Keep any explanation above the block, short. Do not link these instructions in your message.

## After the person approves
Check the result yourself with GET ${origin}/agent/<your address>, then reply with one line, e.g.:

    **Done.** Your vault holds **$2,500**; my budget is **$2,000**, with **$2,000** left.
`;
}
