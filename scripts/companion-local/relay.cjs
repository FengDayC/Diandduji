// Local preview only. The desktop process and the CLI may be in different
// Windows network sandboxes. Only CurrentUser-protected envelopes cross them.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');

const home = path.join(os.homedir(), 'AppData', 'Local', 'Temp', 'Diandduji-Companion');
const nonce = () => randomBytes(16).toString('hex');
const leaseMs = 15_000;
const callMs = 22_000;
const maxSize = 256 * 1024;
const slot = /^([0-9a-f]{32})(?:\.live|\.[0-9a-f]{32}\.(?:req|res)(?:\.part)?)$/;

function dpapi(bytes, protect) {
  const exe = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const method = protect ? 'Protect' : 'Unprotect';
  const script = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security;
    $b=[Convert]::FromBase64String([Console]::In.ReadToEnd());
    $v=[Security.Cryptography.ProtectedData]::${method}($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);
    [Console]::Out.Write([Convert]::ToBase64String($v))`;
  const result = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-Command', script], {
    input: bytes.toString('base64'), encoding: 'utf8', windowsHide: true, timeout: 5000,
  });
  if (result.status !== 0 || !result.stdout) throw new Error('Local DPAPI operation failed.');
  return Buffer.from(result.stdout, 'base64');
}

function remove(file) {
  try { fs.unlinkSync(file); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function live(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  return stat?.isFile() && Date.now() - stat.mtimeMs < leaseMs;
}

function sessions(directory) {
  if (process.platform !== 'win32') throw new Error('Local sharing needs Windows DPAPI.');
  fs.mkdirSync(directory, { recursive: true });
  if (!fs.lstatSync(directory).isDirectory()) throw new Error('Invalid local relay directory.');
  const active = [];
  for (const name of fs.readdirSync(directory)) {
    const match = slot.exec(name);
    if (!match) continue;
    const file = path.join(directory, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) continue;
    const lease = name.endsWith('.live');
    if (Date.now() - stat.mtimeMs >= (lease ? leaseMs : callMs)) remove(file);
    else if (lease) active.push(match[1]);
  }
  return active;
}

// Bind the direction, session and request ID inside the authenticated payload.
function write(file, value) {
  const data = Buffer.from(JSON.stringify({ name: path.basename(file), at: Date.now(), value }));
  if (data.length > maxSize - 1024) throw new Error('Local message too large.');
  const part = file + '.part';
  fs.writeFileSync(part, dpapi(data, true), { flag: 'wx' });
  try { fs.renameSync(part, file); } finally { remove(part); }
}

function read(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > maxSize) throw new Error('Invalid local envelope.');
  const envelope = JSON.parse(dpapi(fs.readFileSync(file), false).toString('utf8'));
  const age = Date.now() - envelope.at;
  if (envelope.name !== path.basename(file) || !(age >= 0 && age < callMs)) {
    throw new Error('Expired or mismatched local message.');
  }
  return envelope.value;
}

async function publish(handle, { directory = home } = {}) {
  const session = nonce();
  const lease = path.join(directory, session + '.live');
  if (sessions(directory).length) throw new Error('A local reader is already sharing.');
  fs.writeFileSync(lease, '', { flag: 'wx' });
  if (sessions(directory).length !== 1) {
    remove(lease);
    throw new Error('A local reader is already sharing.');
  }
  const seen = new Map();
  let active = true;
  const files = () => fs.readdirSync(directory).filter((n) => n.startsWith(session + '.') && slot.test(n));
  const stop = async () => {
    active = false;
    clearInterval(timer);
    remove(lease);
    for (const name of files()) remove(path.join(directory, name));
  };
  const answer = async (name) => {
    const file = path.join(directory, name);
    let message;
    try {
      if (seen.has(name)) return;
      message = read(file);
      seen.set(name, Date.now() + callMs);
    } finally {
      remove(file);
    }
    let reply;
    try { reply = { ok: true, value: await handle(message) }; }
    catch { reply = { ok: false }; }
    if (active && live(lease) && Date.now() < seen.get(name)) {
      write(file.slice(0, -3) + 'res', reply);
    }
  };
  let touched = Date.now();
  const timer = setInterval(() => {
    try {
      if (!live(lease)) return void stop().catch(() => {});
      if (Date.now() - touched >= 2000) {
        touched = Date.now();
        fs.utimesSync(lease, new Date(), new Date());
        for (const [id, until] of seen) if (until <= touched) seen.delete(id);
        sessions(directory); // Reap abandoned responses and interrupted writes.
      }
      const request = files().find((name) => name.endsWith('.req'));
      if (request) void answer(request).catch(() => {}); // Discard invalid envelopes.
    } catch {
      void stop().catch(() => {});
    }
  }, 80);
  return stop;
}

async function call(message, { directory = home } = {}) {
  const active = sessions(directory);
  if (active.length !== 1) throw new Error('Local reader is not sharing.');
  const lease = path.join(directory, active[0] + '.live');
  const base = path.join(directory, active[0] + '.' + nonce());
  const deadline = Date.now() + callMs;
  try {
    write(base + '.req', message);
    while (Date.now() < deadline) {
      if (!live(lease)) throw new Error('Local reading session ended.');
      if (fs.existsSync(base + '.res')) {
        const result = read(base + '.res');
        if (!live(lease)) throw new Error('Local reading session ended.');
        if (!result.ok) throw new Error('Local reader could not complete the request.');
        return result.value;
      }
      await wait(80);
    }
    throw new Error('Local reader timed out.');
  } finally {
    remove(base + '.req');
    remove(base + '.res');
  }
}

module.exports = { publish, call };
