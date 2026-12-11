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
    const PAID = `Paid`;
    const STEPS = [
      ['Request sent', '$400 proposed', 'POST /requests', '<p>Scope, deadline and price, sealed to the seller</p>', 'Received', 'Requested'],
      ['Terms negotiated', 'Agreed at $450', 'POST /commitments', '<ul class="talk"><li><b>Buyer</b> offers $400</li><li><b>Seller</b> needs $450</li><li><b>Buyer</b> offers $450</li><li><b>Seller</b> signs</li></ul>', 'Offered', 'Negotiated'],
      ['Payment secured', 'Approved within policy', 'POST /agree', '<p>Both sides have signed. $450 held, and neither can take it alone</p>', 'Held', 'Payment secured'],
      ['Report delivered', 'Thursday 14:20', 'POST /deliveries', '<p>Encrypted. The buyer can’t open it yet</p>', 'Delivered', 'Delivered'],
      ['Checks passed', '5 of 5', 'GET /ciphertext', '<ul class="ticks"><li>Right version</li><li>Required sections</li><li>Evidence</li><li>On time</li><li>Two AI judges agree</li></ul>', '', 'Checking'],
      ['Accepted and paid', 'Report ready to open', 'POST /decisions', '<p>Seller paid and report unlocked, in one step</p>', 'Released', PAID],
    ];
    const ORDERS = [
      ['Security test, payments-api', 'Halden Security', 450, ['Released']],
      ['2,000 support tickets labelled', 'Sable Data', 300, ['Delivered', 'Released']],
      ['Technical manual into German', 'Tern Translation', 120, ['Held', 'Delivered', 'Released']],
      ['Invoice data from 5,000 pages', 'Plover Docs', 210, ['Delivered', 'Refunded']],
      ['Price survey, 40 products', 'Dunlin Research', 90, ['Held', 'Delivered', 'Released']],
      ['Accessibility test, checkout', 'Fieldmark', 380, ['Offered', 'Held', 'Delivered']],
    ];
    const SHOWN = { Offered: 'Negotiating', Held: 'Payment secured', Delivered: 'Checking', Released: PAID, Refunded: 'Refunded' };
    const SAID = {
      Offered: (o) => `terms signed by ${o[1]}`,
      Held: (o) => `$${o[2]} held`,
      Delivered: (o) => `${o[1]} delivered, checks running`,
      Released: (o) => `$${o[2]} to ${o[1]}, work unlocked`,
      Refunded: (o) => `4,812 of 5,000 pages, $${o[2]} back to the buyer`,
    };
    const TURNS = [1, 4, 3, 2, 5, 4, 2, 5], demo = byId('demo'), wide = matchMedia('(min-width: 1101px)');
    const pill = (s) => `<span class="ck-pill${s === PAID ? ' ck-pill-paid' : s === 'Refunded' ? ' ck-pill-warn' : ''}">${s}</span>`;
    demo.innerHTML = `<div class="demo-bar"><strong>Larkspur Procure</strong>
<div class="switch" role="group" aria-label="View"><button type="button" aria-pressed="true">One order</button><button type="button" aria-pressed="false">Many orders</button></div>
<button class="ck-icon-btn play" type="button"><svg viewBox="0 0 20 20" aria-hidden="true"><path class="pause" d="M7 5v10M13 5v10"/><path class="resume" d="m7 5 8 5-8 5z"/></svg></button></div>
<div class="views"><div class="view one"><div class="order"><div><h3>Security test, payments-api v0.4.2</h3><p>From Halden Security, due Friday 17:00</p></div><div class="amount"><b></b><span></span></div></div>
<ol class="steps">${STEPS.map(([title, detail, call, body, state], i) => `<li><div class="top"><button class="dot" type="button" aria-label="Show step ${i + 1}: ${title}"></button><b>${title}</b><span>${detail}</span></div><div class="under"><code>${call}</code>${body}${state ? `<em${state === 'Released' ? ' class="paid"' : ''}>${state}</em>` : ''}</div></li>`).join('')}<li class="calls-head" aria-hidden="true">${NAME}</li></ol></div>
<div class="view many"><table><thead><tr><th scope="col">Order</th><th scope="col">Supplier</th><th scope="col" class="n">Amount</th><th scope="col" class="s">Status</th></tr></thead><tbody></tbody></table><div class="feed"><p class="calls-head">${NAME}</p><ol></ol></div></div></div>`;
    const find = (s) => demo.querySelector(s), [oneButton, manyButton] = demo.querySelectorAll('.switch button'), playButton = find('.play'), steps = [...demo.querySelectorAll('.steps > li:not(.calls-head)')];
    let timer, playing = !calm, step = 0, turn = 0, at = [], feed = [];
    const show = (n) => {
      step = n;
      steps.forEach((li, i) => { li.classList.toggle('on', i <= n); li.classList.toggle('now', i === n); });
      find('.amount b').textContent = n ? '$450' : '$400';
      find('.amount span').outerHTML = pill(STEPS[n][5]);
    };
    const draw = () => {
      find('tbody').innerHTML = ORDERS.map((o, i) => `<tr><td>${o[0]}</td><td>${o[1]}</td><td class="n">$${o[2]}</td><td class="s">${pill(SHOWN[o[3][at[i]]])}</td></tr>`).join('');
      find('.feed ol').innerHTML = feed.slice(-4).map(([state, o]) => `<li><em${state === 'Released' ? ' class="paid"' : state === 'Refunded' ? ' class="back"' : ''}>${state}</em><span>${SAID[state](o)}</span></li>`).join('');
    };
    const move = (i) => { at[i]++; feed.push([ORDERS[i][3][at[i]], ORDERS[i]]); };
    const start = (done) => {
      turn = 0; at = ORDERS.map(() => 0);
      feed = [['Held', ORDERS[2]], ['Delivered', ORDERS[1]], ['Delivered', ORDERS[3]], ['Released', ORDERS[0]]];
      if (done) TURNS.forEach(move);
      draw();
    };
    const view = (name) => { demo.dataset.view = name; oneButton.setAttribute('aria-pressed', name === 'one'); manyButton.setAttribute('aria-pressed', name === 'many'); };
    const next = () => {
      clearTimeout(timer);
      if (!playing) return;
      let pause = 1900;
      if (demo.dataset.view === 'one') {
        if (step < 5) { show(step + 1); pause = step === 2 ? 3400 : step === 5 ? 3000 : 1900; }
        else if (wide.matches) { view('many'); start(); pause = 1500; }
        else show(0);
      } else if (turn < TURNS.length) { move(TURNS[turn++]); draw(); pause = turn === TURNS.length ? 4200 : 1150; }
      else { view('one'); show(0); }
      timer = setTimeout(next, pause);
    };
    const play = (on) => { playing = on; demo.toggleAttribute('data-playing', on); playButton.setAttribute('aria-label', on ? 'Pause the demo' : 'Play the demo'); clearTimeout(timer); if (on) timer = setTimeout(next, 700); };
    demo.querySelectorAll('.dot').forEach((b, i) => b.addEventListener('click', () => { show(i); play(false); }));
    playButton.addEventListener('click', () => play(!playing));
    oneButton.addEventListener('click', () => { view('one'); show(5); play(false); });
    manyButton.addEventListener('click', () => { view('many'); start(true); play(false); });
    start(calm); view('one'); show(calm ? 5 : 0); play(playing);
    if (!calm) {
      let held = false;
      new IntersectionObserver(([e]) => { if (!e.isIntersecting && playing) { held = true; clearTimeout(timer); } else if (e.isIntersecting && held) { held = false; if (playing) timer = setTimeout(next, 700); } }).observe(demo);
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
