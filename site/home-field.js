onmessage = ({ data: { px, W, H, U } }) => {
  const INF = 1e9, sweep = (inside) => {
    const g = new Float32Array(W * H), n = Math.max(W, H), f = new Float64Array(n), v = new Int32Array(n), z = new Float64Array(n + 1);
    const line = (n, at, step) => { for (let i = 0; i < n; i++) f[i] = g[at + i * step]; let q = 0; v[0] = 0; z[0] = -INF; z[1] = INF; for (let i = 1; i < n; i++) { let s; do { const p = v[q]; s = (f[i] + i * i - f[p] - p * p) / (2 * i - 2 * p); } while (s <= z[q] && --q > -1); q++; v[q] = i; z[q] = s; z[q + 1] = INF; } q = 0; for (let i = 0; i < n; i++) { while (z[q + 1] < i) q++; g[at + i * step] = (i - v[q]) ** 2 + f[v[q]]; } };
    for (let i = 0; i < W * H; i++) { const a = px[i * 4 + 3] / 255, d = inside ? a - .5 : .5 - a; g[i] = a > 0 && a < 1 ? Math.max(0, d) ** 2 : d > 0 ? INF / 10 : 0; }
    for (let i = 0; i < W; i++) line(H, i, W); for (let j = 0; j < H; j++) line(W, j * W, 1); return g;
  };
  const out = sweep(false), inn = sweep(true); let a = new Float32Array(W * H); for (let i = 0; i < W * H; i++) a[i] = (Math.sqrt(out[i]) - Math.sqrt(inn[i])) * U;
  for (let k = 0; k < 2; k++) for (const s of [1, W]) { const b = new Float32Array(a); for (let i = 2 * s; i < W * H - 2 * s; i++) b[i] = (a[i - 2 * s] + 4 * a[i - s] + 6 * a[i] + 4 * a[i + s] + a[i + 2 * s]) / 16; a = b; }
  const up = new Float32Array(W * H); for (let j = 0; j < H; j++) up.set(a.subarray(j * W, (j + 1) * W), (H - 1 - j) * W); postMessage(up, [up.buffer]);
};
