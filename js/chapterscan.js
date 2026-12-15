// v0.5.27: automatic chapter detection for audiobooks that have no usable chapter markers (pure logic + the chunked audio scanner; the UI is chapterui.js).
//  scan  : decode the audio in small chunks (Web Audio, 8 kHz), keep only a 10-per-second loudness envelope, throw the PCM away, then find silences.
//  match : with a linked ebook, pick the silences whose spacing best fits the ebook's chapter sizes (dynamic programming); without one, the longest gaps ~10–40 min apart.
export const HOP = 0.1;            // seconds per envelope frame
export const MIN_GAP = 1.2, SOFT_GAP = 0.8;
export class ScanError extends Error { constructor(m, code) { super(m); this.code = code || 'scan'; } }
export class Cancelled extends Error { constructor() { super('cancelled'); this.code = 'cancelled'; } }
const nap = () => new Promise((r) => setTimeout(r, 0));
const CHUNK_SEC = () => +globalThis.__chapterChunkSec || 300;          // test hook: smaller chunks
const CHUNK_DELAY = () => +globalThis.__chapterChunkDelay || 0;        // test hook: slow motion, so Cancel can be tested

/* ---------------- envelope from decoded audio ---------------- */
function addEnvelope(env, buf, t0) {
  const n = buf.length, ch = buf.numberOfChannels, hopS = Math.round(buf.sampleRate * HOP); const base = Math.round(t0 / HOP);
  const chans = []; for (let c = 0; c < ch; c++) chans.push(buf.getChannelData(c));
  const frames = Math.floor(n / hopS);
  for (let f = 0; f < frames; f++) {
    let s = 0; const a = f * hopS, b = a + hopS;
    for (let c = 0; c < ch; c++) { const d = chans[c]; let q = 0; for (let i = a; i < b; i++) q += d[i] * d[i]; s += q; }
    const rms = Math.sqrt(s / (hopS * ch)); const idx = base + f; if (idx >= 0 && idx < env.length) env[idx] = rms * rms;   // v0.5.28: linear power; findGaps smooths it over time first
  }
}
let dctx = null;
const decode = async (ab) => { dctx = dctx || new OfflineAudioContext(1, 1, 8000); return dctx.decodeAudioData(ab); };

/* ---------------- MP3: walk the frames so chunks start and end on frame boundaries ---------------- */
const BR = { 13: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], 12: [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384], 23: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160] };
const SR = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
function mp3Header(u, i) {
  if (i + 4 > u.length || u[i] !== 0xff || (u[i + 1] & 0xe0) !== 0xe0) return null;
  const ver = (u[i + 1] >> 3) & 3, layer = (u[i + 1] >> 1) & 3, bi = u[i + 2] >> 4, si = (u[i + 2] >> 2) & 3, pad = (u[i + 2] >> 1) & 1;
  if (ver === 1 || layer === 0 || layer === 3 || bi === 0 || bi === 15 || si === 3) return null;   // layer 1 is not supported (never used for audiobooks)
  const sr = SR[ver][si]; const table = ver === 3 ? BR[layer === 1 ? 13 : 12] : BR[23]; const br = table[bi] * 1000;
  const len = layer === 1 && ver !== 3 ? Math.floor((72 * br) / sr) + pad : Math.floor((144 * br) / sr) + pad;
  const spf = layer === 1 && ver !== 3 ? 576 : 1152; return { len, sr, spf, br };
}
const validAt = (u, i) => { const a = mp3Header(u, i); if (!a) return null; const j = i + a.len; if (j + 4 <= u.length) { const b = mp3Header(u, j); if (!b || b.sr !== a.sr) return null; } return a; };
async function mp3Start(blob) {
  const head = new Uint8Array(await blob.slice(0, 10).arrayBuffer());
  if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) return 10 + ((head[6] & 0x7f) << 21 | (head[7] & 0x7f) << 14 | (head[8] & 0x7f) << 7 | (head[9] & 0x7f)) + (head[5] & 0x10 ? 10 : 0);
  return 0;
}
/** One chunk of whole frames starting at byte pos (≈ maxSec of audio). Returns { end, sec, blob } or null at the end of the audio. */
async function mp3Chunk(blob, pos, maxSec) {
  const want = Math.min(blob.size - pos, Math.ceil(maxSec * 40000) + 70000); if (want < 200) return null;
  const u = new Uint8Array(await blob.slice(pos, pos + want).arrayBuffer()); const atEnd = pos + want >= blob.size;
  let i = 0; while (i < u.length - 4 && !validAt(u, i)) i++; if (i >= u.length - 4) return null;
  const first = i; let sec = 0; let last = i;
  for (;;) {
    const hd = i + 4 <= u.length ? mp3Header(u, i) : null;
    if (!hd) { // junk or the end: try to resync a little, else stop
      let k = i; const lim = Math.min(u.length - 4, i + 4096); while (k < lim && !validAt(u, k)) k++; if (k >= lim) break; i = k; continue; }
    if (i + hd.len > u.length) break;                  // incomplete frame at the end of this window
    i += hd.len; last = i; sec += hd.spf / hd.sr; if (sec >= maxSec) break;
  }
  if (last <= first) return null;
  return { end: pos + last, sec, blob: blob.slice(pos + first, pos + last), done: atEnd && last >= u.length - 4 };
}

/* ---------------- MP4 / M4A / M4B: read the sample table, rebuild ADTS-framed AAC chunks Web Audio can decode ---------------- */
const rd32 = (d, o) => d.getUint32(o), tag = (d, o) => String.fromCharCode(d.getUint8(o), d.getUint8(o + 1), d.getUint8(o + 2), d.getUint8(o + 3));
function boxes(d, start, end) { const out = []; let o = start; while (o + 8 <= end) { let size = rd32(d, o); const type = tag(d, o + 4); let hdr = 8; if (size === 1) { size = Number(d.getBigUint64(o + 8)); hdr = 16; } else if (size === 0) size = end - o; if (size < hdr || o + size > end) break; out.push({ type, start: o + hdr, end: o + size }); o += size; } return out; }
const kid = (d, b, type) => boxes(d, b.start, b.end).find((x) => x.type === type);
async function mp4Info(blob) {
  let off = 0, moov = null;
  while (off + 8 <= blob.size) {
    const h = new DataView(await blob.slice(off, off + 16).arrayBuffer()); let size = h.getUint32(0); const type = tag(h, 4); let hdr = 8; if (size === 1) { size = Number(h.getBigUint64(8)); hdr = 16; } else if (size === 0) size = blob.size - off;
    if (size < hdr) break; if (type === 'moov') { moov = { start: off + hdr, size: size - hdr }; break; } off += size;
  }
  if (!moov) throw new ScanError('Can’t read this file’s layout', 'mp4');
  if (moov.size > 200 * 1024 * 1024) throw new ScanError('This file’s index is too big to scan', 'mp4');
  const d = new DataView(await blob.slice(moov.start, moov.start + moov.size).arrayBuffer()); const root = { start: 0, end: moov.size };
  for (const trak of boxes(d, root.start, root.end).filter((b) => b.type === 'trak')) {
    const mdia = kid(d, trak, 'mdia'); if (!mdia) continue; const hdlr = kid(d, mdia, 'hdlr'); if (!hdlr || tag(d, hdlr.start + 8) !== 'soun') continue;
    const mdhd = kid(d, mdia, 'mdhd'); const v1 = d.getUint8(mdhd.start) === 1; const timescale = rd32(d, mdhd.start + (v1 ? 20 : 12)); const dur = v1 ? Number(d.getBigUint64(mdhd.start + 24)) : rd32(d, mdhd.start + 16);
    const stbl = kid(d, kid(d, mdia, 'minf'), 'stbl'); const stsd = kid(d, stbl, 'stsd'), stsz = kid(d, stbl, 'stsz'), stsc = kid(d, stbl, 'stsc'), stco = kid(d, stbl, 'stco') || kid(d, stbl, 'co64');
    if (!stsd || !stsz || !stsc || !stco) throw new ScanError('Can’t read this file’s layout', 'mp4');
    // AudioSpecificConfig from the esds box
    const bytes = new Uint8Array(d.buffer, stsd.start, stsd.end - stsd.start); let e = -1; for (let i = 0; i + 4 < bytes.length; i++) if (bytes[i] === 0x65 && bytes[i + 1] === 0x73 && bytes[i + 2] === 0x64 && bytes[i + 3] === 0x73) { e = i + 4; break; }
    if (e < 0) throw new ScanError('This file’s audio isn’t AAC, so it can’t be scanned', 'codec'); let p = e + 4; let asc = null;
    const len = () => { let l = 0; for (let k = 0; k < 4; k++) { const b = bytes[p++]; l = (l << 7) | (b & 0x7f); if (!(b & 0x80)) break; } return l; };
    while (p < bytes.length) { const t = bytes[p++]; len(); if (t === 3) p += 3; else if (t === 4) { if (bytes[p] !== 0x40) throw new ScanError('This file’s audio isn’t AAC, so it can’t be scanned', 'codec'); p += 13; } else if (t === 5) { const l = bytes[p - 1]; asc = bytes.slice(p, p + 2 + (l > 2 ? 3 : 0)); break; } else break; }
    if (!asc || asc.length < 2) throw new ScanError('Can’t read this file’s audio settings', 'codec');
    let aot = asc[0] >> 3, fi = ((asc[0] & 7) << 1) | (asc[1] >> 7), ch = (asc[1] >> 3) & 15; if (aot === 5 || aot === 29) aot = 2; if (fi === 15 || aot > 4 || !ch) throw new ScanError('Unusual AAC settings, can’t scan', 'codec');
    // sample table
    const count = rd32(d, stsz.start + 8), fixed = rd32(d, stsz.start + 4); const sizes = new Uint32Array(count); for (let i = 0; i < count; i++) sizes[i] = fixed || rd32(d, stsz.start + 12 + i * 4);
    const nStsc = rd32(d, stsc.start + 4); const sc = []; for (let i = 0; i < nStsc; i++) sc.push([rd32(d, stsc.start + 8 + i * 12), rd32(d, stsc.start + 12 + i * 12)]);
    const nCo = rd32(d, stco.start + 4); const big = stco.type === 'co64'; const offs = new Float64Array(count); let s = 0, si = 0;
    for (let c = 0; c < nCo && s < count; c++) { while (si + 1 < sc.length && sc[si + 1][0] <= c + 1) si++; let o = big ? Number(d.getBigUint64(stco.start + 8 + c * 8)) : rd32(d, stco.start + 8 + c * 4); for (let k = 0; k < sc[si][1] && s < count; k++) { offs[s] = o; o += sizes[s]; s++; } }
    return { aot, fi, ch, count, sizes, offs, duration: dur / timescale };
  }
  throw new ScanError('No audio track found in this file', 'mp4');
}
async function mp4Chunk(blob, info, s0, s1) {
  const parts = []; let total = 0; for (let s = s0; s < s1; s++) total += info.sizes[s] + 7;
  const out = new Uint8Array(total); let w = 0; let s = s0;
  while (s < s1) {   // contiguous samples are read with one slice
    let e = s + 1; while (e < s1 && info.offs[e] === info.offs[e - 1] + info.sizes[e - 1]) e++;
    const buf = new Uint8Array(await blob.slice(info.offs[s], info.offs[e - 1] + info.sizes[e - 1]).arrayBuffer()); let r = 0;
    for (let k = s; k < e; k++) { const n = info.sizes[k] + 7; out[w] = 0xff; out[w + 1] = 0xf1; out[w + 2] = ((info.aot - 1) << 6) | (info.fi << 2) | (info.ch >> 2); out[w + 3] = ((info.ch & 3) << 6) | (n >> 11); out[w + 4] = (n >> 3) & 0xff; out[w + 5] = ((n & 7) << 5) | 0x1f; out[w + 6] = 0xfc; out.set(buf.subarray(r, r + info.sizes[k]), w + 7); w += n; r += info.sizes[k]; }
    s = e;
  }
  parts.push(out); return out;
}

/* ---------------- scanning one track ---------------- */
const kindOf = (blob, name, type) => { const n = (name || '').toLowerCase(), t = (type || blob.type || '').toLowerCase(); if (/mp3|mpeg/.test(t) || /\.mp3$/.test(n)) return 'mp3'; if (/mp4|m4a|m4b|aac/.test(t) || /\.(m4a|m4b|mp4)$/.test(n)) return 'mp4'; return 'other'; };
/** Fills env (Float32Array of dB, one value per HOP) for one track starting at global time t0. ctl: { cancelled, progress(sec) }. */
async function scanTrack(blob, tr, env, t0, ctl) {
  const step = async (sec) => { if (ctl.cancelled) throw new Cancelled(); ctl.progress(sec); const d = CHUNK_DELAY(); await (d ? new Promise((r) => setTimeout(r, d)) : nap()); if (ctl.cancelled) throw new Cancelled(); };
  const kind = kindOf(blob, tr.name, tr.type); const CH = CHUNK_SEC();
  if (kind === 'mp3') {
    let pos = await mp3Start(blob), t = 0;
    for (;;) { const c = await mp3Chunk(blob, pos, CH); if (!c) break; let buf; try { buf = await decode(await c.blob.arrayBuffer()); } catch { throw new ScanError('This device couldn’t decode part of “' + (tr.title || tr.name) + '”', 'decode'); }
      addEnvelope(env, buf, t0 + t); t += c.sec; pos = c.end; await step(t); if (c.done) break; }
    return t;
  }
  if (kind === 'mp4') {
    const info = await mp4Info(blob); const tpf = info.duration / info.count; const per = Math.max(50, Math.round(CH / tpf)); let t = 0;
    for (let s = 0; s < info.count; s += per) { const e = Math.min(info.count, s + per); const adts = await mp4Chunk(blob, info, s, e); let buf; try { buf = await decode(adts.buffer); } catch { throw new ScanError('This device couldn’t decode part of “' + (tr.title || tr.name) + '”', 'decode'); }
      addEnvelope(env, buf, t0 + s * tpf); t = e * tpf; await step(t); }
    return info.duration;
  }
  // other formats can't be cut safely: decode whole, but only when that fits in memory (8 kHz stereo float ≈ 64 KB per second)
  const est = tr.duration || 0; if (!est || est * 64000 > 220 * 1024 * 1024) throw new ScanError('“' + (tr.title || tr.name) + '” is too long to scan in this format. MP3 and M4A/M4B files of any length work; OGG, Opus, FLAC and WAV files work up to about 50 minutes each.', 'toolong');
  let buf; try { buf = await decode(await blob.arrayBuffer()); } catch { throw new ScanError('This device couldn’t decode “' + (tr.title || tr.name) + '”', 'decode'); }
  addEnvelope(env, buf, t0); await step(buf.duration); return buf.duration;
}

/** Scan a whole audiobook. getBlob(i) → Blob | null. Returns { total, gaps: [[start, end]…], sig }. */
export async function scanBook(book, getBlob, ctl) {
  const offs = []; let total = 0; for (const t of book.tracks) { offs.push(total); total += t.duration || 0; }
  if (!(total > 0)) throw new ScanError('This audiobook has no length information', 'nolen');
  const env = new Float32Array(Math.ceil(total / HOP) + 20).fill(NaN); let done = 0;
  for (let i = 0; i < book.tracks.length; i++) {
    const blob = await getBlob(i); if (!blob) throw new ScanError('Chapter detection needs the audio saved on this device. Download it for offline first.', 'offline');
    const tr = book.tracks[i]; const base = done; const dur = tr.duration || 1;
    await scanTrack(blob, tr, env, offs[i], { get cancelled() { return ctl.cancelled; }, progress: (sec) => ctl.progress && ctl.progress(Math.min(1, (base + Math.min(sec, dur)) / total)) });
    done += dur;
  }
  return { total, gaps: findGaps(env), sig: sigOf(book), v: SCAN_V, at: Date.now() };
}
export const sigOf = (b) => b.tracks.map((t) => Math.round(t.duration || 0)).join(',');

/* ---------------- silences (v0.5.28) ---------------- */
export const SCAN_V = 2;
const MIN_SIL = 0.4;                 // shortest pause recorded
/** Where a chapter starting after this silence begins: at the END of the silence, 0.3 s before the narrator speaks again, so the chapter announcement is included. */
const startOf = (g) => Math.max(g[1] - 0.3, g[0] + 0.1);
/**
 * env: mean power per HOP (NaN = not decoded).
 * Returns [[start, end]] seconds for pauses >= MIN_SIL.
 *  - power is smoothed over 0.5 s (a breath dip or a consonant inside a word can't open or close a pause),
 *  - the noise floor is a low percentile of the smoothed level and the threshold sits a little above it, always well below speech,
 *  - hysteresis: a pause starts below the low threshold and only ends above a higher one,
 *  - hangover: speech must last >= 0.4 s to end a pause, and quiet must last >= 0.3 s before a pause counts as started.
 */
export function findGaps(env) {
  const n = env.length; if (n < 50) return [];
  const W = 2; const sm = new Float32Array(n);   // +/-2 frames = 0.5 s window
  for (let i = 0; i < n; i++) { let s = 0, k = 0; for (let j = Math.max(0, i - W); j <= Math.min(n - 1, i + W); j++) if (env[j] === env[j]) { s += env[j]; k++; } sm[i] = k ? 10 * Math.log10(s / k + 1e-12) : NaN; }
  const v = []; for (const x of sm) if (x === x) v.push(x); if (v.length < 50) return [];
  const sorted = Float32Array.from(v).sort(); const pct = (q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
  const speech = pct(0.8); let floor = pct(0.05);
  if (speech - floor < 10) floor = pct(0.01);   // few pauses in the whole book: look lower
  if (speech - floor < 10) return [];   // no real quiet parts in this recording
  const lo = floor + Math.min(8, Math.max(4, 0.2 * (speech - floor))); const hi = lo + 4;
  const quietLo = (i) => sm[i] < lo, loudHi = (i) => !(sm[i] < hi);   // NaN counts as quiet
  const out = []; let inPause = false, s = 0, run = 0, runStart = 0;
  for (let i = 0; i < n; i++) {
    if (!inPause) {
      if (quietLo(i)) { if (!run) runStart = i; run++; if (run >= 3) { inPause = true; s = runStart; run = 0; } } else run = 0;
    } else {
      if (loudHi(i)) { if (!run) runStart = i; run++; if (run >= 4) { inPause = false; const e = runStart; if ((e - s) * HOP >= MIN_SIL) out.push([+(s * HOP).toFixed(2), +(e * HOP).toFixed(2)]); run = 0; } } else run = 0;
    }
  }
  if (inPause && (n - s) * HOP >= MIN_SIL) out.push([+(s * HOP).toFixed(2), +(n * HOP).toFixed(2)]);
  return out;
}
/**
 * Which pauses are chapter-level, judged per book: chapter pauses are clearly longer than the book's usual paragraph pause.
 * Returns { strong, weak, thr, para }.
 */
export function classifyGaps(gaps, total, boundaries = []) {
  const lens = gaps.map((g) => g[1] - g[0]).filter((l) => l >= MIN_SIL).sort((a, b) => a - b);
  const q = (arr, p) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * p))] : 0);
  const shorts = lens.filter((l) => l < 1.5); const para = shorts.length >= 3 ? q(shorts, 0.5) : Math.min(lens.length ? q(lens, 0.25) : 0, 0.9);   // typical paragraph / breath pause; if the book has almost no short pauses, assume a normal ~0.9 s one                       // the typical (paragraph / sentence) pause of this book
  let thr = Math.max(1.6, 1.8 * para);
  const strong = [], weak = [];
  for (const g of gaps) { const len = g[1] - g[0]; const t = startOf(g); if (t < 1 || t > total - 5) continue; (len >= thr ? strong : weak).push({ t, len, gs: g[0], ge: g[1] }); }
  // too few chapter-level pauses for a long book and the threshold is strict: relax a little, but never below 1.4 s and never below 1.5 x the typical pause
  if (strong.length < Math.max(2, total / 2400) && thr > 1.4) { const t2 = Math.max(1.4, 1.5 * para); for (let k = weak.length - 1; k >= 0; k--) if (weak[k].len >= t2) strong.push(...weak.splice(k, 1)); strong.sort((a, b) => a.t - b.t); thr = t2; }
  // file boundaries of a multi-file book count as a hint only when the join itself sits inside a pause
  for (const b of boundaries) { if (!(b > 1 && b < total - 5)) continue; const near = strong.find((x) => Math.abs(x.ge - b) < 1.5 || Math.abs(x.t - b) < 1.5); if (near) { near.boundary = true; continue; } }
  for (const c of strong) c.margin = c.len / thr;   // how clearly chapter-level
  return { strong: strong.sort((a, b) => a.t - b.t), weak, thr, para };
}

/* ---------------- ebook chapter list → the chapters an audiobook would have ---------------- */
const FRONT = /^(cover|title page|half[- ]?title|copyright|contents|table of contents|dedication|epigraph|also by|about the author|acknowledg\w*|praise for|maps?|credits?|newsletter|excerpt|other books|books by|a note on|preview|colophon|permissions|list of)\b/i;
export function cleanEbookChapters(list, total) {
  const a = list.filter((c) => c && c.title && c.frac != null && !FRONT.test(c.title.trim())).map((c) => ({ title: c.title.trim(), frac: c.frac })).sort((x, y) => x.frac - y.frac);
  const out = [];
  for (const c of a) { const p = out[out.length - 1]; if (p && c.frac - p.frac < 1e-4) { if (!/chapter|^\d/i.test(p.title) && /chapter|^\d/i.test(c.title)) out[out.length - 1] = c; continue; } out.push(c); }
  if (total) { const keep = []; for (let i = 0; i < out.length; i++) { const next = out[i + 1]; const span = ((next ? next.frac : 1) - out[i].frac) * total; if (keep.length && span < 25) continue; keep.push(out[i]); } return keep; }
  return out;
}

/* ---------------- matching (v0.5.28: only chapter-level pauses; an ebook chapter with no real pause nearby is left unmatched) ---------------- */
function dp(cands, pred, tol, maxDev, skipPen) {
  const n = pred.length, m = cands.length; const INF = 1e18;
  const cost = (i, j) => { if (cands[j].virtual && i > 0) return INF; const d = Math.abs(cands[j].t - pred[i]); if (d > maxDev) return INF; const bonus = 1.2 * Math.min(1, Math.max(0, (cands[j].margin || 1) - 1)) + (cands[j].boundary ? 0.6 : 0); return (d / tol) ** 2 - bonus; };
  const H = []; for (let i = 0; i <= n; i++) H.push(new Float64Array(m + 1)); const ch = []; for (let i = 0; i <= n; i++) ch.push(new Uint8Array(m + 1));
  for (let i = 0; i < n; i++) {
    H[i + 1][0] = H[i][0] + skipPen; ch[i + 1][0] = 2;
    for (let j = 0; j < m; j++) {
      let best = H[i + 1][j], c = 0; const use = H[i][j] + cost(i, j); if (use < best) { best = use; c = 1; } const sk = H[i][j + 1] + skipPen; if (sk < best) { best = sk; c = 2; }
      H[i + 1][j + 1] = best; ch[i + 1][j + 1] = c;
    }
  }
  const pick = new Array(n).fill(-1); let i = n, j = m;
  while (i > 0) { if (j === 0) { i--; continue; } const c = ch[i][j]; if (c === 0) j--; else if (c === 1) { pick[i - 1] = j - 1; i--; j--; } else i--; }
  return pick;
}
function fit(points) {   // least squares t = a + b*x with one outlier pass
  const run = (pts) => { const n = pts.length; let sx = 0, sy = 0, sxx = 0, sxy = 0; for (const [x, y] of pts) { sx += x; sy += y; sxx += x * x; sxy += x * y; } const den = n * sxx - sx * sx; if (!den) return null; const b = (n * sxy - sx * sy) / den; return { a: (sy - b * sx) / n, b }; };
  let f = run(points); if (!f || points.length < 4) return f;
  const res = points.map(([x, y]) => Math.abs(y - (f.a + f.b * x))); const med = [...res].sort((p, q) => p - q)[Math.floor(res.length / 2)];
  const kept = points.filter((_, k) => res[k] <= Math.max(2 * med, 20)); return (kept.length >= 3 && run(kept)) || f;
}
/**
 * gaps: [[s,e]], total seconds, ebook: [{title, frac}], boundaries: track starts (seconds).
 * Returns { chapters: [{title, start, found, sure}], found, of, mode: 'ebook' }. Only chapter-level pauses are ever used.
 */
export function matchEbook(gaps, total, ebookChapters, boundaries = []) {
  const eb = cleanEbookChapters(ebookChapters, total); const n = eb.length;
  if (n < 2) return { chapters: [], found: 0, of: n, mode: 'ebook', note: 'The ebook\u2019s table of contents has fewer than two chapters.' };
  const cl = classifyGaps(gaps, total, boundaries); const cands = cl.strong.map((c) => ({ ...c }));
  cands.unshift({ t: 0, len: 3, margin: 1.5, virtual: true });   // chapter 1 may start at the very beginning
  const F0 = eb[0].frac, span = Math.max(0.05, 1 - F0); let a = 0, b = total / span;   // first guess: the audio is the ebook read at an even pace
  const avgCh = total / n;
  let pick = [], pred = [];
  for (let pass = 0; pass < 3; pass++) {
    pred = eb.map((c) => a + b * (c.frac - F0)); const loose = pass === 0;
    const tol = loose ? Math.max(60, 0.012 * total) : Math.max(30, 0.004 * total);
    const maxDev = loose ? Math.max(150, 0.35 * avgCh, 0.05 * total) : Math.max(45, 0.22 * avgCh);
    pick = dp(cands, pred, tol, maxDev, 5);
    if (pick[0] >= 0 && cands[pick[0]].virtual) {   // chapter 1: if a chapter-level pause comes soon after the start (after opening credits), the chapter starts there, not at 0
      const lim = Math.min(240, 0.5 * ((pred[1] ?? total) - pred[0])); let bj = -1; cands.forEach((c, k) => { if (!c.virtual && c.t <= lim && (bj < 0 || c.t < cands[bj].t)) bj = k; });
      if (bj >= 0 && !pick.slice(1).includes(bj)) pick[0] = bj;
    }
    const pts = []; pick.forEach((j, i) => { if (j >= 0 && !(cands[j].virtual && i > 0)) pts.push([eb[i].frac - F0, cands[j].t]); });
    if (pts.length < 3) break; const f = fit(pts); if (!f || !(f.b > 0)) break; a = f.a; b = f.b;
  }
  const chapters = []; let found = 0; const used = new Set(); const sureTol = Math.max(20, 0.08 * avgCh);
  pick.forEach((j, i) => {
    if (j < 0 || used.has(j)) return;
    used.add(j);
    if (cands[j].virtual) { if (i === 0) chapters.push({ title: eb[0].title, start: 0, found: true, sure: true }); return; }
    const c = cands[j]; const d = Math.abs(c.t - pred[i]);
    // confident: clearly longer than the threshold, close to where the ebook expects it, and no other chapter-level pause competing nearby
    const rivals = cands.filter((x, k) => k !== j && !x.virtual && Math.abs(x.t - pred[i]) <= Math.max(d * 1.6, d + 15)).length;
    const sure = c.len >= cl.thr && c.len >= 1.6 * Math.max(cl.para, 0.3) && d <= sureTol && rivals === 0;
    chapters.push({ title: eb[i].title, start: c.t, found: true, sure, off: Math.round(d) }); found++;
  });
  const need = Math.max(2, Math.ceil(n * 0.4));
  const res = { chapters, found, of: n, mode: 'ebook', ok: found >= need, missing: eb.filter((_, i) => pick[i] < 0 || (cands[pick[i]] && cands[pick[i]].virtual && i > 0)).map((c) => c.title), thr: cl.thr };
  if (!res.ok) res.note = found < 2 ? 'Couldn\u2019t find reliable chapter breaks in this recording (it may have little silence between chapters).' : 'Only ' + found + ' of the ebook\u2019s ' + n + ' chapters could be matched to a clear pause.';
  if (chapters.length && chapters[0].start > 5) chapters.unshift({ title: 'Opening credits', start: 0, found: true, sure: true, extra: true });
  return res;
}
/** No ebook: the clearest chapter-level pauses, chapters of roughly 10-40 minutes. */
export function matchFree(gaps, total, boundaries = []) {
  if (total < 15 * 60) return { chapters: [], found: 0, of: 0, mode: 'free', ok: false, note: 'This audiobook is under 15 minutes, which is too short to split into chapters.' };
  const cl = classifyGaps(gaps, total, boundaries); const cands = cl.strong;
  const pts = [{ t: 0, len: 0, margin: 2 }, ...cands, { t: total, len: 0, end: true }];
  for (const [mn, mx] of [[10 * 60, 40 * 60], [6 * 60, 60 * 60], [3 * 60, 120 * 60]]) {
    const best = new Float64Array(pts.length).fill(-1e18), prev = new Int32Array(pts.length).fill(-1); best[0] = 0;
    for (let j = 1; j < pts.length; j++) for (let i = 0; i < j; i++) { const seg = pts[j].t - pts[i].t; if (best[i] < -1e17 || seg < (pts[j].end ? Math.min(mn, 120) : mn) || seg > mx) continue;
      const score = best[i] + (pts[j].end ? 0 : Math.min(pts[j].len, 6) + (pts[j].boundary ? 2 : 0)) - ((seg - 25 * 60) / 600) ** 2 * 0.5; if (score > best[j]) { best[j] = score; prev[j] = i; } }
    const last = pts.length - 1; if (prev[last] < 0) continue;
    const idx = []; for (let k = prev[last]; k > 0; k = prev[k]) idx.unshift(k);
    const chapters = [{ title: 'Chapter 1', start: 0, found: true, sure: true }];
    idx.forEach((k, q) => { const c = pts[k]; const near = cands.filter((x) => x !== c && Math.abs(x.t - c.t) < 90).length; chapters.push({ title: 'Chapter ' + (q + 2), start: c.t, found: true, sure: c.len >= cl.thr * 1.15 && near === 0 }); });
    return { chapters, found: chapters.length, of: chapters.length, mode: 'free', ok: chapters.length >= 2 };
  }
  return { chapters: [], found: 0, of: 0, mode: 'free', ok: false, note: 'Couldn\u2019t find clear pauses between chapters in this recording.' };
}
/** The scan should run on import when the audiobook has no real chapters. */
export const needsChapters = (b) => !!b && !b.external && !b.chaptersEdited && (b.tracks || []).length > 0 && (b.chapters || []).length <= 1 && (b.duration || b.tracks.reduce((a, t) => a + (t.duration || 0), 0)) >= (+globalThis.__chapterMinSec || 20 * 60);
/** Global seconds → { track, start } for the stored chapter list. */
export function toTrackTime(book, t) { let acc = 0; for (let i = 0; i < book.tracks.length; i++) { const d = book.tracks[i].duration || 0; if (t < acc + d || i === book.tracks.length - 1) return { track: i, start: Math.max(0, +(t - acc).toFixed(2)) }; acc += d; } return { track: 0, start: t }; }
