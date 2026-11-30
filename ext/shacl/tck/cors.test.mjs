// cors.test.mjs — TCK rev 4.33 (ldp-shacl-api v1.5): CORS read headers on the ext's reserved
// routes, so a manually-added remote data server (data-sources view, app-model-editor) can read
// GET <url>/shapes/ cross-origin. Read-only, no credentials (ACAO *); OPTIONS preflight → 204.
// Run: node --test tck/
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { applyCors, isPreflight } = require('../nodes/lib/cors.js');

function fakeRes() {
  const headers = {};
  return { headers, set(k, v) { headers[k.toLowerCase()] = v; }, status() { return this; }, end() {} };
}

test('v1.5 — applyCors sets ACAO * (no credentials), methods, allowed + exposed headers', () => {
  const res = fakeRes();
  applyCors(res);
  assert.equal(res.headers['access-control-allow-origin'], '*');
  assert.equal(res.headers['access-control-allow-methods'], 'GET, HEAD, POST, OPTIONS');
  assert.match(res.headers['access-control-allow-headers'], /Accept/);
  assert.match(res.headers['access-control-allow-headers'], /Authorization/);
  assert.match(res.headers['access-control-allow-headers'], /If-None-Match/);
  assert.equal(res.headers['access-control-expose-headers'], 'ETag, Link');
});

test('v1.5 — preflight detection: OPTIONS with Access-Control-Request-Method → 204 path', () => {
  assert.equal(isPreflight({ method: 'OPTIONS', headers: { 'access-control-request-method': 'GET' } }), true);
  assert.equal(isPreflight({ method: 'OPTIONS', headers: {} }), false, 'bare OPTIONS is not a preflight');
  assert.equal(isPreflight({ method: 'GET', headers: { 'access-control-request-method': 'GET' } }), false);
});
