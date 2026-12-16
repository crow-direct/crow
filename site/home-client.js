(function () {
  'use strict';
  const byId = (id) => document.getElementById(id);
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const float = (el) => {
    if (calm) return;
    let at = null, moving = false;
    const drift = () => {
      const box = el.getBoundingClientRect(), goal = Math.max(-1, Math.min(1, (innerHeight / 2 - box.top - box.height / 2) / innerHeight));
      at = at === null ? goal : at + (goal - at) * 0.14; moving = Math.abs(goal - at) > 0.0005;
      el.style.setProperty('--drift', at.toFixed(4)); if (moving) requestAnimationFrame(drift);
    };
    const go = () => { if (!moving) { moving = true; requestAnimationFrame(drift); } };
    addEventListener('scroll', go, { passive: true }); addEventListener('resize', go); go();
  };
  const MARK = '<span class="ck-mark" aria-hidden="true"></span>';
  const NAME = `${MARK}<span class="ck-word">Crow</span>`;

  {
    const BUYER = ['// buyer', 'await mail(seller, me);', '// security test, by Friday 17:00', 'GET /v1/commitments/0x7c1e/terms', 'await buyer.waitFor(offer.id, [', "'AcceptedByAdjudicator' ]);", '// verify domain, price, nonces', 'await buyer.agreeAndFund(offer.terms,', '450_000_000n);', 'POST /v1/commitments/0x7c1e/agree', '// → 200 Held, $450', 'GET /v1/commitments/0x7c1e/events', '// → Delivered', '// → version ✓ sections ✓', '// → evidence ✓ on time ✓', '// → Released: the key is mine', 'await buyer.openDelivery(offer.id);', '// check sha256, 3 findings', 'GET /v1/commitments/0x7c1e/receipts', '// → signed by each operator', '// next order', 'POST /v1/requests', '// → sealed to the seller', 'POST /v1/commitments/0x19fb/agree', '// → 200 Held, $300', '// → rows 4,812 of 5,000 ✗', '// → Refunded: the price is back'];
    const SELLER = ['// seller', 'await seller.offer({', "price: { amount: '450000000' },", 'checks: [version, sections],', 'adjudicators: { primary, fallback } });', 'POST /v1/commitments', '// → 200 Offered', "await seller.waitFor(offer.id, ['Held']);", '// → Held: start the work', 'await seller.deliver(offer.terms, report);', '// AES-256-GCM, key sealed', 'POST /v1/ciphertext', 'POST /v1/commitments/0x7c1e/deliveries', '// → 200 Delivered', '// judge: accept, signed', '// → Released: $450 paid to me', 'GET /v1/commitments/0x7c1e/receipts', '// next order', 'GET /v1/requests', '// one request, sealed to me', 'POST /v1/commitments', '// → 200 Offered', '// → Held, $300', 'await seller.deliver(offer.terms, csv);', '// → 200 Delivered'];
    const LINE = 16, far = document.createElement('div'), sheet = document.createElement('div');
    far.className = 'far'; far.setAttribute('aria-hidden', 'true'); far.append(sheet); document.body.prepend(far);
    let columns = 0, height = 0;
    const weave = () => {
      const end = byId('demo').getBoundingClientRect().bottom + scrollY, n = Math.max(2, Math.round(document.documentElement.clientWidth / 292));
      far.style.height = `${end}px`;
      if (columns === n && height >= end) return;
      columns = n; height = end;
      sheet.replaceChildren(...Array.from({ length: n }, (_, k) => {
        const lines = k % 2 ? SELLER : BUYER, column = document.createElement('div');
        column.style.setProperty('--up', `${-lines.length * LINE}px`);
        column.style.setProperty('--for', `${(lines.length * LINE) / 5}s`);
        column.style.animationDelay = `${-((k * 37) % 80)}s`;
        for (let copy = 0; copy <= Math.ceil(end / (lines.length * LINE)); copy++) for (const text of lines) {
          const p = document.createElement('p');
          p.textContent = text;
          if (text.startsWith('//')) p.className = 'c';
          column.append(p);
        }
        return column;
      }));
    };
    weave();
    addEventListener('load', weave); addEventListener('resize', weave);
    addEventListener('scroll', () => {
      document.body.classList.toggle('moved', scrollY > 24);
      if (!calm) sheet.style.transform = `translate3d(0, ${(scrollY / 3).toFixed(1)}px, 0)`;
    }, { passive: true });
    if (!calm) {
      let lamp;
      const glow = () => {
        const all = sheet.querySelectorAll('p'), p = all[Math.floor(Math.random() * all.length)], at = p?.getBoundingClientRect();
        if (at && at.top > 0 && at.top < innerHeight) { p.classList.add('lit'); setTimeout(() => p.classList.remove('lit'), 2200); }
        lamp = setTimeout(glow, 220);
      };
      new IntersectionObserver(([e]) => { clearTimeout(lamp); far.classList.toggle('rest', !e.isIntersecting); if (e.isIntersecting) glow(); }).observe(far);
    }
  }

  {
    const PAID = `Paid`, root = byId('demo');
    root.classList.add('mk');
    const usd = (n) => `$${n.toLocaleString('en-US')}`;
    const ICON = {
      lock: '<path d="M5.500 9V6.500a4.500 4.500 0 0 1 9 0V9M4 9h12v8H4z"/>',
      file: '<path d="M5 2.500h6.500L15.500 6.500v11H5zM11.500 2.500v4h4"/>',
      open: '<path d="M5.500 9V6.500a4.500 4.500 0 0 1 8.700-1.600M4 9h12v8H4z"/>',
      tick: '<path d="m4 10.500 4 4 8-9"/>',
    };
    const icon = (n) => `<svg class="mk-i" viewBox="0 0 20 20" aria-hidden="true">${ICON[n]}</svg>`;
    const panel = (cls, inner) => `<div class="mk-p ${cls}">${inner}</div>`;
    const head = (a, b = '') => `<header><b>${a}</b><span>${b}</span></header>`;
    const row = (a, b, c = '') => `<li class="${c}"><span>${a}</span><b>${b}</b></li>`;
    const hold = (amount, seller, note, keys = ['0x4b7e…19c2', '0x91ac…e27f']) => panel('mk-hold', `${icon('lock')}<strong>${amount}</strong><em>held</em><ul>${row('Buyer signed', keys[0])}${row(`${seller} signed`, keys[1])}</ul><p>${note}</p>`);
    const CIPHER = '9f2c 71ab e04d 88c1 5b3f a6d0 1e97 c24a 60bd f713 3ac8 d95e 07f1 4be2 b86d 2c90 ef45 713a';
    const sealed = (name, size) => panel('mk-file', `${head(`${icon('file')}${name}`, size)}<p class="mk-cipher">${CIPHER}</p><footer>${icon('lock')}Sealed until it is paid for</footer>`);
    const receipt = (amount, to, file) => panel('mk-paid', `<small>Paid to ${to}</small><strong>${amount}</strong><footer>${icon('open')}${file} unlocked</footer>`);

    const DRAWING = {
      casting: '<path d="M34 104h116M34 104v-9h20v9M130 104v-9h20v9M54 97l7-12M130 97l-7-12"/><path d="M92 13c7 0 8 5 14 7s13-1 17 4 1 10 5 15 9 6 9 13-6 8-8 14 1 12-4 17-11 2-17 4-9 6-16 6-10-4-16-6-13 1-17-4-1-11-4-17-8-7-8-14 6-8 9-13 0-11 5-15 11-2 17-4 7-7 14-7z"/><circle cx="92" cy="53" r="30"/><circle cx="92" cy="53" r="27"/><circle cx="87" cy="53" r="12"/><circle cx="92" cy="17.500" r="2.500"/><circle cx="124" cy="34" r="2.500"/><circle cx="124" cy="72" r="2.500"/><circle cx="92" cy="88.500" r="2.500"/><circle cx="60" cy="72" r="2.500"/><circle cx="60" cy="34" r="2.500"/><path class="d" d="M92 4v98M44 53h96M178 53v51M174 53h8M174 104h8M113 32l22-20h26M34 112h116M34 108v8M150 108v8"/><text x="92" y="123">236.0</text><text x="198" y="81">142.5</text><text x="180" y="15">Ø 180.00</text>',
      freight: '<path class="d" d="M18 30c22 14 34-8 58 4s20 30 46 26 30-28 62-20M14 84c30-10 44 10 74 4s40-22 96-8"/><path class="k" d="M34 22 60 46l34 10 26 26 46 18"/><path d="M30 18h8v8h-8zM162 96h8v8h-8z"/><text x="62" y="18">Rotterdam</text><text x="140" y="116">Milan</text><text x="112" y="50">Basel</text>',
      assay: `<path d="M26 14h154a6 6 0 0 1 6 6v78H20V20a6 6 0 0 1 6-6z"/>${Array.from({ length: 16 }, (_, r) => Array.from({ length: 24 }, (_, c) => `<rect class="${c > 21 ? 'f' : 'd'}" x="${29.5 + c * 6.2}" y="${19 + r * 4.7}" width="3.400" height="2.600"/>`).join('')).join('')}<text x="103" y="116">16 × 24, controls at right</text>`,
      turbine: '<g transform="translate(0 6)"><path d="M98 108 101 44h4l3 64zM103 42 96 8l6-2 5 34M100 45 68 62l-2-5 33-16M107 43l33 17 3-5-34-16"/><path class="d" d="M60 110h86M103 44m-42 0a42 42 0 1 0 84 0a42 42 0 1 0-84 0"/><text x="176" y="15">60 m</text><path class="d" d="M103 44 136 12h22"/><text x="30" y="106">Site 7</text></g>',
    };
    const request = (kind, title, sub) => panel('mk-draw', `<svg viewBox="0 0 220 124" aria-hidden="true">${DRAWING[kind]}</svg><footer><b>${title}</b><span>${sub}</span></footer>`);

    const BIDDERS = [['Whimbrel', [21.4, 19.6, 18.4]], ['Fulmar', [21, 19.9, 18.9]], ['Dotterel', [22.6, 20.8, 19.5]], ['Knot', [23.1, 22.2, 22.2]]];
    const bids = () => panel('mk-bids', `${head('Bids', '<i class="mk-round"></i>')}<ol>${BIDDERS.map(([n]) => `<li><span>${n}</span><i><u></u></i><b></b></li>`).join('')}</ol>`);
    const rank = (el, k) => {
      const order = BIDDERS.map((b, i) => [b[1][k], i]).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
      el.querySelector('.mk-round').textContent = `Round ${k + 1} of 3`;
      el.querySelectorAll('li').forEach((li, i) => {
        const at = order.indexOf(i), v = BIDDERS[i][1][k];
        li.style.transform = `translateY(${(at - i) * 34}px)`; li.classList.toggle('first', at === 0);
        li.querySelector('b').textContent = usd(v * 10000); li.querySelector('u').style.width = `${((v - 16) / 7.4) * 100}%`;
      });
    };
    const share = () => panel('mk-share', `${head('Eight lanes', '$76,000')}<div class="mk-split"><i><b>Tern</b>4</i><i><b>Plover</b>3</i><i><b>Dunlin</b>1</i></div><ul>${row('Rotterdam to Milan', 'Plover')}${row('Antwerp to Lyon', 'Tern')}${row('Hamburg to Vienna', 'Tern')}</ul>`);
    const stages = () => panel('mk-stages', `${head('Three stages', '$42,000')}<ul>${row('Screen 96 proteins', '$14,000')}${row('Confirm the best 12', '$18,000')}${row('Repeat the top 3', '$10,000')}</ul>`);
    const ticker = () => panel('mk-tick', `${head('Open call', 'Eleven operators')}<ul>${row('09:00', '$7,600')}${row('09:10', '$8,600')}${row('09:20', '$9,600')}</ul><footer>${icon('tick')}Skua signs at 09:24</footer>`);

    const PHOTOS = {
      casting: { side: 'right', wide: { s: 1.04, p: [0.3145, 0.5127], a: [0.31, 0.5] }, close: { s: 1.14, p: [0.3145, 0.5127], a: [0.215, 0.47] }, bore: { at: [483, 525], a: 283, b: 224, tilt: 14.8 } },
      truck: { side: 'right', wide: { s: 1.04, p: [0.3, 0.56], a: [0.28, 0.56] }, close: { s: 1.36, p: [0.46, 0.49], a: [0.295, 0.56] }, sensors: [[0.408, 0.355], [0.455, 0.49], [0.502, 0.62]] },
      plate: { side: 'left', tool: 'left', wide: { s: 1.04, p: [0.62, 0.58], a: [0.62, 0.55] }, close: { s: 1.06, p: [0.72, 0.58], a: [0.76, 0.62] }, plate: [[0.514, 0.479], [0.947, 0.522], [0.826, 0.664], [0.311, 0.596]] },
      turbine: { side: 'left', wide: { s: 1.04, p: [0.5, 0.4], a: [0.5, 0.42] }, close: { s: 1.3, p: [0.17, 0.25], a: [0.2, 0.4] }, drone: [0.187, 0.352], blade: [[0.045, 0.048], [0.305, 0.33]] },
    };
    const clampTo = (v, a, b) => Math.min(b, Math.max(a, v));
    const camera = (img, shot) => {
      const { clientWidth: W, clientHeight: H } = img.parentElement, to = W < 500 ? [0.5, shot.s > 1.05 ? 0.27 : 0.4] : shot.a, k = Math.max(W / (img.naturalWidth || 3), H / (img.naturalHeight || 2)), bw = (img.naturalWidth || 3) * k, bh = (img.naturalHeight || 2) * k, zoom = W < 500 && shot.s > 1.05 ? shot.s * 1.38 : shot.s, w = bw * zoom, h = bh * zoom;
      const x = clampTo(to[0] * W - shot.p[0] * w, W - w, 0), y = clampTo(to[1] * H - shot.p[1] * h, H - h, 0);
      return { W, H, bw, bh, w, h, x, y, s: zoom, px: w / 1536, at: ([u, v]) => [x + u * w, y + v * h] };
    };
    const aim = (img, shot) => { const c = camera(img, shot); img.style.width = `${c.bw}px`; img.style.height = `${c.bh}px`; img.style.transform = `translate(${c.x.toFixed(2)}px, ${c.y.toFixed(2)}px) scale(${c.s})`; return c; };

    const seeded = (n) => () => { n = (n + 0x6d2b79f5) | 0; let t = Math.imul(n ^ (n >>> 15), 1 | n); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const normal = (r) => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
    const f = (n, d = 1) => Number(n.toFixed(d));
    const line = (pts) => pts.map(([x, y], i) => `${i ? 'L' : 'M'}${f(x)} ${f(y)}`).join('');
    const txt = (x, y, t, c = '', anchor = 'start') => `<text x="${f(x)}" y="${f(y)}" text-anchor="${anchor}" class="${c}">${t}</text>`;
    const ticks = (n, fn) => Array.from({ length: n }, (_, i) => fn(i)).join('');
    const part = (t, a, b) => clampTo((t - a) / (b - a), 0, 1);
    const nums = (rows) => `<dl class="in-nums">${rows.map(([a, b, c = '']) => `<div class="${c}"><dt>${a}</dt><dd>${b}</dd></div>`).join('')}</dl>`;
    const panelOf = (title, note, main, sub, rows) => `<div class="mk-p in"><header><b>${title}</b><span class="in-note">${note}</span></header><svg class="in-main" viewBox="0 0 340 136">${main}</svg><svg class="in-sub" viewBox="0 0 340 78">${sub}</svg>${nums(rows)}</div>`;

    const PROFILE = (() => { const r = seeded(7), a = Array.from({ length: 6 }, () => [r() * 1.5, r() * 6.283]); return Array.from({ length: 181 }, (_, i) => { const th = (i / 180) * 2 * Math.PI; return a.reduce((s, [m, p], k) => s + (m * Math.sin((k + 2) * th + p)) / (1 + k * 0.5), 0) * 1.5; }); })();
    const PARTS = (() => { const r = seeded(21), b = Array(41).fill(0); for (let i = 0; i < 2000; i++) b[clampTo(Math.round(20 + (0.006 + normal(r) * 0.0125) / 0.0025), 2, 38)]++; return b; })();
    const FEATURES = [['Bore Ø', '180.012', 0.24], ['Centre height', '142.497', -0.06], ['Flange width', '236.021', 0.42]];
    const measuring = {
      html: () => {
        const cx = 66, cy = 68, at = (r, i, n) => [cx + r * Math.sin((i / n) * 2 * Math.PI), cy - r * Math.cos((i / n) * 2 * Math.PI)];
        const main = `<g class="thin">${ticks(72, (i) => `<path d="${line([at(58, i, 72), at(i % 18 ? (i % 6 ? 61 : 63) : 66, i, 72)])}"/>`)}<path d="M${cx - 10} ${cy}h20M${cx} ${cy - 10}v20"/><circle cx="${cx}" cy="${cy}" r="45"/></g><g class="limit"><circle cx="${cx}" cy="${cy}" r="56"/><circle cx="${cx}" cy="${cy}" r="34"/></g><path class="swath"/><path class="trace-a" d="${line(PROFILE.map((v, i) => at(45 + v, i, 180)))}" pathLength="1"/><path class="probe"/>${FEATURES.map(([n, v, o], i) => { const y = 14 + i * 44, x0 = 158, w = 180; return `${txt(x0, y, n, 'q')}${txt(x0 + w, y, v, 'v', 'end')}<g class="thin">${ticks(21, (k) => `<path d="M${f(x0 + (k / 20) * w)} ${y + 12}v${k % 10 ? (k % 5 ? 4 : 6) : 9}"/>`)}</g><path class="edge" d="M${x0} ${y + 10}v13M${x0 + w} ${y + 10}v13"/><path class="mark" data-o="${o}" data-x="${x0 + w / 2}" data-w="${w / 2}" d="M0 ${y + 12}l-4-6h8z"/>`; }).join('')}`;
        const sub = `${PARTS.map((n, i) => `<rect class="bar" data-h="${n}" x="${f(10 + i * 7.8)}" width="6" y="58" height="0"/>`).join('')}<path class="base" d="M0 58.500H340"/><path class="limit" d="M4 4V64M336 4V64"/><g class="thin">${ticks(11, (i) => `<path d="M${f(13 + i * 31.2)} 59v${i % 5 ? 3 : 6}"/>`)}</g>${txt(0, 76, '−0.05', 'q')}${txt(169, 76, '0', 'q', 'middle')}${txt(340, 76, '+0.05 mm', 'q', 'end')}`;
        return panelOf('Bore inspection', '0 of 2,000 parts', main, sub, [['Diameter', '180.012 mm'], ['Roundness', '0.008 mm'], ['Out of limits', '0']]);
      },
      marks: (c, { bore }) => {
        const cx = c.x + bore.at[0] * c.px, cy = c.y + bore.at[1] * c.px, q = (bore.tilt * Math.PI) / 180, P = (th, o = 0) => { const u = (bore.b * c.px + o) * Math.sin(th), v = -(bore.a * c.px + o) * Math.cos(th); return [cx + u * Math.cos(q) - v * Math.sin(q), cy + u * Math.sin(q) + v * Math.cos(q)]; };
        const ring = line(Array.from({ length: 121 }, (_, i) => P((i / 120) * 6.2832))), left = P(-1.5708, -3), right = P(1.5708, -3), wing = (p, d) => line([[p[0] + d * 8, p[1] + d * 2 - 4], p, [p[0] + d * 7, p[1] + d * 2 + 5]]);
        return `<path class="ring" d="${ring}"/><path class="arc" pathLength="1" d="${ring}"/>${ticks(16, (i) => `<path class="touch" d="${line([P((i / 16) * 6.2832, -5), P((i / 16) * 6.2832, 8)])}"/>`)}<path class="dim" d="${line([left, right])}${wing(left, 1)}${wing(right, -1)}"/><g class="chip"><rect x="${f(cx - 46)}" y="${f(cy - 12)}" width="92" height="24" rx="6"/>${txt(cx, cy + 4.5, 'Ø 180.012', '', 'middle')}</g>`;
      },
      run: (el, t) => {
        const sweep = part(t, 0.12, 0.62), th = sweep * 2 * Math.PI, shown = part(t, 0.4, 0.96);
        el.one('.trace-a').style.strokeDashoffset = 1 - sweep;
        el.one('.probe').setAttribute('d', sweep < 1 ? line([[66, 68], [66 + 58 * Math.sin(th), 68 - 58 * Math.cos(th)]]) : 'M0 0');
        el.all('.mark').forEach((m, i) => { const p = part(t, 0.3 + i * 0.1, 0.6 + i * 0.1), swing = (1 - p) * Math.sin(p * 9) * 0.5; m.style.transform = `translateX(${f(Number(m.dataset.x) + (Number(m.dataset.o) * p + swing) * Number(m.dataset.w), 2)}px)`; m.style.opacity = p ? 1 : 0; });
        el.all('.bar').forEach((b, i) => { const h = Number(b.dataset.h) * 0.21 * part(shown, Math.abs(i - 22) / 60, 0.7 + Math.abs(i - 22) / 70); b.setAttribute('height', f(h)); b.setAttribute('y', f(58 - h)); });
        el.one('.in-note').textContent = `${Math.round(shown * 2000).toLocaleString('en-US')} of 2,000 parts`;
        el.one('.arc').style.strokeDashoffset = 1 - sweep; el.all('.touch').forEach((p, i) => { p.style.opacity = sweep * 16 > i ? 1 : 0; });
        [el.one('.dim'), el.one('.chip')].forEach((p) => { p.style.opacity = part(t, 0.6, 0.72); });
      },
    };

    const LOG = (() => {
      const r = seeded(12), bump = (i, c, w, h) => h * Math.exp(-(((i - c) / w) ** 2)), soft = (a) => a.map((v, i) => (a[Math.max(0, i - 1)] + v * 2 + a[Math.min(a.length - 1, i + 1)]) / 4);
      const supply = soft(Array.from({ length: 145 }, (_, i) => 3.1 + Math.sin(i / 3.1) * 0.35 + normal(r) * 0.12 + (i > 96 && i < 103 ? 5.2 : 0) + bump(i, 104, 4, 2)));
      const back = soft(Array.from({ length: 145 }, (_, i) => 4.3 + Math.sin(i / 5) * 0.2 + normal(r) * 0.08 + bump(i, 103, 6, 5.6) + bump(i, 10, 5, 1.1)));
      const cargo = Array.from({ length: 145 }, (_, i) => 4.7 + normal(r) * 0.035 + bump(i, 107, 7.4, 4.7) + bump(i, 14, 8, 0.6));
      return { supply, back, cargo };
    })();
    const TX = (i) => 24 + i * (316 / 144), TY = (v) => 118 - v * 9.6;
    const logger = {
      html: () => {
        const path = (a) => line(a.map((v, i) => [TX(i), TY(v)])), over = LOG.cargo.map((v, i) => [v, i]).filter(([v]) => v > 8), area = `${line([[TX(over[0][1]), TY(8)], ...over.map(([v, i]) => [TX(i), TY(v)]), [TX(over[over.length - 1][1]), TY(8)]])}Z`;
        const main = `<rect class="band" x="24" y="${TY(8)}" width="316" height="${f(TY(2) - TY(8))}"/><g class="thin">${[0, 4, 12].map((v) => `<path d="M24 ${TY(v)}H340"/>`).join('')}${ticks(13, (i) => `<path d="M${f(TX(i * 12))} ${TY(0)}v${i % 4 ? 3 : 6}"/>`)}</g><path class="limit" d="M24 ${TY(8)}H340M24 ${TY(2)}H340"/>${[0, 2, 4, 8, 12].map((v) => txt(18, TY(v) + 4, v, v === 8 ? 'no' : 'q', 'end')).join('')}<g class="reveal"><path class="l1" d="${path(LOG.supply)}"/><path class="l2" d="${path(LOG.back)}"/><path class="hot" d="${area}"/><path class="l3" d="${path(LOG.cargo)}"/></g><path class="cursor"/>${[['06:00', 0, 'start'], ['10:00', 48, 'middle'], ['14:00', 96, 'middle'], ['18:00', 144, 'end']].map(([s, i, a]) => txt(TX(i), 134, s, 'q', a)).join('')}`;
        const strip = (y, name, on) => `${txt(0, y + 8, name, 'q')}<path class="rail" d="M78 ${y + 4}H340"/>${on.map(([a, b, c = '']) => `<rect class="${c}" x="${f(78 + (a / 144) * 262)}" y="${y}" width="${f(((b - a) / 144) * 262)}" height="8" rx="1.500"/>`).join('')}`;
        const sub = `<g class="events">${strip(4, 'Doors open', [[8, 13], [97, 103, 'no']])}${strip(22, 'Cooling', [[0, 7], [14, 31], [36, 55], [60, 78], [82, 97], [104, 128], [132, 144]])}${strip(40, 'Moving', [[14, 52], [58, 96], [106, 144]])}</g><g class="keys"><path class="l3" d="M0 70h16"/>${txt(22, 74, 'Cargo', 'q')}<path class="l2" d="M92 70h16"/>${txt(114, 74, 'Return air', 'q')}<path class="l1" d="M206 70h16"/>${txt(228, 74, 'Supply air', 'q')}</g>`;
        return panelOf('Cargo temperature', '06:00', main, sub, [['Highest, cargo', '9.4 °C', 'bad'], ['Over 8 °C', '35 min', 'bad'], ['Readings', '145']]);
      },
      marks: (c, photo) => photo.sensors.map((p, i) => { const [x, y] = c.at(p); return `<g class="pin"><path class="dim" d="M${f(x - 6)} ${f(y)}h12M${f(x)} ${f(y - 6)}v12M${f(x - 10)} ${f(y)}h-14"/><g class="chip"><rect x="${f(x - 132)}" y="${f(y - 12)}" width="108" height="24" rx="6"/><text x="${f(x - 123)}" y="${f(y + 4.5)}">${['Front', 'Middle', 'Rear'][i]}</text><text class="deg" x="${f(x - 33)}" y="${f(y + 4.5)}" text-anchor="end"></text></g></g>`; }).join(''),
      run: (el, t) => {
        const i = Math.round(part(t, 0.08, 0.92) * 144), x = TX(i), v = LOG.cargo[i];
        el.one('.reveal').style.clipPath = `inset(-10px ${f(340 - x, 1)}px -10px 0)`; el.one('.cursor').setAttribute('d', `M${f(x)} 4V${TY(0)}`);
        el.one('.events').style.clipPath = `inset(0 ${f(262 - (i / 144) * 262, 1)}px 0 0)`;
        el.one('.in-note').textContent = `${String(6 + Math.floor((i * 5) / 60)).padStart(2, '0')}:${String((i * 5) % 60).padStart(2, '0')}`;
        [0.62, 0.8, 1].forEach((k, n) => { const temp = t > 0.94 ? [7.6, 8.4, 9.4][n] : 4.6 + (v - 4.6) * k, g = el.all('.pin')[n]; g.style.opacity = part(t, 0.06 + n * 0.06, 0.16 + n * 0.06); el.all('.deg')[n].textContent = `${temp.toFixed(1)} °C`; g.classList.toggle('hot', temp > 8); });
        el.all('.in-nums .bad').forEach((d) => { d.style.opacity = part(t, 0.68, 0.8); });
      },
    };

    const WELLS = (() => { const r = seeded(33); return Array.from({ length: 384 }, (_, i) => { const c = i % 24, row = Math.floor(i / 24), hit = [41, 12, 67, 88, 30].includes(Math.floor(row / 4) * 22 + c); return c === 22 ? 0.9 + r() * 0.1 : c === 23 ? r() * 0.05 : hit ? 0.55 + r() * 0.35 : 0.06 + r() ** 3 * 0.34; }); })();
    const DOSE = Array.from({ length: 8 }, (_, i) => i / 7), BIND = (u) => 1 / (1 + 10 ** (1.35 * (1.08 - u * 3)));
    const reader = {
      html: () => {
        const X = (u) => 250 + u * 88, Y = (v) => 108 - v * 92, kd = 1.08 / 3, r = seeded(4);
        const main = `<g class="thin">${[0, 5, 11, 17, 23].map((c) => `<path d="M${f(20 + c * 8.2)} 12v-3"/>`).join('')}</g>${[0, 5, 11, 17, 23].map((c) => txt(20 + c * 8.2, 7, c + 1, 'q tiny', 'middle')).join('')}${[0, 7, 15].map((k) => txt(8, 20 + k * 7.6, 'ABCDEFGHIJKLMNOP'[k], 'q tiny', 'middle')).join('')}<g class="wells">${WELLS.map((v, i) => `<rect data-v="${f(v, 2)}" x="${f(16.5 + (i % 24) * 8.2)}" y="${f(13 + Math.floor(i / 24) * 7.6)}" width="7" height="6.400" rx="1.200"/>`).join('')}</g><path class="head"/><path class="pickw" d="M${f(16.5 + 19 * 8.2 - 1.5)} ${f(13 + 4 * 7.6 - 1.5)}h10v31h-10z"/><g class="curve"><path class="base" d="M250 12V112H340"/><g class="thin">${[0, 1 / 3, 2 / 3, 1].map((u) => `<path d="M${f(X(u))} 112v4"/>`).join('')}${[0, 0.5, 1].map((v) => `<path d="M250 ${f(Y(v))}h-4"/>`).join('')}</g><path class="limit" d="M250 ${f(Y(0.5))}H${f(X(kd))}V112"/><path class="trace-a" pathLength="1" d="${line(Array.from({ length: 41 }, (_, i) => [X(i / 40), Y(BIND(i / 40))]))}"/>${DOSE.map((u, i) => { const y = Y(BIND(u) + (r() - 0.5) * 0.06), e = 3 + r() * 3.5; return `<path class="err" data-k="${i}" d="M${f(X(u))} ${f(y - e)}V${f(y + e)}M${f(X(u) - 2.5)} ${f(y - e)}h5M${f(X(u) - 2.5)} ${f(y + e)}h5M${f(X(u) - 2)} ${f(y)}h4"/>`; }).join('')}</g>${txt(250, 130, '1 nM', 'q tiny', 'start')}${txt(340, 130, '1 µM', 'q tiny', 'end')}`;
        const q = seeded(9), strip = (y, mean, sd, n) => Array.from({ length: n }, () => `<path class="tk" d="M${f(96 + (mean + normal(q) * sd) * 2.2)} ${y}v12"/>`).join('');
        const sub = `${txt(0, 14, 'High controls', 'q')}${strip(4, 94, 2.6, 32)}${txt(0, 36, 'Low controls', 'q')}${strip(26, 5, 2.2, 32)}<path class="limit" d="M${f(96 + 50 * 2.2)} 0V46"/><path class="base" d="M96 48.500H336"/><g class="thin">${ticks(11, (i) => `<path d="M${f(96 + i * 22)} 49v${i % 5 ? 3 : 6}"/>`)}</g>${txt(96, 68, '0', 'q tiny', 'middle')}${txt(206, 68, '50', 'q tiny', 'middle')}${txt(340, 68, '100% signal', 'q tiny', 'end')}`;
        return panelOf('Plate reader', 'Well A1', main, sub, [['Binding, protein 41', '12 nM'], ['Control quality, Z′', '0.78'], ['Proteins', '96 of 96']]);
      },
      marks: (c, photo) => { const p = photo.plate.map(c.at), mid = (a, b, k) => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k]; return `${p.map((v, i) => { const n = p[(i + 1) % 4], b = p[(i + 3) % 4], l = (w) => Math.hypot(w[0] - v[0], w[1] - v[1]); return `<path class="dim" d="${line([mid(v, b, 16 / l(b)), v, mid(v, n, 16 / l(n))])}"/>`; }).join('')}<path class="beam" data-p="${p.flat().map((n) => f(n)).join(',')}"/>`; },
      run: (el, t) => {
        const s = part(t, 0.06, 0.66), n = s * 384, row = Math.min(15, Math.floor(n / 24)), col = Math.floor(n) % 24;
        el.all('.wells rect').forEach((w, i) => { w.style.fillOpacity = i < n ? Number(w.dataset.v) * 0.94 + 0.05 : 0; });
        el.one('.head').setAttribute('d', s < 1 && s > 0 ? `M15 ${f(12 + row * 7.6)}H214.500v8.400H15z` : 'M0 0');
        el.one('.in-note').textContent = s < 1 ? `Well ${'ABCDEFGHIJKLMNOP'[row]}${col + 1}` : '384 of 384 wells';
        const [ax, ay, bx, by, cx, cy, dx, dy] = el.one('.beam').dataset.p.split(',').map(Number), m = (a, b) => a + (b - a) * s;
        el.one('.beam').setAttribute('d', `M${f(m(ax, dx))} ${f(m(ay, dy))}L${f(m(bx, cx))} ${f(m(by, cy))}`); el.one('.beam').style.opacity = s > 0 && s < 1 ? 1 : 0;
        el.one('.pickw').style.opacity = part(t, 0.62, 0.68); el.one('.curve').style.opacity = part(t, 0.6, 0.68); el.one('.trace-a').style.strokeDashoffset = 1 - part(t, 0.68, 0.92); el.all('.err').forEach((e, i) => { e.style.opacity = part(t, 0.64 + i * 0.03, 0.68 + i * 0.03); });
        el.all('.tk').forEach((k, i) => { k.style.opacity = n > i * 6 ? 1 : 0; });
      },
    };

    const CHORD = [[0, 1.2], [2, 1.25], [5, 1.9], [9, 2.9], [12, 3.05], [18, 2.7], [26, 2.15], [34, 1.7], [42, 1.3], [50, 0.95], [55, 0.65], [57.4, 0.32], [58, 0.05]];
    const chord = (m) => { const i = CHORD.findIndex(([x]) => x >= m), [a, b] = [CHORD[Math.max(0, i - 1)], CHORD[Math.max(0, i)]]; return a[0] === b[0] ? b[1] : a[1] + ((b[1] - a[1]) * (m - a[0])) / (b[0] - a[0]); };
    const GAP = (() => { const r = seeded(17); return Array.from({ length: 117 }, (_, i) => 7 + Math.sin(i / 6) * 0.22 + Math.sin(i / 2.3) * 0.1 + normal(r) * 0.06 + (i > 60 && i < 70 ? -0.34 : 0)); })();
    const BX = (m) => 4 + m * 5.72;
    const scanner = {
      html: () => {
        const top = (m) => 50 - chord(m) * 8.4, low = (m) => 50 + chord(m) * 4.6, M = Array.from({ length: 117 }, (_, i) => i / 2), outline = `${line([...M.map((m) => [BX(m), top(m)]), ...M.slice().reverse().map((m) => [BX(m), low(m)])])}Z`;
        const find = (m, v, t, dy, a = 'start') => `<g class="find" data-m="${m}"><path d="M${f(BX(m))} ${f(v)}V${dy}h${a === 'start' ? 8 : -8}"/><path class="box" d="M${f(BX(m) - 4)} ${f(v - 4)}h8v8h-8z"/>${txt(BX(m) + (a === 'start' ? 12 : -12), dy + 4, t, '', a)}</g>`;
        const main = `<defs><clipPath id="in-blade"><path d="${outline}"/></clipPath></defs><path class="blade" d="${outline}"/><g clip-path="url(#in-blade)"><g class="cover">${ticks(118, (i) => `<path d="M${f(BX(i / 2) + 6)} 18 ${f(BX(i / 2) - 6)} 70"/>`)}</g></g><path class="spar" d="${line(M.filter((m) => m > 3 && m < 56).map((m) => [BX(m), 50 - chord(m) * 2.4]))}"/><path class="edge" d="${outline}"/><path class="head"/>${find(31.4, 50 - chord(31.4) * 7.4, '31.4 m, worn edge', 12)}${find(47.2, 50 + chord(47.2) * 3, '47.2 m, hairline', 88, 'end')}<g class="thin">${ticks(59, (i) => `<path d="M${f(BX(i))} 106v${i % 10 ? (i % 5 ? 3 : 5) : 8}"/>`)}</g><path class="base" d="M4 105.500H336"/>${[0, 10, 20, 30, 40, 50].map((m) => txt(BX(m), 126, m, 'q tiny', m ? 'middle' : 'start')).join('')}${txt(340, 126, '58 m', 'q tiny', 'end')}`;
        const y = (v) => 30 - (v - 7) * 22, sub = `<rect class="band" x="4" y="${y(8)}" width="332" height="44"/><path class="limit" d="M4 ${y(8)}H336M4 ${y(6)}H336"/><g class="reveal"><path class="l3" d="${line(GAP.map((v, i) => [BX(i / 2), y(v)]))}"/></g><path class="cursor"/>${txt(4, 70, 'Distance to the blade, 6 to 8 m', 'q')}${txt(336, 70, '', 'v gap', 'end')}`;
        return panelOf('Blade scan', 'Turbine 7, blade 2', main, sub, [['Waypoints', '216 of 216'], ['Surface seen', '0%', 'seen'], ['Findings', '2 minor']]);
      },
      marks: (c, photo) => {
        const [a, b] = photo.blade.map(c.at), d = c.at(photo.drone), L = Math.hypot(b[0] - a[0], b[1] - a[1]), ux = (b[0] - a[0]) / L, uy = (b[1] - a[1]) / L, P = (k, o = 0) => [a[0] + (b[0] - a[0]) * k - uy * o, a[1] + (b[1] - a[1]) * k + ux * o], w = 112 * c.px, h = 74 * c.px;
        return `<path class="flight" pathLength="1" d="${line([a, b])}"/>${ticks(25, (i) => `<path class="touch" d="${line([P(i / 24), P(i / 24, i % 4 ? 5 : 11)])}"/>`)}<path class="fan"/><path class="ray"/><path class="reticle" data-a="${[...a, ...b, ...d].map((n) => f(n)).join(',')}" d="M${f(d[0] - w)} ${f(d[1] - h + 9)}v-9h9M${f(d[0] + w - 9)} ${f(d[1] - h)}h9v9M${f(d[0] + w)} ${f(d[1] + h - 9)}v9h-9M${f(d[0] - w + 9)} ${f(d[1] + h)}h-9v-9"/><g class="chip"><rect x="${f(d[0] - 34)}" y="${f(d[1] + h + 9)}" width="68" height="24" rx="6"/><text class="far-off" x="${f(d[0])}" y="${f(d[1] + h + 25.5)}" text-anchor="middle"></text></g>`;
      },
      run: (el, t) => {
        const s = part(t, 0.06, 0.88), m = 58 * (1 - s), x = BX(m);
        el.one('.cover').style.clipPath = `inset(-5px -20px -5px ${f(x + 12, 1)}px)`; el.one('.head').setAttribute('d', s < 1 ? `M${f(x)} 14V92` : 'M0 0');
        el.one('.reveal').style.clipPath = `inset(-5px 0 -5px ${f(x, 1)}px)`; el.one('.cursor').setAttribute('d', s < 1 ? `M${f(x)} 6V54` : 'M0 0');
        el.one('.gap').textContent = `${GAP[Math.round(m * 2)].toFixed(2)} m`; el.one('.seen dd').textContent = `${Math.round(s * 100)}%`;
        el.all('.find').forEach((g) => { g.style.opacity = Number(g.dataset.m) > m ? 1 : 0; });
        const [ax, ay, bx, by, dx, dy] = el.one('.reticle').dataset.a.split(',').map(Number), hit = (k) => [ax + (bx - ax) * clampTo(k, 0, 1), ay + (by - ay) * clampTo(k, 0, 1)], from = [dx, dy - 6];
        el.one('.ray').setAttribute('d', line([from, hit(s)])); el.one('.fan').setAttribute('d', `${line([from, hit(s - 0.07), hit(s + 0.07)])}Z`);
        el.one('.far-off').textContent = `${GAP[Math.round(m * 2)].toFixed(2)} m`;
        el.one('.flight').style.strokeDashoffset = 1 - s; el.all('.touch').forEach((p, i) => { p.style.opacity = s * 24 >= i ? 1 : 0.35; });
      },
    };
    const INSTRUMENTS = [measuring, logger, reader, scanner];

    const MARKETS = [
      { tab: 'Multi-round auction', photo: 'casting', file: 'machined-aluminium-gearbox-housing', name: '2,000 cast gearbox housings', sub: 'Direct materials', open: 214000, price: 184000,
        art: [() => request('casting', 'Drawing A-114', '2,000 units'), bids, () => hold('$184,000', 'Whimbrel', 'Limit for this buyer: $200,000'), () => sealed('Measurements', '2,000 parts'), 0, () => receipt('$184,000', 'Whimbrel', 'Measurements')],
        steps: [
          ['Out to bid', 'Six suppliers', 'POST /requests', 'Crow delivers the drawing, tolerances and volume to six suppliers, sealed to each one.', [['Sent to', 'Six suppliers'], ['Readable by', 'Each supplier only'], ['State', 'Received']]],
          ['Auction closed', 'Three rounds', 'POST /commitments', 'Suppliers sign an offer in each round. After three rounds, Whimbrel’s is the lowest.', [['Opening bid', '$210,000'], ['Winning bid', '$184,000'], ['Signed by', 'Whimbrel']]],
          ['Payment secured', 'Both sides signed', 'POST /agree', 'Both sides sign, and the contract locks $184,000. Neither side can take it alone.', [['Held', '$184,000'], ['Released by', 'The agreed checks'], ['State', 'Held']]],
          ['Delivered', 'Sealed file', 'POST /deliveries', 'Whimbrel encrypts the measurements before sending them. The buyer can’t open them until it pays.', [['File', '2,000 parts'], ['Sealed to', 'The judge'], ['State', 'Delivered']]],
          ['Checked', 'Every part', 'GET /ciphertext', 'The judge checks every measurement against the signed contract, and nothing else.', [['Within 0.05 mm', '2,000 of 2,000'], ['Inspector’s signature', 'Valid'], ['AI judges', 'Agree']]],
          [PAID, 'File unlocked', 'POST /decisions', 'The contract pays Whimbrel and unlocks the file in the same step.', [[PAID, '$184,000'], ['Unlocked', 'Measurements'], ['State', 'Released', 'good']]],
        ] },
      { tab: 'Split award', photo: 'truck', file: 'refrigerated-truck-alpine-motorway', name: 'Cold-chain freight, eight lanes', sub: 'Logistics', open: 82000, price: 76000,
        art: [() => request('freight', 'Lane 6 of 8', '2 to 8 °C'), share, () => hold('$76,000', 'Carriers', 'One contract for each lane', ['8 of 8', '8 of 8']), () => sealed('Trip logs', 'Eight lanes'), 1, () => receipt('$66,500', 'three carriers', 'Seven trip logs')],
        steps: [
          ['Out to bid', 'Nine carriers', 'POST /requests', 'Crow delivers the routes, volumes and temperature range to nine carriers, sealed to each one.', [['Sent to', 'Nine carriers'], ['Readable by', 'Each carrier only'], ['State', 'Received']]],
          ['Lanes awarded', 'Three carriers', 'POST /commitments', 'Three carriers win lanes, and each lane gets its own signed contract.', [['Tern', 'Four lanes'], ['Plover', 'Three lanes'], ['Dunlin', 'One lane']]],
          ['Payment secured', 'Eight contracts', 'POST /agree', 'The buyer funds one contract per lane, so a problem on one lane never holds up the rest.', [['Held', '$76,000'], ['Contracts', 'Eight'], ['State', 'Held']]],
          ['Delivered', 'Sealed logs', 'POST /deliveries', 'Each truck’s logger encrypts its trip log: location, temperature and dock signatures.', [['Files', 'Eight trip logs'], ['Sealed to', 'The judge'], ['State', 'Delivered']]],
          ['Checked', 'One lane failed', 'GET /ciphertext', 'The judge checks each log against its own contract. Lane 6 went over 8 °C.', [['Stops reached', 'All'], ['Lane 6, under 8 °C', '9.4 °C', 'bad'], ['Dock signatures', 'Valid']]],
          ['Settled', 'Seven paid', 'POST /decisions', 'The contracts pay seven lanes and refund lane 6. The platform puts lane 6 out to bid again.', [[PAID, '$66,500', 'good'], ['Refunded', '$9,500', 'bad'], ['State', 'Settled']]],
        ] },
      { tab: 'Stage gates', photo: 'plate', file: 'pipetting-robot-microplate-lab', name: 'Binding assay, 96 proteins', sub: 'Contract research', open: 42000, price: 42000, held: 14000,
        art: [() => request('assay', 'Plate layout', '384 wells'), stages, () => hold('$14,000', 'The laboratory', 'Stage one only'), () => sealed('Plate results', '384 wells'), 2, () => receipt('$14,000', 'the laboratory', 'Plate results')],
        steps: [
          ['Out to bid', 'Four laboratories', 'POST /requests', 'Crow delivers the sequences, method and controls to four laboratories, sealed to each one.', [['Sent to', 'Four laboratories'], ['Readable by', 'Each laboratory only'], ['State', 'Received']]],
          ['Stages priced', 'Three stages', 'POST /commitments', 'The laboratory prices three stages, and each stage gets its own contract.', [['Screen', '$14,000'], ['Confirm', '$18,000'], ['Repeat', '$10,000']]],
          ['Payment secured', 'Stage one', 'POST /agree', 'The buyer funds stage one only. Stage two waits for the results.', [['Held', '$14,000'], ['Not signed yet', '$28,000'], ['State', 'Held']]],
          ['Delivered', 'Sealed results', 'POST /deliveries', 'The laboratory encrypts the plate results. The buyer can’t open them until it pays.', [['File', '384 wells'], ['Sealed to', 'The judge'], ['State', 'Delivered']]],
          ['Checked', 'Every well', 'GET /ciphertext', 'The judge checks the proteins, repeats and controls against the signed contract.', [['Proteins', '96 of 96'], ['Controls', 'In range'], ['AI judges', 'Agree']]],
          ['Stage one paid', 'Stage two opens', 'POST /decisions', 'The contract pays the laboratory and unlocks the results. Twelve proteins go on to stage two.', [[PAID, '$14,000', 'good'], ['Going forward', '12 proteins'], ['State', 'Released']]],
        ] },
      { tab: 'Spot price', photo: 'turbine', file: 'wind-turbine-inspection-drone', name: 'Robot inspection, 24 turbines', sub: 'Field robotics', open: 7600, price: 9600,
        art: [() => request('turbine', 'Flight plan', '24 turbines'), ticker, () => hold('$9,600', 'Skua', 'Limit for this buyer: $10,000'), () => sealed('Flight log', '72 blades'), 3, () => receipt('$9,600', 'Skua', 'Flight log')],
        steps: [
          ['Open call', 'Eleven operators', 'POST /requests', 'Crow delivers the sites, flight paths and deadline to eleven operators, sealed to each one.', [['Sent to', 'Eleven operators'], ['Readable by', 'Each operator only'], ['State', 'Received']]],
          ['Price found', 'First to sign', 'POST /commitments', 'The platform raises the price every ten minutes until an operator signs. Skua signs at $9,600.', [['Opened at', '$7,600'], ['Signed at', '$9,600'], ['Signed by', 'Skua']]],
          ['Payment secured', 'Both sides signed', 'POST /agree', 'Both sides sign, and the contract locks $9,600. Neither side can take it alone.', [['Held', '$9,600'], ['Released by', 'The agreed checks'], ['State', 'Held']]],
          ['Delivered', 'Sealed log', 'POST /deliveries', 'The robot encrypts its flight log before sending it. The buyer can’t open it until it pays.', [['File', '72 blades'], ['Sealed to', 'The judge'], ['State', 'Delivered']]],
          ['Checked', 'Every blade', 'GET /ciphertext', 'The judge checks the recorded path against the flight plan in the contract.', [['Waypoints', '216 of 216'], ['Robot’s signature', 'Valid'], ['AI judges', 'Agree']]],
          [PAID, 'Log unlocked', 'POST /decisions', 'The contract pays Skua and unlocks the flight log in the same step.', [[PAID, '$9,600', 'good'], ['Unlocked', 'Flight log'], ['State', 'Released']]],
        ] },
    ];
    const TIMES = [2900, 4300, 3000, 2900, 6400, 3700], BEAT = 1250;

    root.innerHTML = `<div class="mk-front"><div class="mk-bar"><strong>Larkspur Procure</strong><div class="mk-tabs" role="group" aria-label="Market">${MARKETS.map((m) => `<button type="button" aria-pressed="false">${m.tab}</button>`).join('')}</div><button class="ck-icon-btn mk-play" type="button"><svg viewBox="0 0 20 20" aria-hidden="true"><path class="pause" d="M7 5v10M13 5v10"/><path class="resume" d="m7 5 8 5-8 5z"/></svg></button></div>
<div class="mk-body"><div class="mk-deal mk-swap"><div><p></p><h3></h3></div><div class="mk-sum"><small></small><b></b></div></div><div class="mk-photo">${MARKETS.map((m) => `<img src="/img/${m.file}.webp" alt="" data-p="${m.photo}">`).join('')}<div class="mk-over" aria-hidden="true"></div></div></div>
<ol class="mk-steps"></ol></div>
<div class="mk-back"><div class="mk-row"><div class="mk-call"><span class="calls-head">${NAME}</span><code></code></div><p class="mk-say"></p><dl></dl></div></div>`;
    const q = (s) => root.querySelector(s), tabs = [...root.querySelectorAll('.mk-tabs button')], photos = [...root.querySelectorAll('.mk-photo img')], over = q('.mk-over'), back = q('.mk-back'), steps = q('.mk-steps'), playButton = q('.mk-play');
    let market = 0, step = calm ? 4 : 0, playing = !calm, seen = false, timer, clock, beats = [];
    const amount = (n) => { q('.mk-sum b').textContent = usd(n); };
    const write = () => {
      const m = MARKETS[market];
      q('h3').textContent = m.name; q('.mk-deal p').textContent = m.sub;
      steps.innerHTML = m.steps.map(([a, b], i) => `<li><button type="button" aria-label="Show step ${i + 1}: ${a}"><i><u></u></i><b class="mk-swap">${a}</b><span class="mk-swap">${b}</span></button></li>`).join('');
      steps.querySelectorAll('button').forEach((b, i) => b.addEventListener('click', () => { step = i; play(false); show(); }));
      tabs.forEach((b, i) => b.setAttribute('aria-pressed', i === market));
      photos.forEach((p, i) => p.classList.toggle('on', i === market));
      const bar = q('.mk-tabs'); bar.scrollTo({ left: tabs[market].offsetLeft - bar.offsetLeft - 24, behavior: calm ? 'auto' : 'smooth' });
    };
    const show = () => {
      const m = MARKETS[market], [, , call, words, facts] = m.steps[step];
      beats.forEach(clearTimeout); beats = [];
      [...steps.children].forEach((li, i) => { li.classList.toggle('on', i <= step); li.classList.toggle('now', i === step); });
      root.style.setProperty('--t', `${TIMES[step]}ms`); root.dataset.step = step; root.dataset.market = market;
      q('.mk-sum small').textContent = step === 0 ? (market === 3 ? 'Opening price' : 'Budget') : step === 1 ? (market === 0 ? 'Best bid' : market === 3 ? 'Price now' : 'Awarded') : step === 5 ? (market === 1 ? 'Seven paid, one refunded' : PAID) : 'Held';
      amount(step > 1 ? m.held ?? m.price : step ? m.price : m.open);
      const old = [...over.children], next = document.createElement('div'); const tool = INSTRUMENTS[m.art[step]], photo = PHOTOS[m.photo];
      next.className = `mk-scene${tool ? ' in-scene' : ''}`; root.dataset.side = photo.side;
      const cam = aim(photos[market], tool ? photo.close : photo.wide);
      next.innerHTML = tool ? `<svg class="mk-marks" viewBox="0 0 ${cam.W} ${cam.H}">${tool.marks(cam, photo)}</svg>${tool.html()}` : m.art[step]();
      cancelAnimationFrame(clock);
      if (tool) {
        next.querySelector('.in').classList.toggle('at-left', photo.tool === 'left');
        const el = { one: (s) => next.querySelector(s), all: (s) => next.querySelectorAll(s) };
        if (calm || !playing) tool.run(el, 1);
        else { const began = performance.now(), frame = (now) => { const p = Math.min(1, Math.max(0, (now - began - 500) / 3600)); tool.run(el, p); if (p < 1) clock = requestAnimationFrame(frame); }; tool.run(el, 0); clock = requestAnimationFrame(frame); }
      }
      over.append(next); old.forEach((o) => { o.classList.add('out'); setTimeout(() => o.remove(), 260); });
      requestAnimationFrame(() => requestAnimationFrame(() => next.classList.add('in')));
      if (step === 1 && market === 0) {
        const el = next.querySelector('.mk-bids'), go = (k) => { rank(el, k); amount(Math.min(...BIDDERS.map((b) => b[1][k])) * 10000); };
        if (playing) { go(0); beats = [1, 2].map((k) => setTimeout(() => go(k), k * BEAT)); } else go(2);
      }
      if (step === 1 && market === 3 && playing) { amount(7600); beats = [8600, 9600].map((n, k) => setTimeout(() => amount(n), (k + 1) * 800)); }
      back.classList.add('turn');
      beats.push(setTimeout(() => {
        back.querySelector('code').textContent = call; q('.mk-say').textContent = words;
        q('.mk-row dl').innerHTML = facts.map(([a, b, c]) => `<div${c ? ` class="${c}"` : ''}><dt>${a}</dt><dd>${b}</dd></div>`).join(''); back.classList.remove('turn');
      }, calm ? 0 : 170));
    };
    const turn = (to) => { clearTimeout(timer); root.classList.add('turning'); timer = setTimeout(() => { market = to; step = calm ? 4 : 0; write(); show(); requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove('turning'))); wait(); }, 240); };
    const next = () => { if (step < 5) { step++; show(); wait(); } else turn((market + 1) % 4); };
    const wait = () => { clearTimeout(timer); if (playing && seen) timer = setTimeout(next, TIMES[step]); };
    const play = (on) => { playing = on; root.toggleAttribute('data-on', on); playButton.setAttribute('aria-label', on ? 'Pause the demo' : 'Play the demo'); wait(); };
    playButton.addEventListener('click', () => { play(!playing); if (playing) show(); });
    tabs.forEach((b, i) => b.addEventListener('click', () => { if (!calm) play(true); turn(i); }));
    new IntersectionObserver(([e]) => { const was = seen; seen = e.isIntersecting; if (seen && !was) show(); wait(); }).observe(root);
    photos.forEach((p) => { if (!p.complete) p.addEventListener('load', () => { if (p === photos[market]) show(); }); });
    let width = 0; addEventListener('resize', () => { if (innerWidth !== width) { width = innerWidth; show(); } });
    write(); show(); play(playing);

    float(root);

  }

  {
    const field = byId('join-email'), INVITE = field.placeholder, EXAMPLE = 'you@company.com';
    field.addEventListener('focus', () => { field.placeholder = EXAMPLE; });
    field.addEventListener('blur', () => { if (!field.value) field.placeholder = INVITE; });
  }
  {
    const SKY = `<section class="sky" aria-label="Contact Crow"><div class="sky-in"><a class="ck-brand" href="/" aria-label="Crow"><span class="ck-mark" aria-hidden="true"></span><span class="ck-word" aria-hidden="true">Crow</span></a><p>Verifiable Infrastructure for the Machine Economy</p><div class="sky-cta"><a class="ck-btn" href="#join-form" data-join>Contact</a><a class="ck-btn ck-btn-out" href="/llms.txt">Agent docs</a></div></div></section>`;
    byId('main').insertAdjacentHTML('beforeend', SKY);
  }

  {
    const hub = byId('hub'), uses = [...hub.querySelectorAll('li')], TAU = Math.PI * 2;
    const spot = (r, deg) => `${(r * Math.cos((deg * TAU) / 360)).toFixed(2)} ${(r * Math.sin((deg * TAU) / 360)).toFixed(2)}`;
    const ticks = Array.from({ length: 72 }, (_, i) => i * 5).filter((d) => Math.min(d, 360 - d) >= 12).map((d) => `M${spot(118.5, d)}L${spot(d % 45 ? 123.5 : 128, d)}`).join('');
    const pins = Array.from({ length: 11 }, (_, i) => (i + 1) * 30).map((d) => { const [x, y] = spot(104, d).split(' '); return `<circle class="pin${d === 180 ? ' key' : ''}" cx="${x}" cy="${y}" r="${d === 180 ? 2.6 : 1.7}"/>`; }).join('');
    hub.insertAdjacentHTML('afterbegin', `<svg class="wires" aria-hidden="true"></svg><div class="core" aria-hidden="true"><svg class="lock" viewBox="-132 -132 264 264"><circle class="disc" r="79"/><g><path class="band" d="M${spot(110, 10.1)}A110 110 0 1 1 ${spot(110, -10.1)}L${spot(98, -11.4)}A98 98 0 1 0 ${spot(98, 11.4)}Z"/>${pins}</g><g><path class="rim" d="M${spot(118.5, 10)}A118.5 118.5 0 1 1 ${spot(118.5, -10)}"/><path class="rim" d="${ticks}"/><path class="jaw" d="M${spot(112, -10)}L${spot(127, -10)}"/><path class="jaw" d="M${spot(112, 10)}L${spot(127, 10)}"/></g></svg>${MARK}</div><i id="spark" aria-hidden="true"></i>`);
    const wires = hub.querySelector('.wires'), core = hub.querySelector('.core'), lock = hub.querySelector('.lock'), [band, rim] = lock.querySelectorAll('g'), spark = byId('spark'), wide = matchMedia('(min-width: 1100px)');
    const ORDER = [0, 4, 2, 3, 1, 5], REST = 89, nodes = uses.map(() => [0, 0]);
    let here = 0, seen = false, run = 0, wanted = -1, busy = false, timer;
    const wire = () => {
      if (!wide.matches) return;
      const w = hub.clientWidth, h = hub.clientHeight, cx = w / 2, cy = h / 2, inset = uses[0].offsetWidth + 26, r = core.offsetWidth / 2 + 3, f = (v) => v.toFixed(1);
      wires.setAttribute('viewBox', `0 0 ${w} ${h}`);
      wires.innerHTML = nodes.map((node, i) => {
        node[0] = i < 3 ? inset : w - inset; node[1] = h * [1 / 6, 1 / 2, 5 / 6][i % 3];
        const [x, y] = node, far = Math.hypot(cx - x, cy - y), ux = (x - cx) / far, uy = (y - cy) / far, ex = cx + r * ux, ey = cy + r * uy;
        const barbs = [-6, -5, -4, -3, -2, -1, 1, 2, 3, 4, 5, 6].map((j) => { const k = (j / 6) ** 2 * 0.3; return `<path class="barb" data-use="${i}" d="M${f(x - uy * j * 5.4 + (ex - x) * k)} ${f(y + ux * j * 5.4 + (ey - y) * k)}L${f(ex)} ${f(ey)}"/>`; }).join('');
        return `${barbs}<path class="quill" data-use="${i}" d="M${f(x)} ${f(y)}L${f(ex)} ${f(ey)}"/><circle class="node" data-use="${i}" cx="${f(x)}" cy="${f(y)}" r="4.5"/>`;
      }).join('');
    };
    const centre = () => { const h = hub.getBoundingClientRect(), c = core.getBoundingClientRect(); return { x: c.left - h.left + c.width / 2, y: c.top - h.top + c.height / 2, scale: c.width / 264, bottom: c.bottom - h.top, top: h.top }; };
    const facing = (n) => { if (!wide.matches) return 90; const c = centre(); return (Math.atan2(nodes[n][1] - c.y, nodes[n][0] - c.x) * 360) / TAU; };
    const inside = (c, deg) => [c.x + Math.cos((deg * TAU) / 360) * REST * c.scale, c.y + Math.sin((deg * TAU) / 360) * REST * c.scale];
    const route = (n) => {
      const c = centre(), end = inside(c, facing(n));
      if (wide.matches) return [nodes[n], end];
      const y = uses[n].getBoundingClientRect().top - c.top + 14, bend = c.bottom + 25;
      return [[9, y], [9, bend], [c.x, bend], end];
    };
    const along = (points, t) => {
      const legs = points.slice(1).map((p, i) => Math.hypot(p[0] - points[i][0], p[1] - points[i][1]));
      let left = legs.reduce((a, b) => a + b, 0) * t;
      for (let i = 0; i < legs.length; i++) {
        if (left <= legs[i] || i === legs.length - 1) { const k = legs[i] ? left / legs[i] : 0; return points[i].map((v, j) => v + (points[i + 1][j] - v) * k); }
        left -= legs[i];
      }
    };
    const put = ([x, y]) => { spark.style.transform = `translate(${x}px, ${y}px)`; };
    const turn = (a, b) => { rim.setAttribute('transform', `rotate(${a.toFixed(2)})`); band.setAttribute('transform', `rotate(${b.toFixed(2)})`); };
    const light = (n) => { uses.forEach((u, i) => u.classList.toggle('lit', i === n)); wires.querySelectorAll('[data-use]').forEach((e) => e.classList.toggle('lit', +e.dataset.use === n)); };
    const ease = (t) => (t < 0.5 ? 4 * t ** 3 : 1 - (2 - 2 * t) ** 3 / 2);
    const tween = (ms, draw) => new Promise((done) => { const id = run, from = performance.now(); const frame = (now) => { if (id !== run) return; const t = Math.min(1, (now - from) / ms); draw(ease(t)); if (t < 1) requestAnimationFrame(frame); else done(); }; requestAnimationFrame(frame); });
    const rest = (ms) => new Promise((done) => { const id = run; timer = setTimeout(() => id === run && done(), ms); });
    const still = (n) => { run++; busy = false; here = n; light(n); turn(facing(n), facing(n)); put(route(n)[0]); spark.style.opacity = 0; };
    const travel = async () => {
      if (busy || calm || !seen) return;
      busy = true;
      const id = ++run;
      while (seen && id === run) {
        if (wanted === here) { await rest(250); continue; }
        const from = here, start = facing(from), trip = wide.matches ? 1700 : 2100, way = route(from);
        light(from); spark.style.opacity = 1; turn(start, start);
        await tween(trip, (t) => put(along(way, t)));
        await rest(320);
        const to = wanted >= 0 && wanted !== from ? wanted : ORDER[(ORDER.indexOf(from) + 1) % ORDER.length];
        let by = (((facing(to) - start) % 360) + 360) % 360;
        if (by < 140) by += 360;
        light(-1);
        await tween(3000, (t) => { turn(start + by * t, start - (720 - by) * t); put(inside(centre(), start + by * t)); });
        light(to);
        await rest(520);
        const out = route(to).reverse();
        await tween(trip, (t) => put(along(out, t)));
        here = to;
        await rest(2200);
      }
      if (id === run) busy = false;
    };
    uses.forEach((u, i) => { u.addEventListener('mouseenter', () => { wanted = i; }); u.addEventListener('mouseleave', () => { wanted = -1; }); });
    wire(); still(0);
    new IntersectionObserver(([e]) => { seen = e.isIntersecting; if (seen) travel(); else { run++; busy = false; clearTimeout(timer); } }, { threshold: 0.2 }).observe(hub);
    addEventListener('resize', () => { wire(); still(here); travel(); });
  }

  {
    const bars = [40, 60, 30, 80, 50, 120, 27, 75, 45, 100, 20, 63.3, 53.3, 66.7].map((v, i) => { const h = (v * 70.2) / 120; return `<rect class="f" x="${4 + i * 23.4}" y="${(132 - h).toFixed(1)}" width="5" height="${h.toFixed(1)}" rx="2.5"/>`; }).join('');
    const check = (label, y, strong) => `<text class="tight" x="0" y="${y + 4}">${label}</text><path class="s${strong ? ' k' : ''}" d="M152 ${y}H206C240 ${y} 232 81 262 81"/><circle class="r ok" cx="176" cy="${y}" r="7.5"/><path class="tick" d="M172.6 ${y}l2.4 2.5 4.6-5"/>`;
    const head = (title, state, good) => `<div class="sheet-head"><b>${title}</b><span${good ? ' class="good"' : ''}>${state}</span></div>`;
    const sums = (...pairs) => `<div class="sums">${pairs.map(([k, v]) => `<span>${k}<b>${v}</b></span>`).join('')}</div>`;
    const ART = [
      `${head('Machine 07', 'Within budget', true)}<div class="figure">$1,240<small>of $1,500 today</small></div><svg viewBox="0 0 344 150"><path class="s d" d="M0 54H344"/><text class="q" x="0" y="46">Limit, $200 a purchase</text>${bars}<rect class="r no" x="331.6" y="7.2" width="5" height="124.8" rx="2.5"/><text class="no" x="318" y="4" text-anchor="end">$320 refused</text><path class="s" d="M0 138H344"/></svg>${sums(['Per purchase', '$200'], ['Per day', '$1,500'], ['Sellers', '3 approved'])}`,
      `${head('Payment', 'Waiting for the work')}<svg viewBox="0 0 344 226"><path class="s k" d="M58 92H108"/><path class="s d" d="M214 92H286"/><path class="s d" d="M154 152V176Q154 196 134 196H46Q28 196 28 178V108"/><circle class="s" cx="154" cy="92" r="58"/><circle class="s" cx="154" cy="92" r="52" stroke-dasharray="1 5.8"/><circle class="r" cx="154" cy="92" r="46"/><text class="sum" x="154" y="93" text-anchor="middle">$450</text><text class="q" x="154" y="110" text-anchor="middle">Held</text><rect class="f" x="0" y="79" width="58" height="26" rx="8"/><text class="inv" x="29" y="96" text-anchor="middle">Buyer</text><rect class="f" x="286" y="79" width="58" height="26" rx="8"/><text class="inv" x="315" y="96" text-anchor="middle">Seller</text><text class="q" x="249" y="81" text-anchor="middle">Accepted</text><text class="q" x="170" y="200">Rejected or late, refunded</text></svg>`,
      `${head('security-report.pdf', 'Sealed')}<div class="cipher">a4c123b1612dd272d1371c17149d439536b32\n16fdaeeb975729fae923d5a4fd12aabfe228f\n219e9cb0eb53f16947ccf25ec84d8dbc74254\n770f58904dba41ecccc3fc1626e53a13043b0\n26c48bbf33feff9243a8f506b40928b5b7a76\n7c76fb008f86bebb2737f6a6f0fb23c6f5da2</div><svg viewBox="0 0 344 84"><path class="s" d="M4 14H340"/><path class="s k" d="M4 14H168"/><circle class="f" cx="4" cy="14" r="4"/><circle class="r" cx="172" cy="14" r="4"/><circle class="r later" cx="340" cy="14" r="4"/><text x="0" y="42">Seller</text><text class="q" x="0" y="60">Encrypts it</text><text x="172" y="42" text-anchor="middle">Judge</text><text class="q" x="172" y="60" text-anchor="middle">Checks it</text><text x="344" y="42" text-anchor="end">Buyer</text><text class="q" x="344" y="60" text-anchor="end">Opens once paid</text></svg>`,
      `${head('Delivery check', 'Accepted', true)}<svg viewBox="0 0 344 176">${check('Right version', 24)}${check('Required sections', 62)}${check('Evidence', 100, true)}${check('On time', 138)}<path class="s" d="M196 8V154M192 8h8M192 154h8"/><path class="s k" d="M262 81H282"/><circle class="r" cx="304" cy="81" r="22"/><circle class="s" cx="304" cy="81" r="28" stroke-dasharray="1 4.5"/><path class="tick k" d="M296 81l6 6 11-12"/></svg>${sums(['Model A', 'Pass'], ['Model B', 'Pass'], ['Decision', 'Signed'])}`,
      `${head('Record', 'Every signature valid', true)}<table class="log"><tbody>${[['7c1e…a94d', 'Terms signed', 'Seller'], ['19fb…02c7', '$450 held', 'Buyer'], ['e03a…77d1', 'Report delivered', 'Seller'], ['5d82…c6f0', 'Work accepted', 'Judge'], ['b4c9…1e38', 'Seller paid', 'Settled']].map((row) => `<tr>${row.map((v) => `<td>${v}</td>`).join('')}</tr>`).join('')}</tbody></table>`,
    ];
    const track = byId('track'), panels = [...track.children], count = panels.length, tabs = document.createElement('div');
    tabs.className = 'tabs'; tabs.setAttribute('role', 'tablist'); tabs.setAttribute('aria-labelledby', 'solutions');
    panels.forEach((panel, i) => {
      panel.insertAdjacentHTML('beforeend', `<div class="art" aria-hidden="true"><div class="sheet">${ART[i]}</div></div>`);
      panel.id = `panel-${i}`; panel.setAttribute('role', 'tabpanel'); panel.setAttribute('aria-labelledby', `tab-${i}`);
      tabs.insertAdjacentHTML('beforeend', `<button type="button" role="tab" id="tab-${i}" aria-controls="panel-${i}">${panel.querySelector('h3').textContent}</button>`);
    });
    const wrap = document.createElement('div'), twin = panels[0].cloneNode(true);
    track.before(wrap); wrap.append(tabs, track);
    for (const name of ['id', 'role', 'aria-labelledby']) twin.removeAttribute(name);
    twin.setAttribute('aria-hidden', 'true'); twin.inert = true; track.append(twin);
    const buttons = [...tabs.children], wide = matchMedia('(min-width: 821px)'), STAY = 6500, HOLD = 20000, SLIDE = 950;
    let here = 0, seen = false, over = false, until = 0, timer, frame = 0, settle;
    const left = (n) => (n === count ? twin : panels[n]).offsetLeft - panels[0].offsetLeft;
    const mark = (n) => { here = n; buttons.forEach((b, i) => { b.setAttribute('aria-selected', i === n); b.tabIndex = i === n ? 0 : -1; }); panels.forEach((p, i) => { p.inert = i !== n; }); };
    const stop = () => { cancelAnimationFrame(frame); frame = 0; track.style.scrollSnapType = ''; };
    const go = (n) => {
      stop();
      const from = track.scrollLeft, to = left(n);
      mark(n % count);
      if (calm || Math.abs(to - from) < 1) { track.scrollLeft = left(n % count); return; }
      track.style.scrollSnapType = 'none';
      const began = performance.now();
      const slide = (now) => {
        const t = Math.min(1, Math.max(0, (now - began) / SLIDE));
        track.scrollLeft = from + (to - from) * (t < 0.5 ? 4 * t ** 3 : 1 - (2 - 2 * t) ** 3 / 2);
        if (t < 1) frame = requestAnimationFrame(slide); else { track.scrollLeft = left(n % count); stop(); }
      };
      frame = requestAnimationFrame(slide);
    };
    const plan = () => {
      clearTimeout(timer);
      const wait = until - performance.now(), on = !calm && seen && !over && wide.matches;
      tabs.toggleAttribute('data-auto', on && wait <= 0);
      if (on) timer = setTimeout(() => { until = 0; go(here + 1); plan(); }, wait > 0 ? wait : STAY);
    };
    const hold = () => { until = performance.now() + HOLD; plan(); };
    buttons.forEach((b, i) => b.addEventListener('click', () => { go(i); hold(); }));
    tabs.addEventListener('keydown', (e) => {
      const n = { ArrowRight: (here + 1) % count, ArrowLeft: (here + count - 1) % count, Home: 0, End: count - 1 }[e.key];
      if (n === undefined) return;
      e.preventDefault(); go(n); buttons[n].focus({ preventScroll: true }); hold();
    });
    track.addEventListener('focusin', hold);
    for (const kind of ['wheel', 'touchstart', 'pointerdown']) track.addEventListener(kind, (e) => { if (kind !== 'wheel' || Math.abs(e.deltaX) > Math.abs(e.deltaY)) { stop(); hold(); } }, { passive: true });
    track.addEventListener('scroll', () => {
      if (frame) return;
      const n = Math.round(track.scrollLeft / left(1)) % count;
      if (n !== here) mark(n);
      clearTimeout(settle);
      settle = setTimeout(() => { if (!frame && track.scrollLeft >= left(count) - 2) track.scrollLeft = 0; }, 120);
    }, { passive: true });
    wrap.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') { over = true; plan(); } });
    wrap.addEventListener('pointerleave', () => { over = false; plan(); });
    addEventListener('resize', () => { stop(); track.scrollLeft = left(here); });
    wide.addEventListener('change', plan);
    new IntersectionObserver(([e]) => { seen = e.isIntersecting; plan(); }, { threshold: 0.35 }).observe(wrap);
    mark(0); float(track);
  }

  {
    const copy = byId('copy'), said = byId('copied'), prompt = copy.getAttribute('data-prompt');
    const byHand = () => { said.textContent = `“${prompt}”`; getSelection().selectAllChildren(said); };
    copy.addEventListener('click', () => {
      if (!navigator.clipboard) { byHand(); return; }
      navigator.clipboard.writeText(prompt).then(() => { said.textContent = 'Copied'; setTimeout(() => { said.textContent = ''; }, 2500); }, byHand);
    });
  }
})();
