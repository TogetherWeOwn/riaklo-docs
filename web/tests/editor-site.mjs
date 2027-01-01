import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { EncryptJWT } from 'jose';
import { convertV4MiniflareOptions, Miniflare, Response } from 'miniflare';
import { chromium } from 'playwright';
import { unstable_splitSqlQuery } from 'wrangler';

const lane = 'docsa11y';
const localHost = 'ts-riaklo-' + lane + '-web.example.workers.dev';
// Each switch serves the same members and documents from a site with these settings.
const limits = {
  readOnly: { bindings: { DOCS_READ_ONLY: 'true' } },
  documentsOff: { serviceBindings: { DOCUMENTS: 'api-off' } },
  siteOff: { bindings: { DOCS_TEST_ENABLED: 'false' } }
};
const limitedOrigin = limit => 'https://ts-riaklo-' + lane + limit.toLowerCase() + '-web.example.workers.dev';
const issuer = 'https://ts-riaklo-' + lane + '-core.example.workers.dev';
const storageOrigin = 'https://storage.example.test';
const cookieName = '__Host-document-session';
const subject = 'accessibility-fixture';

async function localSite(origin, key, token, access, versionHistory) {
  const bundle = resolve(process.env.A11Y_BUNDLE ?? '.svelte-kit/a11y-worker');
  const assets = resolve(process.env.A11Y_ASSETS ?? '.svelte-kit/cloudflare/client');
  const api = resolve(process.env.A11Y_API ?? '../workers/api/build');
  const migrations = resolve(process.env.A11Y_MIGRATIONS ?? '../workers/api/migrations');
  const compatibilityDate = '2026-12-04';
  const bodies = new Map();
  const options = {
    workers: [
      {
        name: 'web',
        modulesRoot: bundle,
        modules: [
          { type: 'ESModule', path: resolve(bundle, 'worker.js') },
          ...(await readdir(bundle)).filter(name => name.endsWith('.html')).map(name => ({
            type: 'Text', path: resolve(bundle, name)
          }))
        ],
        compatibilityDate,
        assets: {
          directory: assets, binding: 'ASSETS',
          routerConfig: { has_user_worker: true },
          run_worker_first: ['/*', '!/_app/*']
        },
        bindings: {
          APP_NAME: 'Editor fixture', CF_WEB_ANALYTICS_TOKEN: '0'.repeat(32),
          GIT_SHA: process.env.A11Y_SHA ?? '',
          DOCS_TEST_ENABLED: 'true', DOCS_ORIGIN: origin, DOCS_COOKIE_KEY: key,
          CORE_ISSUER: issuer, CORE_CLIENT_ID: 'accessibility-fixture'
        },
        serviceBindings: {
          DOCUMENTS: 'api',
          CORE_AUTH: request => {
            const auth = request.headers.get('authorization');
            if (!auth?.startsWith('Bearer ' + token)) {
              return new Response(null, { status: 401 });
            }
            const suffix = auth.slice(('Bearer ' + token).length);
            if (suffix && (suffix.length < 2 || !suffix.startsWith(':'))) {
              return new Response(null, { status: 401 });
            }
            const member = suffix ? suffix.slice(1) : subject;
            const account_id = member === subject ? 'fixture-account' : 'fixture-' + member;
            const url = new URL(request.url);
            assert.equal(url.origin, issuer);
            assert.equal(request.method, 'GET');
            if (url.pathname === '/api/v1/account-session') {
              return Response.json({ sub: member, account_id, delete_after: access.closing ? 4_102_444_800 : null });
            }
            assert.equal(url.pathname, '/billing/v1/entitlements');
            return Response.json({ account_id, apps: ['docs'], export_apps: ['docs'] });
          }
        }
      },
      {
        name: 'api',
        modulesRoot: api,
        modules: [
          { type: 'ESModule', path: resolve(api, 'index.js') },
          { type: 'CompiledWasm', path: resolve(api, 'index_bg.wasm') }
        ],
        compatibilityDate,
        bindings: {
          DOCS_TEST_ENABLED: 'true', CORE_ISSUER: issuer, TEST_LANE: lane, REVISION_COMPACTION_ENABLED: String(versionHistory),
          KOFRA_ENDPOINT: storageOrigin, KOFRA_REGION: 'test', KOFRA_BUCKET: 'fixture',
          KOFRA_ACCESS_KEY_ID: 'fixture-id', KOFRA_SECRET_ACCESS_KEY: 'fixture-key'
        },
        d1Databases: ['DOCUMENTS_DB'],
        outboundService: async request => {
          const url = new URL(request.url);
          assert.equal(url.origin, storageOrigin);
          if (request.method === 'PUT') {
            await access.beforePut?.();
            bodies.set(url.pathname, await request.arrayBuffer());
            return new Response(null, { status: 200 });
          }
          assert.equal(request.method, 'GET');
          await access.beforeGet?.();
          if (access.failGet) return new Response(null, { status: 503 });
          return new Response(bodies.get(url.pathname), { status: bodies.has(url.pathname) ? 200 : 404 });
        }
      }
    ]
  };
  const [web, documents] = options.workers;
  options.workers.push({ ...documents, name: 'api-off', bindings: { ...documents.bindings, DOCS_TEST_ENABLED: 'false' } });
  for (const [limit, { bindings, serviceBindings }] of Object.entries(limits)) {
    options.workers.push({
      ...web,
      name: 'web-' + limit.toLowerCase(),
      routes: [limitedOrigin(limit) + '/*'],
      bindings: { ...web.bindings, DOCS_ORIGIN: limitedOrigin(limit), ...bindings },
      serviceBindings: { ...web.serviceBindings, ...serviceBindings }
    });
  }
  const worker = new Miniflare(convertV4MiniflareOptions(options));
  try {
    const db = await worker.getD1Database('DOCUMENTS_DB', 'api');
    for (const name of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
      const statements = unstable_splitSqlQuery(await readFile(resolve(migrations, name), 'utf8'));
      await db.batch(statements.map(statement => db.prepare(statement)));
    }
    access.deleteDocument = () => db.prepare('DELETE FROM documents').run();
    access.countDocuments = () => db.prepare('SELECT COUNT(*) AS count FROM documents').first('count');
    access.snapshotDocument = async () => {
      // The fixture API serves one document per member. Switch between saved heads without changing the session.
      const { id, owner, revision, saved_at } = await db.prepare('SELECT * FROM documents').first();
      return () => db.batch([
        db.prepare('DELETE FROM documents WHERE owner = ?').bind(owner),
        db.prepare('INSERT INTO documents (id, owner, revision, saved_at) VALUES (?, ?, ?, ?)')
          .bind(id, owner, revision, saved_at)
      ]);
    };
    return worker;
  } catch (error) {
    await worker.dispose();
    throw error;
  }
}

async function localHttps() {
  const certificates = await mkdtemp(resolve(tmpdir(), 'editor-a11y-'));
  const key = resolve(certificates, 'key.pem');
  const cert = resolve(certificates, 'cert.pem');
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-nodes', '-days', '1', '-subj', '/CN=' + localHost, '-keyout', key, '-out', cert], { stdio: 'ignore' });
    const server = createServer({ key: await readFile(key), cert: await readFile(cert) });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server;
  } finally {
    await rm(certificates, { recursive: true, force: true });
  }
}

export async function withEditorSite(exercise, { versionHistory = false } = {}) {
  const hosted = process.env.A11Y_URL;
  const sha = process.env.A11Y_SHA;
  if (hosted) {
    assert.match(hosted, /^https:\/\/ts-riaklo-docs[a-z0-9]+-web\.[a-z0-9-]+\.workers\.dev$/);
    assert.match(sha ?? '', /^[a-f0-9]{40}$/);
  }

  const { key, token } = hosted
    ? JSON.parse(await readFile(process.env.A11Y_SESSION_FIXTURE, 'utf8'))
    : { key: randomBytes(32).toString('base64url'), token: randomBytes(32).toString('base64url') };
  assert.match(key ?? '', /^[A-Za-z0-9_-]{43}$/);
  assert.ok(typeof token === 'string' && token.length > 0, 'Missing synthetic core token');
  const server = hosted ? undefined : await localHttps();
  const origin = hosted ?? 'https://' + localHost + ':' + server.address().port;
  const access = { readOnly: false, documentsOff: false, siteOff: false, closing: false };
  let worker;
  let browser;
  try {
    if (server) {
      worker = await localSite(origin, key, token, access, versionHistory);
      // Serve native downloads over HTTPS and keep the app's origin and secure-cookie checks in use.
      server.on('request', async (request, outgoing) => {
        try {
          if (await access.beforeRequest?.(request.url) === false) {
            outgoing.destroy();
            return;
          }
          const limit = Object.keys(limits).find(name => access[name]);
          const site = limit ? limitedOrigin(limit) : origin;
          const headers = { ...request.headers };
          if (headers.origin === origin) headers.origin = site;
          const response = await worker.dispatchFetch(site + request.url, {
            method: request.method, headers, redirect: 'manual',
            body: ['GET', 'HEAD'].includes(request.method) ? undefined : await buffer(request)
          });
          if (response.status === 303 && request.url.startsWith('/versions?/restore')) {
            await access.beforeRestoreRedirect?.();
          }
          outgoing.writeHead(response.status, Object.fromEntries(response.headers));
          outgoing.end(Buffer.from(await response.arrayBuffer()));
        } catch (error) {
          outgoing.destroy(error);
        }
      });
    }
    browser = await chromium.launch({ args: server ? ['--host-resolver-rules=MAP ' + localHost + ' 127.0.0.1'] : [] });
    const sessionCookie = (member = subject) => new EncryptJWT({
      subject: member,
      token: member === subject ? token : `${token}:${member}`
    })
      .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
      .setAudience(cookieName)
      .setExpirationTime('10m')
      .encrypt(Buffer.from(key, 'base64url'));
    const cookie = await sessionCookie();
    async function open(page, path = '/') {
      const response = await page.goto(origin + path);
      assert.equal(response.status(), 200, path);
      if (sha) assert.equal(response.headers()['x-app-revision'], sha);
      return response;
    }

    async function signIn(context, member) {
      const value = member ? await sessionCookie(member) : cookie;
      await context.addCookies([{ name: cookieName, value, url: origin, secure: true, httpOnly: true }]);
    }
    await exercise({
      browser, origin, sha, open, signIn,
      signInAs: server && ((context, member) => signIn(context, member)),
      access: server && access,
      ignoreHTTPSErrors: !!server
    });
  } finally {
    await browser?.close();
    if (server) await new Promise(resolve => server.close(resolve));
    await worker?.dispose();
  }
}
