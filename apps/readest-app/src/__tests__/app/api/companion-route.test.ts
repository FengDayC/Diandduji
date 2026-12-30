// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/companion/route';

vi.mock('@/utils/access', () => ({
  validateUserAndToken: async (auth: string) =>
    auth === 'Bearer signed-in' ? { user: { id: 'reader' }, token: 'signed-in' } : {},
}));

const site = 'https://books.example';
const send = (
  token: string,
  action = '',
  body: unknown = {},
  headers: Record<string, string> = {},
  base = site,
) =>
  POST(
    new Request(`${base}/api/companion`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        ...(action && { 'x-reader-action': action, origin: site }),
        ...headers,
      },
      body: JSON.stringify(body),
    }),
  );

const rpc = (token: string, method: string, params: object = {}) =>
  send(token, '', { jsonrpc: '2.0', id: 1, method, params });

const call = (token: string, name: string, args = {}) =>
  rpc(token, 'tools/call', { name, arguments: args });

const readers: string[] = [];
const open = async () => {
  const response = await send('signed-in', 'open');
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toContain('no-store');
  const pair: { reader: string; agent: string } = await response.json();
  readers.push(pair.reader);
  return pair;
};

beforeEach(() => {
  vi.stubEnv('SELF_HOSTED', 'true');
  vi.stubEnv('API_BASE_URL', site);
});

afterEach(async () => {
  vi.useRealTimers();
  for (const key of readers.splice(0)) await send(key, 'close');
  vi.unstubAllEnvs();
});

describe('live reading MCP', () => {
  it('requires sign-in, HTTPS, the pinned origin and a self-hosted server', async () => {
    expect((await send('not-signed-in', 'open')).status).toBe(401);
    const http = await send('signed-in', 'open', {}, {}, 'http://books.example');
    expect(http.status).toBe(403);
    const spoofed = await send(
      'signed-in',
      'open',
      {},
      { 'x-forwarded-proto': 'https' },
      'http://books.example',
    );
    expect(spoofed.status).toBe(403);
    const foreign = await send('signed-in', 'open', {}, { origin: 'https://other.example' });
    expect(foreign.status).toBe(403);
    const downgraded = await send('signed-in', 'open', {}, { 'x-forwarded-proto': 'http' });
    expect(downgraded.status).toBe(403);
    vi.stubEnv('SELF_HOSTED', 'false');
    expect((await send('signed-in', 'open')).status).toBe(403);
  });

  it('keeps the account, library, reader and agent credentials separate', async () => {
    const { reader, agent } = await open();
    expect(reader).not.toBe(agent);
    expect((await send(agent, 'close')).status).toBe(401);
    for (const token of [reader, 'signed-in', 'readest_' + 'f'.repeat(64)]) {
      expect((await rpc(token, 'tools/list')).status).toBe(401);
    }
    const tools = (await (await rpc(agent, 'tools/list')).json()).result.tools;
    expect(tools.map((tool: { name: string }) => tool.name)).toEqual([
      'get_reading_context',
      'get_selection',
      'wait_for_change',
      'mark_text',
      'clear_mark',
    ]);
    expect(tools[3].annotations.readOnlyHint).toBe(false);
    expect((await (await call(agent, 'get_book')).json()).error.code).toBe(-32602);
    const missingRevision = await call(agent, 'mark_text', { quote: 'test' });
    const otherBook = await call(agent, 'get_selection', { book: 'other' });
    expect((await missingRevision.json()).result.isError).toBe(true);
    expect((await otherBook.json()).result.isError).toBe(true);
  });

  it('correlates each call to one view, rejects replay, and drops pending calls on stop', async () => {
    const a = await open();
    const b = await open();
    const waiting = call(a.agent, 'get_reading_context');
    const job = await (await send(a.reader, 'poll')).json();
    expect(job.command).toEqual({ name: 'get_reading_context' });
    const result = { revision: crypto.randomUUID(), text: 'only this page' };
    const reply = { id: job.id, result };
    expect((await send(b.reader, 'reply', reply)).status).toBe(409);
    expect((await send(a.reader, 'reply', reply)).status).toBe(204);
    expect((await send(a.reader, 'reply', reply)).status).toBe(409);
    const answer = await waiting;
    expect(answer.headers.get('cache-control')).toContain('no-store');
    expect(JSON.parse((await answer.json()).result.content[0].text)).toEqual(result);
    const poll = send(a.reader, 'poll');
    const pending = call(a.agent, 'wait_for_change', { revision: result.revision });
    expect((await (await poll).json()).command.name).toBe('wait_for_change');
    expect((await send(a.reader, 'close')).status).toBe(204);
    expect((await (await pending).json()).result.isError).toBe(true);
    expect((await rpc(a.agent, 'tools/list')).status).toBe(401);
    expect((await rpc(b.agent, 'tools/list')).status).toBe(200);
  });

  it('accepts only matching replies, applies defaults and rejects extra response fields', async () => {
    const { agent, reader } = await open();
    const revision = crypto.randomUUID();
    const waiting = call(agent, 'mark_text', { quote: '第一章', revision });
    const job = await (await send(reader, 'poll')).json();
    expect(job.command).toEqual({
      name: 'mark_text',
      quote: '第一章',
      revision,
      occurrence: 1,
      style: 'circle',
    });
    const result = { revision, marked: true };
    const invalid = await send(reader, 'reply', { id: job.id, result: { ...result, raw: 'x' } });
    expect(invalid.status).toBe(400);
    expect((await send(reader, 'reply', { id: job.id, result })).status).toBe(204);
    expect(JSON.parse((await (await waiting).json()).result.content[0].text)).toEqual(result);
  });

  it('advertises and delivers only nonblank mark messages up to 240 characters', async () => {
    const { agent, reader } = await open();
    const tools = (await (await rpc(agent, 'tools/list')).json()).result.tools;
    const mark = tools.find((tool: { name: string }) => tool.name === 'mark_text');
    expect(mark.inputSchema.properties.message).toMatchObject({ type: 'string', maxLength: 240 });
    const args = { quote: 'fixture', revision: crypto.randomUUID() };
    for (const message of ['', ' \t\n', '字'.repeat(241), { html: 'no' }]) {
      const response = await call(agent, 'mark_text', { ...args, message });
      expect((await response.json()).result.isError).toBe(true);
    }
    const message = '这里的 fixture 是测试样本。'.padEnd(240, '字');
    const waiting = call(agent, 'mark_text', { ...args, message });
    const job = await (await send(reader, 'poll')).json();
    expect(job.command).toMatchObject({ name: 'mark_text', ...args, message });
    const result = { revision: args.revision, marked: true };
    await send(reader, 'reply', { id: job.id, result });
    expect(JSON.parse((await (await waiting).json()).result.content[0].text)).toEqual(result);
  });

  it('limits sessions per account and frees a slot on close', async () => {
    const a = await open();
    for (let i = 0; i < 3; i++) await open();
    expect((await send('signed-in', 'open')).status).toBe(429);
    await send(a.reader, 'close');
    await open();
  });

  it('bounds concurrent calls and still lets the reader revoke a rate-limited agent', async () => {
    const { agent, reader } = await open();
    const calls = [];
    for (let i = 0; i < 4; i++) {
      calls.push(call(agent, 'get_selection'));
      const job = await (await send(reader, 'poll')).json();
      expect(job.command.name).toBe('get_selection');
    }
    const full = await call(agent, 'get_selection');
    expect((await full.json()).result.isError).toBe(true);
    await send(reader, 'close');
    for (const answer of await Promise.all(calls)) {
      expect((await answer.json()).result.isError).toBe(true);
    }
    const other = await open();
    for (let i = 0; i < 120; i++) {
      expect((await rpc(other.agent, 'ping')).status).toBe(200);
    }
    expect((await rpc(other.agent, 'ping')).status).toBe(429);
    expect((await send(other.reader, 'close')).status).toBe(204);
    expect((await rpc(other.agent, 'ping')).status).toBe(401);
  });

  it('expires even if an agent continues calling, and caps request size', async () => {
    const { agent } = await open();
    expect((await call(agent, 'mark_text', { quote: 'x'.repeat(18000) })).status).toBe(413);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 31_000);
    expect((await rpc(agent, 'tools/list')).status).toBe(401);
  });
});
