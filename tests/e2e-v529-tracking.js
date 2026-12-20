// v0.5.29: chapter + page tracking. Books whose chapters share one file (anchors) and books with one file per chapter; Scroll + Pages flow;
// Fold-6-like inner screen (884×1000) → narrow cover screen (412×900) → back. The chapter under the text must equal Contents → Current, and
// "pages left in chapter" must count down to the end of that chapter (not the end of the file).
const puppeteer = require('puppeteer-core'); setTimeout(() => { console.log('TIMEOUT'); process.exit(2); }, 150000).unref(); const path = require('path'); const fs = require('fs'); const { execFileSync } = require('child_process');
const APP = process.env.URL || 'http://localhost:8765/index.html'; const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); const results = [];
async function step(name, fn) { try { const v = await fn(); results.push([true, name]); console.log('PASS', name, v === undefined ? '' : '→ ' + v); } catch (e) { results.push([false, name, e.message]); console.log('FAIL', name, '→', e.message); } }
const assert = (c, m) => { if (!c) throw new Error(m || 'assertion failed'); };
const DIR = '/tmp/folio-v529'; fs.rmSync(DIR, { recursive: true, force: true }); fs.mkdirSync(DIR, { recursive: true });
const PY = "\nimport zipfile, sys\nkind = sys.argv[1]; out = sys.argv[2]\nX = '<?xml version=\"1.0\" encoding=\"utf-8\"?>'\ndef para(ch, i):\n    return '<p data-ch=\"%s\" data-p=\"%d\">[%s p%d] ' % (ch, i, ch, i) + ('The wind blew across the plain and the riders moved slowly onward through the dust of the long road while the sun sank lower. ' * 3) + '</p>\\n'\ndef body(ch, n):\n    return '<h2 id=\"%s\">%s</h2>\\n' % (ch.replace(' ', '_'), ch) + ''.join(para(ch, i) for i in range(n))\ndef page(title, inner):\n    return X + '<html xmlns=\"http://www.w3.org/1999/xhtml\" xmlns:epub=\"http://www.idpf.org/2007/ops\"><head><title>%s</title></head><body>%s</body></html>' % (title, inner)\nchs = [('Prologue', 30)] + [('Chapter %d' % k, 40 + (k*7) % 30) for k in range(1, 11)]\nfront = ['Cover', 'Title Page', 'Copyright', 'Contents']\nfiles = {}; spine = []\nfor j, nm in enumerate(front):\n    fn = 'f%d.xhtml' % j; spine.append(fn)\n    files[fn] = page(nm, '<h1>%s</h1>' % nm + (''.join(para(nm, i) for i in range(3)) if j else ''))\nnav = []\nif kind == 'split':\n    for ch, n in chs:\n        fn = ch.replace(' ', '_').lower() + '.xhtml'; spine.append(fn); files[fn] = page(ch, body(ch, n)); nav.append((fn, ch))\nelif kind == 'grouped':\n    groups = [chs[0:3], chs[3:6], chs[6:9], chs[9:11]]   # Prologue,1,2 | 3,4,5 | 6,7,8 | 9,10\n    for g, grp in enumerate(groups):\n        fn = 'g%d.xhtml' % g; spine.append(fn); files[fn] = page('Part %d' % g, ''.join(body(ch, n) for ch, n in grp))\n        for k, (ch, n) in enumerate(grp): nav.append((fn + ('' if k == 0 else '#' + ch.replace(' ', '_')), ch))\nelse:\n    spine.append('all.xhtml'); files['all.xhtml'] = page('Text', ''.join(body(ch, n) for ch, n in chs))\n    for k, (ch, n) in enumerate(chs): nav.append(('all.xhtml' + ('#' + ch.replace(' ', '_') if kind == 'anchors' or k > 0 else ''), ch))\nfiles['nav.xhtml'] = page('Contents', '<nav epub:type=\"toc\"><ol>' + ''.join('<li><a href=\"%s\">%s</a></li>' % x for x in nav) + '</ol></nav>')\nfiles['content.opf'] = X + '<package xmlns=\"http://www.idpf.org/2007/opf\" version=\"3.0\" unique-identifier=\"id\"><metadata xmlns:dc=\"http://purl.org/dc/elements/1.1/\"><dc:identifier id=\"id\">v529-%s</dc:identifier><dc:title>Track %s</dc:title><dc:language>en</dc:language><meta property=\"dcterms:modified\">2026-01-01T00:00:00Z</meta></metadata><manifest><item id=\"nav\" href=\"nav.xhtml\" media-type=\"application/xhtml+xml\" properties=\"nav\"/>' % (kind, kind) + ''.join('<item id=\"s%d\" href=\"%s\" media-type=\"application/xhtml+xml\"/>' % (i, fn) for i, fn in enumerate(spine)) + '</manifest><spine>' + ''.join('<itemref idref=\"s%d\"/>' % i for i in range(len(spine))) + '</spine></package>'\nwith zipfile.ZipFile(out, 'w') as z:\n    z.writestr('mimetype', 'application/epub+zip', compress_type=zipfile.ZIP_STORED)\n    z.writestr('META-INF/container.xml', '<?xml version=\"1.0\"?><container version=\"1.0\" xmlns=\"urn:oasis:names:tc:opendocument:xmlns:container\"><rootfiles><rootfile full-path=\"OEBPS/content.opf\" media-type=\"application/oebps-package+xml\"/></rootfiles></container>')\n    for k, v in files.items(): z.writestr('OEBPS/' + k, v)\n";
// kind: 'mixed' = Prologue unfragmented + Chapters 1–10 anchored in one file; 'grouped' = files of 3 chapters, the first without a fragment
// (Chapter 3 / 6 / 9 start their file) — the "Chapter 3 vs Chapter 5" layout; 'split' = one file per chapter.
function makeEpub(kind) { const out = path.join(DIR, kind + '.epub'); fs.writeFileSync(path.join(DIR, 'mk.py'), PY); execFileSync('python3', [path.join(DIR, 'mk.py'), kind, out]); return out; }

(async () => {
  const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: 'new', args: ['--no-sandbox'] });
  const FOLD = { width: 884, height: 1000, deviceScaleFactor: 2, isMobile: true, hasTouch: true }, COVER = { width: 412, height: 900, deviceScaleFactor: 2.5, isMobile: true, hasTouch: true };
  const books = { mixed: makeEpub('mixed'), grouped: makeEpub('grouped'), split: makeEpub('split') };

  async function session(kind, flow) {
    const ctx = await browser.createBrowserContext(); const page = await ctx.newPage(); const errs = [];
    page.on('pageerror', (e) => errs.push(e.message));
    await page.setViewport(FOLD);
    await page.evaluateOnNewDocument((f) => { localStorage.setItem('folio.settings', JSON.stringify({ flow: f, flowChosen: true })); }, flow);
    await page.goto(APP, { waitUntil: 'networkidle0' });
    await (await page.$('#file-input')).uploadFile(books[kind]); await page.waitForSelector('.tile.book', { timeout: 15000 }); await sleep(800);
    await page.evaluate(async () => { const b = (await (await import('./js/store.js')).getBooks())[0]; (await import('./js/reader.js')).openReader(b.id); });
    await page.waitForFunction(() => !!document.querySelector('#viewer iframe') && !!window.__reader?.loc && !document.querySelector('#reader .r-loading'), { timeout: 30000 }); await sleep(2500);
    return { ctx, page, errs };
  }
  const state = (page) => page.evaluate(() => {
    const label = document.querySelector('.r-label')?.textContent || '';
    const lf = document.querySelector('#r-foot-left')?.textContent || '';
    const l = /^(\d+) pages? left in chapter$/.exec(lf); const left = l ? +l[1] : /^Last page/.test(lf) ? 0 : null;
    return { label, chap: label.includes(' · ') ? label.split(' · ').slice(1).join(' · ') : '', left, leftText: lf, pageText: document.querySelector('#r-foot-page')?.textContent || '' };
  });
  const closeSheets = (page) => page.evaluate(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Done' && x.offsetParent); if (b) b.click(); });
  const tocNow = async (page) => {
    await page.evaluate(() => document.querySelector('#r-toc').click()); await page.waitForSelector('#toc-list', { timeout: 5000 }); await sleep(80);
    const cur = await page.evaluate(() => { const el = document.querySelector('#toc-list .toc-item.current'); return el ? el.textContent.replace('Current', '').trim() : null; });
    await closeSheets(page); await sleep(100); return cur;
  };
  const advance = async (page, flow) => { await page.evaluate((f) => { const c = window.__reader; if (f === 'scrolled') { const k = c.rendition.manager.container; k.scrollTop += k.clientHeight * 0.85; } else c.rendition.next(); }, flow); await sleep(flow === 'scrolled' ? 450 : 350); };
  const jump = async (page, label) => { await page.evaluate(() => document.querySelector('#r-toc').click()); await page.waitForSelector('#toc-list'); await page.evaluate((l) => [...document.querySelectorAll('#toc-list .toc-item')].find((b) => b.textContent.replace('Current', '').trim() === l).click(), label); await sleep(1800); };

  for (const kind of (process.env.KINDS || 'grouped').split(',')) for (const flow of ['scrolled', 'paginated']) {
    const tag = `${kind}/${flow}`;
    const { ctx, page, errs } = await session(kind, flow);
    const seen = [];
    await jump(page, 'Chapter 3');   // v0.5.29: start in the grouped file that holds Chapters 3–5 (keeps the run short)
    await step(`${tag}: chapter under the text = Contents "Current" at every step through Chapter 6`, async () => {
      let mism = [], checked = 0, saw5 = false, reached6 = false;
      for (let i = 0; i < 120 && !reached6; i++) {
        const now = await tocNow(page); const t = await state(page); checked++;
        seen.push({ now, chap: t.chap, left: t.left });
        if (now && /^(Prologue|Chapter \d+)$/.test(now) && t.chap !== now) mism.push(`step ${i}: label="${t.chap}" contents="${now}"`);
        if (now === 'Chapter 5') saw5 = true;
        if (now === 'Chapter 7') reached6 = true;
        await advance(page, flow);
      }
      assert(checked >= 8, 'too few checks ' + checked); assert(!mism.length, mism.slice(0, 4).join(' | '));
      assert(saw5, 'never reached Chapter 5: ' + JSON.stringify(seen.map((x) => x.now)));
      return `${checked} checks`;
    });
    await step(`${tag}: "pages left in chapter" counts the current chapter, reaches "Last page" at its end, never inflated`, async () => {
      const bad = [];
      await jump(page, 'Chapter 5'); const seq = [];
      for (let i = 0; i < 60; i++) { const now = await tocNow(page); const s = await state(page); seq.push({ now, left: s.left }); if (now === 'Chapter 6') break; await advance(page, flow); }
      const c5 = seq.filter((q) => q.now === 'Chapter 5'); const txt = JSON.stringify(seq.map((q) => q.now + ':' + q.left));
      assert(c5.length >= 3, 'chapter 5 too short ' + txt);
      assert(c5.every((q) => q.left != null), 'pages left missing ' + txt);
      assert(c5[0].left <= c5.length, `Chapter 5 starts with ${c5[0].left} left but has only ${c5.length} screens/pages: ` + txt);
      assert(c5[c5.length - 1].left === 0, 'no "Last page of chapter" at the end of Chapter 5: ' + txt);
      for (let i = 1; i < c5.length; i++) assert(c5[i].left <= c5[i - 1].left, 'left went up inside Chapter 5: ' + txt);
      for (const x of seen) if (x.left != null && /Chapter/.test(x.now || '') && x.left > 25) bad.push(`${x.now}: ${x.left} left`);
      assert(!bad.length, bad.slice(0, 3).join(' | '));
      return 'Chapter 5 left: ' + c5.map((q) => q.left).join(',');
    });
    await step(`${tag}: fold → cover screen → fold keeps chapter and pages-left consistent`, async () => {
      await jump(page, 'Chapter 5'); await advance(page, flow); await sleep(800);
      // Pages flow: a Contents jump shows the page that CONTAINS the heading, which can still start in the previous chapter; step on until Chapter 5 is at the top
      for (let i = 0; i < 12 && (await tocNow(page)) !== 'Chapter 5'; i++) await advance(page, flow);
      await advance(page, flow); await sleep(200);
      const out = [];
      for (const vp of [COVER, FOLD, COVER, FOLD]) {
        await page.setViewport(vp); await sleep(1900);
        const now = await tocNow(page); const t = await state(page);
        out.push(`${vp.width}: ${t.chap}/${now}/${t.leftText}`);
        assert(t.chap === now, `after resize to ${vp.width}: label "${t.chap}" vs contents "${now}"`);
        assert(now === 'Chapter 5', `resize moved to ${now}`);
        assert(t.left != null && t.left <= 30, `pages left inflated after resize: ${t.leftText}`);
      }
      return out.join(' · ');
    });
    await step(`${tag}: no page errors`, async () => { assert(!errs.length, errs.slice(0, 3).join(' | ')); });
    await ctx.close();
  }
  const bad = results.filter((r) => !r[0]); console.log(`\n${results.length - bad.length}/${results.length} passed`); await browser.close();
  process.exit(bad.length ? 1 : 0);
})();
