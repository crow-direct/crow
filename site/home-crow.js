(() => {
  const ghost = document.querySelector('.home .ghost');
  const calm = matchMedia('(prefers-reduced-motion: reduce)');
  if (!ghost || calm.matches) return;
  const rest = () => new Promise((done) => (window.requestIdleCallback ? requestIdleCallback(done, { timeout: 1200 }) : setTimeout(done, 120)));
  const still = ghost.querySelector('.digits'), FRAME = 1000 / 32, SIGNS = '0123456789abcdef', LETTERS = 8200;
  const SWAY = `uniform float time, aspect;
vec2 sway(vec2 p) { return vec2(.0042 * sin(p.y * 9. + time * .34) + .0022 * sin(p.y * 21. - time * .5), .0062 * sin(p.x * 5. - time * .46) + .0026 * cos(p.x * 16. + time * .38)); }
vec4 stage(vec2 p) { return vec4(p.x / aspect * 2. - 1., 1. - p.y * 2., 0., 1.); }
float ember(vec2 uv) { float far = length((uv - vec2(.535, .458)) * vec2(1., 1. / aspect)) / .165; return (far < .48 ? mix(1., .62, far / .48) : mix(.62, 0., min(1., (far - .48) / .52))) * (.86 + .14 * sin(time * .449)); }`;
  const THREADS = [`#version 300 es
precision highp float;
${SWAY}
uniform vec2 grid;
out vec2 uv;
void main() {
  uv = vec2(float(gl_VertexID >> 1), float(gl_InstanceID + (gl_VertexID & 1))) / grid;
  vec2 p = uv * vec2(aspect, 1.);
  gl_Position = stage(p + sway(p));
}`, `#version 300 es
precision highp float;
${SWAY}
uniform sampler2D crow;
uniform vec3 warm;
in vec2 uv;
out vec4 ink;
float soft(float lod, float reach) {
  float a = textureLod(crow, uv, lod).a * 2.;
  for (int i = 0; i < 6; i++) { float t = float(i) * 1.0472; a += textureLod(crow, uv + reach * vec2(cos(t) / aspect, sin(t)), lod).a; }
  return a / 8.;
}
void main() {
  vec4 c = texture(crow, uv) * (1. - smoothstep(.12, .26, textureLod(crow, uv, 2.).a));
  float lit = c.a * ember(uv);
  c = vec4(warm * lit + c.rgb * (1. - lit), lit + c.a * (1. - lit));
  float halo = 1. - (1. - .2 * soft(4., .012)) * (1. - .16 * soft(6., .034));
  ink = c + vec4(halo) * (1. - c.a);
}`];
  const LETTER = [`#version 300 es
precision highp float;
${SWAY}
layout(location = 0) in vec4 spot;
layout(location = 1) in vec4 luck;
layout(location = 2) in vec4 tint;
uniform vec3 warm;
out vec2 at;
out vec4 hue;
void main() {
  vec2 corner = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1)) - .5;
  float pace = .3 + luck.x * .45, swing = luck.y * 6.283;
  float turn = luck.z < .14 ? time * (luck.w - .5) * .7 + swing : (luck.w - .5) * .9 + .42 * sin(time * pace + swing);
  float lean = luck.z > .6 ? cos(1.15 * sin(time * pace * .8 + swing * 1.7)) : 1.;
  vec2 d = corner * spot.z * vec2(lean, 1.);
  d = mat2(cos(turn), sin(turn), -sin(turn), cos(turn)) * d;
  vec2 p = spot.xy + sway(spot.xy) + spot.z * mix(.95, .34, smoothstep(.22, .6, tint.a)) * vec2(sin(time * (.25 + luck.w * .35) + swing), cos(time * (.22 + luck.x * .35) + luck.z * 6.283));
  gl_Position = stage(p + d);
  at = vec2((spot.w + corner.x + .5) / ${SIGNS.length}., corner.y + .5);
  float loose = 1. - smoothstep(.3, .62, tint.a);
  hue = vec4(mix(tint.rgb, warm, .86 * ember(spot.xy / vec2(aspect, 1.))), tint.a * mix(1., .55 + .45 * sin(time * pace * 1.3 + swing * 2.), loose));
}`, `#version 300 es
precision highp float;
uniform sampler2D signs;
in vec2 at;
in vec4 hue;
out vec4 ink;
void main() { float a = texture(signs, at).a * hue.a; ink = vec4(hue.rgb * a, a); }`];

  const scatter = (aspect) => {
    const w = 500, h = Math.round(w / aspect), c = document.createElement('canvas'), x = c.getContext('2d', { willReadFrequently: true });
    c.width = w; c.height = h; x.drawImage(still, 0, 0, w, h);
    const { data } = x.getImageData(0, 0, w, h), seen = new Float32Array(w * h), sums = new Float32Array(w * h), fine = new Float32Array(w * h);
    const spread = (from, reach) => {
      const pass = (a, step, run, lines, jump) => { const b = new Float32Array(w * h); for (let l = 0; l < lines; l++) { let n = 0; for (let k = -reach; k < run; k++) { if (k + reach < run) n += a[l * jump + (k + reach) * step]; if (k - reach > 0) n -= a[l * jump + (k - reach - 1) * step]; if (k >= 0) b[l * jump + k * step] = n / (2 * reach + 1); } } return b; };
      return pass(pass(from, 1, w, h, w), w, h, w, 1);
    };
    for (let i = 0; i < seen.length; i++) seen[i] = data[i * 4 + 3] > 42 ? 1 : 0;
    const body = spread(spread(seen, 3), 2), wide = spread(body, 13);
    for (let i = 0; i < body.length; i++) {
      const u = (i % w) / w, v = i / w / h, t = (u - 0.672) / 0.112;
      body[i] = Math.min(1, Math.max(0, (body[i] - 0.17) / 0.17));
      if (u < 0.6 || v < 0.3 || v > 0.465) continue;
      const head = Math.hypot((u - 0.658) * aspect, (v - 0.398) * 1.06) < 0.053, beak = t >= 0 && t <= 1 && v > 0.37 + 0.04 * t ** 1.7 && v < 0.428 - 0.016 * t ** 0.8;
      const throat = v > 0.4 && u < 0.69 - 0.3 * (v - 0.4) + 1.6 * Math.max(0, v - 0.44) ** 1.2 && u > 0.63;
      if (head || beak || throat) body[i] = 1; else if (u > 0.676) body[i] = 0;
    }
    const soft = spread(spread(body, 5), 4);
    for (let i = 0; i < soft.length; i++) { const u = (i % w) / w; if (u > 0.685 && i / w / h < 0.465) { const k = Math.min(1, (u - 0.685) * 40) * 0.72; soft[i] = soft[i] * (1 - k) + body[i] * k; } }
    let total = 0, seed = 7;
    const roll = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    for (let i = 0; i < sums.length; i++) {
      const beak = Math.hypot(((i % w) / w - 0.728) * aspect, i / w / h - 0.4) < 0.075 ? 1 : 0, fill = Math.max(0, soft[i] - 0.07) ** 0.8;
      fine[i] = Math.min(1, Math.max(beak * 0.8, 1.25 - wide[i] * 1.5, 0.75 - soft[i], 0));
      total += fill * (1 + 1.7 * fine[i]); sums[i] = total;
    }
    const rows = [], taken = new Set();
    for (let tries = 0; rows.length < LETTERS * 12 && tries < LETTERS * 9; tries++) {
      const goal = roll() * total;
      let low = 0, high = sums.length - 1;
      while (low < high) { const m = (low + high) >> 1; if (sums[m] < goal) low = m + 1; else high = m; }
      const thin = fine[low], px = (low % w) + roll(), py = Math.floor(low / w) + roll(), gap = 1.75 - 0.55 * thin, key = `${gap > 1.5 ? 0 : 1},${Math.floor(px / gap)},${Math.floor(py / gap)}`;
      if (taken.has(key)) continue;
      taken.add(key);
      const bright = 0.82 + roll() * 0.18, rare = roll() < 0.012, depth = Math.min(1, Math.max(0, (soft[low] - 0.1) / 0.72)), point = Math.hypot(((low % w) / w - 0.742) * aspect, low / w / h - 0.4) < 0.07 ? 0.24 : 0;
      const veil = Math.min(0.78, 0.1 + point * 0.5 + 0.66 * depth ** 1.5) * (0.6 + 0.4 * roll());
      rows.push((px / w) * aspect, py / h, (0.0082 + roll() ** 2 * 0.0058) * (1 - 0.34 * thin), Math.floor(roll() * SIGNS.length), roll(), roll(), roll(), roll(), ...(rare ? [1, 0.71, 0.51] : [0.72 * bright, 0.8 * bright, 0.92 * bright]), veil);
    }
    return new Float32Array(rows);
  };
  const wake = async () => {
    if (document.readyState !== 'complete') await new Promise((done) => addEventListener('load', done, { once: true }));
    await rest(); await still.decode(); await rest();
    if (calm.matches) return;
    const sheet = document.createElement('canvas'), gl = sheet.getContext('webgl2', { alpha: true, antialias: false, powerPreference: 'low-power' });
    if (!gl) return;
    const aspect = still.naturalWidth / still.naturalHeight, rows = 110, columns = Math.round(rows * aspect);
    const hex = getComputedStyle(document.documentElement).getPropertyValue('--first-light').trim(), warm = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
    const build = (codes, unit) => {
      const program = gl.createProgram();
      codes.forEach((code, i) => { const s = gl.createShader(i ? gl.FRAGMENT_SHADER : gl.VERTEX_SHADER); gl.shaderSource(s, code); gl.compileShader(s); gl.attachShader(program, s); });
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('shader');
      gl.useProgram(program);
      const name = (n) => gl.getUniformLocation(program, n);
      gl.uniform1f(name('aspect'), aspect); gl.uniform3fv(name('warm'), warm); gl.uniform2f(name('grid'), columns, rows); gl.uniform1i(name(unit ? 'signs' : 'crow'), unit);
      return { program, clock: name('time') };
    };
    const picture = (unit, source) => {
      gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source); gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      for (const side of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, side, gl.CLAMP_TO_EDGE);
    };
    const threads = build(THREADS, 0);
    await rest();
    const letters = build(LETTER, 1);
    const face = document.createElement('canvas'), pen = face.getContext('2d');
    face.width = 64 * SIGNS.length; face.height = 64;
    pen.font = `600 58px ${getComputedStyle(document.documentElement).getPropertyValue('--mono')}`; pen.textAlign = 'center'; pen.textBaseline = 'middle'; pen.fillStyle = 'white';
    [...SIGNS].forEach((s, i) => pen.fillText(s, i * 64 + 32, 34));
    await rest();
    const cast = scatter(aspect);
    await rest();
    picture(0, still); picture(1, face);
    const count = cast.length / 12;
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, cast, gl.STATIC_DRAW);
    const full = gl.createVertexArray(), bare = gl.createVertexArray();
    gl.bindVertexArray(full);
    [[0, 4, 0], [1, 4, 16], [2, 4, 32]].forEach(([i, n, from]) => { gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, n, gl.FLOAT, false, 48, from); gl.vertexAttribDivisor(i, 1); });
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    let time = 40, last = 0, seen = false, next = 0;
    const size = () => {
      const w = Math.round(Math.min(still.clientWidth * Math.min(devicePixelRatio, 2), innerWidth <= 700 ? 1500 : 2600));
      if (w !== sheet.width) { sheet.width = w; sheet.height = Math.round(w / aspect); gl.viewport(0, 0, w, sheet.height); }
    };
    const draw = () => {
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.bindVertexArray(bare); gl.useProgram(threads.program); gl.uniform1f(threads.clock, time); gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 2 * (columns + 1), rows);
      gl.bindVertexArray(full); gl.useProgram(letters.program); gl.uniform1f(letters.clock, time); gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
    };
    const step = (now) => {
      next = 0;
      if (!seen || document.hidden) return;
      next = requestAnimationFrame(step);
      if (now - last < FRAME - 2) return;
      time += Math.min(now - last, 60) / 1000; last = now;
      draw();
    };
    const go = () => { if (!next && seen && !document.hidden) { last = performance.now(); next = requestAnimationFrame(step); } };
    sheet.className = 'digits flying'; sheet.setAttribute('aria-hidden', 'true');
    size(); draw(); sheet.style.transform = still.style.transform; still.after(sheet); ghost.classList.add('alive');
    const grown = new ResizeObserver(() => { size(); draw(); }), shown = new IntersectionObserver(([e]) => { seen = e.isIntersecting; go(); });
    const end = () => { seen = false; grown.disconnect(); shown.disconnect(); ghost.classList.remove('alive'); sheet.remove(); };
    sheet.addEventListener('webglcontextlost', end); calm.addEventListener('change', () => { if (calm.matches) end(); });
    grown.observe(still); shown.observe(ghost);
    document.addEventListener('visibilitychange', go);
  };
  const near = new IntersectionObserver(([e]) => { if (e.isIntersecting) { near.disconnect(); wake().catch(() => {}); } }, { rootMargin: '900px' });
  near.observe(ghost);
})();
