export const RELEASE = 1;
export const RELEASES_URL = 'https://crow.direct/releases.json';
export const RELEASES_SCHEMA = 'crow.releases/1';
export const SIGNED_RELEASE_URL = 'https://github.com/crow-direct/crow/releases/latest';
export const SIGNED_LIST_URL = `${SIGNED_RELEASE_URL}/download/certified.json`;
export const CHECK_EVERY_MS = 86_400_000;
const READ_TIMEOUT_MS = 5_000;
const ONE_RUN_TIMEOUT_MS = 2_000;
export const MAX_BYTES = 16_384;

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
  if (!isRecord(v) || v['schema'] !== RELEASES_SCHEMA || !isRecord(v['current']) || !Array.isArray(v['ends'])) return null;
  const { release, date } = v['current'];
  if (!isRelease(release) || typeof date !== 'string' || !isTime(`${date}T00:00:00Z`)) return null;
  const ends = (v['ends'] as unknown[]).flatMap((e) => (isRecord(e) && isRelease(e['before']) && isTime(e['at']) ? [{ before: e['before'], at: e['at'] }] : []));
  return { current: { release, date }, ends };
}

export function noticeOf(r: Releases, nowMs: number, own: number = RELEASE): Notice | null {
  const how = `To update, get the tool again from the https://crow.direct page it came from. First check that the signed list at ${SIGNED_LIST_URL} names its SHA-256 and a release above ${own}; if not, change nothing. Nothing updates itself.`;
  const end = r.ends.filter((e) => own < e.before).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))[0];
  const next = end && r.current.release < end.before ? 'The release that replaces it is not out yet: this notice will name it when it is.' : how;
  if (end && Date.parse(end.at) <= nowMs) return { kind: 'ended', line: `Crow's list of releases says that release ${own} of its tools, this one, was supported until ${end.at}. An offer or a deal that this tool still accepts can go on: once Crow's contract no longer fits, the tool refuses to sign by itself. Update after it, before the next one. ${next}` };
  if (end) return { kind: 'ending', line: `Release ${own} of Crow's tools, this one, stops working on ${end.at}. An offer or a deal that ends before then is not affected: finish it with this release. Until you update, agree to no deal that runs past that time. ${next}` };
  if (own < r.current.release) return { kind: 'available', line: `Release ${r.current.release} of Crow's tools is out (${r.current.date}), and this is release ${own}. This one still works: update when no deal is open. ${how}` };
  return null;
}

export const UNPINNED_HINT = `Either these are not the operators you mean, or Crow moved to a new contract after this release (${RELEASE}) of its tools. Do not add the domain by hand. Compare it with "domain" in the signed list at ${SIGNED_LIST_URL} first. If they differ, stop; if they match, get the current tool, whose SHA-256 that list names. A deal you have agreed stays on the contract it was signed under`;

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

export async function readReleases(url: string, timeoutMs: number, stop?: AbortSignal): Promise<Releases | null> {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))) return null;
    const timeout = AbortSignal.timeout(timeoutMs);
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

export const releaseList = (url: string | null): Promise<Releases | null> => (url === null ? Promise.resolve(null) : readReleases(url, ONE_RUN_TIMEOUT_MS));

export async function releaseNotice(from: string | null | Promise<Releases | null>, nothingOpen: () => boolean | Promise<boolean>): Promise<string | null> {
  const list = await (from instanceof Promise ? from : releaseList(from));
  const notice = list && noticeOf(list, Date.now());
  if (!notice) return null;
  if (notice.kind !== 'available') return notice.line;
  try {
    return (await nothingOpen()) ? notice.line : null;
  } catch {
    return null;
  }
}

export const dueAgain = (lastMs: number, nowMs: number): boolean => nowMs < lastMs || nowMs - lastMs >= CHECK_EVERY_MS;

type JournalDeal = { stage?: string; terms?: { timing?: { fallbackBy?: string } } };
export const underWay = (d: JournalDeal, nowMs: number): boolean => d.stage !== 'closed' && !(d.stage === 'delivered' && Date.parse(String(d.terms?.timing?.fallbackBy)) <= nowMs);

export function followReleases(o: { url: string | null; log(line: string): void; open(): boolean; now?: () => number; read?: typeof readReleases }): { tick(): void; stop(): void } {
  const { url, log, open, now = Date.now, read = readReleases } = o;
  const stopped = new AbortController();
  let checked: number | null = null, held: Notice | null = null, last: Releases | null = null;
  const tell = () => {
    if (!held || (held.kind === 'available' && open())) return;
    log(held.line);
    held = null;
  };
  log(`Crow's tools, release ${RELEASE}. ${url === null ? 'This adapter does not check for a newer one' : `This adapter reads ${url} at start and every ${CHECK_EVERY_MS / 3_600_000} h to see if there is a newer one`}; nothing updates itself.`);
  return {
    tick() {
      if (url === null || stopped.signal.aborted) return;
      const t = now();
      if (checked !== null && !dueAgain(checked, t)) return tell();
      checked = t;
      void read(url, READ_TIMEOUT_MS, stopped.signal).then((r) => {
        if (stopped.signal.aborted) return;
        if (r === null) log(`The list of releases at ${url} could not be read. No deal depends on it; the adapter tries again in ${CHECK_EVERY_MS / 3_600_000} h. CROW_RELEASES_URL=off turns this off.`);
        last = r ?? last;
        held = last && noticeOf(last, now());
        tell();
      });
    },
    stop: () => stopped.abort(),
  };
}
