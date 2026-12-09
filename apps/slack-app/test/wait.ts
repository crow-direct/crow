export const until = async (cond: () => boolean, ms = 5000): Promise<void> => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for the expected Slack post or runner call`);
    await new Promise((ok) => setTimeout(ok, 2));
  }
};
