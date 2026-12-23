import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { transformWithEsbuild } from 'vite';

// Test emitted JavaScript without bundling or rewriting imports, like Vercel.
// Loading .ts sources directly would miss missing-module errors in production.
process.env.DATABASE_URL = 'postgresql://test:test@localhost/test';
process.env.JWT_SECRET = 'test-only-secret-for-auth-regression';
process.env.ADMIN_EMAIL = 'admin@example.test';
process.env.VITE_GOOGLE_CLIENT_ID = 'test-client';
const root = fileURLToPath(new URL('../', import.meta.url));
const cacheDir = path.join(root, 'node_modules', '.cache');
await mkdir(cacheDir, { recursive: true });
const outputDir = await mkdtemp(path.join(cacheDir, 'portfolio-api-'));
let handler;
let readApiJson;
try {
  await writeFile(path.join(outputDir, 'package.json'), '{"type":"module"}');
  const sources = [
    'api/[...route].ts',
    'server/api.ts',
    'server/auth.ts',
    'server/db.ts',
    'server/github.ts',
    'src/sections/about/githubContributionsSnapshot.ts',
    'src/lib/api/response.ts',
  ];
  await Promise.all(sources.map(async (source) => {
    const filename = path.join(root, source);
    const { code } = await transformWithEsbuild(await readFile(filename, 'utf8'), filename, {
      loader: 'ts',
      format: 'esm',
      target: 'node22',
    });
    const destination = path.join(outputDir, source.replace(/\.ts$/, '.js'));
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, code);
  }));
  ({ default: handler } = await import(pathToFileURL(path.join(outputDir, 'api/[...route].js')).href));
  ({ readApiJson } = await import(pathToFileURL(path.join(outputDir, 'src/lib/api/response.js')).href));
} finally {
  await rm(outputDir, { recursive: true, force: true });
}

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
