// v0.5.28: chapter detection on REALISTIC audio. Speech-like signal (syllable rhythm, sentence breaths), background noise, 0.3–0.6 s breaths,
// ~0.8 s sentence pauses, ~1.2 s paragraph pauses, 3 s chapter pauses. Checks that cuts land only on the chapter pauses — also when the ebook's
// chapter sizes are off by ~15% — and that uncertain rows are marked and unticked in the preview.
const puppeteer = require('puppeteer-core'); const fs = require('fs'); const { execFileSync } = require('child_process');
const JSZip = require('../vendor/jszip.min.js');
const APP = process.env.URL || 'http://localhost:8765/index.html';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); const results = [];
async function step(name, fn) { try { const v = await fn(); results.push([true, name]); console.log('PASS', name, v === undefined ? '' : '→ ' + v); } catch (e) { results.push([false, name, e.message]); console.log('FAIL', name, '→', e.message); } }
const assert = (c, m) => { if (!c) throw new Error(m || 'assertion failed'); };
const RATE = 22050;
let seed = 7; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());

/** Build a book. chapters: seconds of narration per chapter. Returns { pcm, truth (speech resume after each chapter pause), short: pauses that are NOT chapters, total }. */
function synth(chapters, opts = {}) {
  const segs = []; const truth = []; const short = []; let t = 0;
  const add = (k, d) => { segs.push([k, d]); t += d; };
  add('s', 8); add('q', 3.0);   // opening credits, then a chapter pause
  chapters.forEach((len, ci) => {
    truth.push(t);
    let left = len; let sincePara = 0;
    while (left > 0.5) {
      // a sentence: 3–7 s of speech, then a breath / sentence pause
      const sent = Math.min(left, 3 + rnd() * 4); add('s', sent); left -= sent; sincePara += sent;
      if (left <= 0.5) break;
      let g;
      if (sincePara > 22 + rnd() * 15) { g = 1.1 + rnd() * 0.25; sincePara = 0; }          // paragraph pause ~1.2 s
      else if (rnd() < 0.35) g = 0.75 + rnd() * 0.25;                                     // sentence pause
      else g = 0.3 + rnd() * 0.3;                                                           // breath
      // occasional mid-sentence dip (a soft word / breath) is part of 's' via the envelope below
      short.push([t, t + g, g]); add('q', g); t = t;
    }
    if (ci < chapters.length - 1) add('q', 2.8 + rnd() * 0.5); else add('q', 3);
  });
  const n = Math.round(t * RATE); const pcm = Buffer.alloc(44 + n * 2); const w = (o, s) => pcm.write(s, o, 'ascii');
  w(0, 'RIFF'); pcm.writeUInt32LE(36 + n * 2, 4); w(8, 'WAVEfmt '); pcm.writeUInt32LE(16, 16); pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(1, 22); pcm.writeUInt32LE(RATE, 24); pcm.writeUInt32LE(RATE * 2, 28); pcm.writeUInt16LE(2, 32); pcm.writeUInt16LE(16, 34); w(36, 'data'); pcm.writeUInt32LE(n * 2, 40);
  let at = 0; const noise = opts.noise ?? 0.004; let lp = 0;
  for (const [k, d] of segs) {
    const m = Math.round(d * RATE);
    for (let i = 0; i < m; i++, at++) {
      const tt = at / RATE; let v = noise * gauss(); lp = 0.7 * lp + 0.3 * gauss(); v += noise * 1.5 * lp;   // room tone + hum-ish rumble
      if (k === 's') {
        const syl = 0.5 + 0.5 * Math.sin(2 * Math.PI * 4.2 * tt + Math.sin(tt * 1.7));          // syllables ~4 per second
        const inSeg = i / RATE; const dip = (Math.floor(inSeg * 1.3) % 3 === 2 && (inSeg * 1.3) % 1 < 0.12) ? 0.25 : 1;   // brief soft spots inside speech
        const f0 = 140 + 40 * Math.sin(tt * 0.9);
        v += dip * (0.35 + 0.65 * syl) * (0.09 * Math.sin(2 * Math.PI * f0 * tt) + 0.05 * Math.sin(2 * Math.PI * 2.3 * f0 * tt) + 0.03 * gauss());
      }
      pcm.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(v * 32767))), 44 + at * 2);
    }
  }
  return { pcm, truth, short, total: t };
}
function filler(n, s0) { const words = ['amber', 'river', 'stone', 'quiet', 'harbour', 'ember', 'linen', 'copper', 'meadow', 'winter']; let s = '', i = s0; while (s.length < n) { s += words[i % words.length] + ' '; i++; } return s.slice(0, n); }
async function makeEpub(title, chars) {
  const z = new JSZip(); z.file('mimetype', 'application/epub+zip'); z.file('META-INF/container.xml', '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  const all = chars.map((_, i) => 'Chapter ' + (i + 1));
  z.file('OEBPS/content.opf', '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>' + title + '</dc:title><dc:creator>Ida Keeper</dc:creator><dc:identifier id="id">urn:uuid:cd528</dc:identifier><dc:language>en</dc:language></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>' + all.map((_, i) => '<item id="c' + i + '" href="c' + i + '.xhtml" media-type="application/xhtml+xml"/>').join('') + '</manifest><spine>' + all.map((_, i) => '<itemref idref="c' + i + '"/>').join('') + '</spine></package>');
  z.file('OEBPS/nav.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Contents</title></head><body><nav epub:type="toc"><ol>' + all.map((n, i) => '<li><a href="c' + i + '.xhtml">' + n + '</a></li>').join('') + '</ol></nav></body></html>');
  all.forEach((n, i) => z.file('OEBPS/c' + i + '.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>' + n + '</title></head><body><h1>' + n + '</h1><p>' + filler(chars[i], i) + '</p></body></html>'));
  return z.generateAsync({ type: 'nodebuffer' });
}
(async () => {
  const dir = fs.mkdtempSync('/tmp/cd528-');
  const CH = [150, 95, 210, 130, 180, 110, 160, 140, 120];
  const book = synth(CH); fs.writeFileSync(dir + '/a.wav', book.pcm);
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-i', dir + '/a.wav', '-c:a', 'libmp3lame', '-b:a', '64k', '-metadata', 'title=Realistic Narration', '-metadata', 'artist=Ida Keeper', dir + '/realistic.mp3']);
  // ebook whose chapter sizes are off by about ±15% compared with the audio
  const off = [1.15, 0.85, 1.12, 0.88, 1.15, 0.86, 1.14, 0.87, 1.0];
  fs.writeFileSync(dir + '/off.epub', await makeEpub('Realistic Narration', CH.map((s, i) => Math.round(s * 60 * off[i]))));
  const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: 'new', args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
  const page = await (await browser.createBrowserContext()).newPage(); await page.setViewport({ width: 420, height: 900, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  const errs = []; page.on('pageerror', (e) => errs.push(e.message));
  await page.evaluateOnNewDocument(() => { window.__chapterMinSec = 120; });
  await page.goto(APP, { waitUntil: 'networkidle0' });
  const ev = (fn, ...a) => page.evaluate(fn, ...a);
  const click = (sel) => ev((s) => { const e = document.querySelector(s); if (!e) throw new Error('no ' + s); e.click(); }, sel);
  const until = async (fn, ms = 30000, what = 'condition') => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + what); await sleep(200); } };
  const getAudio = () => ev(async () => { const a = (await (await import('./js/audiostore.js')).getAudiobooks()).find((x) => /Realistic/.test(x.title)); return a ? { id: a.id, chapters: a.chapters, scan: a.chapterScan ? { v: a.chapterScan.v, gaps: a.chapterScan.gaps, total: a.chapterScan.total } : null } : null; });
  const truth = book.truth; const fmt = (x) => x.map((v) => v.toFixed(1)).join(' ');
  let au;
  await step('Realistic MP3 imported and scanned: the chapter pauses are found, and short breaths / paragraph pauses are recorded separately', async () => {
    await (await page.$('#audio-input')).uploadFile(dir + '/realistic.mp3');
    au = await until(async () => { const a = await getAudio(); return a && a.scan && a; }, 120000, 'scan');
    const g = au.scan.gaps; const long = g.filter((x) => x[1] - x[0] >= 1.6);
    const hit = truth.filter((tt) => long.some((x) => Math.abs(x[1] - tt) < 0.6));
    assert(hit.length === truth.length, 'chapter pauses found ' + hit.length + '/' + truth.length + '; long gaps end at ' + fmt(long.map((x) => x[1])) + '; truth ' + fmt(truth));
    const para = book.short.filter((s) => s[2] >= 1.05).length;
    return truth.length + ' chapter pauses; ' + g.length + ' pauses recorded in total (' + para + ' paragraph pauses in the source); long ones: ' + long.length;
  });
  const run = (eb, bounds) => ev(async (id, eb, bounds) => { const A = await import('./js/audiostore.js'), C = await import('./js/chapterscan.js'); const b = await A.getAudiobook(id); const s = b.chapterScan; return eb ? C.matchEbook(s.gaps, s.total, eb, bounds || []) : C.matchFree(s.gaps, s.total, bounds || []); }, au.id, eb, bounds);
  const chaptersOf = async (eb) => { const F = await import('./js/findplace.js'); return F; };
  // ebook chapter list as the app sees it
  const ebookList = async () => ev(async () => { const S = await import('./js/store.js'); const F = await import('./js/findplace.js'); return F.ebookChapterList((await S.getBooks())[0]); });
  const checkCuts = (res, label) => {
    const cuts = res.chapters.filter((c) => c.start > 1);
    const bad = cuts.filter((c) => !truth.some((tt) => Math.abs(c.start - (tt - 0.3)) < 0.7));
    assert(!bad.length, label + ': cuts not at a chapter pause: ' + bad.map((c) => c.title + '@' + c.start.toFixed(1)).join(', ') + ' | truth ends ' + fmt(truth));
    const onShort = cuts.filter((c) => book.short.some((s) => c.start > s[0] - 0.5 && c.start < s[1] + 0.5));
    assert(!onShort.length, label + ': cut at a short pause');
    return cuts;
  };
  await step('With the ebook (chapter sizes off by ~15%): every cut is at a chapter pause, none at a breath or paragraph pause, cut placed just before speech resumes', async () => {
    await (await page.$('#file-input')).uploadFile(dir + '/off.epub'); await until(() => ev(async () => (await (await import('./js/store.js')).getBooks()).length === 1), 20000, 'ebook');
    const eb = await ebookList(); const res = await run(eb);
    const cuts = checkCuts(res, 'ebook');
    assert(cuts.length >= 7, 'only ' + cuts.length + ' cuts: ' + JSON.stringify(res.chapters.map((c) => [c.title, +c.start.toFixed(1), c.sure])) + ' missing ' + JSON.stringify(res.missing));
    return cuts.length + ' cuts at ' + fmt(cuts.map((c) => c.start)) + '; sure: ' + res.chapters.map((c) => (c.sure ? 'y' : '?')).join('') + (res.missing.length ? '; left out: ' + res.missing.join(', ') : '');
  });
  await step('Ebook with one chapter missing from the audio: that chapter is left unmatched instead of being cut at a weak pause', async () => {
    const eb = await ebookList(); const total = eb.length; // pretend the ebook has an extra chapter in the middle by splitting one
    const k = 4; const mid = { title: 'Chapter 4b', frac: (eb[k].frac + eb[k + 1].frac) / 2 }; const eb2 = [...eb.slice(0, k + 1), mid, ...eb.slice(k + 1)];
    const res = await run(eb2); checkCuts(res, 'extra ebook chapter');
    return 'cuts ' + res.chapters.filter((c) => c.start > 1).length + ', left out: ' + (res.missing.join(', ') || 'none');
  });
  await step('Without an ebook: free split also cuts only at chapter pauses', async () => {
    const res = await run(null); assert(res.ok, 'free mode offered nothing: ' + res.note); checkCuts(res, 'free'); return res.ok ? res.chapters.length + ' chapters' : 'no split offered: ' + res.note;
  });
  await step('Preview: rows have tick boxes; Accept saves only ticked rows; Cancel/untick respected', async () => {
    await ev(async (id) => { const S = await import('./js/store.js'), L = await import('./js/links.js'), A = await import('./js/audiostore.js'); await L.link((await S.getBooks())[0], await A.getAudiobook(id), { by: 'user' }); (await import('./js/chapterui.js')).detectChapters(id); }, au.id);
    await page.waitForSelector('#cd-list .cd-row', { timeout: 90000 });
    const rows = await ev(() => [...document.querySelectorAll('#cd-list .cd-row')].map((r) => ({ s: +r.dataset.start, sure: r.dataset.sure === '1', on: r.querySelector('.cd-use').checked, q: !!r.querySelector('.cd-q') })));
    assert(rows.every((r) => r.on === r.sure && r.q === !r.sure), 'tick state ' + JSON.stringify(rows));
    const starts = rows.filter((r) => r.s > 1).map((r) => r.s); assert(starts.every((s) => truth.some((tt) => Math.abs(s - (tt - 0.3)) < 0.7)), 'preview cuts ' + fmt(starts));
    // untick the last ticked row, then accept
    const before = rows.filter((r) => r.on).length; assert(before >= 3, 'ticked ' + before);
    await ev(() => { const on = [...document.querySelectorAll('#cd-list .cd-use')].filter((c) => c.checked); on[on.length - 1].click(); });
    await click('#cd-accept'); await sleep(800);
    const a = await getAudio(); assert(a.chapters.length === before - 1, 'saved ' + a.chapters.length + ' expected ' + (before - 1));
    return rows.length + ' rows, ' + rows.filter((r) => !r.sure).length + ' uncertain; saved ' + a.chapters.length;
  });
  await step('No page errors', async () => { assert(!errs.length, errs.join(' | ')); });
  await browser.close(); fs.rmSync(dir, { recursive: true, force: true });
  const bad = results.filter((r) => !r[0]); console.log('\n' + (results.length - bad.length) + '/' + results.length + ' passed'); process.exit(bad.length ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(2); });
