// Windows offline preview. No listener, no real account and no persistent browser profile.
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { publish, call } = require('./relay.cjs');

async function start({ headless = false, directory } = {}) {
  const { chromium, loadRoute, assets, origin } = require('./runtime.cjs');
  const { POST, grant } = loadRoute();
  const staticFile = assets(grant);
  const endpoint = origin + '/api/companion';
  const browser = await chromium().launch({ channel: 'chrome', headless });
  const context = await browser.newContext({
    viewport: headless ? { width: 1080, height: 800 } : null,
    serviceWorkers: 'block',
    acceptDownloads: false,
  });
  const page = await context.newPage();
  let session;

  function revoke(reader) {
    return POST(new Request(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json', origin,
        authorization: 'Bearer ' + reader, 'x-reader-action': 'close',
      },
      body: '{}',
    }));
  }

  async function endSharing(closed = false) {
    const current = session;
    session = undefined;
    if (!current) return;
    await Promise.all([current.stop(), closed ? undefined : revoke(current.reader)]);
  }

  async function openSharing({ reader, agent }) {
    const stop = await publish(async (message) => {
      // The relay is allowed to submit MCP requests only. It never chooses
      // the URL, role, identity, HTTP headers, or the active reader.
      const reply = await POST(new Request(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + agent },
        body: JSON.stringify(message),
      }));
      if (!reply.ok) throw new Error('MCP ' + reply.status);
      return reply.status === 202 ? null : reply.json();
    }, { directory });
    if (page.isClosed() || closing) {
      await stop();
      throw new Error('Window closed.');
    }
    session = { reader, stop };
  }

  async function readerRequest(route) {
    const req = route.request();
    const headers = await req.allHeaders();
    const action = headers['x-reader-action'];
    if (req.frame() !== page.mainFrame() || !action) return route.abort();
    const response = await POST(new Request(endpoint, {
      method: 'POST', headers, body: req.postData(),
    }));
    if (action === 'open' && response.ok) {
      const pair = await response.json();
      try {
        await openSharing(pair);
      } catch {
        await revoke(pair.reader);
        console.error('无法开启本机共享。请先停止其他试读窗口的共享。');
        return route.fulfill({ status: 409 });
      }
      // Keep the agent token in this process only.
      return route.fulfill({ json: { reader: pair.reader }, headers: { 'cache-control': 'no-store' } });
    }
    if (session && headers.authorization === 'Bearer ' + session.reader &&
        ((action === 'close' && response.ok) || response.status === 401)) {
      await endSharing(true);
    }
    return route.fulfill({ status: response.status, body: await response.text(),
      headers: Object.fromEntries(response.headers) });
  }

  // The reserved .invalid URL is a local fixture. Serve only known assets
  // from the checkout and the app's real POST handler, without network I/O.
  await context.routeWebSocket('**/*', (socket) => socket.close());
  await context.route('**/*', async (route) => {
    try {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== origin || req.frame().page() !== page) return await route.abort();
      if (req.method() === 'POST' && url.href === endpoint) return await readerRequest(route);
      if (req.method() !== 'GET') return await route.abort();
      if (url.pathname === '/reader.html') {
        if (req.frame() !== page.mainFrame() || !['', '?url=/sample.epub'].includes(url.search)) {
          return await route.abort();
        }
        await endSharing();
      }
      const file = staticFile(url.pathname);
      if (!file) return await route.abort();
      await route.fulfill({ ...file, headers: { 'cache-control': 'no-store' } });
    } catch {
      // A cancelled poll on stop or navigation may already have gone away.
      await route.abort().catch(() => {});
    }
  });
  let closing;
  const close = () => closing ??= (async () => {
    try {
      await endSharing();
    } finally {
      await browser.close();
    }
  })();
  page.once('close', () => void close());
  try {
    await page.goto(origin + '/reader.html?url=/sample.epub');
    await page.locator('#ddj-share').waitFor({ state: 'visible', timeout: 10000 });
    return { page, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function main() {
  if (process.argv[2] === 'call') {
    const name = process.argv[3];
    const needsArgs = name && !['get_reading_context', 'get_selection'].includes(name);
    const args = needsArgs && !process.stdin.isTTY ? readFileSync(0, 'utf8').trim() : '';
    const message = {
      jsonrpc: '2.0', id: randomUUID(),
      method: name ? 'tools/call' : 'tools/list',
      params: name ? { name, arguments: JSON.parse(args || '{}') } : {},
    };
    const directory = process.env.NODE_ENV === 'test' ? process.env.DDJ_TEST_FOLDER : undefined;
    const reply = await call(message, { directory });
    if (reply.error) throw new Error(reply.error.message);
    if (reply.result.isError) throw new Error(reply.result.content[0].text);
    console.log(name ? reply.result.content[0].text : JSON.stringify(reply.result.tools.map(t => t.name)));
    return;
  }
  const { close } = await start();
  console.log('点读姬 · Windows 本机试读。请保留此终端。');
  console.log('在试读窗口点「开始共享」并确认，回到对话告诉白龙娘即可。');
  console.log('可点「换书」打开自己的 EPUB。关闭试读窗口或按 Ctrl+C 退出。');
  process.once('SIGINT', () => void close());
}

module.exports = { start };
if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
