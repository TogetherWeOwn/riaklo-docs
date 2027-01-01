import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { EncryptJWT, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { convertV4MiniflareOptions, Miniflare, Response } from 'miniflare';

const app = 'docs';
const origin = `https://ts-reliability-${app}-web.example.workers.dev`;
const issuer = 'https://ts-reliability-core.example.workers.dev';
const cookie = '__Host-document-session';
const bundle = resolve(process.env.RELIABILITY_WEB_BUNDLE);

// Capture writes from the built Worker with a request-scoped fake dataset.
const captureWorker = `
import { withEnv } from 'cloudflare:workers';
import app from './worker.js';
export { RequestLog } from './worker.js';
export default {
  fetch(request, env, ctx) {
    const points = [];
    const dataset = { writeDataPoint(point) { points.push(point); } };
    return withEnv({ ...env, RELIABILITY_REQUESTS: dataset }, async () => {
      const response = await app.fetch(request, env, ctx);
      const captured = new Response(response.body, response);
      captured.headers.set('x-test-reliability-points', JSON.stringify(points));
      return captured;
    });
  }
};`;

test('measures signed-in failures carried in successful responses', async (t) => {
  const key = randomBytes(32);
  const signing = await generateKeyPair('ES256');
  const publicKey = { ...await exportJWK(signing.publicKey), kid: 'fixture', alg: 'ES256', use: 'sig' };
  let admission;
  let nonce;
  const errorPage = (await readdir(bundle)).find((name) => name.endsWith('-error.html'));
  assert.ok(errorPage);
  const mf = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: bundle,
    modules: [
      { type: 'ESModule', path: resolve(bundle, 'capture-worker.mjs'), contents: captureWorker },
      { type: 'ESModule', path: resolve(bundle, 'worker.js') },
      { type: 'Text', path: resolve(bundle, errorPage) }
    ],
    compatibilityDate: '2026-12-04',
    compatibilityFlags: ['enable_ctx_exports'],
    bindings: {
      DOCS_TEST_ENABLED: 'true', DOCS_ORIGIN: origin, DOCS_COOKIE_KEY: key.toString('base64url'),
      CORE_ISSUER: issuer, CORE_CLIENT_ID: 'fixture', RELIABILITY_SIGNALS_ENABLED: 'true'
    },
    ratelimits: { SIGNIN_RATE_LIMIT: { namespace_id: '1', simple: { limit: 100, period: 60 } } },
    serviceBindings: {
      ASSETS: () => new Response(null, { status: 404 }),
      DOCUMENTS: (request) => {
        if (new URL(request.url).pathname === '/admission') return new Response(null, { status: admission });
        switch (request.headers.get('x-document-subject')) {
          case 'healthy': return Response.json(null);
          case 'failed': return new Response(null, { status: 503 });
          default: return new Response('invalid storage response');
        }
      },
      CORE_AUTH: async (request) => {
        switch (new URL(request.url).pathname) {
          case '/jwks.json': return Response.json({ keys: [publicKey] });
          case '/userinfo': return Response.json({ sub: 'healthy' });
          case '/token': return Response.json({
            access_token: 'healthy', token_type: 'bearer', expires_in: 600,
            id_token: await new SignJWT({ nonce }).setProtectedHeader({ alg: 'ES256', kid: 'fixture' })
              .setIssuer(issuer).setAudience('fixture').setSubject('healthy')
              .setIssuedAt().setExpirationTime('5m').sign(signing.privateKey)
          });
        }
        const subject = request.headers.get('authorization')?.replace(/^Bearer /, '');
        if (!subject || subject === 'revoked') return new Response(null, { status: 401 });
        if (new URL(request.url).pathname === '/api/v1/account-session') {
          return Response.json({ sub: subject, account_id: subject, delete_after: null });
        }
        return Response.json({ account_id: subject, apps: [app], export_apps: [app] });
      }
    }
  }));
  t.after(() => mf.dispose());
  const points = (response) => JSON.parse(response.headers.get('x-test-reliability-points'));
  const point = (status) => [{ indexes: ['signed_in'], doubles: [status] }];

  const cases = [
    { subject: 'healthy', path: '/', http: 200, metric: 200 },
    { subject: 'failed', path: '/', http: 503, metric: 503 },
    { subject: 'failed', path: '/__data.json', http: 200, metric: 503 },
    { subject: 'invalid-body', path: '/__data.json', http: 200, metric: 500 },
    { subject: 'revoked', path: '/', http: 200 },
    { path: '/__data.json', http: 200 }
  ];
  for (const { subject, path, http, metric } of cases) {
    const headers = { accept: path === '/' ? 'text/html' : 'application/json' };
    if (subject) {
      const token = await new EncryptJWT({ subject, token: subject }).setAudience(cookie)
        .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' }).setExpirationTime('5m').encrypt(key);
      headers.cookie = `${cookie}=${token}`;
    }
    const response = await mf.dispatchFetch(`${origin}${path}`, { headers });
    assert.equal(response.status, http, `${subject ?? 'guest'} ${path}`);
    assert.deepEqual(points(response), metric ? point(metric) : []);
    await response.body?.cancel();
  }

  const signIn = async (status) => {
    admission = status;
    const start = await mf.dispatchFetch(`${origin}/auth/start`, { method: 'POST', redirect: 'manual', headers: { origin } });
    const authorization = new URL(start.headers.get('location')).searchParams;
    nonce = authorization.get('nonce');
    const answer = new URLSearchParams({ code: 'fixture', state: authorization.get('state'), iss: issuer });
    return mf.dispatchFetch(`${origin}/auth/callback?${answer}`, {
      redirect: 'manual', headers: { cookie: start.headers.get('set-cookie').split(';')[0] }
    });
  };
  const open = (path, headers) => mf.dispatchFetch(origin + path, { headers: { accept: 'text/html', ...headers } });

  const failed = await signIn(503);
  assert.equal(failed.status, 303);
  assert.equal(failed.headers.get('location'), '/?signin=start');
  assert.deepEqual(points(failed), point(503), 'The retry redirect keeps the admission failure');
  const retry = await open('/?signin=start');
  assert.equal(retry.status, 503);
  assert.match(await retry.text(), /Retry sign-in/);
  assert.deepEqual(points(retry), [], 'The retry page does not count the failure again');

  const refused = await signIn(409);
  assert.equal(refused.headers.get('location'), '/?signin=failed');
  assert.deepEqual(points(refused), []);

  const admitted = await signIn(204);
  assert.equal(admitted.headers.get('location'), '/');
  assert.deepEqual(points(admitted), [], 'The page that opens next measures a successful sign-in');
  const session = admitted.headers.getSetCookie().find((value) => value.startsWith(`${cookie}=`)).split(';')[0];
  const opened = await open('/', { cookie: session });
  assert.equal(opened.status, 200);
  assert.deepEqual(points(opened), point(200));
  await opened.body?.cancel();
});
