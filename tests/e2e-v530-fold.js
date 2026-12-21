// v0.5.30: Fold 6 fold / unfold — in Scroll mode the chapter views must re-lay-out to the new screen width (they used to stay locked at the
// width of the screen the book was opened on), and the reading spot and chapter must stay put. Pages mode checked too, both directions.
const puppeteer = require('puppeteer-core'); setTimeout(() => { console.log('TIMEOUT'); process.exit(2); }, 180000).unref();
const APP = process.env.URL || 'http://localhost:8765/index.html'; const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); const results = [];
async function step(name, fn) { try { const v = await fn(); results.push(true); console.log('PASS', name, v === undefined ? '' : '→ ' + v); } catch (e) { results.push(false); console.log('FAIL', name, '→', e.message); } }
const assert = (c, m) => { if (!c) throw new Error(m || 'assertion failed'); };
const FOLD = { width: 884, height: 1000, deviceScaleFactor: 2, isMobile: true, hasTouch: true }, COVER = { width: 412, height: 900, deviceScaleFactor: 2.5, isMobile: true, hasTouch: true };

(async () => {
  const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: 'new', args: ['--no-sandbox'] });
  async function open(flow, vp) {
    const ctx = await browser.createBrowserContext(); const page = await ctx.newPage(); const errs = [];
    page.on('pageerror', (e) => errs.push(e.message));
    await page.setViewport(vp);
    await page.evaluateOnNewDocument((f) => localStorage.setItem('folio.settings', JSON.stringify({ flow: f, flowChosen: true })), flow);
    await page.goto(APP, { waitUntil: 'networkidle0' });
    await (await page.$('#file-input')).uploadFile(__dirname + '/fixtures/frankenstein.epub'); await page.waitForSelector('.tile.book', { timeout: 15000 }); await sleep(800);
    await page.evaluate(async () => { const b = (await (await import('./js/store.js')).getBooks())[0]; (await import('./js/reader.js')).openReader(b.id); });
    await page.waitForFunction(() => !!document.querySelector('#viewer iframe') && !!window.__reader?.loc && !document.querySelector('#reader .r-loading'), { timeout: 30000 }); await sleep(2500);
    for (let i = 0; i < 6; i++) { await page.evaluate((f) => { const c = window.__reader; if (f === 'scrolled') { const k = c.rendition.manager.container; k.scrollTop += k.clientHeight * 0.9; } else c.rendition.next(); }, flow); await sleep(400); }
    await sleep(800);
    return { ctx, page, errs };
  }
  const meas = (page, scrolledFlow) => page.evaluate((scrolledFlow) => {
    const c = window.__reader, m = c.rendition.manager, k = m.container, kr = k.getBoundingClientRect();
    const views = (m.views.displayed ? m.views.displayed() : m.views.all());
    const widths = views.map((v) => Math.round(v.element.getBoundingClientRect().width));
    const ifr = views.map((v) => Math.round(v.iframe.getBoundingClientRect().width));
    // paragraphs / headings visible in the reading area (Scroll: clipped by the container; Pages: the current page's column)
    const vis = [];
    for (const v of views) { const d = v.contents && v.contents.document; if (!d) continue; const r = v.iframe.getBoundingClientRect();
      for (const p of d.querySelectorAll('p,h1,h2,h3,h4')) { const pr = p.getBoundingClientRect(); if (!pr.height) continue;
        const top = r.top + pr.top, bot = r.top + pr.bottom, left = r.left + pr.left;
        if (bot > kr.top + 2 && top < kr.bottom - 2 && left >= kr.left - 40 && left < kr.right - 2) vis.push(p.textContent.trim().replace(/\s+/g, ' ').slice(0, 50)); } }
    const pageW = scrolledFlow ? null : Math.round(m.layout.columnWidth || m.layout.width);
    const l = c.rendition.currentLocation();
    return { start: l.start.cfi, end: l.end.cfi, cont: k.clientWidth, widths, ifr, scrollW: k.scrollWidth, vis, pageW, label: document.querySelector('.r-label')?.textContent || '' };
  }, scrolledFlow);
  // Scroll: each chapter view / iframe is as wide as the container. Pages: the view is a strip of columns, so check the column (page) width and that one page fills the container.
  const fits = (s) => s.pageW == null ? (s.widths.length && s.widths.every((w) => Math.abs(w - s.cont) <= 2) && s.ifr.every((w) => Math.abs(w - s.cont) <= 2) && s.scrollW <= s.cont + 2) : Math.abs(s.pageW - s.cont) <= 2;

  for (const flow of ['scrolled', 'paginated']) {
    for (const [from, to, dir] of [[COVER, FOLD, 'cover → unfold'], [FOLD, COVER, 'inner → fold']]) {
      const { ctx, page, errs } = await open(flow, from);
      const before = await meas(page, flow === 'scrolled');
      await step(`${flow}: ${dir}: opened at ${from.width}, views fit`, async () => { assert(fits(before), JSON.stringify(before)); return `cont ${before.cont}, views ${before.widths}`; });
      await page.setViewport(to); await sleep(2500);
      const after = await meas(page, flow === 'scrolled');
      await step(`${flow}: ${dir}: views + iframes reflow to ${to.width}px screen`, async () => { assert(fits(after), JSON.stringify(after)); return `cont ${after.cont}, views ${after.widths}, iframes ${after.ifr}`; });
      await step(`${flow}: ${dir}: reading spot and chapter stay put`, async () => {
        let shared;
        if (flow === 'scrolled') {
          assert(before.vis.length && after.vis.length, `no visible text: ${JSON.stringify(before.vis)} / ${JSON.stringify(after.vis)}`);
          shared = before.vis.filter((x) => after.vis.includes(x));
          assert(shared.length, `no paragraph in common: before ${JSON.stringify(before.vis.slice(0, 3))} → after ${JSON.stringify(after.vis.slice(0, 3))}`);
        } else {
          // Pages: the place shown before must still be on the page shown after (the page start may move back to the new page's start)
          const ov = await page.evaluate((x, y) => { const C = new window.ePub.CFI(); return C.compare(y.start, x.start) <= 0 && C.compare(x.start, y.end) <= 0; }, before, after);
          assert(ov, `place before (${before.start}) not on the page after (${after.start} … ${after.end})`);
          shared = ['same page range'];
        }
        const cb = before.label.split(' · ').slice(1).join(' · '), ca = after.label.split(' · ').slice(1).join(' · ');
        assert(cb === ca, `chapter changed: "${cb}" → "${ca}"`);
        return `${shared.length} shared, e.g. "${shared[0].slice(0, 40)}" · ${after.label}`;
      });
      await step(`${flow}: ${dir}: no page errors`, async () => { assert(!errs.length, errs.slice(0, 3).join(' | ')); });
      await ctx.close();
    }
  }
  const bad = results.filter((r) => !r).length; console.log(`\n${results.length - bad}/${results.length} passed`); await browser.close(); process.exit(bad ? 1 : 0);
})();
