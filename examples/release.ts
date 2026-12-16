export const RELEASE = 1;
export const RELEASES_URL = 'https://crow.direct/releases.json';
export const RELEASES_SCHEMA = 'crow.releases/1';
export const SIGNED_RELEASE_URL = 'https://github.com/crow-direct/crow/releases/latest';
export const SIGNED_LIST_URL = `${SIGNED_RELEASE_URL}/download/certified.json`;
export const CHECK_EVERY_MS = 86_400_000;
const READ_TIMEOUT_MS = 5_000;
const LAST_WAIT_MS = 1_500;
const MAX_BYTES = 16_384;
const MAX_ENDS = 20;

export type Releases = { current: { release: number; date: string }; ends: Array<{ before: number; at: string }> };
export type Notice = { kind: 'available' | 'ending' | 'ended'; line: string };

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isRelease = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 1 && (x as number) <= 1_000_000;
const isTime = (x: unknown): x is string => typeof x === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(x) && Number.isFinite(Date.parse(x)) && new Date(x).toISOString() === x.replace('Z', '.000Z');

export function parseReleases(text: string): Releases | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(v) || v['schema'] !== RELEASES_SCHEMA || !isRecord(v['current']) || !Array.isArray(v['ends']) || v['ends'].length > MAX_ENDS) return null;
  const { release, date } = v['current'];
  if (!isRelease(release) || typeof date !== 'string' || !isTime(`${date}T00:00:00Z`)) return null;
  const ends: Releases['ends'] = [];
  for (const e of v['ends'] as unknown[]) {
    if (!isRecord(e) || !isRelease(e['before']) || e['before'] > release || !isTime(e['at'])) return null;
    ends.push({ before: e['before'], at: e['at'] });
  }
  return { current: { release, date }, ends };
}

export function noticeOf(r: Releases, nowMs: number, own: number = RELEASE): Notice | null {
  const how = `To update, get the tool again from its page on https://crow.direct. Use it only if its SHA-256 is in the list of the signed release, ${SIGNED_LIST_URL}, and that list's release is above ${own}. Nothing updates itself.`;
  const end = r.ends.filter((e) => own < e.before).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))[0];
  if (end && Date.parse(end.at) <= nowMs) return { kind: 'ended', line: `Crow says release ${own} of its tools, this one, stopped working on ${end.at}. Finish each deal you have agreed first. Update before you agree to a new one. ${how}` };
  if (end) return { kind: 'ending', line: `Release ${own} of Crow's tools, this one, stops working on ${end.at}. Finish each deal you have agreed first, with this release. Until you update, agree to no deal that runs past that time. ${how}` };
  if (own < r.current.release) return { kind: 'available', line: `Release ${r.current.release} of Crow's tools is out (${r.current.date}), and this is release ${own}. This one still works: update when no deal is open. ${how}` };
  return null;
}

export const UNPINNED_HINT = `Either these are not the operators you mean, or Crow moved to a new contract after this release (${RELEASE}) of its tools. Do not add the domain by hand. Compare it with "domain" in the list of the signed release, ${SIGNED_LIST_URL}: if it is not there, stop; if it is, get the current tool, whose SHA-256 that list names. A deal you have agreed stays on the contract it was signed under`;

export function releasesUrl(operators: readonly string[], setting: string | undefined): string | null {
  if (setting === 'off') return null;
  if (setting) return setting;
  const crows = (op: string) => {
    try {
      return /(^|\.)crow\.direct$/.test(new URL(op).hostname);
    } catch {
      return false;
    }
  };
  return operators.some(crows) ? RELEASES_URL : null;
}

export async function readReleases(url: string, stop?: AbortSignal): Promise<Releases | null> {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))) return null;
    const timeout = AbortSignal.timeout(READ_TIMEOUT_MS);
    const res = await fetch(u, { redirect: 'error', signal: stop ? AbortSignal.any([stop, timeout]) : timeout });
    if (res.status !== 200 || !res.body) return null;
    const reader = res.body.getReader(), decoder = new TextDecoder();
    let text = '';
    for (let bytes = 0; ; ) {
      const { value, done } = await reader.read();
      if (done) return parseReleases(text + decoder.decode());
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return null;
  }
}

export function releaseCheck(url: string | null): { line(nothingOpen: () => boolean | Promise<boolean>): Promise<string | null> } {
  const stop = new AbortController();
  const reading = url === null ? Promise.resolve(null) : readReleases(url, stop.signal);
  return {
    async line(nothingOpen) {
      let timer: NodeJS.Timeout | undefined;
      const read = await Promise.race([reading, new Promise<null>((r) => (timer = setTimeout(() => r(null), LAST_WAIT_MS)))]);
      clearTimeout(timer);
      stop.abort();
      const notice = read && noticeOf(read, Date.now());
      if (!notice) return null;
      if (notice.kind !== 'available') return notice.line;
      try {
        return (await nothingOpen()) ? notice.line : null;
      } catch {
        return null;
      }
    },
  };
}

type JournalDeal = { stage?: string; terms?: { timing?: { fallbackBy?: string } } };
export const underWay = (d: JournalDeal, nowMs: number): boolean => d.stage !== 'closed' && !(d.stage === 'delivered' && Date.parse(String(d.terms?.timing?.fallbackBy)) <= nowMs);

export function followReleases(o: { url: string | null; log(line: string): void; open(): boolean; now?: () => number; read?: typeof readReleases }): { tick(): void; stop(): void } {
  const { url, log, open, now = Date.now, read = readReleases } = o;
  const stopped = new AbortController();
  let next = 0, held: Notice | null = null, unread = false;
  const tell = () => {
    if (!held || (held.kind === 'available' && open())) return;
    log(held.line);
    held = null;
  };
  log(`Crow's tools, release ${RELEASE}. ${url === null ? 'This adapter does not check for a newer one' : `This adapter reads ${url} at start and every ${CHECK_EVERY_MS / 3_600_000} h to see if there is a newer one`}; nothing updates itself.`);
  return {
    tick() {
      if (url === null || stopped.signal.aborted) return;
      if (now() < next) return tell();
      next = now() + CHECK_EVERY_MS;
      void read(url, stopped.signal).then((r) => {
        if (stopped.signal.aborted) return;
        if (r === null) {
          if (!unread) log(`The list of releases at ${url} could not be read. No deal depends on it; the adapter tries again in ${CHECK_EVERY_MS / 3_600_000} h.`);
          unread = true;
          return;
        }
        unread = false;
        held = noticeOf(r, now());
        tell();
      });
    },
    stop: () => stopped.abort(),
  };
}
