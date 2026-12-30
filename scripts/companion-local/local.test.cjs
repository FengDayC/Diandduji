const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

test('share one local EPUB with a separate companion process, then revoke it', async (t) => {
  const start = require('./index.js').start;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ddj-epub-'));
  const { page, close } = await start({ headless: true, directory });
  t.after(async () => {
    await close();
    await rm(directory, { recursive: true, force: true });
  });
  page.setDefaultTimeout(7000);
  const ask = (name, args) =>
    new Promise((resolve, reject) => {
      const child = require('node:child_process').execFile(
        process.execPath,
        [path.join(__dirname, 'index.js'), 'call', name],
        {
          windowsHide: true,
          env: { ...process.env, DDJ_TEST_FOLDER: directory, NODE_ENV: 'test' },
        },
        (error, out) => (error ? reject(error) : resolve(JSON.parse(out))),
      );
      child.stdin.end(JSON.stringify(args ?? {}));
    });

  const button = page.locator('#ddj-share');
  await button.waitFor({ state: 'visible' });
  await assert.rejects(ask('get_reading_context'));
  await button.click();
  await page.locator('#ddj-allow').click();
  await page.getByRole('button', { name: '停止共享' }).waitFor();
  const first = await ask('get_reading_context');
  assert.match(first.text, /The Shop on the Corner/);
  assert.doesNotMatch(first.text, /About This Sample/);
  await page.evaluate(() => {
    const doc = window.reader.view.lastLocation.range.startContainer.ownerDocument;
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const offset = node.data.indexOf('Shop');
      if (offset === -1) continue;
      doc.getSelection().setBaseAndExtent(node, offset, node, offset + 4);
      return;
    }
    throw new Error('Missing title');
  });
  const selected = await ask('get_selection');
  assert.equal(selected.selection, 'Shop');
  assert.notEqual(selected.revision, first.revision);
  const mark = { revision: selected.revision, quote: selected.selection, style: 'circle' };
  assert.equal((await ask('mark_text', mark)).marked, true);
  const count = () =>
    page.evaluate(() =>
      window.reader.view.renderer.getContents().reduce(
        (n, c) => n + (c.overlayer?.element.querySelectorAll('rect').length || 0),
        0,
      ),
    );
  assert.ok((await count()) > 0);
  const bubble = page.locator('.companion-bubble');
  assert.equal(await bubble.count(), 0);
  const message = '这一家小店叫 Shop。<img src=x>';
  assert.equal((await ask('mark_text', { ...mark, message })).marked, true);
  assert.equal(await bubble.count(), 1, 'a message should appear next to the circled word');
  assert.equal(await bubble.textContent(), message);
  assert.equal(await bubble.locator('img').count(), 0);
  const anchor = await page.evaluate(() => window.reader.view.renderer.getContents()
    .map(c => c.overlayer?.element.querySelector('rect')).find(Boolean).getBoundingClientRect().toJSON());
  const bounds = await bubble.boundingBox();
  assert.ok(bounds.width <= 352, 'messages wrap instead of stretching across the book');
  const beside = bounds.x >= anchor.right || bounds.x + bounds.width <= anchor.left;
  const stacked = bounds.y >= anchor.bottom || bounds.y + bounds.height <= anchor.top;
  assert.notEqual(beside, stacked, 'the bubble touches one side of the mark without covering it');
  assert.ok(bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= 1080 && bounds.y + bounds.height <= 800);
  assert.equal((await ask('get_selection')).selection, 'Shop');
  await bubble.click();
  assert.equal(await count(), 0);
  assert.equal(await bubble.count(), 0);
  assert.equal((await ask('mark_text', { ...mark, style: 'highlight', message })).marked, true);
  assert.equal(await bubble.count(), 1);
  await page.locator('#right-button').click();
  await page.waitForFunction(() => window.reader.view.lastLocation.range.toString().includes('About This Sample'));
  assert.equal(await count(), 0);
  assert.equal(await bubble.count(), 0);
  await assert.rejects(ask('mark_text', mark), /stale_revision/);
  await button.click();
  await page.getByRole('button', { name: '开始共享' }).waitFor();
  await assert.rejects(ask('get_reading_context'));
  await page.locator('#ddj-book').click();
  await page.getByRole('button', { name: '选择 EPUB' }).waitFor();
  await page.setInputFiles('#file-input', path.resolve(__dirname, '../../apps/readest-app/e2e/fixtures/books/orientation-bilingual.epub'));
  await page.getByRole('button', { name: '开始共享' }).waitFor();
  await assert.rejects(ask('get_reading_context'));
  await button.click();
  await page.locator('#ddj-allow').click();
  await page.getByRole('button', { name: '停止共享' }).waitFor();
  assert.match((await ask('get_reading_context')).text, /The Shop on the Corner/);
  await page.locator('#ddj-book').click();
  await page.getByRole('button', { name: '选择 EPUB' }).waitFor();
  await assert.rejects(ask('get_reading_context'));
  await page.goto(new URL('/reader.html?url=/sample.epub', page.url()).href);
  await button.click();
  await page.locator('#ddj-allow').click();
  await page.getByRole('button', { name: '停止共享' }).waitFor();
  await page.close();
  await close();
  await assert.rejects(ask('get_reading_context'));
});

test('a long message stays inside a narrow pane, then expires with the mark', async (t) => {
  const { page, close } = await require('./index.js').start({ headless: true });
  t.after(close);
  await page.setViewportSize({ width: 360, height: 640 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.clock.install();
  // Start the book at phone width, without a pending desktop-to-phone reflow.
  await page.reload();
  await page.locator('#ddj-share').waitFor({ state: 'visible', timeout: 5000 });
  const result = await page.evaluate(async () => {
    const { createCompanionPage } = await import('/page.js');
    const reader = createCompanionPage(window.reader.view, document.title);
    for (let i = 0; i < 120; i++) {
      await new Promise(requestAnimationFrame);
      const { revision, text } = await reader.run({ name: 'get_reading_context' });
      if (text.includes('Shop')) {
        return reader.run({
          name: 'mark_text', quote: 'Shop', revision, occurrence: 1, style: 'circle',
          message: '翻到下一页之前，请留意这个词。'.repeat(15),
        });
      }
    }
    throw new Error('Book failed to render');
  });
  assert.equal(result.marked, true, JSON.stringify(result));
  const bubble = page.locator('.companion-bubble');
  const box = await bubble.boundingBox({ timeout: 3000 });
  assert.ok(box.x >= 0 && box.x + box.width <= 360 && box.y >= 48 && box.y + box.height <= 592);
  await page.clock.fastForward(20000);
  assert.equal(await bubble.count(), 1);
  await page.clock.fastForward(10000);
  assert.equal(await bubble.count(), 0);
  assert.ok(await page.evaluate(() => window.reader.view.renderer.getContents()
    .every(c => !c.overlayer?.element.querySelector('rect'))));
});
