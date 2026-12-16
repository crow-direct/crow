export interface Product {
  sku: string;
  en: string;
}
export const PRODUCTS: readonly Product[] = [
  { sku: 'TEA-01', en: 'Cast iron teapot, 0.8 litres. Keeps tea hot for an hour. Rinse it with water only and dry it at once, or it will rust.' },
  { sku: 'TEA-02', en: 'Double-walled glass cup, 250 ml. The outside stays cool to the touch. Safe in the dishwasher, not in the microwave.' },
  { sku: 'TEA-03', en: 'Green tea from Japan, 100 g. Steep for two minutes in water at 70 degrees. Boiling water makes it bitter.' },
  { sku: 'TEA-04', en: 'Gift box of three teas, 3 x 50 g. Order by noon and it leaves our shop the same day. Returns are free for 30 days.' },
];
export const FRENCH: Readonly<Record<string, string>> = {
  'TEA-01': "Théière en fonte d'une contenance de 0,8 litre. Garde le thé chaud pendant une heure. Rincez-la uniquement à l'eau claire et séchez-la aussitôt, sans quoi elle rouillera.",
  'TEA-02': "Tasse en verre à double paroi, 250 ml. L'extérieur reste froid au toucher. Passe au lave-vaisselle, mais pas au micro-ondes.",
  'TEA-03': "Thé vert du Japon, 100 g. Laissez infuser deux minutes dans une eau à 70 degrés. L'eau bouillante le rend amer.",
  'TEA-04': 'Coffret cadeau de trois thés, 3 x 50 g. Commandez avant midi et il quitte notre boutique le jour même. Les retours sont gratuits pendant 30 jours.',
};
