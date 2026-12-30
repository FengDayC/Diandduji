// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { connectCompanion } from '@/services/companion';
import type { FoliateView } from '@/types/view';

const page = vi.hoisted(() => ({ run: vi.fn(), dispose: vi.fn() }));
vi.mock('@/app/reader/utils/companionPage', () => ({ createCompanionPage: () => page }));

const controller = () => new AbortController();
const connect = (abort: AbortController, ended = vi.fn()) =>
  connectCompanion({} as FoliateView, 'Book', 'account', abort.signal, ended);

beforeEach(() => {
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', { hidden: false });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('refuses a plaintext origin before sending the account token', async () => {
  vi.stubGlobal('location', new URL('http://books.example'));
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  await expect(connect(controller())).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});

it('cancels a handshake if the reader leaves the page', async () => {
  vi.stubGlobal('location', new URL('https://books.example'));
  const fetch = vi.fn((_url: string, init: RequestInit) => {
    window.dispatchEvent(new Event('pagehide'));
    init.signal!.throwIfAborted();
    return Response.json({ reader: 'reader', agent: 'agent' });
  });
  vi.stubGlobal('fetch', fetch);
  const abort = controller();
  await expect(connect(abort)).rejects.toThrow();
  abort.abort();
  expect(fetch).toHaveBeenCalledOnce();
});

it('does not read from a hidden tab and signals connection loss', async () => {
  vi.stubGlobal('document', { hidden: true });
  vi.stubGlobal('location', new URL('https://books.example'));
  const ended = vi.fn();
  let calls = 0;
  let reply = '';
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    switch (new Headers(init.headers).get('x-reader-action')) {
      case 'open':
        return Response.json({ reader: 'reader', agent: 'agent' });
      case 'poll':
        if (++calls > 1) return new Response(null, { status: 401 });
        return Response.json({ id: 'job', command: { name: 'get_reading_context' } });
      case 'reply':
        reply = String(init.body);
    }
    return new Response(null, { status: 204 });
  });
  await connect(controller(), ended);
  await vi.waitFor(() => expect(ended).toHaveBeenCalledOnce());
  expect(page.run).not.toHaveBeenCalled();
  expect(JSON.parse(reply)).toEqual({ id: 'job', result: { error: 'Page unavailable.' } });
  expect(page.dispose).toHaveBeenCalledOnce();
});

it('uses same-origin credentials for their own roles and drops a late answer on stop', async () => {
  vi.stubGlobal('location', new URL('https://books.example'));
  const actions: string[] = [];
  const abort = controller();
  const ended = vi.fn();
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe('https://books.example/api/companion');
    expect(init).toMatchObject({ redirect: 'error', cache: 'no-store', credentials: 'omit' });
    const headers = new Headers(init.headers);
    const action = headers.get('x-reader-action')!;
    actions.push(action);
    expect(headers.get('authorization')).toBe(action === 'open' ? 'Bearer account' : 'Bearer reader');
    if (action === 'open') return Response.json({ reader: 'reader', agent: 'agent' });
    if (action === 'poll' && actions.length === 2) {
      return Response.json({ id: 'job', command: { name: 'get_selection' } });
    }
    if (action === 'poll') return new Promise<Response>(() => {});
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal('fetch', fetch);
  let resolve!: (answer: object) => void;
  page.run.mockReturnValue(
    new Promise((done) => {
      resolve = done;
    }),
  );
  expect(await connect(abort, ended)).toEqual({
    url: 'https://books.example/api/companion',
    token: 'agent',
  });
  await vi.waitFor(() => expect(page.run).toHaveBeenCalledOnce());
  abort.abort();
  resolve({ revision: 'late', selection: 'private' });
  await Promise.resolve();
  expect(actions).toEqual(['open', 'poll', 'poll', 'close']);
  expect(page.dispose).toHaveBeenCalledOnce();
  expect(ended).not.toHaveBeenCalled();
});
