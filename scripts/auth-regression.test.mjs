import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { readApiJson } from '../src/lib/api/response.ts';

// Import the production entry point under native ESM, using dummy configuration.
process.env.DATABASE_URL = 'postgresql://test:test@localhost/test';
process.env.JWT_SECRET = 'test-only-secret-for-auth-regression';
process.env.ADMIN_EMAIL = 'admin@example.test';
process.env.VITE_GOOGLE_CLIENT_ID = 'test-client';
const { default: handler } = await import('../api/[...route].ts');

async function requestApi(url, { method = 'GET', body, rawBody } = {}) {
  const req = Readable.from(rawBody === undefined ? [] : [rawBody]);
  req.url = url;
  req.method = method;
  req.headers = { host: 'localhost' };
  if (body !== undefined) req.body = body;
  const headers = {};
  let responseBody;
  const res = {
    statusCode: 200,
    headersSent: false,
    setHeader(name, value) { headers[name.toLowerCase()] = value; },
    end(value) { responseBody = value; this.headersSent = true; },
  };
  await handler(req, res);
  return { status: res.statusCode, headers, data: JSON.parse(responseBody) };
}

test('production entry loads and anonymous session returns JSON', async () => {
  const result = await requestApi('/api/auth/me');
  assert.equal(result.status, 200);
  assert.equal(result.headers['content-type'], 'application/json');
  assert.deepEqual(result.data, { authenticated: false, user: null });
});

test('login accepts Vercel parsed bodies and local request streams', { timeout: 3000 }, async () => {
  const originalFetch = globalThis.fetch;
  let verifications = 0;
  globalThis.fetch = async () => {
    verifications++;
    return Response.json({ email: 'admin@example.test', email_verified: true });
  };
  try {
    for (const input of [
      { body: { accessToken: 'dummy-token' } },
      { body: '{"accessToken":"dummy-token"}' },
      { body: Buffer.from('{"accessToken":"dummy-token"}') },
      { rawBody: '{"accessToken":"dummy-token"}' },
    ]) {
      const result = await requestApi('/api/auth/google', { method: 'POST', ...input });
      assert.equal(result.status, 200);
      assert.equal(result.data.user.email, 'admin@example.test');
      assert.match(result.headers['set-cookie'], /HttpOnly/);
    }
    assert.equal(verifications, 4);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('missing login token returns a JSON error without waiting on a consumed stream', { timeout: 1000 }, async () => {
  const result = await requestApi('/api/auth/google', { method: 'POST', body: {} });
  assert.equal(result.status, 400);
  assert.equal(result.data.error, 'Missing Google authentication token');
});

test('client preserves JSON errors and successful responses', async () => {
  assert.deepEqual(await readApiJson(Response.json({ user: { isAdmin: true } })), { user: { isAdmin: true } });
  assert.deepEqual(await readApiJson(Response.json({ error: 'Access restricted' }, { status: 403 })), { error: 'Access restricted' });
});

test('client handles platform errors, HTML fallbacks and malformed JSON', async () => {
  for (const res of [
    new Response('FUNCTION_INVOCATION_FAILED', { status: 500 }),
    new Response('<html>Portfolio</html>', { headers: { 'content-type': 'text/html' } }),
    new Response('broken', { headers: { 'content-type': 'application/json' } }),
    Response.json(null),
  ]) {
    await assert.rejects(readApiJson(res), /Please try again later/);
  }
});
