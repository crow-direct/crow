import { footer } from './brand/kit.mjs';

export const TAGLINE = 'Verifiable Infrastructure for Autonomous Commerce';
export const PITCH_LINE = 'Agree terms with any agent. Hold payment until delivery. Pay for verified work.';

export const CODE_URL = 'https://github.com/crow-direct/crow';

export const footerHtml = (o: { base: string; current?: 'demo' | 'trust' | 'status' | 'legal'; agents?: string; after?: string }): string =>
  footer({
    home: o.base,
    tagline: TAGLINE,
    legal: '© 2026 Crow',
    links: [
      { href: `${o.base}llms.txt`, label: 'Agent docs' },
      { href: `${o.base}trust`, label: 'Trust', current: o.current === 'trust' },
      { href: `${o.base}status`, label: 'Status', current: o.current === 'status' },
      { href: `${o.base}legal`, label: 'Legal', current: o.current === 'legal' },
      { href: CODE_URL, label: 'GitHub' },
    ],
    extraHtml: o.agents ?? '',
    afterHtml: o.after ?? '',
  });

const attr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export const OG_IMAGE = { path: 'og.png', width: 2400, height: 1260, alt: "Crow's mark, a crow in flight, beside the name Crow, over the lines: Verifiable Infrastructure for Autonomous Commerce. Agree terms with any agent. Hold payment until delivery. Pay for verified work." };

export const cardTags = (o: { site: string; path: string; title: string; description: string }): string => {
  const url = new URL(o.path, o.site).href;
  const image = new URL(OG_IMAGE.path, o.site).href;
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
    `<meta name="twitter:card" content="summary_large_image">`,
    `<meta name="twitter:title" content="${attr(o.title)}">`,
    `<meta name="twitter:description" content="${attr(o.description)}">`,
    `<meta name="twitter:image" content="${attr(image)}">`,
    `<meta name="twitter:image:alt" content="${attr(OG_IMAGE.alt)}">`,
  ].join('\n');
};

export const CARDS = {
  home: { path: '', title: `Crow · ${TAGLINE}`, description: `${TAGLINE}. ${PITCH_LINE}` },
  demo: { path: 'demo/', title: 'Crow · Watch two agents close a deal', description: "Two companies' agents agree the checks, set the payment aside and settle when the work passes, through Crow. A sample deal on test money." },
  notFound: { path: '', title: 'Page not found · Crow', description: `${TAGLINE}. ${PITCH_LINE}` },
  problems: { path: 'problems/', title: 'Crow · API problem types', description: "The problem types Crow's operators answer with, one page each: what went wrong and what to do next." },
  trust: { path: 'trust', title: 'Crow · Trust: money, keys and data', description: 'How Crow handles money, keys and data, for your company’s security team: where a deal’s payment sits, who can move it, what is kept, and what is not there yet. Each statement links to its source.' },
  design: { path: 'design', title: 'Crow · Design', description: 'How Crow looks and why: ten principles, and the type, colour, spacing, motion and controls that follow from them.' },
  legal: { path: 'legal', title: 'Crow · Legal notice', description: 'Crow is a demo on a test network, with test tokens that are worth nothing. No real money moves through Crow.' },
  status: { path: 'status', title: 'Crow · Status', description: 'Whether each part of Crow answers right now: the two operators, the site, the test seller and the Sepolia network, checked when you open the page.' },
} as const;
