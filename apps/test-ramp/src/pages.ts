export interface Pages {
  home: string;
  request: string;
}

export const ORIGIN_SLOT = '{{origin}}';

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const homeAt = (pages: Pages, origin: string): string => pages.home.replaceAll(ORIGIN_SLOT, () => esc(origin));
