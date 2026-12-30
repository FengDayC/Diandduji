const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { promisify } = require('node:util');

if (process.argv[2] === 'client') {
  const { call } = require('./relay.cjs');
  call({ id: 1, method: 'tools/list' }, { directory: process.argv[3] })
    .then((result) => process.stdout.write(JSON.stringify(result)))
    .catch(() => { process.exitCode = 1; });
} else {
  const test = require('node:test');
  const relay = fs.existsSync(path.join(__dirname, 'relay.cjs')) ? require('./relay.cjs') : {};

  const isolated = (name, run) => test(name, { skip: process.platform !== 'win32' }, async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ddj-relay-test-'));
    const options = { directory };
    t.after(() => fs.rmdirSync(directory));
    assert.equal(typeof relay.publish, 'function', 'a local reading session must be publishable');
    await run(options, (handler) => relay.publish(handler, options), (msg) => relay.call(msg, options));
  });

  isolated('same-user client in a second process can call only during sharing', async (
    { directory }, publish, call,
  ) => {
    await assert.rejects(call({}), /not sharing/);
    const stop = await publish(async (message) => ({ id: message.id, result: message.method }));
    try {
      await assert.rejects(publish(async () => null), /already sharing/);
      const { stdout } = await promisify(execFile)(process.execPath, [__filename, 'client', directory], {
        windowsHide: true,
      });
      assert.deepEqual(JSON.parse(stdout), { id: 1, result: 'tools/list' });
    } finally {
      await stop();
    }
    await assert.rejects(call({}), /not sharing/);
    assert.deepEqual(fs.readdirSync(directory), []);
  });

  isolated('encrypts disk traffic, rejects replay, and correlates simultaneous requests', async (
    { directory }, publish, call,
  ) => {
    let count = 0;
    const stop = await publish(async (msg) => {
      count++;
      if (msg.index === 1) await wait(350);
      return { result: msg };
    });
    try {
      const prompt = { index: 1, quote: 'confidential selection' };
      const one = call(prompt);
      const file = path.join(directory, fs.readdirSync(directory).find((name) => name.endsWith('.req')));
      const blob = fs.readFileSync(file);
      assert.equal(blob.includes(prompt.quote), false);
      const two = call({ index: 2 });
      assert.deepEqual(await Promise.all([one, two]), [{ result: prompt }, { result: { index: 2 } }]);
      fs.writeFileSync(file, blob);
      await wait(650);
      assert.equal(count, 2);
    } finally {
      await stop();
    }
    assert.deepEqual(fs.readdirSync(directory), []);
  });

  isolated('ending a session cancels late replies and isolates the next book', async (
    { directory }, publish, call,
  ) => {
    let arrived, release;
    const requested = new Promise((resolve) => { arrived = resolve; });
    const delayed = new Promise((resolve) => { release = resolve; });
    const stop = await publish(async () => { arrived(); return delayed; });
    const pending = assert.rejects(call({}), /ended/);
    await requested;
    await stop();
    const stopNext = await publish(async () => ({ result: 'second' }));
    try {
      release({ result: 'first' });
      await pending;
      assert.deepEqual(await call({}), { result: 'second' });
    } finally {
      await stopNext();
    }
    assert.deepEqual(fs.readdirSync(directory), []);
  });

  isolated('an abandoned client leaves only ciphertext, and a stale lease expires', async (
    { directory }, publish, call,
  ) => {
    const secret = 'private reply text';
    const stop = await publish(async () => ({ result: secret }));
    try {
      // Simulate a caller that exits immediately after atomically posting its request.
      const client = `const {call} = require('./relay.cjs');
        call({ method: 'tools/list' }, { directory: process.argv[1] });
        process.exit(0);`;
      await promisify(execFile)(process.execPath, ['-e', client, directory], {
        cwd: __dirname, windowsHide: true,
      });
      const find = (suffix) => fs.readdirSync(directory).find((name) => name.endsWith(suffix));
      for (let i = 0; i < 60 && !find('.res'); i++) await wait(100);
      const response = path.join(directory, find('.res'));
      assert.equal(fs.readFileSync(response).includes(secret), false);
      const expired = new Date(Date.now() - 60000);
      fs.utimesSync(response, expired, expired);
      fs.utimesSync(path.join(directory, find('.live')), expired, expired);
      await assert.rejects(call({}), /not sharing/);
      assert.deepEqual(fs.readdirSync(directory), []);
    } finally {
      await stop();
    }
  });
}
