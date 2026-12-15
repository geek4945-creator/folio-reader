// v0.5.27: automatic chapter detection. Generated audiobook (speech-like tones with 2.5 s chapter silences, shorter decoy pauses, a noise floor) as MP3 and M4B,
// scanned in small chunks; matched to a generated ebook; preview with Accept / Cancel; undo; edited chapters protected; cancel; background scan after import.
const puppeteer = require('puppeteer-core'); const fs = require('fs'); const { execFileSync } = require('child_process');
const JSZip = require('../vendor/jszip.min.js');
const APP = process.env.URL || 'http://localhost:8765/index.html';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); const results = [];
async function step(name, fn) { try { const v = await fn(); results.push([true, name]); console.log('PASS', name, v === undefined ? '' : '→ ' + v); } catch (e) { results.push([false, name, e.message]); console.log('FAIL', name, '→', e.message); } }
const assert = (c, m) => { if (!c) throw new Error(m || 'assertion failed'); };
const NAMES = ['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight']; const CH_SECS = [40, 80, 60, 120, 40, 80, 60, 60]; const K = 4;   // seconds of speech per chapter; the ebook has K × 100 chars per second
const RATE = 22050;
/* ---- audio: [kind, seconds] segments → WAV; returns the true chapter start times (where speech resumes after the 2.5 s silence) ---- */
function synth() {
  const segs = []; const truth = []; let t = 0; const add = (k, d) => { segs.push([k, d]); t += d; };
  add('s', 6); add('q', 2.5);
  CH_SECS.forEach((d, i) => {
    truth.push(t); let left = d; const decoys = i === 1 ? [[0.3, 1.4], [0.7, 1.3]] : i === 2 ? [[(d - 12) / d, 1.5]] : i === 4 ? [[9 / d, 1.4]] : []; let done = 0;
    const marks = decoys.map(([f, g]) => [f * d, g]).sort((a, b) => a[0] - b[0]);
    while (left > 0.01) { const piece = Math.min(7, left); const nextMark = marks.find((m) => m[0] > done && m[0] < done + piece); if (nextMark) { const p = nextMark[0] - done; add('s', p); done += p; left -= p; add('q', nextMark[1]); marks.splice(marks.indexOf(nextMark), 1); } else { add('s', piece); done += piece; left -= piece; if (left > 0.01) add('q', 0.5); } }
    add('q', i === CH_SECS.length - 1 ? 3 : 2.5);
  });
  const n = Math.round(t * RATE); const pcm = Buffer.alloc(44 + n * 2); const w = (o, s) => pcm.write(s, o, 'ascii');
  w(0, 'RIFF'); pcm.writeUInt32LE(36 + n * 2, 4); w(8, 'WAVEfmt '); pcm.writeUInt32LE(16, 16); pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(1, 22); pcm.writeUInt32LE(RATE, 24); pcm.writeUInt32LE(RATE * 2, 28); pcm.writeUInt16LE(2, 32); pcm.writeUInt16LE(16, 34); w(36, 'data'); pcm.writeUInt32LE(n * 2, 40);
  let at = 0; let seed = 1; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 - 0.5; };
  for (const [k, d] of segs) { const m = Math.round(d * RATE); for (let i = 0; i < m; i++, at++) { let v; if (k === 's') { const tt = at / RATE; const env = 0.6 + 0.4 * Math.sin(2 * Math.PI * 4 * tt); v = env * (0.12 * Math.sin(2 * Math.PI * 180 * tt) + 0.07 * Math.sin(2 * Math.PI * 540 * tt) + 0.04 * Math.sin(2 * Math.PI * 1300 * tt)) + 0.004 * rnd(); } else v = 0.003 * rnd(); pcm.writeInt16LE(Math.round(v * 32767), 44 + at * 2); } }
  return { pcm, total: t, truth };
}
function filler(n, seed) { const words = ['amber', 'river', 'stone', 'quiet', 'harbour', 'ember', 'linen', 'copper', 'meadow', 'winter', 'thistle', 'orchard']; let s = '', i = seed; while (s.length < n) { s += words[i % words.length] + ' ' + words[(i * 7 + 3) % words.length] + (i % 9 === 0 ? '. ' : ' '); i++; } return s.slice(0, n); }
async function makeEpub(title) {
  const z = new JSZip(); z.file('mimetype', 'application/epub+zip'); z.file('META-INF/container.xml', '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  const all = ['Title Page', ...NAMES.map((n) => 'Chapter ' + n)]; const chars = [300, ...CH_SECS.map((s) => s * K * 100)];
  z.file('OEBPS/content.opf', '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>' + title + '</dc:title><dc:creator>Ida Keeper</dc:creator><dc:identifier id="id">urn:uuid:cd527</dc:identifier><dc:language>en</dc:language></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>' + all.map((_, i) => '<item id="c' + i + '" href="c' + i + '.xhtml" media-type="application/xhtml+xml"/>').join('') + '</manifest><spine>' + all.map((_, i) => '<itemref idref="c' + i + '"/>').join('') + '</spine></package>');
  z.file('OEBPS/nav.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Contents</title></head><body><nav epub:type="toc"><ol>' + all.map((n, i) => '<li><a href="c' + i + '.xhtml">' + n + '</a></li>').join('') + '</ol></nav></body></html>');
  all.forEach((n, i) => z.file('OEBPS/c' + i + '.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>' + n + '</title></head><body><h1>' + n + '</h1><p>' + filler(chars[i], i) + '</p></body></html>'));
  return z.generateAsync({ type: 'nodebuffer' });
}
(async () => {
  const dir = fs.mkdtempSync('/tmp/cd527-'); const { pcm, total, truth } = synth(); fs.writeFileSync(dir + '/a.wav', pcm);
  const ff = (args) => execFileSync('ffmpeg', ['-loglevel', 'error', '-y', ...args]);
  ff(['-i', dir + '/a.wav', '-c:a', 'libmp3lame', '-b:a', '32k', '-metadata', 'title=Lighthouse Years Audio', '-metadata', 'artist=Ida Keeper', dir + '/lighthouse.mp3']);
  ff(['-i', dir + '/a.wav', '-c:a', 'aac', '-b:a', '32k', '-metadata', 'title=Moonlit Harbour', '-metadata', 'artist=Ida Keeper', '-f', 'ipod', dir + '/moon.m4b']);
  fs.writeFileSync(dir + '/lighthouse.epub', await makeEpub('Lighthouse Years Audio'));
  const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: 'new', args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
  const page = await (await browser.createBrowserContext()).newPage(); await page.setViewport({ width: 420, height: 900, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  const errs = []; page.on('pageerror', (e) => errs.push(e.message)); if (process.env.DEBUG) page.on('console', (m) => console.log('  [page]', m.text().slice(0, 300)));
  await page.evaluateOnNewDocument(() => { window.__chapterChunkSec = 60; window.__chapterMinSec = 120; window.__decodes = 0; const o = OfflineAudioContext.prototype.decodeAudioData; OfflineAudioContext.prototype.decodeAudioData = function (...a) { window.__decodes++; return o.apply(this, a); }; });
  await page.goto(APP, { waitUntil: 'networkidle0' });
  const ev = (fn, ...a) => page.evaluate(fn, ...a);
  const click = (sel) => ev((s) => { const e = document.querySelector(s); if (!e) throw new Error('no ' + s); e.click(); }, sel);
  const txt = (sel) => ev((s) => document.querySelector(s)?.innerText || '', sel);
  const closeAll = () => ev(() => { const o = document.querySelector('#overlay'); o.replaceChildren(); o.hidden = true; });
  const until = async (fn, ms = 30000, what = 'condition') => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + what); await sleep(200); } };
  const audioBy = (re) => ev(async (re) => { const a = (await (await import('./js/audiostore.js')).getAudiobooks()).find((x) => new RegExp(re).test(x.title)); return a ? { id: a.id, chapters: a.chapters, scan: a.chapterScan ? { n: a.chapterScan.gaps.length, gaps: a.chapterScan.gaps, total: a.chapterScan.total } : null, backup: !!a.chaptersBackup, edited: !!a.chaptersEdited } : null; }, re);
  const gapsOk = (g) => truth.every((tt) => g.some(([s, e]) => Math.abs(e - tt) < 0.6 && e - s >= 2.0));

  await step('Pure logic: gaps from a loudness trace; ebook matching survives decoys, a missing chapter and front matter; free mode picks 10–40 min chapters', async () => {
    const r = await ev(async () => {
      const C = await import('./js/chapterscan.js'); const out = {};
      const P = (db) => 10 ** (db / 10); const env = new Float32Array(2000).fill(P(-20)); for (let i = 300; i < 330; i++) env[i] = P(-70); for (let i = 800; i < 813; i++) env[i] = P(-70); for (let i = 1200; i < 1204; i++) env[i] = P(-70); for (let i = 1700; i < 1760; i++) env[i] = P(-70); env[1500] = -70;
      out.gaps = C.findGaps(env);
      const T = 3600; const fr = [0.0, 0.1, 0.25, 0.4, 0.5, 0.65, 0.8, 0.9]; const eb = [{ title: 'Cover', frac: 0 }, ...fr.map((f, i) => ({ title: 'Chapter ' + (i + 1), frac: f })), { title: 'Acknowledgments', frac: 0.99 }];
      const gaps = []; fr.forEach((f, i) => { if (i === 4) return; const t = 30 + f * (T - 60); gaps.push([t - 2.5, t]); }); [[333, 334.5], [1000, 1001.4], [2100, 2101.5], [2500, 2501.3], [3100, 3101.4]].forEach((g) => gaps.push(g)); gaps.sort((a, b) => a[0] - b[0]);
      const m = C.matchEbook(gaps, T, eb, []); out.m = { found: m.found, of: m.of, ok: m.ok, missing: m.missing, titles: m.chapters.map((c) => c.title), first: m.chapters[0].start };
      const g2 = []; for (let k = 1; k < 12; k++) g2.push([k * 900 - 3, k * 900]); for (let k = 0; k < 40; k++) g2.push([k * 290 + 100, k * 290 + 101]); g2.sort((a, b) => a[0] - b[0]);
      const f = C.matchFree(g2, 3 * 3600, []); out.free = { n: f.chapters.length, ok: f.ok, segs: f.chapters.map((c, i) => (f.chapters[i + 1] ? f.chapters[i + 1].start : 3 * 3600) - c.start) };
      out.short = C.matchFree([], 600, []).ok; out.need = [C.needsChapters({ tracks: [{}], chapters: [], duration: 3600 }), C.needsChapters({ tracks: [{}], chapters: [{}, {}], duration: 3600 }), C.needsChapters({ tracks: [{}], chapters: [], duration: 3600, chaptersEdited: true })];
      return out;
    });
    assert(r.gaps.length === 3 && Math.abs(r.gaps[0][0] - 30) < 0.45 && Math.abs(r.gaps[0][1] - 33) < 0.45, 'gaps ' + JSON.stringify(r.gaps));
    assert(r.m.found === 7 && r.m.of === 8 && r.m.ok && r.m.missing.join() === 'Chapter 5' && r.m.titles[0] === 'Opening credits' && !r.m.titles.includes('Cover') && !r.m.titles.includes('Acknowledgments'), JSON.stringify(r.m));
    assert(r.free.ok && r.free.segs.every((s) => s >= 600 && s <= 2400), JSON.stringify(r.free)); assert(r.short === false && r.need.join() === 'true,false,false', JSON.stringify(r.need));
    return 'free: ' + r.free.n + ' chapters';
  });

  let lh, moon;
  await step('Import an MP3 with no chapters: it is scanned in small chunks (≥ 8 decodes), silences found at the true chapter starts, nothing pops up', async () => {
    await (await page.$('#audio-input')).uploadFile(dir + '/lighthouse.mp3');
    lh = await until(async () => { const a = await audioBy('Lighthouse Years Audio'); return a && a.scan && a; }, 60000, 'scan to finish');
    assert(gapsOk(lh.scan.gaps), 'gaps ' + JSON.stringify(lh.scan.gaps.filter((g) => g[1] - g[0] > 1.2)) + ' truth ' + truth.map((x) => x.toFixed(1)));
    const dec = await ev(() => window.__decodes); assert(dec >= 8, 'decodes ' + dec); assert(Math.abs(lh.scan.total - total) < 1.5, lh.scan.total + ' vs ' + total);
    assert(!lh.chapters.length || lh.chapters.length <= 1, 'chapters must not change by themselves'); assert(!(await ev(() => !!document.querySelector('#cd-list'))), 'a preview opened by itself');
    assert(/chapter breaks/.test(await until(() => txt('#toast'), 8000, 'review toast')), 'toast'); return lh.scan.n + ' pauses found, ' + dec + ' chunks decoded';
  });
  await step('Import an M4B (AAC, index at the end of the file): same result through the MP4 reader', async () => {
    await closeAll(); await (await page.$('#audio-input')).uploadFile(dir + '/moon.m4b');
    moon = await until(async () => { const a = await audioBy('Moonlit Harbour'); return a && a.scan && a; }, 60000, 'm4b scan'); assert(gapsOk(moon.scan.gaps), 'm4b gaps ' + JSON.stringify(moon.scan.gaps.filter((g) => g[1] - g[0] > 1.2)));
  });
  await step('Ebook linked: Detect chapters (from the Chapters sheet) shows a preview with the ebook’s chapter names at the right times; Cancel saves nothing', async () => {
    await closeAll(); await (await page.$('#file-input')).uploadFile(dir + '/lighthouse.epub'); await until(() => ev(async () => (await (await import('./js/store.js')).getBooks()).length === 1), 20000, 'ebook');
    await ev(async (id) => { const S = await import('./js/store.js'), L = await import('./js/links.js'), A = await import('./js/audiostore.js'); await L.link((await S.getBooks())[0], await A.getAudiobook(id), { by: 'user' }); await (await import('./js/audioplayer.js')).loadBook(id); (await import('./js/audioplayer.js')).openPlayer(); }, lh.id);
    await click('#ap-chapters'); await click('#ch-detect'); try { await page.waitForSelector('#cd-list .cd-row', { timeout: 60000 }); } catch (e) { throw new Error('overlay: ' + await ev(() => document.querySelector('#overlay')?.innerText + ' | toast: ' + document.querySelector('#toast')?.innerText + ' | ' + JSON.stringify(window.__dbg))); }
    const rows = await ev(() => [...document.querySelectorAll('#cd-list .cd-row')].map((r) => ({ t: r.innerText.replace(/\s+/g, ' '), s: +r.dataset.start })));
    assert(rows.length === 9 && /Opening credits/.test(rows[0].t) && /Chapter One/.test(rows[1].t) && /Chapter Eight/.test(rows[8].t), JSON.stringify(rows.map((r) => r.t)));
    rows.slice(1).forEach((r, i) => assert(Math.abs(r.s - truth[i]) < 1.2, 'chapter ' + (i + 1) + ' at ' + r.s + ' expected ' + truth[i].toFixed(1)));
    assert(/Matched 8 of 8/.test(await txt('#cd-summary')), await txt('#cd-summary'));
    await click('#cd-list .cd-row:nth-child(4) .cd-play'); await sleep(500); const pv = await ev(() => window.__cdPreview); assert(pv && Math.abs(pv.start - truth[2]) < 1.2, 'preview ' + JSON.stringify(pv));
    await click('#cd-reject'); await sleep(300); const a = await audioBy('Lighthouse Years Audio'); assert(a.chapters.length <= 1 && !a.backup && !(await ev(() => !!document.querySelector('#cd-list'))), 'Cancel must not save');
    return rows.map((r) => r.s.toFixed(0)).join(' ');
  });
  await step('Accept saves them (original kept), the player shows 9 chapters, and Find my place becomes chapter-aligned with 8 matches', async () => {
    await click('#ap-chapters'); await click('#ch-detect'); await page.waitForSelector('#cd-accept', { timeout: 30000 }); await click('#cd-accept'); await sleep(800);
    const a = await audioBy('Lighthouse Years Audio'); assert(a.chapters.length === 9 && a.backup, JSON.stringify(a.chapters.length)); assert((await ev(() => window.__audio.state().chapters.length)) === 9, 'player still has old chapters');
    await closeAll(); await ev(async () => { const S = await import('./js/store.js'); (await import('./js/findplace.js')).openFindPlace({ bookId: (await S.getBooks())[0].id }); });
    await page.waitForSelector('#fp-a-method', { timeout: 40000 }); assert(/chapter-aligned: 8 chapters matched/.test(await txt('#fp-a-method')), await txt('#fp-a-method'));
    assert(!(await page.$('#fp-chapters-offer')), 'offer should be gone once chapters match');
  });
  await step('Undo puts the original chapters back, in the database and in the player', async () => {
    await closeAll(); await click('#ap-chapters'); await click('#ch-undo'); await sleep(800); const a = await audioBy('Lighthouse Years Audio'); assert(a.chapters.length <= 1 && !a.backup, 'db'); assert((await ev(() => window.__audio.state().chapters.length)) === 1, 'player');
  });
  await step('Chapters she edited are protected: no automatic scan, and a manual run asks first, then previews', async () => {
    await closeAll(); const r = await ev(async (id) => { const A = await import('./js/audiostore.js'), C = await import('./js/chapterscan.js'); const b = await A.getAudiobook(id); b.chaptersEdited = true; b.chapters = [{ title: 'My own', track: 0, start: 0 }, { title: 'My second', track: 0, start: 700 }]; await A.saveAudiobook(b); return C.needsChapters(await A.getAudiobook(id)); }, lh.id);
    assert(r === false, 'needsChapters on edited');
    await ev((id) => { import('./js/chapterui.js').then((m) => m.detectChapters(id)); return 1; }, lh.id); await page.waitForSelector('#dlg-ok', { timeout: 5000 }); await click('#dlg-cancel'); await sleep(300);
    assert(!(await page.$('#cd-list')) && (await audioBy('Lighthouse Years Audio')).chapters[0].title === 'My own', 'cancel must change nothing');
    await ev((id) => { import('./js/chapterui.js').then((m) => m.detectChapters(id)); return 1; }, lh.id); await page.waitForSelector('#dlg-ok', { timeout: 5000 }); await click('#dlg-ok'); await page.waitForSelector('#cd-list .cd-row', { timeout: 30000 });
    assert((await audioBy('Lighthouse Years Audio')).chapters[0].title === 'My own', 'still unchanged before Accept'); await click('#cd-accept'); await sleep(600); const a = await audioBy('Lighthouse Years Audio'); assert(a.chapters.length === 9 && a.backup && !a.edited, 'accepted');
    await ev(() => import('./js/chapterui.js').then((m) => m.undoChapters(document.title && window.__audio.state().id))); await sleep(500); const b = await audioBy('Lighthouse Years Audio'); assert(b.chapters[0].title === 'My own' && b.edited, 'undo restores her edits and the flag');
  });
  await step('Cancel during a scan: progress is shown, Cancel stops it, nothing is saved', async () => {
    await closeAll(); await ev(async (id) => { const A = await import('./js/audiostore.js'); const b = await A.getAudiobook(id); delete b.chapterScan; b.chapters = []; await A.saveAudiobook(b); window.__chapterChunkSec = 10; window.__chapterChunkDelay = 250; import('./js/chapterui.js').then((m) => m.detectChapters(id)); }, moon.id);
    await until(() => ev(() => { const t = document.querySelector('#cd-text')?.innerText || ''; return /[1-9]\d?%/.test(t); }), 15000, 'progress'); const p = await txt('#cd-text'); await click('#cd-cancel'); await sleep(1500);
    const a = await audioBy('Moonlit Harbour'); assert(!a.scan && !(await page.$('#cd-text')), 'cancel should save nothing'); await ev(() => { window.__chapterChunkDelay = 0; window.__chapterChunkSec = 60; }); return p.replace(/\s+/g, ' ');
  });
  await step('No errors in the page', async () => { assert(!errs.length, errs.join(' | ')); });
  await browser.close(); fs.rmSync(dir, { recursive: true, force: true });
  const bad = results.filter((r) => !r[0]); console.log('\n' + (results.length - bad.length) + '/' + results.length + ' passed'); process.exit(bad.length ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(2); });
