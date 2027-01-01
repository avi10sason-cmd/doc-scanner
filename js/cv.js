/* Scanner vision engine. Pure functions, no dependencies.
   Runs inside a Web Worker (see the bottom of the file) and is also loadable in a page for tests.
   Images are {data:Uint8ClampedArray RGBA, width, height}. A quad is [[x,y]*4] = TL, TR, BR, BL. */
'use strict';
const CV = (() => {
  const clamp = (v, a, b) => v < a ? a : v > b ? b : v;

  /* ---------- basics ---------- */

  // Area-average downscale so the long side is at most `max`.
  function shrink(img, max) {
    const { width: w, height: h, data: d } = img, s = Math.max(w, h) / max;
    if (s <= 1) return { data: d, width: w, height: h, scale: 1 };
    const W = Math.max(1, Math.round(w / s)), H = Math.max(1, Math.round(h / s));
    const out = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) {
      const y0 = Math.floor(y * h / H), y1 = Math.max(y0 + 1, Math.floor((y + 1) * h / H));
      const sy = Math.max(1, (y1 - y0) >> 2);
      for (let x = 0; x < W; x++) {
        const x0 = Math.floor(x * w / W), x1 = Math.max(x0 + 1, Math.floor((x + 1) * w / W));
        const sx = Math.max(1, (x1 - x0) >> 2);
        let r = 0, g = 0, b = 0, n = 0;
        for (let j = y0; j < y1; j += sy) for (let i = x0; i < x1; i += sx) {
          const p = (j * w + i) * 4; r += d[p]; g += d[p + 1]; b += d[p + 2]; n++;
        }
        const q = (y * W + x) * 4;
        out[q] = r / n; out[q + 1] = g / n; out[q + 2] = b / n; out[q + 3] = 255;
      }
    }
    return { data: out, width: W, height: H, scale: w / W };
  }

  // Running max (sign=1) or min (sign=-1), separable, radius r.
  function morph(src, w, h, r, sign) {
    const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let m = -1e9;
      for (let i = Math.max(0, x - r), e = Math.min(w - 1, x + r); i <= e; i++) { const v = src[y * w + i] * sign; if (v > m) m = v; }
      tmp[y * w + x] = m;
    }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let m = -1e9;
      for (let j = Math.max(0, y - r), e = Math.min(h - 1, y + r); j <= e; j++) { const v = tmp[j * w + x]; if (v > m) m = v; }
      out[y * w + x] = m * sign;
    }
    return out;
  }

  // Box blur, separable, edge-clamped, O(1) per pixel.
  function box(src, w, h, r) {
    if (r < 1) return Float32Array.from(src);
    const tmp = new Float32Array(w * h), out = new Float32Array(w * h), n = 2 * r + 1;
    for (let y = 0; y < h; y++) {
      const o = y * w; let s = 0;
      for (let i = -r; i <= r; i++) s += src[o + clamp(i, 0, w - 1)];
      for (let x = 0; x < w; x++) {
        tmp[o + x] = s / n;
        s += src[o + Math.min(w - 1, x + r + 1)] - src[o + Math.max(0, x - r)];
      }
    }
    const sum = new Float64Array(w);
    for (let i = -r; i <= r; i++) { const o = clamp(i, 0, h - 1) * w; for (let x = 0; x < w; x++) sum[x] += tmp[o + x]; }
    for (let y = 0; y < h; y++) {
      const o = y * w, a = Math.min(h - 1, y + r + 1) * w, b = Math.max(0, y - r) * w;
      for (let x = 0; x < w; x++) { out[o + x] = sum[x] / n; sum[x] += tmp[a + x] - tmp[b + x]; }
    }
    return out;
  }

  /* ---------- page detection ---------- */

  // Gradient field. Text is removed first by a grayscale closing, so what is left is page outline.
  function gradients(im, close) {
    const { width: w, height: h, data: d } = im, n = w * h;
    const gx = new Float32Array(n), gy = new Float32Array(n), mag = new Float32Array(n);
    // luma carries polarity; two chroma planes catch white paper on light but tinted tables
    const planes = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      const r = d[p], g = d[p + 1], b = d[p + 2];
      planes[0][i] = .3 * r + .59 * g + .11 * b;
      planes[1][i] = (r - b) * .8; planes[2][i] = (g - (r + b) / 2) * .8;
    }
    planes.forEach((pl, k) => {
      let q = pl;
      if (k === 0 && close) q = morph(morph(q, w, h, close, 1), w, h, close, -1);
      q = box(box(q, w, h, 1), w, h, 1);
      for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        const a = (q[i + 1 - w] - q[i - 1 - w] + 2 * (q[i + 1] - q[i - 1]) + q[i + 1 + w] - q[i - 1 + w]) / 8;
        const b = (q[i - 1 + w] - q[i - 1 - w] + 2 * (q[i + w] - q[i - w]) + q[i + 1 + w] - q[i + 1 - w]) / 8;
        const m = Math.hypot(a, b);
        if (m > mag[i]) { mag[i] = m; gx[i] = a; gy[i] = b; }
      }
    });
    return { gx, gy, mag, w, h, luma: planes[0], c1: box(planes[1], w, h, 1), c2: box(planes[2], w, h, 1), l1: box(planes[0], w, h, 1) };
  }

  const NT = 180;
  const COS = Float32Array.from({ length: NT }, (_, t) => Math.cos(t * Math.PI / NT));
  const SIN = Float32Array.from({ length: NT }, (_, t) => Math.sin(t * Math.PI / NT));

  function houghLines(G, maxLines) {
    const { gx, gy, mag, w, h } = G;
    // noise-relative threshold
    let hist = new Uint32Array(256), cnt = 0;
    for (let i = 0; i < mag.length; i++) { hist[Math.min(255, mag[i] * 4 | 0)]++; cnt++; }
    let acc = 0, t = 255; while (t > 0 && (acc += hist[t]) < cnt * .12) t--;
    const thr = Math.max(1.3, Math.min(t / 4, 7)), cap = thr * 3;
    const D = Math.ceil(Math.hypot(w, h)), NR = 2 * D + 1, A = new Float32Array(NT * NR);
    for (let y = 2; y < h - 2; y++) for (let x = 2; x < w - 2; x++) {
      const i = y * w + x, m = mag[i]; if (m < thr) continue;
      // non-maximum suppression along the gradient
      const ax = gx[i] / m, ay = gy[i] / m, dx = Math.round(ax), dy = Math.round(ay);
      if (mag[i + dx + dy * w] > m || mag[i - dx - dy * w] >= m) continue;
      let th = Math.round(Math.atan2(ay, ax) * NT / Math.PI);
      const v = Math.min(m, cap) / cap * .5 + .5;
      for (let k = -4; k <= 4; k++) {
        const tt = ((th + k) % NT + NT) % NT;
        const rho = x * COS[tt] + y * SIN[tt] + D, r0 = rho | 0, f = rho - r0;
        A[tt * NR + r0] += v * (1 - f); A[tt * NR + r0 + 1] += v * f;
      }
    }
    const lines = [], minV = Math.min(w, h) * .12;
    for (let n = 0; n < maxLines; n++) {
      let best = minV, bi = -1;
      for (let i = 0; i < A.length; i++) if (A[i] > best) { best = A[i]; bi = i; }
      if (bi < 0) break;
      const tt = bi / NR | 0, rr = bi % NR;
      lines.push({ a: COS[tt], b: SIN[tt], r: rr - D, t: tt, v: best });
      for (let dt = -6; dt <= 6; dt++) {
        let t2 = tt + dt, r2 = rr;
        if (t2 < 0) { t2 += NT; r2 = 2 * D - rr; } else if (t2 >= NT) { t2 -= NT; r2 = 2 * D - rr; }
        // the same physical line seen at another angle pivots around its own middle, so clear around there
        const cx = w / 2, cy = h / 2, L = lines[n], off = cx * L.a + cy * L.b - L.r;
        const px = cx - off * L.a, py = cy - off * L.b, rc = Math.round(px * COS[t2] + py * SIN[t2] + D);
        const rad = 4 + Math.abs(dt);
        for (const c of [r2, rc]) for (let k = Math.max(0, c - rad); k <= Math.min(NR - 1, c + rad); k++) A[t2 * NR + k] = 0;
      }
    }
    return { lines, thr };
  }

  const meet = (p, q) => {
    const det = p.a * q.b - q.a * p.b; if (Math.abs(det) < 1e-6) return null;
    return [(p.r * q.b - q.r * p.b) / det, (p.a * q.r - q.a * p.r) / det];
  };

  function area(q) {
    let s = 0; for (let i = 0; i < 4; i++) { const a = q[i], b = q[(i + 1) % 4]; s += a[0] * b[1] - b[0] * a[1]; }
    return s / 2;
  }

  // Order corners clockwise from the top-left.
  function order(q) {
    const cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4, cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4;
    const s = q.slice().sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
    let k = 0, best = 1e9; s.forEach((p, i) => { const v = p[0] + p[1]; if (v < best) { best = v; k = i; } });
    return [0, 1, 2, 3].map(i => s[(k + i) % 4]);
  }

  // How much real edge lies under one side; signed by whether the inside is brighter.
  function sideSupport(G, p, q, thr) {
    const { gx, gy, mag, w, h } = G, len = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (len < 8) return null;
    const ux = (q[0] - p[0]) / len, uy = (q[1] - p[1]) / len, nx = -uy, ny = ux; // inward normal (clockwise, y down)
    const N = Math.min(64, Math.ceil(len / 2)); let pos = 0, neg = 0, out = 0, str = 0;
    for (let i = 0; i < N; i++) {
      const t = (i + .5) / N * len, x = p[0] + ux * t, y = p[1] + uy * t;
      if (x < 3 || y < 3 || x > w - 4 || y > h - 4) { out++; continue; }
      let bm = 0, bs = 0;
      for (let k = -2; k <= 2; k++) {
        const j = Math.round(y + ny * k) * w + Math.round(x + nx * k), m = mag[j];
        if (m > bm) { const c = (gx[j] * nx + gy[j] * ny) / m; if (Math.abs(c) > .88) { bm = m; bs = c > 0 ? 1 : -1; } }
      }
      if (bm > thr) { bs > 0 ? pos++ : neg++; str += Math.min(1, bm / (thr * 4)); }
    }
    // paper colour just inside this side (chroma relative to brightness)
    let c1 = 0, c2 = 0, n = 0, dif = 0, dn = 0;
    for (let i = 1; i < 12; i++) {
      const x = Math.round(p[0] + ux * len * i / 12 + nx * 5), y = Math.round(p[1] + uy * len * i / 12 + ny * 5);
      if (x < 1 || y < 1 || x > w - 2 || y > h - 2) continue;
      const j = y * w + x, l = G.l1[j] + 20; c1 += G.c1[j] / l; c2 += G.c2[j] / l; n++;
      const X = Math.round(x - nx * 10), Y = Math.round(y - ny * 10); if (X < 1 || Y < 1 || X > w - 2 || Y > h - 2) continue;
      const o = Y * w + X, m = G.l1[o] + 20; // how different the table just outside is
      dif += Math.abs(G.c1[j] / l - G.c1[o] / m) + Math.abs(G.c2[j] / l - G.c2[o] / m) + Math.abs(l - m) / Math.max(l, m) * .6; dn++;
    }
    n = n || 1;
    return { pos: pos / N, neg: neg / N, out: out / N, str: str / N, c1: c1 / n, c2: c2 / n, dif: dn > 3 ? dif / dn : null };
  }

  function findQuad(G, prev) {
    const { w, h } = G, { lines, thr } = houghLines(G, 22), eT = thr * .8;
    const border = [{ a: 0, b: 1, r: 1, t: 90 }, { a: 0, b: 1, r: h - 2, t: 90 }, { a: 1, b: 0, r: 1, t: 0 }, { a: 1, b: 0, r: w - 2, t: 0 }];
    border.forEach(l => { l.v = 0; l.edge = true; });
    const all = lines.concat(border), cx = w / 2, cy = h / 2, pairs = [];
    const dAng = (s, t) => { const d = Math.abs(s - t); return Math.min(d, NT - d); };
    for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) {
      const p = all[i], q = all[j], d = dAng(p.t, q.t); if (d > 38) continue;
      if (p.edge && q.edge) continue;
      // distance between the two lines measured along their mean normal through the centre
      const s = (p.a * q.a + p.b * q.b) < 0 ? -1 : 1;
      const o1 = p.r - (cx * p.a + cy * p.b), o2 = s * (q.r - (cx * q.a + cy * q.b));
      if (Math.abs(o1 - o2) < Math.min(w, h) * .16) continue;
      let t = Math.atan2(p.b + s * q.b, p.a + s * q.a) * NT / Math.PI; t = (t % NT + NT) % NT;
      pairs.push({ p, q, t, v: p.v + q.v, e: (p.edge ? 1 : 0) + (q.edge ? 1 : 0) });
    }
    pairs.sort((a, b) => b.v - a.v); if (pairs.length > 90) pairs.length = 90;
    const M = Math.max(w, h) * .04, memo = new Map(); let best = null;
    for (let i = 0; i < pairs.length; i++) for (let j = i + 1; j < pairs.length; j++) {
      const P = pairs[i], Q = pairs[j]; if (P.e + Q.e > 1 || dAng(P.t, Q.t) < 52) continue;
      const c = [meet(P.p, Q.p), meet(P.p, Q.q), meet(P.q, Q.q), meet(P.q, Q.p)];
      if (c.some(k => !k || k[0] < -M || k[1] < -M || k[0] > w + M || k[1] > h + M)) continue;
      const q = order(c), ar = area(q) / (w * h); if (ar < .07) continue;
      let bad = false;
      for (let k = 0; k < 4 && !bad; k++) {
        const a = q[(k + 3) % 4], b = q[k], d = q[(k + 1) % 4];
        const v1 = [a[0] - b[0], a[1] - b[1]], v2 = [d[0] - b[0], d[1] - b[1]], l1 = Math.hypot(...v1), l2 = Math.hypot(...v2);
        const cs = (v1[0] * v2[0] + v1[1] * v2[1]) / (l1 * l2 + 1e-6);
        if (Math.abs(cs) > .68 || l1 < 14 || v1[0] * v2[1] - v1[1] * v2[0] > 0) bad = true;
      }
      if (bad) continue;
      let pos = 0, neg = 0, min = 1, min2 = 1, str = 0, out = 0; const sd = [];
      for (let k = 0; k < 4; k++) {
        const a = q[k], b = q[(k + 1) % 4], key = (a[0] * 2 | 0) + ',' + (a[1] * 2 | 0) + ',' + (b[0] * 2 | 0) + ',' + (b[1] * 2 | 0);
        let s = memo.get(key); if (s === undefined) { s = sideSupport(G, a, b, eT); memo.set(key, s); }
        if (!s) { bad = true; break; }
        sd.push(s); pos += s.pos; neg += s.neg; str += s.str; out += s.out;
        const m = Math.max(s.pos, s.neg) + s.out * .45;
        if (m < min) { min2 = min; min = m; } else if (m < min2) min2 = m;
      }
      if (bad || min < .22 || min2 < .4) continue;
      // one polarity must dominate: a page is brighter (or darker) than its table on every side
      const sup = (Math.max(pos, neg * .92) - Math.min(pos, neg) * .5 + out * .4) / 4;
      let score = sup * .62 + str / 4 * .2 + min * .18;
      score *= .62 + .38 * Math.min(1, Math.sqrt(ar) / .75);
      // all four inner margins should be the same paper
      const m1 = sd.map(s => s.c1).sort((a, b) => a - b), m2 = sd.map(s => s.c2).sort((a, b) => a - b);
      score -= Math.min(.22, Math.max(0, (m1[3] - m1[0]) + (m2[3] - m2[0]) - .07) * .9);
      // a fold or a ruled line has the same paper on both sides; a real border does not
      const df = sd.map(s => s.dif).filter(v => v !== null).sort((a, b) => a - b);
      if (df.length > 2) score -= Math.min(.2, Math.max(0, .55 - df[0] / (df[df.length >> 1] + .01)) * .45);
      if (prev) { // temporal stickiness for the live view
        let e = 0; for (let k = 0; k < 4; k++) e += Math.hypot(q[k][0] - prev[k][0], q[k][1] - prev[k][1]);
        if (e / 4 < Math.max(w, h) * .04) score *= 1.06;
      }
      if (!best || score > best.score) best = { quad: q, score };
    }
    return best;
  }

  /* Find the page. Returns {quad (source pixels), score 0..1, light, blur} ; quad is null when unsure. */
  function detect(img, opts = {}) {
    const S = opts.size || 300, im = shrink(img, S), k = im.scale;
    const prev = opts.prev && opts.prev.map(p => [p[0] / k, p[1] / k]);
    let G = gradients(im, 3), best = findQuad(G, prev);
    if (!best || best.score < .62) { // dark text blocks or dark pages: retry untouched and with strong closing
      for (const c of opts.fast ? [0] : [0, 6]) { const g2 = gradients(im, c), b2 = findQuad(g2, prev); if (b2 && (!best || b2.score > best.score + .03)) best = b2; }
    }
    let light = 0, lap = 0; const L = G.luma, w = G.w, h = G.h;
    for (let i = 0; i < L.length; i++) light += L[i];
    for (let y = 1; y < h - 1; y += 2) for (let x = 1; x < w - 1; x += 2) { const i = y * w + x; lap += Math.abs(4 * L[i] - L[i - 1] - L[i + 1] - L[i - w] - L[i + w]); }
    const res = { quad: null, score: best ? best.score : 0, light: light / L.length, detail: lap / (w * h / 4) };
    if (best && best.score >= (opts.min || .44))
      res.quad = best.quad.map(p => [clamp(p[0] * k + (k - 1) / 2, 0, img.width - 1), clamp(p[1] * k + (k - 1) / 2, 0, img.height - 1)]);
    return res;
  }

  /* Refine a quad on the full-resolution image: sample across each side, find the strongest step,
     fit a line robustly and re-intersect. */
  function refine(img, quad) {
    const { width: w, height: h, data: d } = img, R = Math.max(4, Math.max(w, h) / 300 * 2.2), N = 56;
    const lum = (x, y) => { x = clamp(x | 0, 0, w - 1); y = clamp(y | 0, 0, h - 1); const p = (y * w + x) * 4; return .35 * d[p] + .45 * d[p + 1] + .2 * d[p + 2]; };
    const lines = [], step = Math.max(.5, R / 24), K = Math.round(R / step), g = 3;
    for (let s = 0; s < 4; s++) {
      const p = quad[s], q = quad[(s + 1) % 4], len = Math.hypot(q[0] - p[0], q[1] - p[1]);
      const ux = (q[0] - p[0]) / len, uy = (q[1] - p[1]) / len, nx = -uy, ny = ux, prof = [], pts = [];
      let vote = 0;
      for (let i = 0; i < N; i++) {
        const t = (.06 + .88 * i / (N - 1)) * len, arr = new Float32Array(2 * K + 1);
        for (let k = -K; k <= K; k++) {
          let v = 0; for (let j = -2; j <= 2; j++) v += lum(p[0] + ux * (t + j * step * 2) + nx * k * step, p[1] + uy * (t + j * step * 2) + ny * k * step);
          arr[k + K] = v / 5;
        }
        prof.push([t, arr]);
        let b = 0; for (let k = g; k <= 2 * K - g; k++) { const e = arr[k + g] - arr[k - g]; if (Math.abs(e) > Math.abs(b)) b = e; } vote += Math.sign(b);
      }
      const sgn = vote >= 0 ? 1 : -1;
      for (const [t, arr] of prof) {
        let b = 6, bk = -1;
        for (let k = g; k <= 2 * K - g; k++) { const e = (arr[k + g] - arr[k - g]) * sgn * (1 - .35 * Math.abs(k - K) / K); if (e > b) { b = e; bk = k; } }
        if (bk >= 0) pts.push([t, (bk - K) * step]);
      }
      let a = 0, c = 0;
      if (pts.length >= N * .35) { // RANSAC-lite over all pairs on a stride, then least squares on inliers
        let bi = -1, tol = Math.max(1, R * .12);
        for (let i = 0; i < pts.length; i += 2) for (let j = i + 8; j < pts.length; j += 3) {
          const m = (pts[j][1] - pts[i][1]) / (pts[j][0] - pts[i][0]), b = pts[i][1] - m * pts[i][0]; let n = 0;
          for (const u of pts) if (Math.abs(m * u[0] + b - u[1]) < tol) n++;
          if (n > bi) { bi = n; a = m; c = b; }
        }
        if (bi >= N * .3) {
          let sx = 0, sy = 0, sxx = 0, sxy = 0, n = 0;
          for (const u of pts) if (Math.abs(a * u[0] + c - u[1]) < tol) { sx += u[0]; sy += u[1]; sxx += u[0] * u[0]; sxy += u[0] * u[1]; n++; }
          const den = n * sxx - sx * sx; if (Math.abs(den) > 1e-6) { a = (n * sxy - sx * sy) / den; c = (sy - a * sx) / n; }
        } else a = c = 0;
      }
      const A = [p[0] + nx * c, p[1] + ny * c], B = [p[0] + ux * len + nx * (a * len + c), p[1] + uy * len + ny * (a * len + c)];
      const L = Math.hypot(B[0] - A[0], B[1] - A[1]), na = -(B[1] - A[1]) / L, nb = (B[0] - A[0]) / L;
      lines.push({ a: na, b: nb, r: na * A[0] + nb * A[1] });
    }
    return quad.map((p, i) => {
      const m = meet(lines[(i + 3) % 4], lines[i]);
      if (!m || Math.hypot(m[0] - p[0], m[1] - p[1]) > R * 2.5) return p;
      return [clamp(m[0], 0, w - 1), clamp(m[1], 0, h - 1)];
    });
  }

  /* ---------- rectification ---------- */

  // True width/height ratio of the photographed rectangle (Zhang & He, whiteboard scanning).
  function trueRatio(q, w, h) {
    const c = q.map(p => [p[0] - w / 2, p[1] - h / 2, 1]), m1 = c[0], m2 = c[1], m4 = c[2], m3 = c[3];
    const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const x14 = cross(m1, m4), k2 = dot(x14, m3) / dot(cross(m2, m4), m3), k3 = dot(x14, m2) / dot(cross(m3, m4), m2);
    const n2 = m2.map((v, i) => k2 * v - m1[i]), n3 = m3.map((v, i) => k3 * v - m1[i]);
    const F = Math.max(w, h); let f2 = -(n2[0] * n3[0] + n2[1] * n3[1]) / (n2[2] * n3[2]);
    if (!(f2 > (F * .55) ** 2 && f2 < (F * 2) ** 2)) f2 = (F * .78) ** 2; // typical phone main camera
    const r = Math.sqrt(((n2[0] ** 2 + n2[1] ** 2) / f2 + n2[2] ** 2) / ((n3[0] ** 2 + n3[1] ** 2) / f2 + n3[2] ** 2));
    const D = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
    const naive = (D(q[0], q[1]) + D(q[3], q[2])) / (D(q[0], q[3]) + D(q[1], q[2]));
    return isFinite(r) && r / naive > .5 && r / naive < 2 ? r : naive;
  }

  const SIZES = [1 / Math.SQRT2, 8.5 / 11, 85.6 / 53.98];
  function outSize(q, w, h, max) {
    let r = trueRatio(q, w, h);
    for (const s of SIZES) for (const t of [s, 1 / s]) if (Math.abs(r / t - 1) < .035) { r = t; break; }
    const D = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
    const W = Math.max(D(q[0], q[1]), D(q[3], q[2])), H = Math.max(D(q[0], q[3]), D(q[1], q[2]));
    let ow = Math.max(W, H * r), oh = ow / r; const k = Math.min(1, max / Math.max(ow, oh));
    return [Math.max(16, Math.round(ow * k)), Math.max(16, Math.round(oh * k))];
  }

  // Homography taking the unit square to the quad.
  function unitToQuad(q) {
    const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = q;
    const sx = x0 - x1 + x2 - x3, sy = y0 - y1 + y2 - y3, dx1 = x1 - x2, dx2 = x3 - x2, dy1 = y1 - y2, dy2 = y3 - y2;
    const den = dx1 * dy2 - dx2 * dy1, g = (sx * dy2 - dx2 * sy) / den, i = (dx1 * sy - sx * dy1) / den;
    return [x1 - x0 + g * x1, x3 - x0 + i * x3, x0, y1 - y0 + g * y1, y3 - y0 + i * y3, y0, g, i];
  }

  // Inverse-mapped warp: bilinear, or 2x2 supersampled when shrinking.
  function warp(img, q, W, H) {
    const { width: w, height: h, data: d } = img, m = unitToQuad(q), out = new Uint8ClampedArray(W * H * 4);
    const D = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
    const shr = Math.max(D(q[0], q[1]) / W, D(q[0], q[3]) / H), ss = shr > 2.6 ? 3 : shr > 1.35 ? 2 : 1, inv = 1 / (ss * ss);
    for (let y = 0, o = 0; y < H; y++) for (let x = 0; x < W; x++, o += 4) {
      let r = 0, g = 0, b = 0;
      for (let j = 0; j < ss; j++) for (let i = 0; i < ss; i++) {
        const u = (x + (i + .5) / ss) / W, v = (y + (j + .5) / ss) / H, z = 1 / (m[6] * u + m[7] * v + 1);
        let X = (m[0] * u + m[1] * v + m[2]) * z, Y = (m[3] * u + m[4] * v + m[5]) * z;
        X = X < 0 ? 0 : X > w - 1.001 ? w - 1.001 : X; Y = Y < 0 ? 0 : Y > h - 1.001 ? h - 1.001 : Y;
        const xi = X | 0, yi = Y | 0, fx = X - xi, fy = Y - yi, p = (yi * w + xi) * 4, s = p + w * 4;
        const a = (1 - fx) * (1 - fy), c = fx * (1 - fy), e = (1 - fx) * fy, f = fx * fy;
        r += d[p] * a + d[p + 4] * c + d[s] * e + d[s + 4] * f;
        g += d[p + 1] * a + d[p + 5] * c + d[s + 1] * e + d[s + 5] * f;
        b += d[p + 2] * a + d[p + 6] * c + d[s + 2] * e + d[s + 6] * f;
      }
      out[o] = r * inv; out[o + 1] = g * inv; out[o + 2] = b * inv; out[o + 3] = 255;
    }
    return { data: out, width: W, height: H };
  }

  function rotate(img, turns) {
    turns = ((turns % 4) + 4) % 4; if (!turns) return img;
    const { width: w, height: h } = img, src = new Uint32Array(img.data.buffer, img.data.byteOffset, w * h);
    const W = turns % 2 ? h : w, H = turns % 2 ? w : h, out = new Uint32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const X = turns === 1 ? h - 1 - y : turns === 2 ? w - 1 - x : y, Y = turns === 1 ? x : turns === 2 ? h - 1 - y : w - 1 - x;
      out[Y * W + X] = src[y * w + x];
    }
    return { data: new Uint8ClampedArray(out.buffer), width: W, height: H };
  }

  /* ---------- enhancement ---------- */

  /* Paper colour under the ink, per cell: a low-resolution map of the illumination (shadows, vignetting,
     colour cast). Cells covered by photos or solid ink are rejected and filled from their neighbours. */
  function background(img) {
    const { width: w, height: h, data: d } = img, s = Math.max(6, Math.round(Math.min(w, h) / 56));
    const gw = Math.ceil(w / s), gh = Math.ceil(h / s), n = gw * gh, ch = [0, 1, 2].map(() => new Float32Array(n)), L = new Float32Array(n);
    const st = Math.max(1, s / 12 | 0), hist = new Uint32Array(64);
    for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
      const x0 = gx * s, y0 = gy * s, x1 = Math.min(w, x0 + s), y1 = Math.min(h, y0 + s); hist.fill(0); let c = 0;
      for (let y = y0; y < y1; y += st) for (let x = x0; x < x1; x += st) { const p = (y * w + x) * 4; hist[(d[p] * 77 + d[p + 1] * 150 + d[p + 2] * 29) >> 10]++; c++; }
      // brightest ~45% of the cell, minus the very top (glare, noise)
      let hi = 63, a = 0; while (hi > 0 && (a += hist[hi]) < c * .04) hi--;
      let lo = hi, b = a; while (lo > 0 && b < c * .45) b += hist[--lo];
      let r = 0, g = 0, bl = 0, m = 0;
      for (let y = y0; y < y1; y += st) for (let x = x0; x < x1; x += st) {
        const p = (y * w + x) * 4, v = (d[p] * 77 + d[p + 1] * 150 + d[p + 2] * 29) >> 10;
        if (v >= lo && v <= hi) { r += d[p]; g += d[p + 1]; bl += d[p + 2]; m++; }
      }
      const i = gy * gw + gx; m = m || 1; ch[0][i] = r / m; ch[1][i] = g / m; ch[2][i] = bl / m;
      L[i] = (r * .3 + g * .59 + bl * .11) / m;
    }
    // reference paper: median colour ratios of the brighter half
    const idx = Array.from(L.keys()).sort((a, b) => L[b] - L[a]).slice(0, Math.max(4, n >> 1)), med = a => a.sort((x, y) => x - y)[a.length >> 1];
    const rr = med(idx.map(i => ch[0][i] / (L[i] + 1))), rb = med(idx.map(i => ch[2][i] / (L[i] + 1)));
    const near = morph(box(L, gw, gh, 1), gw, gh, Math.max(3, Math.round(Math.min(gw, gh) / 7)), 1), top = L[idx[n >> 5]] || 255;
    const ok = new Uint8Array(n); let good = 0;
    for (let i = 0; i < n; i++) {
      const cr = Math.abs(ch[0][i] / (L[i] + 1) - rr) + Math.abs(ch[2][i] / (L[i] + 1) - rb);
      if (L[i] > near[i] * .55 && L[i] > top * .22 && cr < .13) { ok[i] = 1; good++; }
    }
    if (good < n * .08) ok.fill(1);
    for (const c of ch) { // pull-push style fill: repeated normalised blur from valid cells
      let v = new Float32Array(n), m = new Float32Array(n); for (let i = 0; i < n; i++) if (ok[i]) { v[i] = c[i]; m[i] = 1; }
      const out = Float32Array.from(v), done = Uint8Array.from(ok); let left = n - good;
      for (let r = 1; left > 0 && r < 64; r *= 2) {
        const bv = box(v, gw, gh, r), bm = box(m, gw, gh, r);
        for (let i = 0; i < n; i++) if (!done[i] && bm[i] > .02) { out[i] = bv[i] / bm[i]; done[i] = 1; left--; }
      }
      const sm = box(box(out, gw, gh, 1), gw, gh, 1); c.set(sm);
    }
    return { ch, gw, gh, s };
  }

  // in / paper for every pixel, as 3 planes of 0..~1.2
  function flatten(img, bg) {
    const { width: w, height: h, data: d } = img, { ch, gw, gh, s } = bg, n = w * h, P = [0, 1, 2].map(() => new Float32Array(n));
    const X0 = new Int32Array(w), FX = new Float32Array(w);
    for (let x = 0; x < w; x++) { const g = clamp((x + .5) / s - .5, 0, gw - 1); X0[x] = Math.min(gw - 2, g | 0); if (gw < 2) X0[x] = 0; FX[x] = gw < 2 ? 0 : g - X0[x]; }
    for (let y = 0; y < h; y++) {
      const g = clamp((y + .5) / s - .5, 0, gh - 1), y0 = gh < 2 ? 0 : Math.min(gh - 2, g | 0), fy = gh < 2 ? 0 : g - y0, a = y0 * gw, b = gh < 2 ? a : a + gw, sx = gw < 2 ? 0 : 1;
      for (let c = 0; c < 3; c++) {
        const C = ch[c], O = P[c];
        for (let x = 0, i = y * w; x < w; x++, i++) {
          const k = X0[x], f = FX[x], t = C[a + k] + (C[a + k + sx] - C[a + k]) * f, u = C[b + k] + (C[b + k + sx] - C[b + k]) * f;
          O[i] = d[i * 4 + c] / Math.max(18, t + (u - t) * fy);
        }
      }
    }
    return P;
  }

  const lumaOf = P => { const n = P[0].length, L = new Float32Array(n); for (let i = 0; i < n; i++) L[i] = .3 * P[0][i] + .59 * P[1][i] + .11 * P[2][i]; return L; };

  function darkPoint(L) { // ink level: 0.6th percentile
    const H = new Uint32Array(256); let n = 0; for (let i = 0; i < L.length; i += 7) { H[clamp(L[i] * 220 | 0, 0, 255)]++; n++; }
    let a = 0, k = 0; while (k < 255 && (a += H[k]) < n * .006) k++; return k / 220;
  }

  /* filter: original | magic | soft | gray | bw | photo ; adj: {b,c,s} each -1..1 */
  function enhance(img, filter, adj = {}) {
    const { width: w, height: h, data: d } = img, n = w * h, out = new Uint8ClampedArray(n * 4);
    const ab = adj.b || 0, ac = adj.c || 0, as = adj.s || 0, k = 1 + (ac > 0 ? ac * 1.2 : ac * .6), R = Math.max(1, Math.round(Math.max(w, h) / 1500));
    const fin = v => (v - .5) * k + .5 + ab * .3;
    if (filter === 'original' || filter === 'photo') {
      const P = [0, 1, 2].map(c => { const a = new Float32Array(n); for (let i = 0; i < n; i++) a[i] = d[i * 4 + c] / 255; return a; });
      const L = lumaOf(P), am = (filter === 'photo' ? .5 : 0) + as * 1.2, B = am ? box(L, w, h, R) : L;
      let lo = 0, hi = 1, sat = 1;
      if (filter === 'photo') { // gentle global levels
        const H = new Uint32Array(256); for (let i = 0; i < n; i++) H[clamp(L[i] * 255 | 0, 0, 255)]++;
        let a = 0, x = 0; while ((a += H[x]) < n * .005) x++; let y = 255; a = 0; while ((a += H[y]) < n * .01) y--;
        lo = Math.min(.25, x / 255); hi = Math.max(.6, y / 255); sat = 1.15;
      }
      const g = 1 / (hi - lo);
      for (let i = 0, o = 0; i < n; i++, o += 4) {
        const e = am * (L[i] - B[i]), l = (L[i] - lo) * g;
        for (let c = 0; c < 3; c++) out[o + c] = fin(l + ((P[c][i] - lo) * g - l) * sat + e) * 255;
        out[o + 3] = 255;
      }
      return { data: out, width: w, height: h };
    }
    const P = flatten(img, background(img)), L = lumaOf(P);
    if (filter === 'bw') {
      // Sauvola-style local threshold on the flattened page, with an anti-aliased transition
      const r = Math.max(8, Math.round(Math.max(w, h) / 90)), S = box(L, w, h, Math.max(1, R >> 1)), am = 1.1 + as;
      for (let i = 0; i < n; i++) { S[i] = Math.min(1, L[i] + (L[i] - S[i]) * am); }
      const M = box(S, w, h, r), Q = new Float32Array(n); for (let i = 0; i < n; i++) Q[i] = S[i] * S[i];
      const V = box(Q, w, h, r), g = 1 / (.17 / k);
      for (let i = 0, o = 0; i < n; i++, o += 4) {
        const sd = Math.sqrt(Math.max(0, V[i] - M[i] * M[i])), T = clamp(M[i] * (1 + .22 * (sd / .5 - 1)) + .035 - ab * .25, .3, .86);
        out[o] = out[o + 1] = out[o + 2] = ((S[i] - T) * g + .5) * 255; out[o + 3] = 255;
      }
      return { data: out, width: w, height: h };
    }
    const dp = darkPoint(L), cfg = {
      magic: { lo: Math.min(.3, dp * .85), hi: .9, sat: 1.35, sh: 1, gm: 1.12 },
      soft: { lo: Math.min(.08, dp * .4), hi: .97, sat: 1.05, sh: .35, gm: 1 },
      gray: { lo: Math.min(.28, dp * .8), hi: .92, sat: 0, sh: .9, gm: 1.08 }
    }[filter] || {}, B = box(L, w, h, R), am = cfg.sh + as * 1.4, g = 1 / (cfg.hi - cfg.lo), LUT = new Float32Array(1025);
    for (let i = 0; i <= 1024; i++) LUT[i] = Math.pow(i / 1024, cfg.gm);
    for (let i = 0, o = 0; i < n; i++, o += 4) {
      const l0 = L[i], e = am * (l0 - B[i]);
      const l = LUT[clamp((l0 + e - cfg.lo) * g, 0, 1) * 1024 | 0];
      for (let c = 0; c < 3; c++) {
        let ch = (P[c][i] - l0) * g * cfg.sat; if (cfg.sat > 1.2) { const a = Math.abs(ch); ch *= a < .03 ? 0 : a < .075 ? (a - .03) / .045 : 1; } // drop paper tint
        out[o + c] = fin(l + ch) * 255;
      }
      out[o + 3] = 255;
    }
    return { data: out, width: w, height: h };
  }

  /* The whole pipeline for one page. */
  const inset = q => { const x = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4, y = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4; return q.map(p => [p[0] + (x - p[0]) * .006, p[1] + (y - p[1]) * .006]); };
  function render(img, p, max) { // a hair inside the edge, so no sliver of table shows
    const q = p.quad ? inset(p.quad) : [[0, 0], [img.width - 1, 0], [img.width - 1, img.height - 1], [0, img.height - 1]];
    const [W, H] = p.quad ? outSize(q, img.width, img.height, max) : (() => { const k = Math.min(1, max / Math.max(img.width, img.height)); return [Math.round(img.width * k), Math.round(img.height * k)]; })();
    return enhance(rotate(warp(img, q, W, H), p.rot || 0), p.filter || 'magic', p.adj);
  }

  /* Clean copy for text recognition: grey, flattened, with table rules and stray edge lines erased. */
  function forText(img) {
    const { width: w, height: h } = img, o = enhance(img, 'gray'), d = o.data, n = w * h, dark = new Uint8Array(n), kill = new Uint8Array(n);
    for (let i = 0; i < n; i++) dark[i] = d[i * 4] < 165 ? 1 : 0;
    const run = (count, len, at, side, min) => { // long thin runs only: letters are short, solid areas are thick
      for (let a = 0; a < count; a++) { let s = 0, gap = 0, on = 0;
        for (let b = 0; b <= len; b++) {
          const hit = b < len && (dark[at(a, b)] || (a > 0 && dark[at(a - 1, b)]) || (a < count - 1 && dark[at(a + 1, b)]));
          if (hit) { if (!on) s = b; on++; gap = 0; } else if (on) { if (++gap > 3 || b === len) { const e = b - gap + 1; if (e - s >= min) for (let k = s; k < e; k++) for (let j = -2; j <= 2; j++) if (a + j >= 0 && a + j < count) kill[at(a + j, k)] = 1; on = 0; gap = 0; } }
        } }
    };
    const m = Math.round(Math.max(w, h) / 32);
    run(h, w, (y, x) => y * w + x, 0, m * 1.6 | 0); run(w, h, (x, y) => y * w + x, 0, m);
    for (let i = 0; i < n; i++) if (kill[i]) d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = 255;
    return o;
  }

  return { forText, shrink, box, detect, refine, trueRatio, outSize, warp, rotate, background, enhance, render, order, area };
})();

if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  let src = null, srcKey = null; // last source stays here so that slider moves need not resend it
  self.onmessage = e => {
    const { id, op, key, img, ...a } = e.data;
    try {
      if (img && key) { src = img; srcKey = key; }
      const im = img || (key === srcKey ? src : null);
      if (!im) return self.postMessage({ id, miss: true });
      if (op === 'detect') return self.postMessage({ id, out: CV.detect(im, a) });
      if (op === 'find') { // careful detection for a captured still
        const r = CV.detect(im, { size: 360, min: a.min }); if (r.quad) r.quad = CV.order(CV.refine(im, r.quad));
        return self.postMessage({ id, out: r });
      }
      if (op === 'refine') return self.postMessage({ id, out: CV.refine(im, a.quad) });
      if (op === 'render') { const r = CV.render(im, a.params, a.max); return self.postMessage({ id, out: r }, [r.data.buffer]); }
      if (op === 'text') { const r = CV.forText(im); return self.postMessage({ id, out: r }, [r.data.buffer]); }
      if (op === 'load') return self.postMessage({ id, out: true });
    } catch (err) { self.postMessage({ id, error: String(err && err.message || err) }); }
  };
}
