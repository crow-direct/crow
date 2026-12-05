export function friendly(err: unknown): string {
  const m = err instanceof Error ? err.message : String(err);
  const calm = 'Nothing was approved, moved or charged.';
  if (/insufficient funds|exceeds the balance/i.test(m)) return `Crow's test service is out of test gas for a moment. ${calm} Please try again in a few minutes.`;
  if (/vault refused the change/i.test(m)) return `The vault didn't accept this change. ${calm} Ask your agent to check the request and send a new one.`;
  if (/Stripe refused/i.test(m)) return `The payment page couldn't be opened just now. ${calm} Please try again in a minute.`;
  if (/timeout|timed out|fetch failed|ECONNREFUSED|ENOTFOUND|network/i.test(m)) return `Crow couldn't reach the test network just now. ${calm} Please try again in a minute.`;
  return `Something went wrong on Crow's side. ${calm} Please try again in a minute; if it keeps happening, tell your agent.`;
}
