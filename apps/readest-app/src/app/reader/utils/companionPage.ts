import { Overlayer } from 'foliate-js/overlayer.js';
import type { CompanionCommand, CompanionResult } from '@/libs/companionTypes';
import type { FoliateView } from '@/types/view';

// Foliate excludes search overlays from annotation clicks and hover events.
const MARK_KEY = 'foliate-search:diandduji-live';
const TEXT_LIMIT = 16000;
const SELECTION_LIMIT = 4000;
const visibility = { checkOpacity: true, checkVisibilityCSS: true };
const ignored =
  'script,style,template,noscript,rt,rp,rtc,[hidden],[cfi-inert],[aria-hidden="true"]';
const blocks = 'p,h1,h2,h3,h4,h5,h6,li,div,section,article,td,th,figcaption,blockquote,pre,dt,dd';

type PageOverlayer = Pick<Overlayer, 'add' | 'remove'>;
type Span = { node: Text; offset: number; start: number; end: number };

const isVisible = (element: Element) => {
  if (element.checkVisibility) return element.checkVisibility(visibility);
  // Older WebViews still return line boxes for invisible or transparent text.
  for (let el: Element | null = element; el; el = el.parentElement) {
    const style = getComputedStyle(el);
    if (style.visibility !== 'visible' || style.opacity === '0' || style.display === 'none') {
      return false;
    }
  }
  return true;
};

// Keep the character map local. The agent can only quote text in this snapshot,
// never submit an arbitrary selector, CFI or screen coordinate.
const readVisible = (view: FoliateView) => {
  const range = view.lastLocation?.range;
  const doc = range?.startContainer.ownerDocument;
  const frame = doc?.defaultView?.frameElement;
  const spans: Span[] = [];
  let text = '';
  let start = -1;
  let end = -1;
  let truncated = false;
  if (
    !range ||
    range.collapsed ||
    !doc?.body ||
    !frame?.isConnected ||
    !isVisible(frame) ||
    document.hidden ||
    !view.isConnected
  ) {
    return { spans, text, start, end, truncated };
  }

  // Other entries may be preloaded chapters, even entries with the same spine index.
  const content = view.renderer.getContents().find((item) => item.doc === doc);
  if (!content) return { spans, text, start, end, truncated };
  const selection = doc.getSelection();
  const selected = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
  const pane = view.renderer.getBoundingClientRect();
  const origin = frame.getBoundingClientRect();
  const left = pane.left - origin.left;
  const right = pane.right - origin.left;
  const top = pane.top - origin.top;
  const bottom = pane.bottom - origin.top;
  const walker = doc.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_TEXT);
  const piece = doc.createRange();
  let lastBlock: Element | null = null;

  // A range in parallel columns can include the tail of the previous page or
  // the start of the next one. Subdivide only the runs crossing a pane edge.
  const append = (node: Text, from: number, to: number, block: Element | null) => {
    if (to <= from || truncated) return;
    piece.setStart(node, from);
    piece.setEnd(node, to);
    const rects = Array.from(piece.getClientRects()).filter((r) => r.width && r.height);
    if (!rects.some((r) => r.right > left && r.left < right && r.bottom > top && r.top < bottom)) {
      return;
    }
    if (rects.some((r) => r.left < left || r.right > right || r.top < top || r.bottom > bottom)) {
      if (to - from === 1) return;
      const mid = Math.floor((from + to) / 2);
      append(node, from, mid, block);
      append(node, mid, to, block);
      return;
    }
    if (text && lastBlock !== block && !text.endsWith('\n') && text.length < TEXT_LIMIT) {
      text += '\n';
    }
    lastBlock = block;
    const limit = Math.min(to, from + TEXT_LIMIT - text.length);
    truncated = limit < to;
    if (limit === from) return;
    if (selected?.intersectsNode(node)) {
      const a = node === selected.startContainer ? Math.max(from, selected.startOffset) : from;
      const b = node === selected.endContainer ? Math.min(limit, selected.endOffset) : limit;
      if (a < b) {
        if (start < 0) start = text.length + a - from;
        end = text.length + b - from;
      }
    }
    const at = text.length;
    text += node.data.slice(from, limit);
    spans.push({ node, offset: from, start: at, end: text.length });
  };

  // Start at the first boundary, even in a single-file book with a huge body.
  const first = range.startContainer;
  walker.currentNode = first.childNodes[range.startOffset] ?? first;
  for (let node: Node | null = walker.currentNode; node; node = walker.nextNode()) {
    if (truncated || range.comparePoint(node, 0) > 0) break;
    if (node.nodeType !== Node.TEXT_NODE || !range.intersectsNode(node)) continue;
    const parent = node.parentElement;
    if (!parent || parent.closest(ignored) || !isVisible(parent)) continue;
    const from = node === first ? range.startOffset : 0;
    const to = node === range.endContainer ? range.endOffset : (node as Text).length;
    append(node as Text, from, to, parent.closest(blocks));
  }
  return { spans, text, start, end, truncated, content };
};

const quoteRanges = (
  page: ReturnType<typeof readVisible>,
  quote: string,
  occurrence: number,
) => {
  if (!quote.trim() || !Number.isSafeInteger(occurrence) || occurrence < 1) return [];
  let end = 0;
  for (let n = 0; n < occurrence; n++) {
    const index = page.text.indexOf(quote, end);
    if (index < 0) return [];
    end = index + quote.length;
  }
  const start = end - quote.length;
  const ranges: Range[] = [];
  for (const span of page.spans) {
    if (span.end <= start || span.start >= end) continue;
    const from = span.offset + Math.max(start - span.start, 0);
    const to = span.offset + Math.min(end, span.end) - span.start;
    // Join adjacent inline markup, but never paint omitted text between columns.
    const previous = ranges.at(-1);
    const range = span.node.ownerDocument.createRange();
    if (previous) {
      range.setStart(previous.endContainer, previous.endOffset);
      range.setEnd(span.node, from);
      if (!range.toString()) {
        previous.setEnd(span.node, to);
        continue;
      }
    }
    range.setStart(span.node, from);
    range.setEnd(span.node, to);
    ranges.push(range);
  }
  return ranges;
};

// Anchor to Foliate's painted shapes in the host viewport. This includes the
// frame's offset, zoom and column transforms without modifying the EPUB DOM.
function showMessage(view: FoliateView, groups: Element[], text: string, clear: () => void) {
  const layer = document.createElement('div');
  layer.className = 'companion-layer';
  layer.setAttribute('role', 'status');
  const bubble = document.createElement('div');
  bubble.className = 'companion-bubble eink-bordered';
  const button = document.createElement('button');
  button.type = 'button';
  button.dir = 'auto';
  button.textContent = text;
  button.onmousedown = (event) => event.preventDefault();
  button.onclick = (event) => {
    event.stopPropagation();
    clear();
  };
  bubble.append(button);
  layer.append(bubble);
  document.body.append(layer);

  const position = () => {
    const safe = layer.getBoundingClientRect();
    const pane = view.renderer.getBoundingClientRect();
    const left = Math.max(safe.left, pane.left + 10);
    const right = Math.min(safe.right, pane.right - 10);
    const top = Math.max(safe.top, pane.top + 10);
    const bottom = Math.min(safe.bottom, pane.bottom - 10);
    const lines = groups
      .flatMap((group) => Array.from(group.children, (el) => el.getBoundingClientRect()))
      .filter(
        (r) =>
          r.width &&
          r.height &&
          r.right > pane.left &&
          r.left < pane.right &&
          r.bottom > pane.top &&
          r.top < pane.bottom,
      );
    bubble.hidden = !lines.length;
    if (!lines.length) return;

    const first = lines.reduce((a, b) => (a.top < b.top ? a : b));
    const last = lines.reduce((a, b) => (a.bottom > b.bottom ? a : b));
    const above = first.top - top - 14;
    const below = bottom - last.bottom - 14;
    bubble.style.maxWidth = `min(22rem, ${Math.max(0, right - left)}px)`;
    const width = bubble.offsetWidth;
    // Prefer the space beside a single line. On a narrow page use the edge
    // of the whole quote so the bubble doesn't cover the next circled line.
    const beside =
      lines.length === 1 &&
      (right - first.right >= width + 14 || first.left - left >= width + 14);
    const up = below < button.scrollHeight + 2 && above > below;
    const space = beside ? bottom - top : up ? above : below;
    button.style.maxHeight = Math.max(48, space - 2) + 'px';
    const height = bubble.offsetHeight;
    const anchor = beside || up ? first : last;
    const x = anchor.left + anchor.width / 2;
    const y = anchor.top + anchor.height / 2;
    let start = Math.max(left, Math.min(right - width, x - width / 2));
    let desired = up ? first.top - height - 14 : last.bottom + 14;
    let side = up ? 'above' : 'below';
    if (beside) {
      const after = right - anchor.right >= width + 14;
      start = after ? anchor.right + 14 : anchor.left - width - 14;
      desired = y - height / 2;
      side = after ? 'right' : 'left';
    }
    const offset = Math.max(top, Math.min(desired, bottom - height));
    const tip = beside ? Math.min(height - 16, y - offset) : Math.min(width - 16, x - start);
    bubble.style.left = start - safe.left + 'px';
    bubble.style.top = offset - safe.top + 'px';
    bubble.style.setProperty('--tip', Math.max(16, tip) + 'px');
    bubble.dataset['side'] = side;
  };
  const observer = new ResizeObserver(position);
  observer.observe(view.renderer);
  position();
  return {
    position,
    remove() {
      observer.disconnect();
      layer.remove();
    },
  };
}

export const createCompanionPage = (view: FoliateView, title: string) => {
  let disposed = false;
  let revision = '';
  let previous = '';
  let currentDoc: Document | undefined;
  let marked: { overlayer: PageOverlayer; count: number } | undefined;
  let message: ReturnType<typeof showMessage> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const waits = new Set<(result: CompanionResult) => void>();

  const clear = () => {
    clearTimeout(expiry);
    message?.remove();
    message = undefined;
    if (marked) {
      for (let i = 0; i < marked.count; i++) marked.overlayer.remove(MARK_KEY + i);
    }
    marked = undefined;
  };

  const refresh = () => {
    const page = readVisible(view);
    const { text, start, end, truncated, content } = page;
    const chapter = view.lastLocation?.tocItem?.label?.slice(0, 256) ?? '';
    const identity = JSON.stringify([view.lastLocation?.cfi, chapter, text, start, end, truncated]);
    const changed = identity !== previous || content?.doc !== currentDoc;
    if (changed) {
      clear();
      previous = identity;
      revision = crypto.randomUUID();
      if (content?.doc !== currentDoc) {
        currentDoc?.removeEventListener('selectionchange', refresh);
        currentDoc = content?.doc;
        currentDoc?.addEventListener('selectionchange', refresh);
      }
    }
    const context = {
      revision,
      title: title.slice(0, 256),
      chapter,
      text,
      selection: start < 0 ? '' : text.slice(start, Math.min(end, start + SELECTION_LIMIT)),
      truncated: truncated || end - start > SELECTION_LIMIT,
    };
    message?.position();
    if (changed) for (const finish of waits) finish({ ...context, changed: true });
    return { page, context };
  };

  const run = async (command: CompanionCommand): Promise<CompanionResult> => {
    if (disposed) return { error: 'session_closed' };
    const { page, context } = refresh();
    if (command.name === 'get_reading_context') return context;
    if (command.name === 'get_selection') return { revision, selection: context.selection };
    if (command.name === 'wait_for_change') {
      if (command.revision !== revision) return { ...context, changed: true };
      return new Promise((resolve) => {
        const finish = (result: CompanionResult) => {
          clearTimeout(timer);
          waits.delete(finish);
          resolve(result);
        };
        const timer = setTimeout(() => finish({ revision, changed: false }), 12000);
        waits.add(finish);
      });
    }
    if (command.revision !== revision) return { error: 'stale_revision' };
    if (command.name === 'clear_mark') {
      clear();
      return { revision, marked: false };
    }
    const ranges = quoteRanges(page, command.quote, command.occurrence);
    if (!ranges.length) return { error: 'quote_not_found' };
    const overlayer = page.content?.overlayer as PageOverlayer | undefined;
    if (!overlayer?.add || !overlayer.remove) return { error: 'mark_unavailable' };
    clear();
    marked = { overlayer, count: ranges.length };
    try {
      const circle = command.style === 'circle';
      const draw = circle ? Overlayer.outline : Overlayer.highlight;
      const options = circle
        ? { color: '#e45137', width: 2, radius: 12, padding: 2 }
        : { color: '#fbbf24' };
      const groups: Element[] = [];
      for (const [i, range] of ranges.entries()) {
        const paint = (rects: Parameters<typeof draw>[0]) => {
          const group = draw(rects, options);
          groups[i] = group;
          // A redraw replaces the old group after the callback returns.
          if (message) queueMicrotask(() => message?.position());
          return group;
        };
        overlayer.add(MARK_KEY + i, range, command.message ? paint : draw, options);
      }
      if (command.message) message = showMessage(view, groups, command.message, clear);
    } catch {
      clear();
      return { error: 'mark_unavailable' };
    }
    expiry = setTimeout(clear, command.message ? 30000 : 10000);
    return { revision, marked: true };
  };

  view.addEventListener('relocate', refresh);
  document.addEventListener('visibilitychange', refresh);
  return {
    run,
    dispose() {
      disposed = true;
      view.removeEventListener('relocate', refresh);
      document.removeEventListener('visibilitychange', refresh);
      currentDoc?.removeEventListener('selectionchange', refresh);
      currentDoc = undefined;
      previous = '';
      clear();
      for (const finish of waits) finish({ error: 'session_closed' });
    },
  };
};
