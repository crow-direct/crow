import type { SlackApi } from './slack.ts';

export const alertText = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[\r\n\u0085\u2028\u2029]+/g, ' ').replace(/[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]|[\u{E0000}-\u{E007F}]/gu, '');

export class Alerts {
  private readonly api: Pick<SlackApi, 'post' | 'permalink'>;
  readonly channel: string;
  private readonly log: (line: string) => void;

  constructor(api: Pick<SlackApi, 'post' | 'permalink'>, channel: string, log: (line: string) => void = () => {}) {
    this.api = api;
    this.channel = channel;
    this.log = log;
  }

  async post(text: string, link?: { channel: string; ts: string }): Promise<void> {
    try {
      let url: string | undefined;
      if (link) url = await this.api.permalink(link.channel, link.ts).catch(() => undefined);
      const safe = url && /^https:\/\/[^\s|<>]{1,400}$/.test(url) ? url : undefined;
      const ts = await this.api.post({ channel: this.channel, text: `${text}${safe ? ` <${safe}|Open the thread>` : ''}` });
      this.log(`alerts: posted ${ts} ${text.slice(0, 240)}`);
    } catch (e) {
      this.log(`alerts: could not post: ${(e as Error).message}`);
    }
  }
}
