const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

function loadConfig(file, env, dependencies, logger = console) {
  const source = fs.readFileSync(path.join(__dirname, '../src/db', file), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    exports, process: { env }, console: logger,
    require(name) {
      if (Object.hasOwn(dependencies, name)) return dependencies[name];
      throw new Error(`Unexpected import: ${name}`);
    },
  });
  return exports;
}

test('PostgreSQL uses the configured database credentials', () => {
  let options;
  loadConfig('postgres.ts', {
    DB_USER: 'app', DB_PASSWORD: 'test-password', DB_HOST: 'postgres',
    DB_PORT: '5432', DB_NAME: 'url_shortener',
  }, {
    dotenv: { config() {} },
    pg: { Pool: class {
      constructor(value) { options = value; }
      on() {}
    } },
  });
  assert.deepEqual({ ...options }, {
    user: 'app', password: 'test-password', host: 'postgres',
    port: 5432, database: 'url_shortener', connectionTimeoutMillis: 5000, statement_timeout: 5000,
  });
});

test('PostgreSQL defaults to port 5432 and rejects bad overrides before making a pool', () => {
  const allocated = [];
  const dependencies = {
    dotenv: { config() {} },
    pg: { Pool: class {
      constructor(options) { allocated.push(options.port); }
      on() {}
    } },
  };

  loadConfig('postgres.ts', {}, dependencies);
  loadConfig('postgres.ts', { PGPORT: '5440' }, dependencies);
  loadConfig('postgres.ts', { DB_PORT: ' 5544 ' }, dependencies);
  for (const DB_PORT of ['invalid', '0', '-1', '1.5', '65536', '0x1538', '5e3', '+5432']) {
    assert.throws(() => loadConfig('postgres.ts', { DB_PORT }, dependencies),
      /DB_PORT must be an integer between 1 and 65535/);
  }
  assert.throws(() => loadConfig('postgres.ts', { PGPORT: '0x1538' }, dependencies), /DB_PORT must be an integer/);
  assert.deepEqual(allocated, [5432, 5440, 5544]);
});

for (const configuredUrl of [undefined, 'redis://redis:6379']) {
  test(`Redis connects to ${configuredUrl || 'the local default'}`, () => {
    let options;
    loadConfig('redis.ts', { REDIS_URL: configuredUrl }, {
      'dotenv/config': {},
      redis: { createClient(value) { options = value; return { on() {} }; } },
    });
    assert.equal(options.url, configuredUrl || 'redis://localhost:6379');
  });
}

test('a Redis startup rejection is reported without aborting startup', async () => {
  const error = new Error('Redis connection refused');
  const logged = [];
  const { connectRedis } = loadConfig('redis.ts', {}, {
    'dotenv/config': {},
    redis: { createClient() { return {
      on() {},
      async connect() { throw error; },
    }; } },
  }, { error(_message, cause) { logged.push(cause); } });

  await connectRedis();
  assert.deepEqual(logged, [error]);
});


test('idle PostgreSQL connection errors are handled outside HTTP requests', () => {
  const { EventEmitter } = require('node:events');
  const logged = [];
  const { pool } = loadConfig('postgres.ts', {}, {
    dotenv: { config() {} },
    pg: { Pool: EventEmitter },
  }, { error(...entry) { logged.push(entry); } });

  assert.doesNotThrow(() => pool.emit('error', new Error('connection closed')));
  assert.deepEqual(logged, [['PostgreSQL idle connection error:', 'connection closed']]);
});
