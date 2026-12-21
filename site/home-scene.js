(() => {
  const BUYER = ['// buyer', 'await mail(seller, me);', '// security test, by Friday 17:00', 'GET /v1/commitments/0x7c1e/terms', 'await buyer.waitFor(offer.id, [', "'AcceptedByAdjudicator' ]);", '// verify domain, price, nonces', 'await buyer.agreeAndFund(offer.terms,', '450_000_000n);', 'POST /v1/commitments/0x7c1e/agree', '// → 200 Held, $450', 'GET /v1/commitments/0x7c1e/events', '// → Delivered', '// → version ✓ sections ✓', '// → evidence ✓ on time ✓', '// → Released: the key is mine', 'await buyer.openDelivery(offer.id);', '// check sha256, 3 findings', 'GET /v1/commitments/0x7c1e/receipts', '// → signed by each operator', '// next order', 'POST /v1/requests', '// → sealed to the seller', 'POST /v1/commitments/0x19fb/agree', '// → 200 Held, $300', '// → rows 4,812 of 5,000 ✗', '// → Refunded: the price is back'];
  const SELLER = ['// seller', 'await seller.offer({', "price: { amount: '450000000' },", 'checks: [version, sections],', 'adjudicators: { primary, fallback } });', 'POST /v1/commitments', '// → 200 Offered', "await seller.waitFor(offer.id, ['Held']);", '// → Held: start the work', 'await seller.deliver(offer.terms, report);', '// AES-256-GCM, key sealed', 'POST /v1/ciphertext', 'POST /v1/commitments/0x7c1e/deliveries', '// → 200 Delivered', '// judge: accept, signed', '// → Released: $450 paid to me', 'GET /v1/commitments/0x7c1e/receipts', '// next order', 'GET /v1/requests', '// one request, sealed to me', 'POST /v1/commitments', '// → 200 Offered', '// → Held, $300', 'await seller.deliver(offer.terms, csv);', '// → 200 Delivered'];
  const body = document.body, root = document.documentElement, $ = (q) => document.querySelector(q), $$ = (q) => [...document.querySelectorAll(q)];
  if (!body.classList.contains('home')) return;
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches, bends = /Chrome\//.test(navigator.userAgent);
  const idle = (f) => (window.requestIdleCallback ? requestIdleCallback(f, { timeout: 900 }) : setTimeout(f, 60));
  const token = (name) => getComputedStyle(root).getPropertyValue(name).trim();
  const canvas = (w, h) => { const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); return c; };
  const mod = (a, n) => ((a % n) + n) % n;
  const place = (e) => { const r = e.getBoundingClientRect(); return { top: r.top + scrollY, left: r.left, width: r.width, height: r.height, bottom: r.bottom + scrollY }; };

  const onScroll = [], onMeasure = [];
  let y = scrollY, due = false, late, wide = 0, tall = 0, view = innerHeight;
  const run = () => { due = false; y = scrollY; for (const f of onScroll) f(); };
  const measure = () => { for (const f of onMeasure) f(); run(); };
  addEventListener('scroll', () => { if (!due) { due = true; requestAnimationFrame(run); } }, { passive: true });
  new ResizeObserver(() => {
    const w = root.clientWidth, h = body.offsetHeight;
    if (w === wide && Math.abs(h - tall) <= 2) return;
    wide = w; tall = h; clearTimeout(late); late = setTimeout(measure, 180);
  }).observe(body);
  addEventListener('resize', () => {
    if (Math.abs(innerHeight - view) <= (matchMedia('(hover: none)').matches ? 120 : 2)) return;
    view = innerHeight; clearTimeout(late); late = setTimeout(measure, 180);
  });

  const flag = (name) => { let was = null; return (on) => { if (on !== was) { was = on; body.classList.toggle(name, on); } }; };
  const bar = $('.ck-bar-in'), moved = flag('moved'), dusk = flag('dusk');
  let close = 0, glint = -1;
  onMeasure.push(() => { close = place($('.ghost')).bottom * 0.47; });
  onScroll.push(() => {
    moved(y > 24); dusk(y + 36 > close);
    const at = calm ? 115 : (115 + Math.round(y / 84) * 6) % 360;
    if (at !== glint) { glint = at; bar.style.setProperty('--glint', `${at}deg`); }
  });

  const DEPTH = 0.32;
  let far = 0;
  onMeasure.push(() => { far = Math.max(0, root.scrollHeight - innerHeight); body.style.setProperty('--sky-cut', calm ? '0px' : `${Math.round(far * DEPTH)}px`); });
  if (!calm) onScroll.push(() => body.style.setProperty('--sky-y', `${(Math.min(Math.max(y, 0), far) * DEPTH).toFixed(1)}px`));

  const ask = $('.ask'), said = $('#ask-with'), works = said.textContent;
  const question = $('#ask-text'), line = question.textContent;
  let typing, back = 0;
  const finish = () => {
    clearTimeout(typing);
    question.textContent = line;
    question.classList.add('typed');
  };
  if (!calm) {
    // Keep the remaining words in the layout so wrapping stays fixed as the cursor moves.
    const shown = document.createTextNode(''), pending = document.createElement('span');
    pending.className = 'pending';
    pending.textContent = line;
    question.replaceChildren(shown, pending);
    let count = 0;
    const next = () => {
      if (++count === line.length) return finish();
      shown.data = line.slice(0, count);
      pending.textContent = line.slice(count);
      typing = setTimeout(next, 54 + (count * 17) % 12);
    };
    typing = setTimeout(next, parseFloat(token('--home-pause')));
    matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', finish, { once: true });
  }

  $('#ask-copy').addEventListener('click', async () => {
    finish();
    let done = true;
    try { await navigator.clipboard.writeText(line); } catch { done = false; }
    ask.classList.toggle('copied', done); said.textContent = done ? 'Question copied.' : `Not copied. Type it instead: ${line}`;
    clearTimeout(back); back = setTimeout(() => { ask.classList.remove('copied'); said.textContent = works; }, done ? 2600 : 12000);
  });

  const live = $('.live'), words = $('.live .ck-fold-text'), tap = matchMedia('(max-width: 600px), (hover: none)');
  fetch('/status/operators.json', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).then((b) => {
    const up = b.operators.length > 1 && b.operators.every((o) => o.state === 'operational');
    const down = b.operators.some((o) => o.state === 'down');
    live.classList.toggle('lit', up); live.classList.toggle('down', down);
    if (down) words.textContent = 'Network degraded';
  }).catch(() => {});

  let shut = 0;
  const fold = () => { clearTimeout(shut); live.classList.remove('open'); };
  live.addEventListener('click', (e) => {
    if (!tap.matches || e.detail === 0 || words.offsetWidth > 20) return;
    e.preventDefault(); live.classList.add('open'); clearTimeout(shut); shut = setTimeout(fold, 5000);
  });
  document.addEventListener('click', (e) => { if (!live.contains(e.target)) fold(); });

  if (bends) {
    const defs = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    for (const [k, v] of [['width', 0], ['height', 0], ['aria-hidden', 'true'], ['class', 'lens']]) defs.setAttribute(k, v);
    body.append(defs);
    let bent = 0;
    onMeasure.push(() => {
      const w = Math.round(bar.offsetWidth), h = Math.round(bar.offsetHeight);
      if (!w || w === bent) return;
      bent = w;
      const piece = (file, x, width) => `<feImage href="/img/${file}" x="${x}" y="0" width="${width}" height="${h}" preserveAspectRatio="none" result="${file.slice(5, 9)}"/>`;
      defs.innerHTML = `<filter id="lens-${w}" x="0" y="0" width="${w}" height="${h}" filterUnits="userSpaceOnUse" primitiveUnits="userSpaceOnUse" color-interpolation-filters="sRGB">${piece('lens-left.webp', 0, 24)}${piece('lens-middle.webp', 23, w - 46)}${piece('lens-right.webp', w - 24, 24)}<feMerge result="lens"><feMergeNode in="midd"/><feMergeNode in="left"/><feMergeNode in="righ"/></feMerge><feGaussianBlur in="SourceGraphic" stdDeviation="3.2" result="soft"/><feDisplacementMap in="soft" in2="lens" scale="68" xChannelSelector="R" yChannelSelector="G"/></filter>`;
      bar.style.setProperty('--lens', `url(#lens-${w})`); body.classList.add('liquid');
    });
  }

  const ghost = $('.ghost');
  const arrive = new IntersectionObserver(([e]) => { if (e.isIntersecting) { ghost.classList.add('near'); arrive.disconnect(); } }, { rootMargin: '1200px' });
  arrive.observe(ghost);
  let last = 0;
  onMeasure.push(() => { last = root.scrollHeight - innerHeight; });
  if (!calm) onScroll.push(() => { if (last - y < 900) for (const e of $$('.ghost .digits, .ghost .ember')) e.style.transform = `translate3d(0, ${Math.min(70, (last - y) * 0.13).toFixed(1)}px, 0)`; });

  const LINE = 16, COLUMN = 222, S = 4, GAP = 20, dpr = Math.min(1.5, devicePixelRatio || 1), born = performance.now();
  const sheet = canvas(1, 1), ctx = sheet.getContext('2d'), spare = canvas(1, 1), night = spare.getContext('2d');
  sheet.className = 'codes'; sheet.setAttribute('aria-hidden', 'true'); body.prepend(sheet);
  const gaps = new Image(); gaps.src = '/img/sky-gaps.webp';
  const DUSK = 0.42;
  let tiles = null, masks = null, W = 0, H = 0, V = 0, font = '', glows = [];
  const print = () => {
    const probe = document.createElement('p'); probe.className = 'codes-type'; body.append(probe); font = getComputedStyle(probe).font; probe.remove();
    const tile = (lines, color, strong, soft, blur) => {
      const c = canvas(COLUMN * dpr, lines.length * LINE * dpr), x = c.getContext('2d');
      x.scale(dpr, dpr); x.font = font; x.textBaseline = 'middle'; x.fillStyle = color; if (blur && 'filter' in x) x.filter = `blur(${blur * dpr}px)`;
      lines.forEach((text, i) => { x.globalAlpha = text.startsWith('//') ? soft : strong; x.fillText(text, 0, i * LINE + LINE / 2); });
      return { c, h: lines.length * LINE, lines };
    };
    const dark = token('--indigo'), pale = token('--line'), [a, b] = root.clientWidth <= 700 ? [0.1, 0.07] : [0.13, 0.09];
    tiles = { day: [tile(BUYER, dark, 0.4, 0.26, 0), tile(SELLER, dark, 0.29, 0.19, 0.8)], night: [tile(BUYER, pale, a, b, 0.8), tile(SELLER, pale, a * 0.9, b * 0.9, 1.3)], dark, pale };
  };
  const weave = () => {
    if (!tiles) print();
    W = root.clientWidth; H = Math.ceil(place($('.ghost')).bottom); V = innerHeight + (matchMedia('(hover: none)').matches ? 120 : 0);
    for (const c of [sheet, spare]) { c.width = Math.round(W * dpr); c.height = Math.round(V * dpr); }
    sheet.style.width = `${W}px`; sheet.style.height = `${V}px`;
    const c = canvas(W / S, H / S), x = c.getContext('2d'); x.drawImage(gaps, 0, 0, c.width, c.height);
    const clear = (r, pad, blur, strength) => {
      x.save(); x.globalCompositeOperation = 'destination-out'; x.globalAlpha = strength; x.shadowColor = 'black'; x.shadowBlur = blur / S; x.shadowOffsetX = 9999; x.fillStyle = 'black'; x.beginPath();
      const box = [(r.left - pad) / S - 9999, (r.top - pad) / S, (r.width + 2 * pad) / S, (r.height + 2 * pad) / S];
      if (x.roundRect) x.roundRect(...box, 12 / S); else x.rect(...box);
      x.fill(); x.restore();
    };
    const words = (e) => { const r = document.createRange(); r.selectNodeContents(e); return place(r); };
    const around = (q, find, pad, blur) => $$(q).map(find).filter((r) => r.width).forEach((r) => { clear(r, pad, blur, 1); clear(r, pad, blur, 0.7); });
    around('.hero h1 span, .hero .lede, .close-title', words, 20, 46);
    around('.ask-line, .ask-with, .ck-foot-nav, .ck-foot-bar span', place, 12, 34);
    $$('.ck-bar .ck-brand, .ck-bar .ck-pill, .ck-bar .ck-nav, .ck-bar .ck-btn').forEach((e) => clear(e.getBoundingClientRect(), 12, 26, 1));
    const band = (stops) => {
      const m = canvas(c.width, c.height), z = m.getContext('2d'), g = z.createLinearGradient(0, 0, 0, m.height);
      for (const [at, color] of stops) g.addColorStop(at, color);
      z.fillStyle = g; z.fillRect(0, 0, m.width, m.height); z.globalCompositeOperation = 'source-in'; z.drawImage(c, 0, 0); return m;
    };
    masks = { day: band([[0, 'black'], [DUSK, 'black'], [DUSK + 0.1, 'transparent']]), night: band([[DUSK + 0.08, 'transparent'], [DUSK + 0.18, 'black'], [1, 'black']]) };
    paint(); sheet.classList.add('ready');
  };
  const count = () => Math.max(2, Math.round(W / 292));
  const left = (i) => GAP + (i * (W - 2 * GAP - COLUMN)) / (count() - 1);
  const shift = (i, now) => (calm ? y : (y * 2) / 3 + ((now - born) / 1000) * 5) + i * 185;
  const layer = (x, kind, now) => {
    const set = tiles[kind], h = V * dpr;
    x.globalCompositeOperation = 'source-over'; x.clearRect(0, 0, sheet.width, h);
    for (let i = 0; i < count(); i++) { const t = set[i % 2], at = Math.round(left(i) * dpr); for (let s = -mod(shift(i, now), t.h); s < V; s += t.h) x.drawImage(t.c, at, s * dpr); }
    x.font = font; x.textBaseline = 'middle'; x.fillStyle = tiles[kind === 'day' ? 'dark' : 'pale']; x.save(); x.scale(dpr, dpr);
    for (const g of glows) { const t = (now - g.from) / 3000; x.globalAlpha = Math.min(1, t * 4, (1 - t) * 2) * (kind === 'day' ? 0.55 : 0.2); x.fillText(g.text, left(g.i), g.n * LINE - shift(g.i, now) + LINE / 2); }
    x.restore(); x.globalCompositeOperation = 'destination-in'; x.drawImage(masks[kind], 0, y / S, masks[kind].width, V / S, 0, 0, sheet.width, h); x.globalCompositeOperation = 'source-over';
  };
  const paint = () => {
    if (!masks) return;
    const now = performance.now(), day = y < H * (DUSK + 0.1), dark = y + V > H * (DUSK + 0.08);
    glows = glows.filter((g) => now - g.from < 3000);
    if (!dark) return layer(ctx, 'day', now);
    if (!day) return layer(ctx, 'night', now);
    layer(ctx, 'day', now); layer(night, 'night', now); ctx.drawImage(spare, 0, 0);
  };
  onScroll.push(paint);
  if (!calm) {
    setInterval(() => { if (!document.hidden && !due) paint(); }, 50);
    setInterval(() => {
      if (document.hidden || !tiles) return;
      const i = Math.floor(Math.random() * count()), now = performance.now(), n = Math.floor((shift(i, now) + Math.random() * innerHeight) / LINE), lines = tiles.day[i % 2].lines;
      glows.push({ i, n, text: lines[mod(n, lines.length)], from: now });
    }, 420);
  }

  let first = true;
  onMeasure.push(() => { gaps.decode().then(() => (first ? setTimeout(weave, 30) : idle(weave)), () => {}); first = false; });
  wide = root.clientWidth; tall = body.offsetHeight; measure();
  document.fonts?.ready.then(() => { clearTimeout(late); late = setTimeout(measure, 60); });
})();
