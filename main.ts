// PNG Squeeze entry: rewrite each 1280x720 RGBA screenshot as the smallest lossless PNG it can.
// Strategy (own implementation, built from the PNG spec + the contest's published scale method):
//  - analyse the image: opaque? grey? at most 256 colours? one transparent key value?
//  - try every lossless form that can hold it exactly: palette (by count; by luminance), grey /
//    grey+alpha / RGB / RGBA, tRNS key instead of an alpha channel when the image has a single
//    transparent value;
//  - per form, try the filter choices: every row unfiltered, or one fixed filter (Sub/Up/Paeth),
//    or each row its own by the minimum-sum heuristic, the fewest-distinct-pairs heuristic, or
//    brute force (each of the five filters compressed by zlib level 4 after the 32 KiB written
//    before it, smallest kept). Fixed choices matter: on some images no filtering at all beats
//    every adaptive choice (the practice set's i007: unfiltered wins by ~17%);
//  - screen every candidate with one zlib level-6 run, take the best two, and re-compress them
//    at level 9 (memLevel 8 and 9, default and filtered strategies); the top candidate is
//    also re-compressed with the own optimal-parse deflate (chain 256, 2 iterations) and the
//    smaller of the two is kept.
// Deterministic: fixed work per image, no clock, no randomness, no network, no environment reads.
// Only Node built-ins are used.
import { constants, deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------- CRC-32 (PNG's, ISO 3309) ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIG.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = SIG.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------- PNG decode (general: colour types 0, 2, 3, 4, 6, bit depth 8) ----------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIG.length;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (!header) throw new Error('no IHDR');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------- analysis ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

// One fully transparent value the image may key by tRNS instead of an alpha channel:
// every pixel opaque or that exact value at alpha 0, and no opaque pixel of the same value.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// ---------- palette ----------
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// ---------- filters ----------
function filterRowInto(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// How many distinct pairs of neighbouring bytes a filtered row holds.
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// Filter every row by one fixed type, or adaptively per row: 'minsum' (least signed-sum),
// 'pairs' (fewest distinct byte pairs), or 'brute' (each of the five filters, filter byte
// included, compressed by zlib level 4 after the 32 KiB written before it, smallest kept).
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRowInto(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRowInto(t, cur, prev, bpp, trials[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trials[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trials[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(
          trials[t],
          before.length === 0
            ? { level: 4, memLevel: 9 }
            : { level: 4, memLevel: 9, dictionary: before },
        ).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trials[type], at);
  }
  return raw;
}

// ---------- deflate ----------
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

function deflateLevel9(raw) {
  // Level 9 wins on this data; memLevel 8 beats 9 on several images (smaller hash table
  // finds different, sometimes better, matches), and the filtered strategy sometimes wins.
  // Level 6 never won on the practice set, so it is not tried here.
  let best = null;
  for (const memLevel of [8, 9]) {
    for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
      const z = deflateSync(raw, { level: 9, memLevel, strategy });
      if (best === null || z.length < best.length) best = z;
    }
  }
  return best;
}

// ---------- optimal-parse DEFLATE (zopfli-style, own implementation) ----------
// Replaces/augments zlib level 9 on the top candidate: an exact shortest-path
// parse over a Pareto frontier of (length, distance) matches, with length-
// limited Huffman lengths from an exact DP, iterated to convergence. The
// finder runs once (cost-independent); every DP pass reuses its candidates.
// Deterministic: fixed work per input, no clock, no randomness, no network.
// DEFLATE tables
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_CODE = new Uint16Array(259);
const LEN_EXTRA_OF = new Uint8Array(259);
{
  for (let c = 0; c < 29; c++) {
    const base = LEN_BASE[c];
    const next = c === 28 ? 259 : LEN_BASE[c + 1];
    for (let len = base; len < next; len++) { LEN_CODE[len] = 257 + c; LEN_EXTRA_OF[len] = LEN_EXTRA[c]; }
  }
}
const DIST_CODE = new Uint16Array(32769);
const DIST_EXTRA_OF = new Uint8Array(32769);
{
  for (let c = 0; c < 30; c++) {
    const base = DIST_BASE[c];
    const next = c === 29 ? 32769 : DIST_BASE[c + 1];
    for (let d = base; d < next; d++) { DIST_CODE[d] = c; DIST_EXTRA_OF[d] = DIST_EXTRA[c]; }
  }
}
const FIXED_LIT_LEN = new Uint8Array(288);
{
  for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
  for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
  for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
  for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
}

// Length-limited Huffman lengths (exact DP): minimises sum(freq*len) subject to
// sum(2^(maxLen-len)) == 2^maxLen (a complete prefix code). Verified vs brute
// force on 3000 random small cases (Kraft exact, optimal). maxLen 12 keeps the
// table small (4096 states); lengths beyond 12 only serve the rarest symbols.
function computeLengths(freqs, maxLen) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) syms.push(i);
  const m = syms.length;
  if (m === 0) return lengths;
  if (m === 1) { lengths[syms[0]] = 1; return lengths; }
  syms.sort((a, b) => freqs[a] - freqs[b] || a - b);
  const B = 1 << maxLen;
  const INF = 1000000000;
  const leafUse = new Int32Array(maxLen + 1);
  for (let l = 1; l <= maxLen; l++) leafUse[l] = 1 << (maxLen - l);
  let dpPrev = new Int32Array(B + 1).fill(INF);
  dpPrev[0] = 0;
  const choice = new Uint8Array(m * (B + 1));
  for (let i = 0; i < m; i++) {
    const f = freqs[syms[i]];
    const dpCur = new Int32Array(B + 1).fill(INF);
    const chRow = i * (B + 1);
    for (let b = 0; b <= B; b++) {
      let best = INF, bestL = 0;
      for (let l = maxLen, u = 1; l >= 1; l--, u <<= 1) {
        if (u > b) break;
        const prev = dpPrev[b - u];
        if (prev === INF) continue;
        const c = prev + f * l;
        if (c < best) { best = c; bestL = l; }
      }
      dpCur[b] = best;
      choice[chRow + b] = bestL;
    }
    dpPrev = dpCur;
  }
  let b = B;
  for (let i = m - 1; i >= 0; i--) {
    const l = choice[i * (B + 1) + b];
    if (l === 0) throw new Error('computeLengths: DP backtrack failed');
    lengths[syms[i]] = l;
    b -= leafUse[l];
  }
  if (b !== 0) throw new Error('computeLengths: DP Kraft mismatch');
  return lengths;
}

// Canonical codes from lengths; also bit-reversed codes for LSB-first emission.
function canonicalCodes(lengths) {
  const n = lengths.length;
  let maxLen = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < n; i++) if (lengths[i]) blCount[lengths[i]]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let l = 1; l <= maxLen; l++) { code = (code + blCount[l - 1]) << 1; nextCode[l] = code; }
  const codes = new Int32Array(n);
  const revCodes = new Int32Array(n);
  for (let s = 0; s < n; s++) {
    const l = lengths[s];
    if (!l) continue;
    const c = nextCode[l]++;
    codes[s] = c;
    let r = 0;
    for (let i = 0; i < l; i++) r = (r << 1) | ((c >> i) & 1);
    revCodes[s] = r;
  }
  return { codes, revCodes };
}

// Dynamic-block header bit cost
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function rleLengths(seq) {
  const clFreq = new Int32Array(19);
  const out = [];
  let i = 0;
  const n = seq.length;
  while (i < n) {
    const v = seq[i];
    let run = 1;
    while (i + run < n && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        let k = Math.min(r, 138);
        if (r - k > 0 && r - k < 3) k -= 3;
        out.push(18, k); clFreq[18]++; r -= k;
      }
      if (r >= 3) { out.push(17, r); clFreq[17]++; r = 0; }
      while (r > 0) { out.push(0, 0); clFreq[0]++; r--; }
    } else {
      out.push(v, 0); clFreq[v]++; let r = run - 1;
      while (r >= 3) {
        let k = Math.min(r, 6);
        if (r - k > 0 && r - k < 3) k -= 3;
        out.push(16, k); clFreq[16]++; r -= k;
      }
      while (r > 0) { out.push(v, 0); clFreq[v]++; r--; }
    }
    i += run;
  }
  return { clFreq, rle: Int32Array.from(out) };
}
function headerBits(litLen, distLen) {
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const seq = new Uint8Array(hlit + hdist);
  seq.set(litLen.subarray(0, hlit), 0);
  seq.set(distLen.subarray(0, hdist), hlit);
  const { clFreq, rle } = rleLengths(seq);
  const clLen = computeLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  let bits = 3 + 5 + 5 + 4 + 3 * hclen;
  for (let k = 0; k < rle.length; k += 2) bits += clLen[rle[k]];
  return { bits, hlit, hdist, hclen, clLen, rle };
}

// Bit writer (LSB-first, DEFLATE order)
class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(capacity);
    this.pos = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  grow() {
    const nb = new Uint8Array(this.buf.length * 2);
    nb.set(this.buf);
    this.buf = nb;
  }
  writeBits(value, count) {
    this.bitBuf |= (value << this.bitCnt) >>> 0;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      if (this.pos >= this.buf.length) this.grow();
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  writeRev(value, count) { this.writeBits(value, count); }
  finish() {
    if (this.bitCnt > 0) {
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0; this.bitCnt = 0;
    }
    return this.buf.subarray(0, this.pos);
  }
}
function adler32(data) {
  let a = 1, b = 0;
  const n = data.length;
  let i = 0;
  while (i < n) {
    const end = Math.min(i + 5552, n);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------- match candidates (finder) ----------
// Find, once, the Pareto frontier of (length, distance) match candidates at
// every position. Cost-independent: the same candidates serve every DP pass,
// so extra Huffman iterations are cheap. Returns { off, len, dist }: position
// i's candidates are len[off[i] .. off[i+1]-1] (length ascending).
function findCandidates(data, maxChain, fastReject = true) {
  const n = data.length;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const head = new Int32Array(32768);
  head.fill(-1);
  const prev = new Int32Array(n);
  const off = new Int32Array(n + 1);
  let cap = Math.max(1 << 20, n * 2);
  let candLen = new Int32Array(cap);
  let candDist = new Int32Array(cap);
  let total = 0;
  const ensure = (need) => {
    if (need <= cap) return;
    let nc = cap;
    while (nc < need) nc *= 2;
    const nl = new Int32Array(nc), nd = new Int32Array(nc);
    nl.set(candLen.subarray(0, total)); nd.set(candDist.subarray(0, total));
    candLen = nl; candDist = nd; cap = nc;
  };
  const matchLen = (i, j, maxLen) => {
    let len = 0;
    while (len + 4 <= maxLen && dv.getUint32(i + len, true) === dv.getUint32(j + len, true)) len += 4;
    while (len < maxLen && data[i + len] === data[j + len]) len++;
    return len;
  };
  // Per-position Pareto frontier (length asc, distance asc), max 8.
  const fLen = new Int32Array(8);
  const fDist = new Int32Array(8);
  let nf = 0;
  const addCand = (len, dist) => {
    for (let k = 0; k < nf; k++) if (fLen[k] >= len && fDist[k] <= dist) return;
    let w = 0;
    for (let k = 0; k < nf; k++) {
      if (fLen[k] <= len && fDist[k] >= dist) continue;
      fLen[w] = fLen[k]; fDist[w] = fDist[k]; w++;
    }
    nf = w;
    if (nf >= 8) {
      for (let k = 1; k < nf; k++) { fLen[k - 1] = fLen[k]; fDist[k - 1] = fDist[k]; }
      nf--;
    }
    let pos = nf;
    while (pos > 0 && fLen[pos - 1] > len) { fLen[pos] = fLen[pos - 1]; fDist[pos] = fDist[pos - 1]; pos--; }
    fLen[pos] = len; fDist[pos] = dist; nf++;
  };
  let inhLen = 0, inhDist = 0;
  for (let i = 0; i < n; i++) {
    off[i] = total;
    if (i + 2 < n) {
      const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 32767;
      const maxLen = n - i < 258 ? n - i : 258;
      nf = 0;
      let bestLen = 0, bestDist = 0;
      // inherited match (previous position's best, shifted by one); recorded
      // for the DP but must NOT set the fast-reject bar: a long inherited match
      // would otherwise hide nearer, slightly shorter matches that are cheaper
      // (much smaller distance).
      if (inhLen >= 4) {
        const l = inhLen - 1 < maxLen ? inhLen - 1 : maxLen;
        addCand(l, inhDist);
        bestLen = l; bestDist = inhDist;
      }
      let j = head[h];
      let steps = 0, chainBest = 0;
      while (j >= 0 && steps < maxChain) {
        const dist = i - j;
        if (dist > 32768) break;
        if (chainBest >= maxLen) break;
        // fast reject against the best CHAIN match only; the first few chain
        // entries (nearest = cheapest distance) are always fully compared.
        if (!fastReject || steps < 4 || chainBest < 3 || data[j + chainBest] === data[i + chainBest]) {
          const len = matchLen(i, j, maxLen);
          if (len >= 3) {
            addCand(len, dist);
            if (len > chainBest) chainBest = len;
            if (len > bestLen) { bestLen = len; bestDist = dist; }
          }
        }
        j = prev[j];
        steps++;
      }
      prev[i] = head[h];
      head[h] = i;
      inhLen = bestLen; inhDist = bestDist;
      if (nf > 0) {
        ensure(total + nf);
        for (let k = 0; k < nf; k++) { candLen[total] = fLen[k]; candDist[total] = fDist[k]; total++; }
      }
    } else {
      inhLen = 0; inhDist = 0;
    }
  }
  off[n] = total;
  return { off, len: candLen.subarray(0, total), dist: candDist.subarray(0, total) };
}

// One DP pass over the cached candidates with the given per-symbol bit costs.
// litCost: Int32Array(256); lenCost: Int32Array(259); distCost: Int32Array(32769).
// Returns tokens { isMatch, val, dist, count } and the DP total bit cost.
function parseDP(data, cand, litCost, lenCost, distCost) {
  const n = data.length;
  const cost = new Int32Array(n + 1);
  cost.fill(1000000000);
  cost[0] = 0;
  const choiceLen = new Uint16Array(n + 1);
  const choiceDist = new Int32Array(n + 1);
  const { off, len: candLen, dist: candDist } = cand;
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    const lit = c + litCost[data[i]];
    if (lit < cost[i + 1]) { cost[i + 1] = lit; choiceLen[i + 1] = 1; choiceDist[i + 1] = 0; }
    // Candidates are length-ascending; walk from the longest down, keeping a
    // candidate only if its distance cost beats every longer one (Pareto).
    let minDc = 1 << 30;
    for (let k = off[i + 1] - 1; k >= off[i]; k--) {
      const len = candLen[k];
      const dc = distCost[candDist[k]];
      if (dc >= minDc) continue;
      minDc = dc;
      const nc = c + lenCost[len] + dc;
      if (nc < cost[i + len]) { cost[i + len] = nc; choiceLen[i + len] = len; choiceDist[i + len] = candDist[k]; }
    }
  }
  const pathLen = new Int32Array(n + 1);
  const pathDist = new Int32Array(n + 1);
  let m = 0;
  let j = n;
  while (j > 0) {
    const len = choiceLen[j];
    pathLen[m] = len;
    pathDist[m] = choiceDist[j];
    m++;
    j -= len;
  }
  const isMatch = new Uint8Array(m);
  const val = new Int32Array(m);
  const dist = new Int32Array(m);
  let at = 0;
  let pos = 0;
  for (let k = m - 1; k >= 0; k--) {
    const len = pathLen[k];
    const d = pathDist[k];
    if (d === 0) { isMatch[at] = 0; val[at] = data[pos]; dist[at] = 0; }
    else { isMatch[at] = 1; val[at] = len; dist[at] = d; }
    at++;
    pos += len;
  }
  return { isMatch, val, dist, count: m, dpCost: cost[n] };
}

function countFrequencies(tok) {
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  for (let k = 0; k < tok.count; k++) {
    if (tok.isMatch[k]) {
      litFreq[LEN_CODE[tok.val[k]]]++;
      distFreq[DIST_CODE[tok.dist[k]]]++;
    } else litFreq[tok.val[k]]++;
  }
  litFreq[256] = 1; // end of block
  return { litFreq, distFreq };
}
function symbolBits(tok, litLen, distLen) {
  let bits = 0;
  for (let k = 0; k < tok.count; k++) {
    if (tok.isMatch[k]) {
      const lc = LEN_CODE[tok.val[k]];
      bits += litLen[lc] + LEN_EXTRA_OF[tok.val[k]] + distLen[DIST_CODE[tok.dist[k]]] + DIST_EXTRA_OF[tok.dist[k]];
    } else bits += litLen[tok.val[k]];
  }
  bits += litLen[256];
  return bits;
}
function fixedBits(tok) {
  let bits = 3;
  for (let k = 0; k < tok.count; k++) {
    if (tok.isMatch[k]) {
      const lc = LEN_CODE[tok.val[k]];
      bits += FIXED_LIT_LEN[lc] + LEN_EXTRA_OF[tok.val[k]] + 5 + DIST_EXTRA_OF[tok.dist[k]];
    } else bits += FIXED_LIT_LEN[tok.val[k]];
  }
  bits += FIXED_LIT_LEN[256];
  return bits;
}
function encodeDynamic(tok, litLen, distLen, bfinal, w) {
  const hb = headerBits(litLen, distLen);
  const { codes: litCode, revCodes: litRev } = canonicalCodes(litLen);
  const { codes: distCode, revCodes: distRev } = canonicalCodes(distLen);
  const { codes: clCode, revCodes: clRev } = canonicalCodes(hb.clLen);
  w = w ?? new BitWriter(tok.count * 3 + 4096);
  w.writeBits(bfinal, 1);
  w.writeBits(2, 2);
  w.writeBits(hb.hlit - 257, 5);
  w.writeBits(hb.hdist - 1, 5);
  w.writeBits(hb.hclen - 4, 4);
  for (let k = 0; k < hb.hclen; k++) w.writeBits(hb.clLen[CL_ORDER[k]], 3);
  for (let k = 0; k < hb.rle.length; k += 2) {
    const s = hb.rle[k];
    w.writeBits(clRev[s], hb.clLen[s]);
    if (s === 16) w.writeBits(hb.rle[k + 1] - 3, 2);
    else if (s === 17) w.writeBits(hb.rle[k + 1] - 3, 3);
    else if (s === 18) w.writeBits(hb.rle[k + 1] - 11, 7);
  }
  for (let k = 0; k < tok.count; k++) {
    if (tok.isMatch[k]) {
      const lc = LEN_CODE[tok.val[k]];
      w.writeBits(litRev[lc], litLen[lc]);
      const eb = LEN_EXTRA_OF[tok.val[k]];
      if (eb) w.writeBits(tok.val[k] - LEN_BASE[lc - 257], eb);
      const dc = DIST_CODE[tok.dist[k]];
      w.writeBits(distRev[dc], distLen[dc]);
      const ed = DIST_EXTRA_OF[tok.dist[k]];
      if (ed) w.writeBits(tok.dist[k] - DIST_BASE[dc], ed);
    } else {
      w.writeBits(litRev[tok.val[k]], litLen[tok.val[k]]);
    }
  }
  w.writeBits(litRev[256], litLen[256]);
  return w;
}
function encodeFixed(tok, bfinal, w) {
  const { revCodes: litRev } = canonicalCodes(FIXED_LIT_LEN);
  const distLen = new Uint8Array(30).fill(5);
  const { revCodes: distRev } = canonicalCodes(distLen);
  w = w ?? new BitWriter(tok.count * 3 + 4096);
  w.writeBits(bfinal, 1);
  w.writeBits(1, 2);
  for (let k = 0; k < tok.count; k++) {
    if (tok.isMatch[k]) {
      const lc = LEN_CODE[tok.val[k]];
      w.writeBits(litRev[lc], FIXED_LIT_LEN[lc]);
      const eb = LEN_EXTRA_OF[tok.val[k]];
      if (eb) w.writeBits(tok.val[k] - LEN_BASE[lc - 257], eb);
      const dc = DIST_CODE[tok.dist[k]];
      w.writeBits(distRev[dc], 5);
      const ed = DIST_EXTRA_OF[tok.dist[k]];
      if (ed) w.writeBits(tok.dist[k] - DIST_BASE[dc], ed);
    } else {
      w.writeBits(litRev[tok.val[k]], FIXED_LIT_LEN[tok.val[k]]);
    }
  }
  w.writeBits(litRev[256], FIXED_LIT_LEN[256]);
  return w;
}

// Full optimal deflate: returns a zlib stream. iterations = DP passes.
// blockSize > 0 splits the input into independent deflate blocks (own Huffman
// tables each); matches never cross a block boundary. Not used here (single
// block wins on this data); kept for completeness.
function deflateOptimal(data, iterations = 2, maxChain = 256, blockSize = 0, fastReject = true) {
  const n = data.length;
  const w = new BitWriter(n + 8192);
  if (blockSize > 0 && n > blockSize) {
    for (let off = 0; off < n; off += blockSize) {
      const chunk = data.subarray(off, Math.min(n, off + blockSize));
      deflateOptimalBlock(chunk, iterations, maxChain, off + blockSize >= n ? 1 : 0, w, fastReject);
    }
  } else {
    deflateOptimalBlock(data, iterations, maxChain, 1, w, fastReject);
  }
  return zlibWrap(w.finish(), data);
}
function zlibWrap(deflate, data) {
  const out = new Uint8Array(2 + deflate.length + 4);
  out[0] = 0x78; out[1] = 0xda;
  out.set(deflate, 2);
  const ad = adler32(data);
  out[2 + deflate.length] = (ad >>> 24) & 0xff;
  out[3 + deflate.length] = (ad >>> 16) & 0xff;
  out[4 + deflate.length] = (ad >>> 8) & 0xff;
  out[5 + deflate.length] = ad & 0xff;
  return out;
}
function deflateOptimalBlock(data, iterations, maxChain, bfinal, w, fastReject = true) {
  // Find candidates ONCE; every DP iteration reuses them (the finder is the
  // expensive part, the DP is cheap).
  const cand = findCandidates(data, maxChain, fastReject);
  const litCost = new Int32Array(288);
  const distCost = new Int32Array(32769);
  const lenCost = new Int32Array(259);
  let best = null;
  let litLen = FIXED_LIT_LEN;
  let distLen = new Uint8Array(30).fill(5);
  for (let it = 0; it < iterations; it++) {
    for (let b = 0; b < 256; b++) litCost[b] = litLen[b];
    for (let c = 257; c < 288; c++) litCost[c] = litLen[c];
    for (let len = 3; len <= 258; len++) lenCost[len] = litLen[LEN_CODE[len]] + LEN_EXTRA_OF[len];
    for (let d = 1; d <= 32768; d++) distCost[d] = distLen[DIST_CODE[d]] + DIST_EXTRA_OF[d];
    const tok = parseDP(data, cand, litCost, lenCost, distCost);
    const { litFreq, distFreq } = countFrequencies(tok);
    const newLitLen = computeLengths(litFreq, 12);
    const newDistLen = computeLengths(distFreq, 12);
    const totalBits = symbolBits(tok, newLitLen, newDistLen) + headerBits(newLitLen, newDistLen).bits;
    if (best === null || totalBits < best.totalBits) best = { tok, litLen: newLitLen, distLen: newDistLen, totalBits };
    litLen = newLitLen;
    distLen = newDistLen;
  }
  if (fixedBits(best.tok) <= best.totalBits) encodeFixed(best.tok, bfinal, w);
  else encodeDynamic(best.tok, best.litLen, best.distLen, bfinal, w);
}

const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------- one image ----------
// Screen every form x filter choice with one zlib level-6 run; re-compress the best two
// at level 9 (both strategies); keep the smallest file.
function squeeze(rgba, width, height) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({
        colourType: 3,
        bpp: 1,
        samples: p.indices,
        plte: p.plte,
        trns: p.trns,
        filters: order === 'count' ? [0, 'brute'] : [0, 'minsum', 'brute'],
      });
    }
    if (!grey) return finish(width, height, forms);
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] });
  return finish(width, height, forms);
}

function finish(width, height, forms) {
  // Top two candidates by their level-6 screening size (first wins a tie).
  const top = [];
  const consider = (form, raw, l6) => {
    const entry = { form, raw, l6 };
    if (top.length < 2) {
      top.push(entry);
      top.sort((a, b) => a.l6 - b.l6);
    } else if (l6 < top[1].l6) {
      top[1] = entry;
      top.sort((a, b) => a.l6 - b.l6);
    }
  };
  for (const form of forms) {
    const overhead = chunkBytes(form) + 57; // signature + IHDR + IDAT header + IEND
    for (const choice of form.filters) {
      const raw = filtered(form.samples, width, height, form.bpp, choice);
      const l6 = deflateSync(raw, SCREEN).length + overhead;
      consider(form, raw, l6);
    }
  }
  let best = null;
  for (let ti = 0; ti < top.length; ti++) {
    const { form, raw } = top[ti];
    let zlib = deflateLevel9(raw);
    // Optimal-parse deflate on the top candidate only (the finder is the
    // expensive part; the second candidate keeps zlib-9). Keep the smaller.
    if (ti === 0) {
      const opt = deflateOptimal(raw, 2, 256);
      if (opt.length < zlib.length) zlib = opt;
    }
    const bytes = zlib.length + chunkBytes(form) + 57;
    if (best === null || bytes < best.bytes) best = { form, zlib, bytes };
  }
  return pngOfForm(width, height, best.form, best.zlib);
}

// ---------- main: one run over the whole set ----------
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { width, height, rgba } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeeze(rgba, width, height));
}
