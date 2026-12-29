import assert from 'node:assert/strict';
import worker from './src/index.js';

function makeDb() {
  return {
    prepare() {
      return {
        bind() { return this; },
        async all() { return { results: [] }; },
        async first() { return null; },
        async run() { return { success: true }; },
      };
    },
  };
}

const env = {
  SEARCH_DB: makeDb(),
  SEARCH_DB_INTERNAL_TOKEN: 'secret-search-token',
};

// 1. Unauthenticated write and admin routes must return 401
for (const [method, path] of [
  ['POST', '/api/nodes'],
  ['PUT', '/api/nodes/r1'],
  ['DELETE', '/api/nodes/r1'],
  ['POST', '/api/edges'],
  ['DELETE', '/api/edges/e1'],
  ['POST', '/api/migrate-kv'],
  ['POST', '/api/cleanup'],
  ['GET', '/api/debug-kv'],
  ['GET', '/api/debug/search'],
]) {
  const res = await worker.fetch(new Request(`https://search.test${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: method === 'GET' ? undefined : JSON.stringify({ id: 'r1', type: 'recipe', properties: {} }),
  }), env);
  assert.equal(res.status, 401, `Expected 401 for unauthenticated ${method} ${path}, got ${res.status}`);
}

// 2. Wrong X-Internal-Auth returns 401
const badRes = await worker.fetch(new Request('https://search.test/api/nodes', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Internal-Auth': 'wrong-token' },
  body: JSON.stringify({ id: 'r1', type: 'recipe', properties: {} }),
}), env);
assert.equal(badRes.status, 401);

// 3. Correct X-Internal-Auth succeeds on write
const goodRes = await worker.fetch(new Request('https://search.test/api/nodes', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Internal-Auth': 'secret-search-token' },
  body: JSON.stringify({ id: 'r1', type: 'recipe', properties: { title: 'Dal' } }),
}), env);
assert.equal(goodRes.status, 200);

// 4. Public read routes remain open without auth
for (const path of ['/api/health', '/api/version', '/api/nodes?type=recipe']) {
  const res = await worker.fetch(new Request(`https://search.test${path}`), env);
  assert.equal(res.status, 200, `Expected 200 for public GET ${path}, got ${res.status}`);
}

// 5. Unconfigured secret fails closed with 503 outside test env
const unconfigured = await worker.fetch(new Request('https://search.test/api/cleanup', { method: 'POST' }), {
  SEARCH_DB: makeDb(),
});
assert.equal(unconfigured.status, 503);

console.log('recipe-search-db auth checks passed');
