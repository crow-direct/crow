type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const INBOX_PAGES_PER_READ = 5;

export interface InboxRead {
  items: J[];
  more: boolean;
  error?: Error;
}

export class InboxPages {
  private readonly resume = new Map<string, string>();
  private readonly pages: number;

  constructor(pages = INBOX_PAGES_PER_READ) {
    this.pages = pages;
  }

  async read(api: string, page: (url: string) => Promise<J>): Promise<InboxRead> {
    const items: J[] = [];
    const asked = new Set<string>();
    let cursor: string | undefined;
    try {
      for (let n = 0; n < this.pages; n++) {
        const body = await page(`${api}/v1/requests?limit=200${cursor === undefined ? '' : `&cursor=${encodeURIComponent(cursor)}`}`);
        if (!Array.isArray(body?.items)) throw new Error('the answer holds no list of requests');
        items.push(...body.items);
        const next = typeof body.nextCursor === 'string' && body.nextCursor !== '' ? (body.nextCursor as string) : undefined;
        if (next === undefined) {
          this.resume.delete(api);
          return { items, more: false };
        }
        cursor = (n === 0 ? this.resume.get(api) : undefined) ?? next;
        if (asked.has(cursor)) throw new Error('the operator repeats a page');
        asked.add(cursor);
      }
      this.resume.set(api, cursor!);
      return { items, more: true };
    } catch (e) {
      this.resume.delete(api);
      return { items, more: false, error: e as Error };
    }
  }
}
