(function () {
  'use strict';
  const byId = (id) => document.getElementById(id);
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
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
    const demo = byId('demo');
    const PAID = `Paid`, GOOD = [PAID, `Stage paid`, `Settled`];
    const usd = (n) => `$${n.toLocaleString('en-US')}`;
    const dot = (x, y, r, c, at = 0) => `<circle cx="${x}" cy="${y}" r="${r}" class="${c}" data-i="${at}"/>`;
    const say = (x, y, t, c = '', anchor = 'middle') => `<text x="${x}" y="${y}" text-anchor="${anchor}" class="${c}">${t}</text>`;

    const auction = () => {
      const best = [46, 72, 96], rest = [[14, 22, 30, 38, 20], [40, 54, 62], [82]], x = (r) => 70 + r * 150;
      return `<path class="fall" pathLength="1" d="M${best.map((y, r) => `${x(r)} ${y}`).join('L')}"/>${rest.map((ys, r) => ys.map((y, k) => dot(x(r) + (k ? (k % 2 ? 14 : -14) : 0), y, 5, `bid r${r}`)).join('')).join('')}${best.map((y, r) => dot(x(r), y, 8, `best r${r}`) + say(x(r), 130, `Round ${r + 1}`, `cap r${r}`)).join('')}${say(390, 101, 'Winning bid', 'won', 'start')}`;
    };
    const LANES = [0, 0, 1, 0, 2, 1, 1, 0];
    const lanes = () => `${LANES.map((c, i) => `<g class="lane${i === 5 ? ' warm' : ''}" data-i="${i}"><rect x="${6 + i * 59}" y="16" width="49" height="78" rx="12" class="c${c}"/><text x="${30.5 + i * 59}" y="60" text-anchor="middle">${i + 1}</text></g>`).join('')}${[['Tern, 4 lanes', 0], ['Plover, 3', 1], ['Dunlin, 1', 2]].map(([t, c], i) => `<circle cx="${[12, 160, 276][i]}" cy="125.500" r="5" class="key c${c}"/>${say([23, 171, 287][i], 130, t, 'cap on', 'start')}`).join('')}`;
    const stages = () => {
      const grid = (n, cols, x, gap, r, c, keep = []) => Array.from({ length: n }, (_, i) => dot(x + (i % cols) * gap, 20 + Math.floor(i / cols) * gap, r, `${c}${keep.includes(i) ? ' keep' : ''}`, i)).join('');
      return `${grid(96, 16, 12, 14, 4.5, 's1', [5, 12, 19, 30, 34, 41, 47, 58, 66, 73, 85, 90])}${grid(12, 4, 286, 24, 7.5, 's2')}${grid(3, 1, 424, 34, 11, 's3')}${say(12, 130, '96 screened', 'cap on', 'start')}${say(279, 130, '12 confirmed', 'cap two', 'start')}${say(413, 130, 'Top 3', 'cap', 'start')}`;
    };
    const spot = () => {
      const P = [[14, 98], [130, 98], [130, 62], [250, 62], [250, 28], [346, 28]];
      return `<path class="path" d="M${P.map((p) => p.join(' ')).join('L')}"/><path class="climb" pathLength="1" d="M${P.map((p) => p.join(' ')).join('L')}"/>${dot(346, 28, 10, 'signed')}${say(364, 33, 'Skua signs', 'won', 'start')}${say(14, 130, '09:00', 'cap on', 'start')}${say(130, 130, '09:10', 'cap on', 'start')}${say(250, 130, '09:20', 'cap on', 'start')}`;
    };

    const MARKETS = [
      { tab: 'Multi-round auction', art: auction, name: '2,000 cast gearbox housings', sub: 'Direct materials, six suppliers invited', open: 210000, path: [210000, 196000, 184000], price: 184000,
        steps: [
          ['Request sent', 'To six suppliers', 'POST /requests', '<p>Drawing, tolerances and volume, sealed to each supplier</p>', 'Received', 'Out to bid'],
          ['Auction closed', 'Three rounds, $184,000', 'POST /commitments', ['<b>Round 1</b>$210,000', '<b>Round 2</b>$196,000', '<b>Round 3</b>$184,000', '<b>Whimbrel</b>signs'], 'Offered', 'Bidding'],
          ['Payment secured', 'Limit $200,000', 'POST /agree', '<p>Both sides have signed. $184,000 held, and neither can take it alone</p>', 'Held', 'Payment secured'],
          ['Records delivered', '2,000 parts', 'POST /deliveries', '<p>Encrypted. The buyer can’t open them yet</p>', 'Delivered', 'Delivered'],
          ['Checks passed', '5 of 5', 'GET /ciphertext', ['Every part measured', 'Within 0.05 mm', 'Signed by the inspector', 'On time', 'AI judges agree'], '', 'Checking'],
          ['Accepted and paid', 'Records ready to open', 'POST /decisions', '<p>Supplier paid and records unlocked, in one step</p>', 'Released', PAID],
        ] },
      { tab: 'Split award', art: lanes, name: 'Cold-chain freight, eight lanes', sub: 'Logistics, 40 loads in one week', open: 82000, path: [82000, 78500, 76000], price: 76000,
        steps: [
          ['Lanes out to bid', 'To nine carriers', 'POST /requests', '<p>Routes, volumes and temperature range, sealed to each carrier</p>', 'Received', 'Out to bid'],
          ['Lanes awarded', 'To three carriers', 'POST /commitments', ['<b>Tern</b>four lanes', '<b>Plover</b>three lanes', '<b>Dunlin</b>one lane', 'One contract for each lane'], 'Offered', 'Awarding'],
          ['Payment secured', 'Limit $80,000', 'POST /agree', '<p>$76,000 held across eight contracts, so each lane settles alone</p>', 'Held', 'Payment secured'],
          ['Trip logs delivered', '40 loads', 'POST /deliveries', '<p>Location, temperature and dock signatures, encrypted</p>', 'Delivered', 'Delivered'],
          ['One lane failed', 'Lane 6 got too warm', 'GET /ciphertext', ['Every stop reached', { no: 'Lane 6 under 8 °C' }, 'No gaps in the log', 'Signed at the dock', 'On time'], '', 'Checking'],
          ['Seven lanes paid', 'Lane 6 out to bid again', 'POST /decisions', '<p>$66,500 paid to the carriers, $9,500 back to the buyer</p>', 'Released', 'Settled', 'Refunded'],
        ] },
      { tab: 'Stage gates', art: stages, name: 'Binding assay, 96 proteins', sub: 'Contract research, three stages', open: 42000, path: [42000, 42000, 42000], price: 42000, held: 14000,
        steps: [
          ['Request sent', 'To four laboratories', 'POST /requests', '<p>Sequences, method and controls, sealed to each laboratory</p>', 'Received', 'Out to bid'],
          ['Stages priced', 'Three stages, $42,000', 'POST /commitments', ['<b>Screen</b>$14,000', '<b>Confirm</b>$18,000', '<b>Repeat</b>$10,000', 'One contract for each stage'], 'Offered', 'Priced'],
          ['First stage secured', 'Limit $15,000', 'POST /agree', '<p>$14,000 held for the screen. The next stage is not signed yet</p>', 'Held', 'Payment secured'],
          ['Results delivered', 'Robot run, 03:12', 'POST /deliveries', '<p>Encrypted. The buyer can’t open them yet</p>', 'Delivered', 'Delivered'],
          ['Checks passed', '5 of 5', 'GET /ciphertext', ['96 of 96 proteins', 'Two repeats each', 'Controls in range', 'Signed by the lab', 'AI judges agree'], '', 'Checking'],
          ['Stage one paid', 'Stage two opens', 'POST /decisions', '<p>Laboratory paid and results unlocked. Twelve proteins go forward</p>', 'Released', 'Stage paid'],
        ] },
      { tab: 'Spot price', art: spot, name: 'Robot inspection, 24 turbines', sub: 'Wind farm, needed before a storm', open: 7600, path: [7600, 8600, 9600], price: 9600,
        steps: [
          ['Call sent', 'To eleven operators', 'POST /requests', '<p>Sites, flight paths and deadline, sealed to each operator</p>', 'Received', 'Open call'],
          ['Price found', 'First to sign, $9,600', 'POST /commitments', ['<b>09:00</b>$7,600', '<b>09:10</b>$8,600', '<b>09:20</b>$9,600', '<b>Skua</b>signs'], 'Offered', 'Price rising'],
          ['Payment secured', 'Limit $10,000', 'POST /agree', '<p>Both sides have signed. $9,600 held, and neither can take it alone</p>', 'Held', 'Payment secured'],
          ['Flight log delivered', '72 blades', 'POST /deliveries', '<p>Encrypted. The buyer can’t open it yet</p>', 'Delivered', 'Delivered'],
          ['Checks passed', '5 of 5', 'GET /ciphertext', ['72 of 72 blades', 'Every waypoint passed', 'No gaps in the log', 'Signed by the robot', 'AI judges agree'], '', 'Checking'],
          ['Accepted and paid', 'Log ready to open', 'POST /decisions', '<p>Operator paid and flight log unlocked, in one step</p>', 'Released', PAID],
        ] },
    ];
    const TIMES = [2200, 4400, 2600, 2400, 3500, 3600], BEAT = 950;
    const listOf = (items, kind) => `<ul class="${kind}">${items.map((t, i) => `<li data-i="${i}"${t.no ? ' class="no"' : ''}>${t.no ?? t}</li>`).join('')}</ul>`;
    const bodyOf = (s, i) => (Array.isArray(s[3]) ? listOf(s[3], i === 4 ? 'ticks' : 'talk') : s[3]);
    const tag = (s) => (s ? `<em${s === 'Released' ? ' class="good"' : s === 'Refunded' ? ' class="bad"' : ''}>${s}</em>` : '');

    demo.innerHTML = `<div class="front"><div class="demo-bar"><strong>Larkspur Procure</strong>
<div class="kinds" role="group" aria-label="Market">${MARKETS.map((m) => `<button type="button" aria-pressed="false">${m.tab}</button>`).join('')}</div>
<button class="ck-icon-btn play" type="button"><svg viewBox="0 0 20 20" aria-hidden="true"><path class="pause" d="M7 5v10M13 5v10"/><path class="resume" d="m7 5 8 5-8 5z"/></svg></button></div>
<div class="deal"><div class="swap"><h3></h3><p></p><div class="sum"><b></b><span></span></div></div><div class="chart swap" aria-hidden="true"></div></div>
<ol class="marks"></ol></div>
<div class="back"><div class="calls-head">${NAME}</div><div class="calls"></div></div>`;
    const find = (s) => demo.querySelector(s), kinds = [...demo.querySelectorAll('.kinds button')], button = find('.play'), chart = find('.chart'), marks = find('.marks'), calls = find('.calls'), deal = find('.deal');
    let market = 0, step = calm ? 5 : 0, playing = !calm, seen = false, timer, beats = [];
    const amount = (n) => { find('.sum b').textContent = usd(n); };
    const write = () => {
      const m = MARKETS[market], row = find('.kinds');
      find('h3').textContent = m.name; find('.deal p').textContent = m.sub;
      chart.innerHTML = `<svg viewBox="0 0 476 140">${m.art()}</svg>`; deal.dataset.kind = market;
      marks.innerHTML = m.steps.map(([title, detail], i) => `<li><button type="button" aria-label="Show step ${i + 1}: ${title}"><span class="rail"><i></i></span><b class="swap">${title}</b><span class="swap">${detail}</span></button></li>`).join('');
      calls.innerHTML = m.steps.map((s, i) => `<div class="call"><div class="swap"><code>${s[2]}</code>${bodyOf(s, i)}${tag(s[4])}${tag(s[6])}</div></div>`).join('');
      demo.querySelectorAll('[data-i]').forEach((el) => el.style.setProperty('--i', el.dataset.i));
      marks.querySelectorAll('button').forEach((b, i) => b.addEventListener('click', () => { step = i; play(false); show(); }));
      kinds.forEach((b, i) => b.setAttribute('aria-pressed', i === market));
      row.scrollTo({ left: kinds[market].offsetLeft - row.offsetLeft - 24, behavior: calm ? 'auto' : 'smooth' });
    };
    const show = () => {
      const m = MARKETS[market], said = m.steps[step][5];
      beats.forEach(clearTimeout); beats = [];
      for (const set of [marks, calls]) [...set.children].forEach((el, i) => { el.classList.toggle('on', i <= step); el.classList.toggle('now', i === step); });
      demo.style.setProperty('--t', `${TIMES[step]}ms`);
      deal.dataset.step = step; deal.dataset.beat = step > 1 || (step && !playing) ? 3 : 0;
      find('.sum span').className = `ck-pill${GOOD.includes(said) ? ' ck-pill-paid' : ''}`; find('.sum span').textContent = said;
      amount(step > 1 ? m.held ?? m.price : step ? m.price : m.open);
      if (step === 1 && playing) { amount(m.path[0]); beats = m.path.map((n, k) => setTimeout(() => { amount(n); deal.dataset.beat = k + 1; }, k * BEAT + 100)); }
    };
    const turn = (to) => {
      clearTimeout(timer); demo.classList.add('turning');
      timer = setTimeout(() => { market = to; step = calm ? 5 : 0; write(); show(); requestAnimationFrame(() => requestAnimationFrame(() => demo.classList.remove('turning'))); wait(); }, 260);
    };
    const next = () => { if (step < 5) { step++; show(); wait(); } else turn((market + 1) % MARKETS.length); };
    const wait = () => { clearTimeout(timer); if (playing && seen) timer = setTimeout(next, TIMES[step]); };
    const play = (on) => { playing = on; demo.toggleAttribute('data-playing', on); button.setAttribute('aria-label', on ? 'Pause the demo' : 'Play the demo'); wait(); };
    button.addEventListener('click', () => { play(!playing); if (playing) show(); });
    kinds.forEach((b, i) => b.addEventListener('click', () => { if (!calm) play(true); turn(i); }));
    new IntersectionObserver(([e]) => { const was = seen; seen = e.isIntersecting; if (seen && !was) show(); wait(); }).observe(demo);
    write(); show(); play(playing);
    if (!calm) {
      let at = null, moving = false;
      const drift = () => {
        const box = demo.getBoundingClientRect(), goal = Math.max(-1, Math.min(1, (innerHeight / 2 - box.top - box.height / 2) / innerHeight));
        at = at === null ? goal : at + (goal - at) * 0.14;
        moving = Math.abs(goal - at) > 0.0005;
        demo.style.setProperty('--drift', at.toFixed(4));
        if (moving) requestAnimationFrame(drift);
      };
      const start = () => { if (!moving) { moving = true; requestAnimationFrame(drift); } };
      addEventListener('scroll', start, { passive: true }); addEventListener('resize', start); start();
    }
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
    mark(0);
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
