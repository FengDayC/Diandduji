// Offline test host. Load the project's TypeScript directly with Node 24.
// Only the sign-in and server environment are stand-ins. No HTTP listener.
const fs = require('node:fs');
const path = require('node:path');
const { homedir } = require('node:os');
const { pathToFileURL, fileURLToPath } = require('node:url');
const { registerHooks, stripTypeScriptTypes } = require('node:module');
const { randomBytes } = require('node:crypto');

const root = path.resolve(__dirname, '../..');
const app = path.join(root, 'apps/readest-app');
const src = path.join(app, 'src');
const foliate = path.join(root, 'packages/foliate-js');
const origin = 'https://diandduji.invalid';

// A normal workspace installation takes precedence. The offline Windows
// checkout can also use the already-installed copies of these two packages.
function dependency(name, fallback) {
  try {
    return require.resolve(name, { paths: [app] });
  } catch {
    return require.resolve(path.join(homedir(), fallback, name));
  }
}

function chromium() {
  return require(dependency('playwright', '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules')).chromium;
}

function loadRoute() {
  const zod = dependency('zod', 'AppData/Roaming/npm/node_modules/@agentclientprotocol/codex-acp/node_modules');
  // This grant is accepted only in this isolated test process, for the one
  // window whose API calls we handle. It is never used on an external server.
  const grant = randomBytes(32).toString('hex');
  const mocks = {
    '@/utils/access': `export async function validateUserAndToken(auth) {
      return auth === 'Bearer ${grant}' ? {user:{id:'local-preview'}} : {};
    }`,
    '@/services/runtimeConfig': `export const getServerRuntimeConfig = () => ({
      selfHosted:true, apiBaseUrl:'${origin}'
    });`,
    // CrossPoint's web module also imports Next and the database.
    '@/libs/crosspoint': `import { randomBytes, createHash } from 'node:crypto';
      export const newSecret = () => randomBytes(32).toString('hex');
      export const sha256Hex = async text => createHash('sha256').update(text).digest('hex');`,
  };
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (Object.hasOwn(mocks, specifier)) {
        return { url: 'preview:' + specifier, shortCircuit: true };
      }
      if (specifier === 'zod') return next(pathToFileURL(zod).href, context);
      if (specifier.startsWith('@/')) {
        return next(pathToFileURL(path.join(src, specifier.slice(2) + '.ts')).href, context);
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url.startsWith('preview:')) {
        return { format: 'module', source: mocks[url.slice(8)], shortCircuit: true };
      }
      if (url.endsWith('.ts') && url.startsWith(pathToFileURL(src + path.sep).href)) {
        return { format: 'module', source: compile(fileURLToPath(url)), shortCircuit: true };
      }
      return next(url, context);
    },
  });
  try {
    return { POST: require(path.join(src, 'app/api/companion/route.ts')).POST, grant };
  } finally {
    hooks.deregister();
  }
}

function compile(file) {
  return stripTypeScriptTypes(fs.readFileSync(file, 'utf8'), { mode: 'transform' });
}

function assets(grant) {
  const read = (file) => fs.readFileSync(path.join(__dirname, file), 'utf8');
  const html = fs.readFileSync(path.join(foliate, 'reader.html'), 'utf8')
    .replace('<title>', '<link rel="stylesheet" href="/companion.css"><title>')
    .replace('connect-src \'self\' blob: data: *', 'connect-src \'self\' blob: data:')
    .replace('Drop a book here!', '拖入一本 EPUB')
    .replace('Or <button id="file-button">choose a file</button> to open it.', '<button id="file-button">选择 EPUB</button>')
    .replace('<input type="file"', '<input accept=".epub" type="file"')
    .replace('<div id="menu-button"', read('toolbar.html') + '<div id="menu-button"')
    .concat('\n<script type="module" src="/trial.js"></script>');
  const files = new Map([
    ['/companion.css', { contentType: 'text/css', path: path.join(src, 'styles/companion.css') }],
    ['/reader.html', { contentType: 'text/html; charset=utf-8', body: html }],
    ['/sample.epub', { contentType: 'application/epub+zip', path: path.join(app, 'e2e/fixtures/books/orientation-bilingual.epub') }],
    ['/trial.js', { body: read('trial.mjs').replace('__GRANT__', grant) }],
    ['/companion.js', { body: compile(path.join(src, 'services/companion.ts')).replace('@/app/reader/utils/companionPage', './page.js') }],
    ['/page.js', { body: compile(path.join(src, 'app/reader/utils/companionPage.ts')).replace('foliate-js/overlayer.js', './overlayer.js') }],
  ]);
  return (pathname) => {
    const file = files.get(pathname);
    if (file) return { contentType: 'text/javascript', ...file };
    // Never expose the workspace as a static root.
    if (/^\/(?:ui\/|vendor\/)?[a-z0-9-]+\.js$/i.test(pathname)) {
      const filename = path.join(foliate, pathname);
      if (fs.existsSync(filename)) return { contentType: 'text/javascript', path: filename };
    }
    return null;
  };
}

module.exports = { chromium, loadRoute, assets, origin };
