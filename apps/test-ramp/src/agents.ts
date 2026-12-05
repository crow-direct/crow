export function agentsTxt(origin: string): string {
  return `# Crow Vault setup: instructions for AI agents

Crow Vault holds a company's money for AI agents that buy through Crow. The person approves once with a passkey; agents then spend only within the limits approved.
TEST NETWORK ONLY: Stripe test mode and test dollars on Sepolia. No real money moves.

## Your job
Help the person set up a vault for a buying agent and fund it, with ONE approval.
1. Ask every question first, in one or two messages. Do not send a link until you have the answers or the person accepts the defaults.
2. Then give ONE setup link. The person opens it, approves with their passkey (Face ID, Touch ID or a security key), and pays on Stripe's page in the same flow.
3. Do not ask the person for keys, card numbers, bank details or passwords. You never need them.

## Questions to ask (defaults in brackets)
- Organization name [Your organization]
- Name of the buying agent [Procurement agent]
- Total budget in US dollars (required)
- Most per purchase [500, or the total if smaller]
- Most per day [twice the per-purchase limit, at most the total]
- How many days the budget lasts [30]
- How much money to add now [the total budget]

Whole dollars only. Explain each limit in plain words, e.g. "your agent can spend up to $500 on any one purchase".

## The setup link
${origin}/r?org=<name>&agentName=<name>&total=<dollars>&perPurchase=<dollars>&perDay=<dollars>&days=<days>&fund=<dollars>

URL-encode names (spaces as %20). Optional: agent=<0x address> if the buying agent already has its own key; otherwise the page creates one and shows it once.

Example:
${origin}/r?org=Acme%20Robotics&agentName=Procurement%20agent&total=2000&perPurchase=500&perDay=1000&days=90&fund=2500

## What to tell the person
- "Open this link. It shows exactly what you are approving. Approve with your passkey, then pay on Stripe's test page (choose US bank account or card 4242 4242 4242 4242)."
- The page warns about unusual values; the person can stop at any time. Nothing happens without their passkey.
- After paying, the page shows the vault's balance and the agent's budget. If the page shows an agent key, the person gives it to the agent that will buy; it is shown once.
`;
}
