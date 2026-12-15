// v0.5.27: "Detect chapters" — progress, preview (Accept / Cancel, tap to listen), undo, and the quiet background scan after an import.
// Nothing is ever saved without a preview, and nothing pops up while a book is open.
import { h, toast, sheet, confirmDlg } from './util.js';
import * as A from './audiostore.js';
import * as L from './links.js';
import * as C from './chapterscan.js';
import { fmtTime, pause, reloadChapters } from './audioplayer.js';

const running = new Set(); let queue = Promise.resolve();
const busyNow = () => document.body.classList.contains('reading') || document.body.classList.contains('audio-open');

/* ---------- progress (sheet for a manual run, a small pill for the quiet background run) ---------- */
function progressUi(title, { pill = false, onCancel }) {
  const fill = h('i', { id: 'cd-fill' }), text = h('div', { id: 'cd-text', class: 'muted small' }, 'Starting…'); let closed = false, w = null, el = null;
  const cancel = () => { if (closed) return; closed = true; onCancel(); close(); };
  const close = () => { closed = true; if (w) { const x = w; w = null; x.close(); } if (el) { el.remove(); el = null; } };
  if (pill) { el = h('div', { id: 'cd-pill', class: 'cd-pill', hidden: true }, h('span', { id: 'cd-pill-text' }, ''), ' ', h('button', { class: 'btn small', id: 'cd-pill-cancel', onclick: cancel }, 'Cancel')); document.body.append(el); }
  else w = sheet(title, () => [text, h('div', { class: 'cd-bar' }, fill), h('p', { class: 'muted small' }, 'You can keep using Folio while this runs. Only a low-quality loudness trace is kept, never the audio itself.'),
    h('button', { class: 'btn block', id: 'cd-cancel', onclick: cancel }, 'Cancel')], { noFooter: true, onClose: () => { if (!closed) { closed = true; onCancel(); } } });
  return { set(msg, f) { if (closed) return; const pct = f != null ? Math.round(f * 100) + '%' : ''; fill.style.width = (f != null ? f * 100 : 0) + '%'; text.textContent = msg + (pct ? ' ' + pct : ''); if (el) { el.hidden = busyNow(); el.firstChild.textContent = title + ' ' + pct; } }, close, get closed() { return closed; } };
}

/** Cached scan if it still matches the files, else scan now (null when cancelled / failed). */
async function getScan(book, { pill }) {
  if (book.chapterScan && book.chapterScan.v === C.SCAN_V && book.chapterScan.sig === C.sigOf(book)) return book.chapterScan;
  const ctl = { cancelled: false, progress: (f) => p.set('Listening for chapter breaks…', f) }; const p = progressUi(pill ? 'Finding chapters in “' + book.title + '”' : 'Detecting chapters', { pill, onCancel: () => { ctl.cancelled = true; } });
  try {
    const scan = await C.scanBook(book, (i) => A.getTrackBlob(book, i), ctl); p.close();
    const b = await A.getAudiobook(book.id); if (!b) return null; b.chapterScan = scan; await A.saveAudiobook(b, false); return scan;
  } catch (e) { p.close(); if (e.code === 'cancelled') { toast('Chapter detection cancelled', 2500); return null; } toast(e.message || 'Couldn’t scan this audiobook', 7000); return null; }
}

/* ---------- listening to a candidate start ---------- */
let pv = null;
function stopPreview() { if (!pv) return; clearTimeout(pv.timer); try { pv.a.pause(); pv.a.removeAttribute('src'); pv.a.load(); } catch { /* gone */ } if (pv.url) URL.revokeObjectURL(pv.url); pv.btn?.classList.remove('on'); pv = null; }
async function previewAt(book, t, btn) {
  const same = pv && pv.btn === btn; stopPreview(); if (same) return; pause();
  const { track, start } = C.toTrackTime(book, t); const tr = book.tracks[track]; const blob = tr.stored ? await A.getTrackBlob(book, track) : null; const url = blob ? URL.createObjectURL(blob) : tr.url;
  if (!url) { toast('This part isn’t available offline'); return; }
  const a = new Audio(); a.preload = 'auto'; a.src = url; pv = { a, url: blob ? url : null, btn, timer: setTimeout(stopPreview, 12000) }; btn.classList.add('on');
  a.addEventListener('loadedmetadata', () => { a.currentTime = Math.max(0, start - 1); a.play().catch(() => {}); }, { once: true }); window.__cdPreview = { track, start };
}

/* ---------- preview + save ---------- */
async function saveChapters(id, result, ebookTitle, chosen) {
  if (chosen) result = { ...result, chapters: chosen };

  const b = await A.getAudiobook(id); if (!b) return;
  b.chaptersBackup = { chapters: b.chapters || [], edited: !!b.chaptersEdited, auto: b.chaptersAuto || null, at: Date.now() };
  b.chapters = result.chapters.map((c) => ({ title: c.title, ...C.toTrackTime(b, c.start) }));
  b.chaptersEdited = false; b.chaptersAuto = { at: Date.now(), mode: result.mode, found: result.found, of: result.of, ebook: ebookTitle || '' };
  await A.saveAudiobook(b); await reloadChapters(id);
  toast('Saved ' + b.chapters.length + ' chapters', 8000, { label: 'Undo', onClick: () => undoChapters(id) });
}
export async function undoChapters(id) {
  const b = await A.getAudiobook(id); if (!b || !b.chaptersBackup) { toast('Nothing to undo'); return false; }
  b.chapters = b.chaptersBackup.chapters; b.chaptersEdited = !!b.chaptersBackup.edited; b.chaptersAuto = b.chaptersBackup.auto || null; delete b.chaptersBackup; await A.saveAudiobook(b); await reloadChapters(id); toast('Chapters put back as they were'); return true;
}
function previewSheet(book, result, ebookTitle, extra) {
  // v0.5.28: every row has a tick box. Confident chapters are ticked; uncertain ones ("?") are unticked, and she can tick or untick any row.
  const boxes = [];
  const rows = result.chapters.map((c, i) => { const btn = h('button', { class: 'btn small cd-play', 'aria-label': 'Listen from here', onclick: () => previewAt(book, c.start, btn) }, '\u25b6');
    const sure = c.sure !== false; const cb = h('input', { type: 'checkbox', class: 'cd-use', checked: sure, 'aria-label': 'Use this chapter', onchange: updateBtn }); boxes.push(cb);
    return h('div', { class: 'list-item cd-row' + (sure ? '' : ' cd-unsure'), dataset: { i, start: c.start.toFixed(1), sure: sure ? 1 : 0 } }, h('label', { class: 'cd-tick' }, cb), btn, h('span', { class: 'grow' }, h('span', { class: 'muted small' }, (i + 1) + '. '), c.title, sure ? null : h('span', { class: 'cd-q', title: 'Not sure about this one' }, ' ?')), h('span', { class: 'muted small cd-time' }, fmtTime(c.start))); });
  const accept = h('button', { class: 'btn primary', id: 'cd-accept' }, 'Accept');
  function updateBtn() { const k = boxes.filter((b) => b.checked).length; accept.textContent = 'Accept ' + k + ' ticked'; accept.disabled = k < 1; }
  accept.onclick = async () => { const chosen = result.chapters.filter((_, i) => boxes[i].checked); if (!chosen.length) return; stopPreview(); w.close(); await saveChapters(book.id, result, ebookTitle, chosen); };
  const unsure = result.chapters.filter((c) => c.sure === false).length;
  const w = sheet('Detected chapters', (close) => [
    h('p', { id: 'cd-summary' }, result.mode === 'ebook' ? 'Matched ' + result.found + ' of ' + result.of + ' chapters of \u201c' + ebookTitle + '\u201d to clear pauses in the audio.' : 'Split at the clearest pauses into ' + result.found + ' chapters of about 10\u201340 minutes.'),
    result.missing && result.missing.length ? h('p', { class: 'muted small', id: 'cd-missing' }, 'No clear pause found, so left out: ' + result.missing.slice(0, 6).join(', ') + (result.missing.length > 6 ? '\u2026' : '')) : null,
    unsure ? h('p', { class: 'muted small', id: 'cd-unsure-note' }, unsure + ' marked ? ' + (unsure === 1 ? 'is' : 'are') + ' not certain and ' + (unsure === 1 ? 'is' : 'are') + ' unticked. Listen with \u25b6 and tick any that are right.') : null,
    extra || null,
    h('p', { class: 'muted small' }, 'Tap \u25b6 to hear a few seconds from where a chapter would start. Only ticked chapters are saved, and nothing changes until you tap Accept.' + ((book.chapters || []).length > 1 ? ' Your current ' + book.chapters.length + ' chapters are kept so you can undo.' : '')),
    h('div', { class: 'list', id: 'cd-list' }, rows),
    h('div', { class: 'row-actions' }, accept, h('button', { class: 'btn', id: 'cd-reject', onclick: () => close() }, 'Cancel'))],
  { tall: true, noFooter: true, onClose: stopPreview });
  updateBtn();
  return w;
}

/* ---------- the main entry ---------- */
export async function detectChapters(id, { pill = false, scanOnly = false } = {}) {
  let book = await A.getAudiobook(id); if (!book || book.external || !book.tracks.length) { toast('Chapter detection works on audiobooks stored in Folio'); return null; }
  if (running.has(id)) { toast('Already working on this audiobook'); return null; }
  if (!scanOnly && book.chaptersEdited && !(await confirmDlg('You edited these chapters', 'Folio won’t change chapters you edited unless you ask. It will show a preview first, and you can undo.', 'Show preview'))) return null;
  running.add(id);
  try {
    const scan = await getScan(book, { pill }); if (!scan) return null; if (scanOnly) return scan;
    book = await A.getAudiobook(id); if (!book) return null;
    const offs = []; let acc = 0; for (const t of book.tracks) { offs.push(acc); acc += t.duration || 0; } const bounds = offs.slice(1);
    let ebook = null, ebookTitle = '', note = '';
    const lk = await L.linkFor('audio', book).catch(() => null);
    if (lk && lk.other) { const bar = progressUi('Reading the ebook', { onCancel: () => {} }); bar.set('Reading the ebook’s chapters…', null);
      try { ebook = await (await import('./findplace.js')).ebookChapterList(lk.other); ebookTitle = lk.other.title; } catch (e) { note = 'Couldn’t read the ebook’s chapters (' + (e.message || e) + '), so chapters are split by pauses only.'; } bar.close(); }
    const free = () => C.matchFree(scan.gaps, scan.total, bounds);
    let res = ebook ? C.matchEbook(scan.gaps, scan.total, ebook, bounds) : free();
    if (ebook && !res.ok) { const alt = free();
      sheet('Couldn’t match the ebook', (close) => [h('p', { id: 'cd-fail' }, res.note || 'No reliable match.'), h('p', { class: 'muted small' }, 'Narration with little silence between chapters is the usual cause.'),
        alt.ok ? h('button', { class: 'btn block', id: 'cd-free', onclick: () => { close(); previewSheet(book, alt, '', h('p', { class: 'muted small' }, 'These chapters are named “Chapter N”, so they won’t line up with the ebook by title.')); } }, 'Split by pauses only…') : null], { closeLabel: 'Close' });
      return res; }
    if (!res.ok) { toast(note || res.note || 'No chapters found', 7000); return res; }
    previewSheet(book, res, ebookTitle, note ? h('p', { class: 'muted small' }, note) : null); return res;
  } finally { running.delete(id); }
}

/** After an import: audiobooks without chapters get a quiet background scan, one at a time. The result waits behind a tap, never a pop-up. */
export function autoAfterImport(books) {
  for (const b of books || []) { if (!C.needsChapters(b)) continue;
    queue = queue.then(async () => { try { const cur = await A.getAudiobook(b.id); if (!cur || !C.needsChapters(cur)) return; const scan = await detectChapters(b.id, { pill: true, scanOnly: true });
      if (scan && !busyNow()) toast('Found chapter breaks in “' + cur.title + '”', 12000, { label: 'Review', onClick: () => detectChapters(b.id) }); } catch { /* a failed background scan is silent */ } }); }
}
