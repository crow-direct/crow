import type { JudgeProvider, JudgeResponse } from '@holdback/judgment';

export function withTimeout(inner: JudgeProvider, timeoutMs: number): JudgeProvider {
  return {
    async complete(req) {
      const started = performance.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<JudgeResponse>((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs);
      });
      try {
        const res = await Promise.race([inner.complete(req), timeout]);
        if (res.kind === 'ok' && res.latencyMs === undefined) return { ...res, latencyMs: Math.round(performance.now() - started) };
        return res;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export function routeByProvider(providers: Readonly<Record<string, JudgeProvider>>): JudgeProvider {
  return {
    async complete(req) {
      const p = Object.hasOwn(providers, req.provider) ? providers[req.provider] : undefined;
      if (!p) return { kind: 'error', transport: false, detail: `no provider configured for ${req.provider}` };
      return p.complete(req);
    },
  };
}
