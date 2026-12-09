type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const RESPONSE_URL = /^https:\/\/hooks\.slack\.com\/actions\/[A-Za-z0-9/_-]{10,300}$/;

export interface SlackOptions {
  botToken: string;
  appToken: string;
  base?: string;
  fetch?: typeof fetch;
}

export class SlackError extends Error {
  readonly code: string;
  constructor(method: string, code: string) {
    super(`Slack ${method} answered ${code}`);
    this.code = code;
  }
}

export class SlackApi {
  private readonly o: Required<Omit<SlackOptions, 'fetch'>> & { fetch: typeof fetch };
  constructor(o: SlackOptions) {
    this.o = { base: 'https://slack.com/api', fetch, ...o } as SlackApi['o'];
  }

  private async send(method: string, body: Record<string, unknown>, token: 'bot' | 'app' = 'bot', form = false): Promise<J> {
    const auth = token === 'bot' ? this.o.botToken : this.o.appToken;
    const res = await this.o.fetch(`${this.o.base}/${method}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${auth}`, 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json; charset=utf-8' },
      body: form ? new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v)])).toString() : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const json = (await res.json().catch(() => null)) as J;
    if (!json?.ok) throw new SlackError(method, String(json?.error ?? `HTTP ${res.status}`));
    return json;
  }

  async authTest(): Promise<{ userId: string; teamId: string; botId: string }> {
    const j = await this.send('auth.test', {});
    return { userId: String(j.user_id), teamId: String(j.team_id), botId: String(j.bot_id ?? '') };
  }

  async openSocket(): Promise<string> {
    return String((await this.send('apps.connections.open', {}, 'app')).url);
  }

  async post(m: { channel: string; text: string; thread_ts?: string; blocks?: J[]; attachments?: J[] }): Promise<string> {
    return String((await this.send('chat.postMessage', { ...m, unfurl_links: false, unfurl_media: false })).ts);
  }

  async update(m: { channel: string; ts: string; text: string; blocks?: J[]; attachments?: J[] }): Promise<void> {
    await this.send('chat.update', { ...m, blocks: m.blocks ?? [] });
  }

  async permalink(channel: string, ts: string): Promise<string | undefined> {
    const j = await this.send('chat.getPermalink', { channel, message_ts: ts }, 'bot', true);
    return typeof j.permalink === 'string' ? j.permalink : undefined;
  }

  async respond(url: string, body: Record<string, unknown>): Promise<void> {
    if (!RESPONSE_URL.test(url)) throw new SlackError('response_url', 'not a Slack response URL');
    const res = await this.o.fetch(url, { method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new SlackError('response_url', `HTTP ${res.status}`);
  }

  async ephemeral(m: { channel: string; user: string; text: string; thread_ts?: string; blocks?: unknown[] }): Promise<void> {
    await this.send('chat.postEphemeral', m);
  }

  async upload(m: { channel: string; thread_ts: string; filename: string; bytes: Buffer; comment: string }): Promise<void> {
    const u = await this.send('files.getUploadURLExternal', { filename: m.filename, length: m.bytes.length }, 'bot', true);
    const put = await this.o.fetch(String(u.upload_url), { method: 'POST', body: new Uint8Array(m.bytes), signal: AbortSignal.timeout(60_000) });
    if (!put.ok) throw new SlackError('file upload', `HTTP ${put.status}`);
    await this.send('files.completeUploadExternal', { files: [{ id: u.file_id, title: m.filename }], channel_id: m.channel, thread_ts: m.thread_ts, initial_comment: m.comment });
  }
}
