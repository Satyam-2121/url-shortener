const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const express = require('express');

async function startServer(t, { pool, redisClient, env = {}, createShortUrl }) {
  let app;
  const fakeExpress = Object.assign(() => {
    app = express();
    app.listen = () => {};
    return app;
  }, { json: express.json });
  const source = fs.readFileSync(path.join(__dirname, '../src/server.ts'), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true,
  } }).outputText;
  vm.runInNewContext(compiled, {
    exports: {}, process: { env, on() {} }, URL, console, setTimeout, clearTimeout,
    require(name) {
      if (name === 'express') return fakeExpress;
      if (name === './db/postgres') return { pool };
      if (name === './db/redis') return { redisClient, connectRedis() {} };
      if (name === './services/url.service') return { createShortUrl };
      throw new Error(`Unexpected import: ${name}`);
    },
  });
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test('generated links use the configured public prefix, not the incoming host', async (t) => {
  const base = await startServer(t, {
    env: { PUBLIC_BASE_URL: 'https://short.example/links/' },
    async createShortUrl(originalUrl) {
      return { short_code: 'abc123', original_url: originalUrl };
    },
  });
  const response = await fetch(base + '/shorten', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-host': 'proxy.example',
    },
    body: '{"url":"https://example.com/target"}',
  });
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), {
    originalUrl: 'https://example.com/target',
    shortCode: 'abc123',
    shortUrl: 'https://short.example/links/abc123',
  });
});

test('invalid public URL settings fail before the HTTP server starts', async (t) => {
  for (const PUBLIC_BASE_URL of [
    '/links', 'ftp://short.example/links', 'https://user:pass@short.example/',
    'https://short.example/?', 'https://short.example/#',
    'https://short.exam\tple/', 'https://short.example/\nlinks', '\rhttps://short.example/',
  ]) {
    await assert.rejects(startServer(t, { env: { PUBLIC_BASE_URL } }),
      /PUBLIC_BASE_URL must be an HTTP or HTTPS URL without credentials, a query, or a fragment/);
  }
});

test('invalid destinations never reach the URL insert service', async (t) => {
  const inserted = [];
  const base = await startServer(t, {
    async createShortUrl(url) {
      inserted.push(url);
      return { original_url: url, short_code: 'abc123' };
    },
  });
  const post = url => fetch(base + '/shorten', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url }),
  });
  for (const [url, message] of [
    [' ', 'URL is required'],
    ['relative/page', 'Invalid URL'],
    ['ftp://example.com/file', 'Only HTTP and HTTPS URLs are allowed'],
    ['https://exam\nple.com/', 'Invalid URL'],
    ['https://example.com/a\tb', 'Invalid URL'],
    ['\rhttps://example.com/', 'Invalid URL'],
    ['https://user:password@example.com/file', 'URLs with embedded credentials are not allowed'],
    ['https://user@example.com/file', 'URLs with embedded credentials are not allowed'],
    ['https://:password@example.com/file', 'URLs with embedded credentials are not allowed'],
  ]) {
    const response = await post(url);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { message });
  }
  assert.deepEqual(inserted, []);
  const response = await post('  https://example.com/file  ');
  assert.equal(response.status, 201);
  assert.deepEqual(inserted, ['https://example.com/file']);
});

test('malformed and oversized JSON are rejected before inserting a link', async (t) => {
  const inserted = [];
  const base = await startServer(t, {
    async createShortUrl(url) {
      inserted.push(url);
      return { original_url: url, short_code: 'abc123' };
    },
  });
  const post = body => fetch(base + '/shorten', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });

  const malformed = await post('{"url":');
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { message: 'Invalid JSON request body' });

  const oversized = await post(JSON.stringify({ url: 'https://example.com/' + 'x'.repeat(110 * 1024) }));
  assert.equal(oversized.status, 413);
  assert.deepEqual(await oversized.json(), { message: 'Request body is too large' });
  assert.deepEqual(inserted, []);

  const valid = await post(JSON.stringify({ url: 'https://example.com/' }));
  assert.equal(valid.status, 201);
  assert.deepEqual(inserted, ['https://example.com/']);
});

test('a deleted short code does not redirect even if Redis still has its destination', async (t) => {
  let cacheReads = 0;
  let cacheWrites = 0;
  const base = await startServer(t, {
    pool: { async query() { return { rows: [] }; } },
    redisClient: {
      isReady: true,
      async get() { cacheReads++; return 'https://stale.example/'; },
      async set() { cacheWrites++; },
    },
  });
  const response = await fetch(base + '/deleted', { redirect: 'manual' });
  assert.equal(response.status, 404);
  assert.equal(response.headers.get('location'), null);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { message: 'Short URL not found' });
  assert.equal(cacheReads, 0);
  assert.equal(cacheWrites, 0);
});

test('a cache hit cannot redirect when PostgreSQL is unavailable', async (t) => {
  let cacheReads = 0;
  let available = false;
  const base = await startServer(t, {
    pool: { async query() {
      if (!available) throw new Error('database unavailable');
      return { rows: [{ original_url: 'https://current.example/' }] };
    } },
    redisClient: {
      isReady: true,
      async get() { cacheReads++; return 'https://stale.example/'; },
      async set() {},
    },
  });
  for (const method of ['GET', 'HEAD']) {
    const response = await fetch(base + '/abc123', { method, redirect: 'manual' });
    assert.equal(response.status, 500);
    assert.equal(response.headers.get('location'), null);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  assert.equal(cacheReads, 0);
  available = true;
  const recovered = await fetch(base + '/abc123', { redirect: 'manual' });
  assert.equal(recovered.status, 302);
  assert.equal(recovered.headers.get('location'), 'https://current.example/');
  assert.equal(cacheReads, 1);
});

test('redirects use absolute destinations and HEAD requests do not count as visits', async (t) => {
  let visits = 0;
  const queries = [];
  let cachedUrl = 'https://old.example/';
  let cacheWriteOptions;
  let cacheUnavailable = false;
  const redisClient = {
    isReady: true,
    async get() {
      if (cacheUnavailable) throw new Error('Redis connection lost');
      return cachedUrl;
    },
    async set(_code, url, options) {
      if (cacheUnavailable) throw new Error('Redis connection lost');
      cachedUrl = url;
      cacheWriteOptions = options;
    },
  };
  const pool = { async query(sql, [code]) {
    queries.push(sql);
    if (code !== 'abc123') return { rows: [] };
    if (sql.includes('UPDATE')) {
      visits++;
      if (!sql.includes('RETURNING original_url')) return { rows: [] };
    }
    if (sql.includes('AS visit_count')) return { rows: [{ visit_count: visits }] };
    return { rows: [{ original_url: 'http:example.com' }] };
  } };
  const base = await startServer(t, { pool, redisClient });
  const unsupported = await fetch(base + '/shorten', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-encoding': 'unsupported' },
    body: '{"url":"https://example.com"}',
  });
  assert.equal(unsupported.status, 415);
  assert.deepEqual(await unsupported.json(), { message: 'Unsupported JSON charset or content encoding' });

  const preview = await fetch(`${base}/abc123`, { method: 'HEAD', redirect: 'manual' });
  assert.equal(preview.status, 302);
  assert.equal(preview.headers.get('cache-control'), 'no-store');
  assert.equal(preview.headers.get('location'), 'http://example.com/');
  assert.equal(visits, 0);
  const missing = await fetch(`${base}/missing`, { method: 'HEAD', redirect: 'manual' });
  assert.equal(missing.status, 404);
  assert.equal(visits, 0);
  queries.length = 0;
  const visit = await fetch(`${base}/abc123`, { redirect: 'manual' });
  assert.equal(visit.status, 302);
  assert.equal(visit.headers.get('cache-control'), 'no-store');
  assert.equal(visit.headers.get('location'), 'http://example.com/');
  assert.equal(cachedUrl, 'http:example.com');
  assert.equal(cacheWriteOptions.expiration.type, 'EX');
  assert.equal(cacheWriteOptions.expiration.value, 300);
  assert.equal(visits, 1);
  assert.equal(queries.length, 1, 'GET should resolve the destination and count the visit in one query');
  const analytics = await fetch(`${base}/analytics/abc123`);
  assert.equal(analytics.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await analytics.json(), { visit_count: 1 });
  const cachedVisit = await fetch(`${base}/abc123`, { redirect: 'manual' });
  assert.equal(cachedVisit.headers.get('cache-control'), 'no-store');
  assert.equal(cachedVisit.headers.get('location'), 'http://example.com/');
  assert.equal(visits, 2);
  const updatedAnalytics = await fetch(`${base}/analytics/abc123`);
  assert.deepEqual(await updatedAnalytics.json(), { visit_count: 2 });
  const missingAnalytics = await fetch(`${base}/analytics/missing`);
  assert.equal(missingAnalytics.status, 404);
  assert.equal(missingAnalytics.headers.get('cache-control'), 'no-store');
  const missingVisit = await fetch(`${base}/missing`, { redirect: 'manual' });
  assert.equal(missingVisit.status, 404);
  assert.equal(visits, 2);

  // Both cache commands can fail after the readiness check. PostgreSQL has
  // already returned the authoritative destination and counted the visit.
  cacheUnavailable = true;
  const visitDuringOutage = await fetch(`${base}/abc123`, { redirect: 'manual' });
  assert.equal(visitDuringOutage.status, 302);
  assert.equal(visitDuringOutage.headers.get('location'), 'http://example.com/');
  assert.equal(visits, 3);
});

test('unsafe stored destinations cannot redirect or reach Redis', async (t) => {
  let destination = '';
  let cacheCalls = 0;
  const base = await startServer(t, {
    pool: { async query() { return { rows: [{ original_url: destination }] }; } },
    redisClient: {
      isReady: true,
      async get() { cacheCalls++; return destination; },
      async set() { cacheCalls++; },
    },
  });
  for (const value of ['javascript:alert(1)', 'ftp://example.com/file',
    'https://user:password@example.com/', 'https://exam\nple.com/', 'not a URL']) {
    destination = value;
    for (const method of ['GET', 'HEAD']) {
      const response = await fetch(base + '/legacy', { method, redirect: 'manual' });
      assert.equal(response.status, 500);
      assert.equal(response.headers.get('location'), null);
      assert.equal(response.headers.get('cache-control'), 'no-store');
    }
  }
  assert.equal(cacheCalls, 0);
  destination = 'https://example.com/safe';
  const response = await fetch(base + '/legacy', { redirect: 'manual' });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), destination);
});

test('analytics stays uncached through missing links, database errors and recovery', async (t) => {
  let state = 'missing';
  const row = { short_code: 'abc123', original_url: 'https://example.com/', visit_count: 0 };
  const queries = [];
  const base = await startServer(t, {
    pool: { async query(sql, params) {
      queries.push([sql, params]);
      if (state === 'error') throw new Error('database unavailable');
      return { rows: state === 'ready' ? [row] : [] };
    } },
  });
  for (const [next, status, body] of [
    ['missing', 404, { message: 'URL not found' }],
    ['error', 500, { message: 'Something went wrong' }],
    ['ready', 200, row],
  ]) {
    state = next;
    const response = await fetch(base + '/analytics/abc123');
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), body);
  }
  assert.equal(queries.length, 3);
  for (const [sql, params] of queries) {
    assert.match(sql.trim(), /^SELECT /);
    assert.match(sql, /COALESCE\(visit_count, 0\) AS visit_count/);
    assert.deepEqual([...params], ['abc123']);
  }
});

test('shorten hides insert errors and can create links again after recovery', async (t) => {
  let available = false;
  const attempts = [];
  const base = await startServer(t, {
    async createShortUrl(originalUrl) {
      attempts.push(originalUrl);
      if (!available) throw new Error('internal database error');
      return { original_url: originalUrl, short_code: 'abc123' };
    },
  });
  const destination = 'https://example.com/demo';
  const post = () => fetch(base + '/shorten', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: destination }),
  });
  const failure = await post();
  assert.equal(failure.status, 500);
  assert.deepEqual(await failure.json(), { message: 'Something went wrong' });
  available = true;
  const success = await post();
  assert.equal(success.status, 201);
  assert.equal((await success.json()).shortCode, 'abc123');
  assert.deepEqual(attempts, [destination, destination]);
});

test('a stalled Redis read or write cannot indefinitely delay an authoritative redirect', { timeout: 5000 }, async (t) => {
  const destination = 'https://current.example/';
  let phase = 'read';
  let reads = 0;
  let writes = 0;
  let finishRead, finishWrite;
  const base = await startServer(t, {
    pool: { async query() { return { rows: [{ original_url: destination }] }; } },
    redisClient: {
      isReady: true,
      async get() {
        reads++;
        if (phase === 'read') return new Promise(resolve => { finishRead = resolve; });
        return null;
      },
      async set() {
        writes++;
        if (phase === 'write') return new Promise(resolve => { finishWrite = resolve; });
        return 'OK';
      },
    },
  });
  const redirect = async () => {
    const response = await fetch(base + '/abc123', {
      redirect: 'manual', signal: AbortSignal.timeout(2000),
    });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), destination);
  };
  await redirect();
  assert.equal(reads, 1);
  assert.equal(writes, 0, 'failed read should not send another command');
  finishRead('https://stale.example/');
  phase = 'write';
  await redirect();
  assert.equal(writes, 1);
  finishWrite('OK');
});

test('shutdown drains HTTP before closing cache and database once, even after errors', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/server.ts'), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true,
  } }).outputText;
  const steps = [], logs = [], signals = new Map();
  const process = { env: {}, on(signal, handler) { signals.set(signal, handler); } };
  let drained;
  const app = express();
  app.listen = () => ({
    close(callback) { steps.push('HTTP closing'); drained = callback; },
  });
  vm.runInNewContext(compiled, {
    exports: {}, process, URL, setTimeout, clearTimeout, console: { error(...args) { logs.push(args); } },
    require(name) {
      if (name === 'express') return Object.assign(() => app, { json: express.json });
      if (name === './db/postgres') return { pool: { async end() { steps.push('PostgreSQL closed'); } } };
      if (name === './db/redis') return {
        connectRedis() {},
        redisClient: { isOpen: true, destroy() { steps.push('Redis closed'); throw new Error('cache close failed'); } },
      };
      if (name === './services/url.service') return {};
      throw new Error(`Unexpected import: ${name}`);
    },
  });
  signals.get('SIGTERM')();
  signals.get('SIGINT')();
  assert.deepEqual(steps, ['HTTP closing']);
  await drained(new Error('HTTP close failed'));
  assert.deepEqual(steps, ['HTTP closing', 'Redis closed', 'PostgreSQL closed']);
  assert.equal(process.exitCode, 1);
  assert.equal(logs[0][0], 'Could not close URL Shortener HTTP server:');
  assert.equal(logs[1][0], 'Could not close Redis cache:');
});

test('an in-flight database-backed redirect completes before shutdown closes dependencies', { timeout: 5000 }, async (t) => {
  const source = fs.readFileSync(path.join(__dirname, '../src/server.ts'), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true,
  } }).outputText;
  const app = express();
  const server = http.createServer(app);
  const signals = new Map(), steps = [];
  let release, entered;
  const active = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  let closed;
  const fullyClosed = new Promise(resolve => { closed = resolve; });
  t.after(() => { release(); server.close(); });
  app.listen = (_port, callback) => server.listen(0, '127.0.0.1', callback);
  vm.runInNewContext(compiled, {
    exports: {}, process: { env: {}, on(signal, handler) { signals.set(signal, handler); } },
    URL, setTimeout, clearTimeout, console,
    require(name) {
      if (name === 'express') return Object.assign(() => app, { json: express.json });
      if (name === './db/postgres') return { pool: {
        async query() {
          entered();
          await gate;
          steps.push('database query finished');
          return { rows: [{ original_url: 'https://example.test/' }] };
        },
        async end() { steps.push('PostgreSQL closed'); closed(); },
      } };
      if (name === './db/redis') return {
        connectRedis() {},
        redisClient: { isReady: false, isOpen: true, destroy() { steps.push('Redis closed'); } },
      };
      if (name === './services/url.service') return {};
      throw new Error(`Unexpected import: ${name}`);
    },
  });
  await new Promise(resolve => server.once('listening', resolve));
  const request = fetch(`http://127.0.0.1:${server.address().port}/abc123`, {
    redirect: 'manual', signal: AbortSignal.timeout(3000),
  });
  await active;
  signals.get('SIGTERM')();
  assert.equal(server.listening, false);
  assert.deepEqual(steps, []);
  release();
  const response = await request;
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), 'https://example.test/');
  await response.text();
  await fullyClosed;
  assert.deepEqual(steps, ['database query finished', 'Redis closed', 'PostgreSQL closed']);
});

test('redirect cache refills use their own namespace and leave unrelated keys intact', async (t) => {
  const entries = new Map([['abc123', 'unrelated Redis value']]);
  const reads = [], writes = [];
  const base = await startServer(t, {
    pool: { async query() { return { rows: [{ original_url: 'https://example.com/new' }] }; } },
    redisClient: {
      isReady: true,
      async get(key) { reads.push(key); return entries.get(key) ?? null; },
      async set(key, value) { writes.push(key); entries.set(key, value); },
    },
  });
  for (let i = 0; i < 2; i++) {
    const response = await fetch(base + '/abc123', { redirect: 'manual' });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), 'https://example.com/new');
  }
  const key = 'url-shortener:destination:abc123';
  assert.deepEqual(reads, [key, key]);
  assert.deepEqual(writes, [key]);
  assert.equal(entries.get('abc123'), 'unrelated Redis value');
  assert.equal(entries.get(key), 'https://example.com/new');
});
