const WHOLE = /^[1-9][0-9]{0,9}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export interface SetupRequest {
  org: string;
  agentName: string;
  perPurchase: string;
  perDay: string;
  total: string;
  days: string;
  fund: string;
  agent: `0x${string}`;
}

export interface Checked {
  request: SetupRequest;
  summary: string[];
  warnings: string[];
}

function dollars(n: bigint): string {
  return `$${n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;
}

function whole(v: string | null, name: string): bigint | null {
  if (v === null || v === '') return null;
  const clean = v.replace(/[$,\s]/g, '');
  if (!WHOLE.test(clean)) throw new RangeError(`${name} must be a whole number of dollars, such as 500.`);
  return BigInt(clean);
}

function text(v: string | null, fallback: string): string {
  const t = (v ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 80);
  return t || fallback;
}

export function checkRequest(params: URLSearchParams): Checked {
  const total = whole(params.get('total'), 'total');
  if (total === null) throw new RangeError('The request needs a total budget, such as total=2000.');
  const perPurchase = whole(params.get('perPurchase'), 'perPurchase') ?? (total < 500n ? total : 500n);
  const perDay = whole(params.get('perDay'), 'perDay') ?? (perPurchase * 2n < total ? perPurchase * 2n : total);
  const daysIn = whole(params.get('days'), 'days') ?? 30n;
  const fund = whole(params.get('fund'), 'fund') ?? total;
  const agentIn = params.get('agent');
  if (!agentIn) throw new RangeError("The link needs the buying agent's address (agent=0x…). Ask your agent to create its own key and send only the address.");
  if (!ADDRESS.test(agentIn)) throw new RangeError('agent must be the agent key address: 0x followed by 40 hexadecimal characters.');

  const request: SetupRequest = {
    org: text(params.get('org'), 'Your organization'),
    agentName: text(params.get('agentName'), 'Procurement agent'),
    perPurchase: perPurchase.toString(),
    perDay: perDay.toString(),
    total: total.toString(),
    days: daysIn.toString(),
    fund: fund.toString(),
    agent: agentIn as `0x${string}`,
  };

  const ends = new Date(Date.now() + Number(daysIn) * 86_400_000).toUTCString().slice(5, 16);
  const summary = [
    `Create a Crow Vault for ${request.org}, approved only by your passkey`,
    `Give the budget to ${request.agentName}, key ${agentIn.slice(0, 6)}…${agentIn.slice(-4)} (check it matches what your agent told you)`,
    `Let ${request.agentName} spend up to ${dollars(perPurchase)} per purchase and ${dollars(perDay)} per day`,
    `Total budget ${dollars(total)}, ending ${ends}`,
    `Then add ${dollars(fund)} by bank transfer or card`,
  ];

  const warnings: string[] = [];
  if (perPurchase > total) warnings.push(`The most per purchase (${dollars(perPurchase)}) is more than the whole budget (${dollars(total)}); the budget limits it anyway.`);
  if (perDay > total) warnings.push(`The most per day (${dollars(perDay)}) is more than the whole budget (${dollars(total)}).`);
  if (perPurchase > perDay) warnings.push(`The most per purchase (${dollars(perPurchase)}) is more than the most per day (${dollars(perDay)}), so no single purchase can reach it.`);
  if (total > 10_000n) warnings.push(`This budget is large: ${dollars(total)}. Check it is what you meant.`);
  if (daysIn > 365n) warnings.push(`This budget lasts ${daysIn} days, more than a year.`);
  if (fund < total) warnings.push(`You are adding ${dollars(fund)}, less than the ${dollars(total)} budget; the agent can only spend what the vault holds.`);
  if (fund > total * 2n) warnings.push(`You are adding ${dollars(fund)}, more than twice the budget; the rest stays in the vault, and you can withdraw it.`);
  return { request, summary, warnings };
}
