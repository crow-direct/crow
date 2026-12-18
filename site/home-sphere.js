(() => {
  const core = document.querySelector('.core');
  const sphere = async () => {
  const cv = document.createElement('canvas'), gl = cv.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, powerPreference: 'low-power' }); if (!gl) return false;
  const load = (src) => new Promise((r, j) => { const i = new Image(); i.onload = () => r(i); i.onerror = j; i.src = src; });
  let sky, mark; try { [sky, mark] = await Promise.all([load('/img/sphere-sky.webp'), load('/crow-mark.svg')]); } catch { return false; }
  const W = 1120, H = 700, PAD = 70, c = document.createElement('canvas'), x = c.getContext('2d', { willReadFrequently: true }); c.width = W; c.height = H;
  const k = Math.min((W - 2 * PAD) / mark.width, (H - 2 * PAD) / mark.height), mw = mark.width * k, mh = mark.height * k; x.drawImage(mark, (W - mw) / 2, (H - mh) / 2, mw, mh);
  const px = x.getImageData(0, 0, W, H).data, up = await new Promise((r) => { const w = new Worker('/home-field.js'); w.onmessage = (e) => { w.terminate(); r(e.data); }; w.onerror = () => { w.terminate(); r(null); }; w.postMessage({ px, W, H, U: 1 / (W - 2 * PAD) }, [px.buffer]); }); if (!up) return false;
  const tex = (unit) => { const t = gl.createTexture(); gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, t); for (const [p, v] of [[gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE], [gl.TEXTURE_MAG_FILTER, gl.LINEAR]]) gl.texParameteri(gl.TEXTURE_2D, p, v); };
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true); tex(0); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sky); gl.generateMipmap(gl.TEXTURE_2D); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); tex(1); gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16F, W, H, 0, gl.RED, gl.FLOAT, up); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  const FS = `#version 300 es
precision highp float; in vec2 q; out vec4 o; uniform sampler2D sky, crow; uniform vec2 turn, tilt; uniform float px, ring, bolt;
const float IOR = 1.46, WIDE = 1.0, GLASS = 82.;
vec3 lin(vec3 c) { return c * c; }
vec3 env(vec2 d, float b) { return lin(texture(sky, clamp(d * .5 + .5, .004, .996), b).rgb); }
float flat2(vec2 p) { vec2 u = p / WIDE; return texture(crow, vec2(u.x * ${((W - 2 * PAD) / W).toFixed(5)} + .5, u.y * ${((W - 2 * PAD) / H).toFixed(5)} + .5)).r * WIDE; }
float solid(vec3 p) { float d = flat2(p.xy), t = .030 + .72 * min(max(-d, 0.), .080); vec2 w = vec2(d + .007, abs(p.z) - t + .007); return min(max(w.x, w.y), 0.) + length(max(w, 0.)) - .007; }
vec3 face(vec3 p) { vec2 e = vec2(.0035, 0.); return normalize(vec3(solid(p + e.xyy) - solid(p - e.xyy), solid(p + e.yxy) - solid(p - e.yxy), solid(p + e.yyx) - solid(p - e.yyx))); }
mat3 pose() { float a = turn.x, b = turn.y; return mat3(cos(a), 0., -sin(a), 0., 1., 0., sin(a), 0., cos(a)) * mat3(1., 0., 0., 0., cos(b), sin(b), 0., -sin(b), cos(b)); }
float window_(vec3 r, vec2 at, vec2 s, float f) { vec2 d = abs((r.xy / (1.25 + r.z)) - at) - s; return (1. - smoothstep(-f, f, d.x)) * (1. - smoothstep(-f, f, d.y)); }
float hash(float n) { return fract(sin(n * 91.345) * 47453.5453); }
float hum(float x) { float i = floor(x), f = fract(x); f = f * f * (3. - 2. * f); return mix(hash(i), hash(i + 1.), f); }
float turned(vec2 p) { return mod(degrees(atan(-p.y, p.x)) - ring + 180., 360.) - 180.; }
float slab(vec2 p, vec2 c, vec2 h) { vec2 w = abs(p - c) - h; return length(max(w, 0.)) + min(max(w.x, w.y), 0.); }
float smax(float a, float b, float k) { float h = max(k - abs(a - b), 0.) / k; return max(a, b) + h * h * k * .25; }
float steelAt(vec2 p) { float r = length(p), s = radians(turned(p)) * 104.6, b = r - 104.6, gap = min(slab(vec2(s, b), vec2(-5.48, 20.), vec2(16.43, 20.)), slab(vec2(s, b), vec2(5.48, -20.), vec2(16.43, 20.))); gap = min(gap, slab(vec2(s, b), vec2(0.), vec2(10.95, 8.))); return smax(abs(r - 104.5) - 13.5, -gap, 1.8); }
float boltAt(vec2 p) { float r = length(p), s = radians(mod(turned(p) - 31. * bolt + 180., 360.) - 180.) * 104.6; return smax(abs(r - 104.3) - 12.6, abs(s) - 28.3, 1.6); }
float dot_(vec2 p, out float red) { float a = turned(p), n = floor(a / 30. + .5); red = step(5.5, abs(n)); if (abs(n) < .5) return 9.; float t = radians(a - n * 30.); return length(vec2(length(p) - 104.6, t * 104.6)); }
float rise(vec2 p) { float d = steelAt(p), r = length(p), t = clamp(-d / 2.5, 0., 1.), red, k = dot_(p, red); float h = 1.75 * (1. - (1. - t) * (1. - t)) - .0016 * (r - 104.5) * (r - 104.5); h -= .55 * exp(-pow((r - 97.1) / .42, 2.)); return h - .62 * (1. - smoothstep(.9, 1.75, k)); }
float lug(vec2 p) { float d = boltAt(p); float t = clamp(-d / 1.4, 0., 1.); return .9 * (1. - (1. - t) * (1. - t)); }
float fan(vec3 N, vec3 T, vec3 L, float along, float across) { vec3 H = normalize(L + vec3(0., 0., 1.)), B = cross(N, T); float a = dot(H, T) / along, b = dot(H, B) / across, n = max(.001, dot(H, N)); return exp(-(a * a + b * b) / (n * n)); }
vec4 mount(vec2 p) {
  float r = length(p), u = px * 132.; vec2 R = p / r; vec3 key = normalize(vec3(-.52 + tilt.x * .3, .70 - tilt.y * .3, .58)), warm = normalize(vec3(.88 + tilt.x * .2, -.30, .44)), low = normalize(vec3(.30, -.86, .50));
  float d = steelAt(p), cover = 1. - smoothstep(-u * .6, u * .6, d), e = .32; vec4 sum = vec4(0.);
  float drop = steelAt(p + key.xy * vec2(4.2)); float sh = .46 * (1. - smoothstep(-5., 4.5, drop)) * smoothstep(127., 116., r); sum = vec4(vec3(.012, .02, .035) * sh, sh);
  float seat = (1. - smoothstep(91.4 - u, 91.4 + u, r)) * smoothstep(GLASS - 3., GLASS - 2., r);
  if (seat > 0.) { float v = (r - 86.6) / 4.9; vec3 N = normalize(vec3(R * -v * 1.05, 1.)), T = vec3(-R.y, R.x, 0.); float occ = mix(.30, 1., smoothstep(0., .9, 1. - abs(v))) * mix(.55, 1., smoothstep(91.4, 88.6, r)); vec3 c = vec3(.008, .011, .016) + vec3(.30, .34, .40) * .62 * fan(N, T, key, .26, .20) + vec3(.030, .034, .041) * fan(N, T, key, .6, .7) + vec3(.22, .13, .09) * .20 * fan(N, T, warm, .22, .2); c += lin(texture(sky, vec2(.5) + N.xy * .3, 5.).rgb) * .035; c *= occ; sum = mix(sum, vec4(c, 1.), seat); }
  float bd = boltAt(p), bc = (1. - smoothstep(-u * .6, u * .6, bd));
  if (bc > 0. && cover < 1.) { float h = lug(p); vec3 N = normalize(vec3(h - lug(p + vec2(e, 0.)), h - lug(p + vec2(0., e)), e)), T = vec3(-R.y, R.x, 0.); float g = hum(r * 3.1) * .5 + hum(r * 7.3 + 9.) * .5; vec3 c = vec3(.030, .035, .043) * (.85 + .3 * g) + vec3(.34, .37, .41) * .42 * fan(N, T, key, .26, .62) * (.7 + .6 * g) + vec3(.40, .24, .16) * .16 * fan(N, T, warm, .24, .6); c += lin(texture(sky, vec2(.5) + N.xy * .42, 4.).rgb) * .075; float under = smoothstep(-.5, 4.2, steelAt(p + key.xy * 2.6)) * .78 + .22; under *= smoothstep(0., 1.6, d) * .5 + .5; sum = mix(sum, vec4(c * under, 1.), bc); }
  if (cover > 0.) {
    float h = rise(p); vec3 N = normalize(vec3(h - rise(p + vec2(e, 0.)), h - rise(p + vec2(0., e)), e)), T = vec3(-R.y, R.x, 0.); float a = radians(turned(p)), polish = smoothstep(.10, .42, length(N.xy));
    float g = hum(r * 2.7) * .45 + hum(r * 6.1 + 3.) * .35 + hum(r * 1.1 + 17. + sin(a * 2.) * .35) * .2, fine = g - .5; vec3 Nb = normalize(N + vec3(R * fine * .10, 0.));
    vec3 tint = vec3(.640, .668, .705), c = tint * .125; c += tint * lin(texture(sky, vec2(.5) + N.xy * .46 + R * .05, 4.5).rgb) * .34;
    c += tint * vec3(1., 1.01, 1.03) * 1.22 * fan(Nb, T, key, .25, .85) * (1. + fine * .8); c += tint * vec3(1., .80, .66) * .42 * fan(Nb, T, warm, .22, .85) * (1. + fine * .75); c += tint * .20 * fan(Nb, T, low, .20, .8) * (1. + fine * .6);
    vec3 mir = reflect(vec3(0., 0., -1.), N); vec3 p1 = tint * (lin(texture(sky, vec2(.5) + mir.xy * .48, 2.).rgb) * 1.05 + 3.0 * pow(max(0., dot(mir, key)), 24.) + vec3(1., .62, .42) * .55 * pow(max(0., dot(mir, warm)), 12.)); c = mix(c, p1, polish * .88);
    c *= 1. - .55 * exp(-pow((r - 97.1) / .5, 2.)); c *= mix(.72, 1., smoothstep(0., 1.1, -d));
    float red, k = dot_(p, red), well = 1. - smoothstep(1.15 - u, 1.15 + u, k); c *= 1. - .45 * (1. - smoothstep(1.1, 2.2, k)) * (1. - well); c = mix(c, mix(vec3(.018, .021, .027), vec3(.46, .115, .038), red) * (.8 + .6 * smoothstep(1.2, -1.2, dot(p - normalize(p) * 104.6, key.xy))), well);
    sum = mix(sum, vec4(c, 1.), cover);
  }
  return sum;
}
vec4 glass(vec2 q, float px);
void main() {
  vec2 p = q * 132.; float r = length(p); vec4 m = r > GLASS - 3. && r < 130. ? mount(p) : vec4(0.); m.rgb = sqrt(m.rgb / (1. + .12 * m.rgb)); m.rgb = m.a < 1. ? mix(m.rgb * m.a, m.rgb, step(1., m.a)) : m.rgb;
  if (r < GLASS + 1.) { vec4 g = glass(p / GLASS, px * 132. / GLASS); m = g + m * (1. - g.a); } o = m;
}
vec4 glass(vec2 q, float px) {
  vec4 o; float r = length(q), edge = 1. - smoothstep(1. - 1.6 * px, 1., r); if (edge <= 0.) return vec4(0.);
  vec2 u = q * min(1., .9985 / max(r, 1e-4)); vec3 n = vec3(u, sqrt(max(0., 1. - dot(u, u)))), v = vec3(0., 0., -1.), a = refract(v, n, 1. / IOR), p = n;
  float through = -2. * dot(p, a); vec3 e = p + a * through, c = vec3(0.); mat3 m = pose(); vec3 lo = p * m, ld = a * m; float hit = 0., s = 0.;
  vec3 inv = 1. / ld, t0 = (vec3(-.5, -.32, -.11) - lo) * inv, t1 = (vec3(.5, .32, .11) - lo) * inv, tn = min(t0, t1), tf = max(t0, t1); float near = max(max(tn.x, tn.y), tn.z), far = min(min(tf.x, tf.y), tf.z);
  vec3 bird = vec3(0.); float mn = 9., ms = 0.; if (far > max(near, 0.)) { s = max(near, 0.); for (int i = 0; i < 64; i++) { float d = solid(lo + ld * s); if (d < mn) { mn = d; ms = s; } if (d < .0006) break; s += max(d * .72, .0010); if (s > far) break; } s = ms; hit = 1. - smoothstep(0., 1., (mn - .0006) / (px * .85)); }
  if (hit > 0.) {
    vec3 w = lo + ld * s, N = m * face(w), R = reflect(a, N); float fr = pow(1. - max(0., dot(-a, N)), 4.);
    vec3 key = normalize(vec3(-.5, .72, .62)), rust = normalize(vec3(.93, -.12, .28)); float k = max(0., dot(N, key));
    c = vec3(.004, .007, .014) + vec3(.012, .020, .038) * k + env(R.xy * .8, 2.2) * mix(.060, .52, fr) * vec3(.74, .90, 1.16);
    c += vec3(.95, 1., 1.06) * (1.25 * pow(max(0., dot(R, key)), 80.) + .11 * pow(max(0., dot(R, key)), 10.)) + vec3(.80, .36, .18) * .13 * pow(max(0., dot(N, rust)), 4.);
    c *= 1. - .35 * smoothstep(.35, -.3, N.y); bird = c; c = vec3(0.);
  }
  if (hit < 1.) {
    vec3 b2 = -e; for (int i = 0; i < 3; i++) { float ior = IOR + (float(i) - 1.) * .022; vec3 g = refract(a, b2, ior); if (dot(g, g) < .01) g = reflect(a, b2); vec2 at = e.xy * .42 + g.xy / max(.32, -g.z) * .62; c[i] = env(at, 1.2)[i]; }
    c = c * 1.22 + .028; float clear = exp(-.5 * dot(u, u)); c = mix(c, vec3(.80, .86, .93), .30 * clear);
  }
  c = mix(c, bird, hit);
  c *= exp(-vec3(.085, .06, .042) * through * .9); float cosi = n.z, fz = .04 + .96 * pow(1. - cosi, 5.); vec3 R0 = reflect(v, n);
  c = mix(c, env(R0.xy * .96, 2.2) * 1.15, clamp(fz, 0., .86)); c *= 1. - .42 * smoothstep(.80, .985, r) * (1. - smoothstep(.985, 1., r) * .5);
  float bar = window_(R0, vec2(-.36, .43), vec2(.115, .17), .012); bar *= 1. - .8 * (1. - smoothstep(.004, .012, abs(R0.x / (1.25 + R0.z) + .36))); c += vec3(1., 1.01, 1.03) * bar * .80;
  c += vec3(1., .98, .95) * window_(R0, vec2(.40, -.45), vec2(.15, .025), .03) * .30; c += vec3(1., .70, .50) * .22 * pow(max(0., dot(normalize(vec3(u, .25)), normalize(vec3(.7, -.68, .12)))), 14.) * smoothstep(.6, .95, r);
  c = sqrt(c / (1. + .10 * c)); o = vec4(c, 1.) * edge; return o;
}`;
  const make = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
  const vs = make(gl.VERTEX_SHADER, `#version 300 es\nout vec2 q; void main() { vec2 p = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 4. - 1.; q = p; gl_Position = vec4(p, 0., 1.); }`), fs = make(gl.FRAGMENT_SHADER, FS); 
  const pr = gl.createProgram(); gl.attachShader(pr, vs); gl.attachShader(pr, fs); gl.linkProgram(pr); const par = gl.getExtension('KHR_parallel_shader_compile'); if (par) while (!gl.isContextLost() && !gl.getProgramParameter(pr, par.COMPLETION_STATUS_KHR)) await new Promise((r) => setTimeout(r, 30));
  if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) { return false; } gl.useProgram(pr); gl.uniform1i(gl.getUniformLocation(pr, 'sky'), 0); gl.uniform1i(gl.getUniformLocation(pr, 'crow'), 1); const uT = gl.getUniformLocation(pr, 'turn'), uP = gl.getUniformLocation(pr, 'px'), uR = gl.getUniformLocation(pr, 'ring'), uB = gl.getUniformLocation(pr, 'bolt'), uL = gl.getUniformLocation(pr, 'tilt'); let slid = core.classList.contains('shut') ? 0 : 1, last = 0;
  cv.className = 'sphere'; cv.setAttribute('aria-hidden', 'true'); core.append(cv);
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches; let size = 0, on = false, t0 = performance.now();
  const fit = () => { const n = Math.min(840, Math.round(cv.offsetWidth * Math.min(2, devicePixelRatio || 1) * 1.3)); if (n && n !== size) { size = n; cv.width = cv.height = n; gl.viewport(0, 0, n, n); gl.uniform1f(uP, 2 / n); } };
  const draw = (now) => { const t = calm ? 0 : (now - t0) / 1000, x = +core.style.getPropertyValue('--px') || 0, y = +core.style.getPropertyValue('--py') || 0, want = core.classList.contains('shut') ? 0 : 1, dt = Math.min(.05, (now - last) / 1000); last = now; slid = calm ? want : slid + Math.max(-dt / .5, Math.min(dt / .5, want - slid)); gl.uniform1f(uB, slid * slid * (3 - 2 * slid)); gl.uniform1f(uR, parseFloat(core.style.getPropertyValue('--turn')) || 0); gl.uniform2f(uL, x, y); gl.uniform2f(uT, calm ? -.42 : Math.sin(t * .5) * .52 + x * .4, .10 + Math.sin(t * .37) * .05 - y * .22); gl.drawArrays(gl.TRIANGLES, 0, 3); };
  const loop = (now) => { if (!on) return; draw(now); if (!calm) requestAnimationFrame(loop); };
  new ResizeObserver(() => { fit(); draw(performance.now()); }).observe(cv); fit(); draw(performance.now());
  new IntersectionObserver(([e]) => { const was = on; on = e.isIntersecting; if (on && !was) requestAnimationFrame(loop); }, { rootMargin: '80px' }).observe(cv);
  cv.addEventListener('webglcontextlost', () => { on = false; cv.remove(); core.classList.remove('solid'); }); core.classList.add('solid'); return true;
};
  if (!core) return;
  const start = () => (window.requestIdleCallback ? requestIdleCallback(sphere, { timeout: 900 }) : setTimeout(sphere, 60));
  if (document.readyState === 'complete') start(); else addEventListener('load', start);
})();
