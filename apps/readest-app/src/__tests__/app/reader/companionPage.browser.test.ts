import { afterEach, describe, expect, it, vi } from 'vitest';
import { Overlayer } from 'foliate-js/overlayer.js';
import { createCompanionPage } from '@/app/reader/utils/companionPage';
import type { FoliateView } from '@/types/view';

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
  vi.useRealTimers();
});

const setup = () => {
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;inset:0;width:320px;height:150px';
  const frame = document.createElement('iframe');
  host.append(frame);
  document.body.append(host);
  const doc = frame.contentDocument!;
  doc.body.innerHTML =
    'BEFOREone <b>two</b><i hidden>secret</i><i style="opacity:0">hidden</i>' +
    '<i style="position:absolute;top:900px">later</i><i cfi-inert>gloss</i> oneAFTER';
  const range = doc.createRange();
  range.setStart(doc.body.firstChild!, 6);
  range.setEnd(doc.body.lastChild!, 4);
  const location = { range, cfi: 'first', tocItem: { label: 'Chapter' } };
  const overlayer = new Overlayer(doc);
  host.append(overlayer.element);
  const other = document.implementation.createHTMLDocument();
  other.body.textContent = 'a preloaded chapter';
  const content = { doc, overlayer: overlayer as unknown };
  const view = Object.assign(host, {
    lastLocation: location,
    renderer: Object.assign(host, { getContents: () => [{ doc: other }, content] }),
  }) as unknown as FoliateView;
  const page = createCompanionPage(view, 'Book');
  cleanup.push(() => {
    page.dispose();
    host.remove();
  });
  const read = async () => {
    const result = await page.run({ name: 'get_reading_context' });
    if ('error' in result) throw new Error(result.error);
    return result;
  };
  const mark = (revision: string, occurrence = 1) =>
    page.run({ name: 'mark_text', quote: 'one', revision, occurrence, style: 'circle' });
  return { doc, range, view, location, content, overlayer, page, read, mark };
};

describe('live reader companion', () => {
  it('restricts both text and oversized selections to visible text in this pane', async () => {
    const { doc, page, read } = setup();
    doc.getSelection()!.selectAllChildren(doc.body);
    const result = await read();
    expect(result).toMatchObject({
      title: 'Book',
      chapter: 'Chapter',
      text: 'one two one',
      selection: 'one two one',
    });
    expect(await page.run({ name: 'get_selection' })).toEqual({
      revision: result.revision,
      selection: result.selection,
    });
  });

  it('filters hidden ancestors in WebViews without checkVisibility', async () => {
    const { doc, read } = setup();
    Object.defineProperty(doc.defaultView!.Element.prototype, 'checkVisibility', {
      value: undefined,
    });
    doc.querySelector('b')!.innerHTML = '<i style="visibility:hidden">hidden</i>two';
    expect((await read()).text).toBe('one two one');
  });

  it('clips both ends of text nodes when the spine range includes adjacent pages', async () => {
    const { doc, page, range, read } = setup();
    doc.body.style.cssText = 'margin:0;font:12px/20px monospace;word-break:break-all';
    doc.body.innerHTML =
      '<div style="position:absolute;top:-20px;width:2ch">NOab</div>' +
      '<div style="position:absolute;top:129px;width:2ch">cdNO</div>';
    range.selectNodeContents(doc.body);
    doc.getSelection()!.selectAllChildren(doc.body);
    const result = await read();
    expect(result.text).toBe('ab\ncd');
    expect(result.selection).toBe('ab\ncd');
    for (const quote of ['ab\n', '\ncd']) {
      expect(
        await page.run({
          name: 'mark_text',
          revision: result.revision,
          quote,
          occurrence: 1,
          style: 'circle',
        }),
      ).toMatchObject({ marked: true });
    }
    expect(
      await page.run({
        name: 'mark_text',
        revision: result.revision,
        quote: 'NO',
        occurrence: 1,
        style: 'circle',
      }),
    ).toEqual({ error: 'quote_not_found' });
  });

  it('never draws on hidden text between two visible fragments', async () => {
    const { read, page, overlayer } = setup();
    const { revision } = await read();
    expect(
      await page.run({
        name: 'mark_text',
        revision,
        quote: 'two one',
        occurrence: 1,
        style: 'circle',
      }),
    ).toMatchObject({ marked: true });
    for (const rect of overlayer.element.querySelectorAll('rect')) {
      expect(Number(rect.getAttribute('y')) < 150).toBe(true);
    }
  });

  it('caps long pages and selections and refuses marks beyond the cap', async () => {
    const { doc, range, read, mark } = setup();
    doc.body.style.cssText = 'font:1px/1px monospace;overflow-wrap:anywhere';
    doc.body.textContent = 'x'.repeat(16001) + 'one';
    range.selectNodeContents(doc.body);
    doc.getSelection()!.selectAllChildren(doc.body);
    const result = await read();
    expect(result.text).toHaveLength(16000);
    expect(result.selection).toHaveLength(4000);
    expect(result.truncated).toBe(true);
    expect(await mark(result.revision)).toEqual({ error: 'quote_not_found' });
  });

  it('coalesces duplicate locations and wakes all waits on a selection change', async () => {
    const { page, read, doc, view } = setup();
    const { revision } = await read();
    const wait = () => page.run({ name: 'wait_for_change', revision });
    const pending = [wait(), wait()];
    view.dispatchEvent(new Event('relocate'));
    expect((await read()).revision).toBe(revision);
    doc.getSelection()!.selectAllChildren(doc.querySelector('b')!);
    doc.dispatchEvent(new Event('selectionchange'));
    const changed = await read();
    expect(changed.revision).not.toBe(revision);
    for (const result of await Promise.all([...pending, wait()])) {
      expect(result).toEqual({ ...changed, changed: true });
      expect(changed.selection).toBe('two');
    }
  });

  it('marks the requested occurrence and rejects stale commands after a turn', async () => {
    const { page, doc, read, view, location, overlayer, mark } = setup();
    const { revision } = await read();
    const waiting = page.run({ name: 'wait_for_change', revision });
    expect(await mark(revision, 3)).toEqual({ error: 'quote_not_found' });
    expect(await mark(revision, 2)).toEqual({ revision, marked: true });
    const expected = doc.createRange();
    expected.setStart(doc.body.lastChild!, 1);
    expected.setEnd(doc.body.lastChild!, 4);
    const [, hit] = overlayer.hitTest(expected.getBoundingClientRect());
    expect(hit.startContainer).toBe(doc.body.lastChild);
    expect(hit.toString()).toBe('one');
    location.cfi = 'second';
    view.dispatchEvent(new Event('relocate'));
    expect(await waiting).toMatchObject({ changed: true });
    expect(overlayer.element.childElementCount).toBe(0);
    expect(await mark(revision)).toEqual({ error: 'stale_revision' });
    expect(await page.run({ name: 'clear_mark', revision })).toEqual({ error: 'stale_revision' });
  });

  it('clears temporary marks on request, after ten seconds and on disconnect', async () => {
    vi.useFakeTimers();
    const { page, read, overlayer, mark, content } = setup();
    const { revision } = await read();
    await page.run({
      name: 'mark_text',
      revision,
      quote: 'e tw',
      occurrence: 1,
      style: 'highlight',
    });
    expect(overlayer.element.childElementCount).toBe(1);
    expect(await page.run({ name: 'clear_mark', revision })).toEqual({ revision, marked: false });
    expect(overlayer.element.childElementCount).toBe(0);
    await mark(revision);
    vi.advanceTimersByTime(10000);
    expect(overlayer.element.childElementCount).toBe(0);
    content.overlayer = undefined;
    expect(await mark(revision)).toEqual({ error: 'mark_unavailable' });
    content.overlayer = {
      add() {
        throw new Error('Reader remounted');
      },
      remove() {},
    };
    expect(await mark(revision)).toEqual({ error: 'mark_unavailable' });
    content.overlayer = overlayer;
    await mark(revision);
    page.dispose();
    expect(overlayer.element.childElementCount).toBe(0);
    expect(await mark(revision)).toEqual({ error: 'session_closed' });
  });

  it('shows an optional plain-text message with the mark and cleans them up together', async () => {
    vi.useFakeTimers();
    const { page, read, mark, overlayer, view, location } = setup();
    const { revision } = await read();
    const bubble = () => document.querySelector('.companion-bubble');
    const message = '<b>one</b> · 一';
    const show = () =>
      page.run({ name: 'mark_text', revision, quote: 'one', occurrence: 2, style: 'circle', message });
    await show();
    expect(bubble()?.textContent).toBe(message);
    expect(bubble()?.querySelector('b')).toBeNull();
    expect((await read()).text).toBe('one two one');
    vi.advanceTimersByTime(29999);
    expect(bubble()).not.toBeNull();
    vi.advanceTimersByTime(1);
    expect(bubble()).toBeNull();
    expect(overlayer.element.childElementCount).toBe(0);
    await show();
    await mark(revision);
    expect(bubble()).toBeNull();
    await show();
    await page.run({ name: 'clear_mark', revision });
    expect(bubble()).toBeNull();
    await show();
    location.cfi = 'next';
    view.dispatchEvent(new Event('relocate'));
    expect(bubble()).toBeNull();
    await page.run({
      name: 'mark_text',
      revision: (await read()).revision,
      quote: 'two',
      occurrence: 1,
      style: 'highlight',
      message,
    });
    expect(bubble()?.textContent).toBe(message);
    page.dispose();
    expect(bubble()).toBeNull();
  });

  it('times out without returning text and releases pending reads on disconnect', async () => {
    vi.useFakeTimers();
    const { page, read } = setup();
    const { revision } = await read();
    const first = page.run({ name: 'wait_for_change', revision });
    vi.advanceTimersByTime(12000);
    expect(await first).toEqual({ revision, changed: false });
    const pending = page.run({ name: 'wait_for_change', revision });
    page.dispose();
    expect(await pending).toEqual({ error: 'session_closed' });
  });

  it('does not retain a previous page when the rendered range is gone', async () => {
    const { read, view } = setup();
    const { revision } = await read();
    view.lastLocation = { range: null };
    view.dispatchEvent(new Event('relocate'));
    const next = await read();
    expect(next.revision).not.toBe(revision);
    expect(next).toMatchObject({ text: '', selection: '' });
  });
});
