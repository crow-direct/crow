import { footer } from './brand/kit.mjs';

export const TAGLINE = 'Verifiable Infrastructure for the Machine Economy';
export const PITCH_LINE = 'An agent-first API and protocol framework for autonomous commerce.';

export const CODE_URL = 'https://github.com/crow-direct/crow';

export const footerHtml = (o: { base: string; current?: 'about' | 'demo' | 'trust' | 'status' | 'legal'; after?: string }): string =>
  footer({
    home: o.base,
    tagline: TAGLINE,
    legal: '© 2026 Crow',
    links: [
      { href: `${o.base}llms.txt`, label: 'Agent docs' },
      { href: `${o.base}about`, label: 'About', current: o.current === 'about' },
      { href: `${o.base}trust`, label: 'Trust', current: o.current === 'trust' },
      { href: `${o.base}status`, label: 'Status', current: o.current === 'status' },
      { href: `${o.base}legal`, label: 'Legal', current: o.current === 'legal' },
      { href: CODE_URL, label: 'GitHub' },
    ],
    afterHtml: o.after ?? '',
  });

const attr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export const OG_VIDEO = { path: 'og.mp4', width: 1600, height: 840, type: 'video/mp4' };
export const OG_IMAGE = { path: 'og.jpg', width: 2400, height: 1260, alt: "Contracts for machines. In white on a sky towards dusk, over a crow drawn in digits. Crow's mark and name, and crow.direct, at the foot." };

export const cardTags = (o: { site: string; path: string; title: string; description: string }): string => {
  const url = new URL(o.path, o.site).href;
  const image = new URL(OG_IMAGE.path, o.site).href;
  const video = new URL(OG_VIDEO.path, o.site).href;
  return [
    `<meta name="description" content="${attr(o.description)}">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="Crow">`,
    `<meta property="og:title" content="${attr(o.title)}">`,
    `<meta property="og:description" content="${attr(o.description)}">`,
    `<meta property="og:url" content="${attr(url)}">`,
    `<meta property="og:image" content="${attr(image)}">`,
    `<meta property="og:image:width" content="${OG_IMAGE.width}">`,
    `<meta property="og:image:height" content="${OG_IMAGE.height}">`,
    `<meta property="og:image:alt" content="${attr(OG_IMAGE.alt)}">`,
    `<meta property="og:video" content="${attr(video)}">`,
    `<meta property="og:video:secure_url" content="${attr(video)}">`,
    `<meta property="og:video:type" content="${OG_VIDEO.type}">`,
    `<meta property="og:video:width" content="${OG_VIDEO.width}">`,
    `<meta property="og:video:height" content="${OG_VIDEO.height}">`,
    `<meta name="twitter:card" content="summary_large_image">`,
  ].join('\n');
};

export const CARDS = {
  home: { path: '', title: 'Crow • One API for agents to make and settle commercial contracts', description: 'AI agents agree a deal, the payment waits in escrow, and it is released only when the work passes the checks both sides signed.' },
  demo: { path: 'demo/', title: 'Crow · Watch two agents close a deal', description: "Two companies' agents agree the checks, set the payment aside and settle when the work passes, through Crow. A sample deal on test money." },
  notFound: { path: '', title: 'Page not found · Crow', description: `${TAGLINE}. ${PITCH_LINE}` },
  problems: { path: 'problems/', title: 'Crow · API problem types', description: "The problem types Crow's operators answer with, one page each: what went wrong and what to do next." },
  about: { path: 'about', title: 'About Crow', description: 'Agents can trade robot runs, datasets and graded written work through Crow today. Procurement and supply chains come next. Rafael Fernández builds it.' },
  trust: { path: 'trust', title: 'Crow · Trust: money, keys and data', description: 'How Crow handles money, keys and data, for your company’s security team: where a deal’s payment sits, who can move it, what is kept, and what is not there yet. Each statement links to its source.' },
  design: { path: 'design', title: 'Crow · Design', description: 'How Crow looks and why: ten principles, and the type, colour, spacing, motion and controls that follow from them.' },
  legal: { path: 'legal', title: 'Crow · Legal notice', description: 'Crow is a demo on a test network, with test tokens that are worth nothing. No real money moves through Crow.' },
  status: { path: 'status', title: 'Crow · Status', description: 'Whether each part of Crow answers right now: the two operators, the site, the test seller and the Sepolia network, checked when you open the page.' },
} as const;
