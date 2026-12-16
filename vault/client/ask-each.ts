export interface Asked {
  moved: boolean;
  said: string[];
}

export async function askEach(operators: readonly string[], ask: (api: string) => Promise<{ ok: boolean; said: string }>, moved: () => Promise<boolean>, o: { start?: number; looks?: number; pauseMs?: number } = {}): Promise<Asked> {
  const { start = Math.floor(Math.random() * operators.length), looks = 5, pauseMs = 3_000 } = o;
  const said: string[] = [];
  for (let i = 0; i < operators.length; i++) {
    const api = operators[(start + i) % operators.length]!;
    const answer = await ask(api).catch((e: Error) => ({ ok: false, said: e.message }));
    for (let n = 0; n < (answer.ok ? looks : 1); n++) {
      if (n) await new Promise((done) => setTimeout(done, pauseMs));
      if (await moved().catch(() => false)) return { moved: true, said };
    }
    said.push(`${new URL(api).host} ${answer.ok ? 'said it sent the payment, but the chain does not show it' : answer.said}`);
  }
  return { moved: false, said };
}
