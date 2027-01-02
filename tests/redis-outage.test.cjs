const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const { setTimeout: delay } = require('node:timers/promises');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

async function startRedis(t, port) {
  const redis = spawn('redis-server', [
    '--bind', '127.0.0.1', '--port', String(port), '--save', '', '--appendonly', 'no',
  ]);
  t.after(async () => {
    if (redis.exitCode === null && redis.signalCode === null && redis.pid) {
      const stopped = once(redis, 'exit');
      if (process.platform !== 'win32') redis.kill('SIGCONT');
      redis.kill('SIGTERM');
      await stopped;
    }
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Redis did not start')), 4000);
    const fail = error => { clearTimeout(timer); reject(error); };
    redis.once('error', fail);
    redis.once('exit', code => fail(new Error(`Redis exited: ${code}`)));
    let output = '';
    redis.stdout.on('data', chunk => {
      output += chunk;
      if (output.includes('Ready to accept connections')) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  return redis;
}

test('cache commands are bounded during a stall and recover on the same client after an outage', {
  timeout: 15000,
  skip: spawnSync('redis-server', ['--version']).status !== 0 && 'redis-server is required',
}, async (t) => {
  const socket = net.createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  const redis = await startRedis(t, port);
  const source = fs.readFileSync(path.join(__dirname, '../src/db/redis.ts'), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020,
  } }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, {
    exports, process: { env: { REDIS_URL: `redis://127.0.0.1:${port}` } },
    console: { log() {}, error() {} },
    require(name) { return name === 'dotenv/config' ? {} : require(name); },
  });
  const client = exports.redisClient;
  t.after(() => { if (client.isOpen) client.destroy(); });
  await exports.connectRedis();
  await client.set('code', 'https://example.com/');
  if (process.platform !== 'win32') {
    // Stop only this disposable Redis process, keeping the client's socket open.
    // Bound the client queue even if the HTTP layer has stopped waiting.
    assert.equal(redis.kill('SIGSTOP'), true);
    const pending = [];
    let settled = 0;
    try {
      for (let i = 0; i < 256; i++) {
        pending.push(client.get('code').then(value => ({ value }), error => ({ error })).finally(() => { settled++; }));
      }
      // Give the client a chance to flush commands to the still-open socket.
      await delay(75);
      assert.equal(client.isReady, true);
      assert.equal(settled, 0);
      await assert.rejects(client.get('code'), /queue is full/i);
    } finally {
      redis.kill('SIGCONT');
    }
    const results = await Promise.all(pending);
    assert.equal(results.length, 256);
    assert.ok(results.every(result => result.value === 'https://example.com/'));
    assert.equal(await client.get('code'), 'https://example.com/');
  }
  const reconnecting = new Promise(resolve => client.once('reconnecting', resolve));
  const stopped = once(redis, 'exit');
  redis.kill('SIGTERM');
  await stopped;
  await reconnecting;
  let timeout;
  try {
    await assert.rejects(Promise.race([
      client.get('code'),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('cache request remained pending')), 1000); }),
    ]), error => !/remained pending/.test(error.message));
  } finally {
    clearTimeout(timeout);
  }

  await startRedis(t, port);
  const until = Date.now() + 5000;
  while (!client.isReady && Date.now() < until) await delay(50);
  assert.equal(client.isReady, true, 'the existing client reconnected');
  assert.equal(await client.get('code'), null, 'the empty Redis instance does not return an old value');
  await client.set('code', 'https://new.example/');
  assert.equal(await client.get('code'), 'https://new.example/');

  // Exercise the real HTTP redirect handler with the recovered real Redis
  // client, while replacing only PostgreSQL with a fixed fixture.
  const express = require('express');
  let app;
  const fakeExpress = Object.assign(() => {
    app = express();
    app.listen = () => {};
    return app;
  }, { json: express.json });
  const serverSource = fs.readFileSync(path.join(__dirname, '../src/server.ts'), 'utf8');
  const serverCode = ts.transpileModule(serverSource, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true,
  } }).outputText;
  vm.runInNewContext(serverCode, {
    exports: {}, process: { env: {}, on() {} }, URL, console: { log() {}, error() {} }, setTimeout, clearTimeout,
    require(name) {
      if (name === 'express') return fakeExpress;
      if (name === './db/postgres') return { pool: { async query() {
        return { rows: [{ original_url: 'https://destination.example/' }] };
      } } };
      if (name === './db/redis') return { redisClient: client, connectRedis() {} };
      if (name === './services/url.service') return {};
      throw new Error('Unexpected import: ' + name);
    },
  });
  const server = require('node:http').createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/code`, { redirect: 'manual' });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), 'https://destination.example/');
    assert.equal(await client.get('code'), 'https://new.example/');
    const key = 'url-shortener:destination:code';
    assert.equal(await client.get(key), 'https://destination.example/');
    const ttl = await client.ttl(key);
    assert.ok(ttl > 0 && ttl <= 300, `unexpected cache TTL: ${ttl}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
