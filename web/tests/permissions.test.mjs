import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { EncryptJWT } from 'jose';
import { convertV4MiniflareOptions, Miniflare, Response } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';

const origin = 'https://ts-riaklo-docsperm-web.example.workers.dev';
const readOnlyOrigin = 'https://ts-riaklo-docsreadonly-web.example.workers.dev';
const outageOrigin = 'https://ts-riaklo-docsoutage-web.example.workers.dev';
const issuer = 'https://ts-riaklo-docsperm-core.example.workers.dev';
const storageOrigin = 'https://storage.example.test';
const cookieName = '__Host-document-session';
const releaseRevision = 'a'.repeat(40);
const dir = resolve(process.env.DOCS_WEB_BUNDLE);
const api = resolve('../workers/api/build');

const checkAuthCookie = (response, name, expiresImmediately = false) => {
  const cookie = response.headers.get('set-cookie') ?? '';
  assert.match(cookie, new RegExp(`^__Host-document-${name}=`));
  for (const flag of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax']) {
    assert.ok(cookie.split('; ').includes(flag), flag);
  }
  assert.doesNotMatch(cookie, /;\s*Domain=/i);
  if (expiresImmediately) assert.match(cookie, /; Max-Age=0(?:;|$)/i);
};

async function checkSignInEdge(mf, origin, issuer) {
  const homepage = await mf.dispatchFetch(origin);
  assert.equal(homepage.status, 200);
  assert.ok(homepage.headers.get('content-security-policy')?.split('; ').includes(`form-action 'self' ${issuer}`));
  await homepage.body.cancel();

  const auth = (step, method) => mf.dispatchFetch(origin + '/auth/' + step, {
    method,
    redirect: 'manual',
    headers: { origin, accept: 'text/html' }
  });
  for (const [step, method, cookie] of [
    ['start', 'POST', 'signin'],
    ['callback', 'GET', 'signin']
  ]) {
    const allowed = await auth(step, method);
    assert.equal(allowed.status, 303);
    checkAuthCookie(allowed, cookie, step === 'callback');
    if (step === 'callback') {
      assert.equal(allowed.headers.get('location'), '/?signin=failed');
      const retry = await mf.dispatchFetch(origin + '/?signin=failed');
      assert.equal(retry.status, 400);
      const html = await retry.text();
      assert.match(html, /Sign-in could not be completed/);
      assert.match(html, /Retry sign-in/);
      const requestId = retry.headers.get('x-request-id');
      assert.ok(requestId && html.includes(requestId));
    }
    if (step === 'start') {
      const authorization = new URL(allowed.headers.get('location'));
      assert.equal(authorization.origin, issuer);
      assert.equal(authorization.pathname, '/authorize');
      assert.equal(authorization.searchParams.get('redirect_uri'), origin + '/auth/callback');
    }
    const blocked = await auth(step, method);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get('retry-after'), '60');
    assert.equal(blocked.headers.get('set-cookie'), null);
    const id = blocked.headers.get('x-request-id');
    assert.ok(id && (await blocked.text()).includes(id));
  }

  const signOut = await auth('signout', 'POST');
  assert.equal(signOut.status, 303);
  checkAuthCookie(signOut, 'session', true);
}

test('document permission matrix on built Workers with D1 and fake body storage', { timeout: 30_000 }, async () => {
  const key = randomBytes(32);
  const documents = new Map();
  const members = new Map([
    ['owner', { apps: ['docs'], export_apps: ['docs'] }],
    ['other', { apps: ['docs'], export_apps: ['docs'] }],
    ['unentitled', { apps: ['drive'], export_apps: ['drive'] }]
  ]);
  const errorPage = (await readdir(dir)).find(name => name.endsWith('-error.html'));
  let storageRequests = 0;
  let billingDown = false;
  const closures = [];
  let failDeletes = false;
  let failAck = false;
  let beforePut;
  const options = {
    workers: [
      {
        name: 'web',
        modulesRoot: dir,
        modules: [
          { type: 'ESModule', path: resolve(dir, 'worker.js') },
          { type: 'Text', path: resolve(dir, errorPage) }
        ],
        compatibilityDate: '2026-12-04',
        compatibilityFlags: ['enable_ctx_exports'],
        ratelimits: { SIGNIN_RATE_LIMIT: { namespace_id: '1', simple: { limit: 1, period: 60 } } },
        bindings: {
          DATA_LIFECYCLE_ENABLED: 'true', DOCS_TEST_ENABLED: 'true', DOCS_ORIGIN: origin, CORE_ISSUER: issuer,
          GIT_SHA: releaseRevision,
          CORE_CLIENT_ID: 'matrix', DOCS_COOKIE_KEY: key.toString('base64url'), CF_WEB_ANALYTICS_TOKEN: '0'.repeat(32)
        },
        serviceBindings: {
          ASSETS: () => new Response(null, { status: 404 }),
          DOCUMENTS: 'api',
          CORE_AUTH: request => {
            const url = new URL(request.url);
            assert.equal(url.origin, issuer);
            assert.equal(request.method, 'GET');
            const subject = request.headers.get('authorization')?.replace(/^Bearer /, '');
            const grant = members.get(subject);
            if (!grant) return new Response(null, { status: 401 });
            const account_id = `fixture-${subject}`;
            if (url.pathname === '/api/v1/account-session') {
              return Response.json({ sub: subject, account_id, delete_after: grant.delete_after ?? null });
            }
            assert.equal(url.pathname, '/billing/v1/entitlements');
            if (billingDown) return new Response(null, { status: 503 });
            return Response.json({ apps: grant.apps, export_apps: grant.export_apps, account_id: grant.account_id ?? account_id });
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
        compatibilityDate: '2026-12-04',
        bindings: {
          DATA_LIFECYCLE_ENABLED: 'true', REVISION_COMPACTION_ENABLED: 'true', ACCOUNT_CLOSURE_CONSUMER_KEY: 'fixture-consumer',
          DOCS_TEST_ENABLED: 'true', CORE_ISSUER: issuer, TEST_LANE: 'docsperm', GIT_SHA: releaseRevision,
          KOFRA_ENDPOINT: storageOrigin, KOFRA_REGION: 'test', KOFRA_BUCKET: 'fixture',
          KOFRA_ACCESS_KEY_ID: 'fixture-id', KOFRA_SECRET_ACCESS_KEY: 'fixture-secret'
        },
        d1Databases: { DOCUMENTS_DB: 'docs-permission-matrix' },
        serviceBindings: {
          CORE_CLOSURES: async request => {
            assert.equal(request.headers.get('authorization'), 'Bearer fixture-consumer');
            const path = new URL(request.url).pathname;
            if (request.method === 'GET') {
              assert.equal(path, '/api/account-closures');
              return Response.json({ closures });
            }
            assert.equal(path, '/api/account-closures/ack');
            if (failAck) return new Response(null, { status: 503 });
            const id = new URLSearchParams(await request.text()).get('id');
            assert.equal(closures[0]?.id, id);
            closures.shift();
            return new Response(null, { status: 204 });
          }
        },
        outboundService: async request => {
          const url = new URL(request.url);
          assert.equal(url.origin, storageOrigin);
          storageRequests += 1;
          // Workers adds cache-control to no-store requests, and Kofra refuses a header the client did not sign.
          const signed = request.headers.get('authorization')?.match(/SignedHeaders=([^,]+)/)?.[1].split(';') ?? [];
          if (request.headers.has('cache-control') && !signed.includes('cache-control')) {
            return new Response(null, { status: 403 });
          }
          if (request.method === 'PUT') {
            await beforePut?.();
            documents.set(url.pathname, await request.text());
            return new Response(null, { status: 200 });
          }
          if (request.method === 'DELETE') {
            if (failDeletes) return new Response(null, { status: 503 });
            documents.delete(url.pathname);
            return new Response(null, { status: 204 });
          }
          if (url.searchParams.get('list-type') === '2') {
            const prefix = '/fixture/' + url.searchParams.get('prefix');
            const limit = Number(url.searchParams.get('max-keys'));
            const after = url.searchParams.get('continuation-token') ?? '';
            const keys = [...documents.keys()].filter(key => key.startsWith(prefix) && key > after).sort();
            const values = keys.slice(0, limit);
            const truncated = values.length < keys.length;
            const next = truncated ? `<NextContinuationToken>${values.at(-1)}</NextContinuationToken>` : '';
            const contents = values.map(value => `<Contents><Key>${value.slice('/fixture/'.length)}</Key><LastModified>2020-01-01T00:00:00Z</LastModified><ETag>fixture</ETag><Size>1</Size></Contents>`).join('');
            return new Response(`<ListBucketResult><IsTruncated>${truncated}</IsTruncated>${next}${contents}</ListBucketResult>`);
          }
          assert.equal(request.method, 'GET');
          return documents.has(url.pathname)
            ? new Response(documents.get(url.pathname))
            : new Response(null, { status: 404 });
        }
      }
    ]
  };
  const [webConfig, apiConfig] = options.workers;
  options.workers.push({
    ...apiConfig,
    name: 'api-legacy-expiry',
    bindings: { ...apiConfig.bindings, REVISION_COMPACTION_ENABLED: 'false' }
  });
  options.workers.push({
    ...apiConfig,
    name: 'api-bytes',
    bindings: { ...apiConfig.bindings, REVISION_BYTES_ENABLED: 'true' }
  });
  options.workers.push({
    ...webConfig,
    name: 'web-read-only',
    routes: [readOnlyOrigin + '/*'],
    bindings: { ...webConfig.bindings, DOCS_ORIGIN: readOnlyOrigin, DOCS_READ_ONLY: 'true' }
  });
  options.workers.push({ ...apiConfig, name: 'api-off', bindings: { ...apiConfig.bindings, DOCS_TEST_ENABLED: 'false' } });
  options.workers.push({
    ...webConfig,
    name: 'web-outage',
    routes: [outageOrigin + '/*'],
    bindings: { ...webConfig.bindings, DOCS_ORIGIN: outageOrigin },
    serviceBindings: { ...webConfig.serviceBindings, DOCUMENTS: 'api-off' }
  });
  const mf = new Miniflare(convertV4MiniflareOptions(options));

  async function cookie(subject, token = subject) {
    const value = await new EncryptJWT({ subject, token })
      .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
      .setAudience(cookieName)
      .setExpirationTime('5m')
      .encrypt(key);
    return `${cookieName}=${value}`;
  }
  async function call(path, cookieValue, status, form, requestOrigin = origin) {
    const requestBody = form instanceof FormData
      ? new Request(requestOrigin, { method: 'POST', body: form })
      : null;
    const response = await mf.dispatchFetch(requestOrigin + path, {
      method: form ? 'POST' : 'GET',
      redirect: 'manual',
      headers: {
        accept: 'text/html',
        ...(cookieValue && { cookie: cookieValue }),
        // Public request headers must not impersonate the owner at the private binding.
        'x-document-subject': 'owner',
        ...(form && { origin: requestOrigin, 'content-type': requestBody?.headers.get('content-type') ?? 'application/x-www-form-urlencoded' })
      },
      body: requestBody ? await requestBody.arrayBuffer() : form && new URLSearchParams(form).toString()
    });
    let text = await response.text();
    assert.equal(response.status, status, `Unexpected status on ${path}: ${text.slice(0, 400)}`);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    if (status >= 400) {
      const id = response.headers.get('x-request-id');
      assert.match(id ?? '', /^[a-f\d-]{36}$/);
      assert.ok(text.includes(id), 'Denial must show the request ID');
      if (status !== 409) assert.ok(!text.includes('Confidential fixture'));
      assert.equal(response.headers.get('content-disposition'), null);
      text = text.replaceAll(id, 'REQUEST_ID').replace(/nonce="[^"]*"/g, 'nonce=""');
    }
    return { text, response };
  }

  try {
    await checkSignInEdge(mf, origin, issuer);

    const db = await mf.getD1Database('DOCUMENTS_DB', 'api');
    const migrations = resolve('../workers/api/migrations');
    const [first, ...rest] = (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort();
    const migrate = async name => {
      const statements = unstable_splitSqlQuery(await readFile(resolve(migrations, name), 'utf8'));
      await db.batch(statements.map(statement => db.prepare(statement)));
    };
    await call('/health', null, 503);
    await migrate(first);
    // Simulate a saved document from before document IDs were introduced.
    const id = randomUUID();
    const ownerKey = createHash('sha256').update(issuer).update('\0').update('owner').digest('hex');
    await db.prepare('INSERT INTO documents (owner, revision) VALUES (?, ?)').bind(ownerKey, id).run();
    documents.set(`/fixture/lanes/docsperm/docs/${ownerKey}/${id}`, 'Confidential fixture v1');
    for (const name of rest) await migrate(name);
    const apiWorker = await mf.getWorker('api');
    const admission = async (subject, method = 'GET') => {
      const response = await apiWorker.fetch('https://documents.internal/admission', {
        method, headers: { 'x-document-subject': subject, 'x-request-id': randomUUID() }
      });
      await response.body?.cancel();
      return response.status;
    };
    const recordedAdmission = () =>
      db.prepare('SELECT owner FROM admissions WHERE owner = ?').bind(ownerKey).first('owner');
    assert.equal(await recordedAdmission(), ownerKey, 'Migration admits saved owners');
    await db.prepare('DELETE FROM admissions WHERE owner = ?').bind(ownerKey).run();
    assert.equal(await admission('owner'), 204, 'Pause admits saved owners from older sessions');
    assert.equal(await admission('other'), 403);
    assert.equal(await admission('owner', 'POST'), 204);
    assert.equal(await admission('owner', 'POST'), 204, 'Enrollment can be retried');
    assert.equal(await recordedAdmission(), ownerKey);
    await db.prepare("INSERT INTO erasures (owner, token, ready_at, closing) VALUES (?, 'fixture', 0, 1)").bind(ownerKey).run();
    assert.equal(await admission('owner', 'POST'), 409, 'Closure refuses enrollment');
    assert.equal(await admission('owner'), 409, 'Pause refuses a closing account with saved work');
    await db.prepare('DELETE FROM erasures WHERE owner = ?').bind(ownerKey).run();

    const health = await call('/health', null, 200);
    assert.deepEqual(JSON.parse(health.text), { status: 'ok', revision: releaseRevision });
    assert.equal(health.response.headers.get('x-app-revision'), releaseRevision);

    const owner = await cookie('owner');
    const other = await cookie('other');
    const unentitled = await cookie('unentitled');
    const revoked = await cookie('revoked');
    const mismatchedSession = await cookie('owner', 'other');
    const document = `/?document=${id}`;
    const save = `/?/save&document=${id}`;
    const download = `/export?format=md&document=${id}`;
    const draft = { body: 'Confidential fixture v2', revision: id };

    assert.ok((await call(document, owner, 200)).text.includes('Confidential fixture v1'));
    const saved = await call(save, owner, 303, draft);
    assert.equal(saved.response.headers.get('location'), '/');
    assert.ok((await call(document, owner, 200)).text.includes(draft.body));
    const downloads = ['md', 'html', 'txt'].map(format => `/export?format=${format}&document=${id}`);
    for (const format of ['md', 'html', 'txt']) {
      const result = await call(`/export?format=${format}&document=${id}`, owner, 200);
      if (format === 'html') {
        assert.match(result.response.headers.get('content-security-policy') ?? '', /,\s*sandbox$/);
        assert.doesNotMatch(result.text, /cloudflareinsights/);
      }
      if (format === 'html') assert.ok(result.text.includes(`<p>${draft.body}</p>`));
      else assert.equal(result.text, draft.body);
      assert.equal(result.response.headers.get('content-disposition'), `attachment; filename="document.${format}"`);
    }
    await call(save, owner, 409, { ...draft, body: 'stale' });
    await call(save, owner, 303, draft);
    const headRevision = await db.prepare('SELECT revision FROM documents WHERE owner = ?').bind(ownerKey).first('revision');
    const headObject = `/fixture/lanes/docsperm/docs/${ownerKey}/${headRevision}`;
    documents.delete(headObject);
    const unread = await call(save, owner, 503, { ...draft, body: 'Retry while the saved text cannot be read' });
    assert.match(unread.text, /Retry save/);
    documents.set(headObject, draft.body);
    await call('/?/save', other, 303, { body: 'Other owned document' });

    // Another account can sign in while the owner's page stays open. Nothing on the refused page may store the text there.
    members.set('newcomer', { apps: ['docs'], export_apps: ['docs'] });
    const newcomer = await cookie('newcomer');
    for (const revision of [headRevision, '']) {
      const refused = await call(save, newcomer, 403, { body: 'Typed by the owner', revision });
      assert.match(refused.text, /<textarea[^>]* readonly[^>]*>\s*Typed by the owner<\/textarea>/);
      assert.doesNotMatch(refused.text, /<button[^>]*>(?:Create|Save|Retry|Import|Delete)/);
      const kept = refused.text.match(/<option value="([^"]*)" selected/)[1];
      assert.equal(kept, revision);
      if (kept) await call('/?/save', newcomer, 403, { body: 'Typed by the owner', revision: kept });
      await call(save, newcomer, 403, { body: 'Typed by the owner', revision: kept });
    }
    await call('/export?format=md', newcomer, 404);
    members.delete('newcomer');

    const beforeDenials = storageRequests;
    const absent = randomUUID();
    // Every editor page names its next save with a random ID.
    const comparable = text => text.replaceAll(text.match(/name="save" value="([^"]+)"/)?.[1] ?? 'none', 'SAVE_ID');
    for (const [path, form] of [[document], [save, { ...draft, body: 'foreign edit' }], ...downloads.map(path => [path])]) {
      const crossMember = await call(path, other, 403, form);
      const nonexistent = await call(path.replace(id, absent), other, 403, form);
      assert.equal(comparable(crossMember.text), comparable(nonexistent.text), 'Foreign and missing IDs must look alike');
      if (path === save) {
        assert.ok(crossMember.text.includes('foreign edit</textarea>'), 'The refused page keeps the draft');
        assert.match(crossMember.text, /This document is no longer available\. Copy your draft/);
        assert.ok(!crossMember.text.includes('Other owned document'));
      }
      await call(path, null, 401, form);
      await call(path, revoked, 401, form);
      await call(path, unentitled, 403, form);
      await call(path, mismatchedSession, 503, form);
    }
    // An outage says nothing about a document: the member's own, a foreign and a missing one get one answer.
    const otherKey = createHash('sha256').update(issuer).update('\0').update('other').digest('hex');
    const ownId = await db.prepare('SELECT id FROM documents WHERE owner = ?').bind(otherKey).first('id');
    for (const [path, form] of [[document], [save, { body: 'typed in the outage', revision: absent }], ...downloads.map(path => [path])]) {
      const [own, foreign, missing] = await Promise.all([ownId, id, randomUUID()].map(async target =>
        comparable((await call(path.replace(id, target), other, 503, form, outageOrigin)).text).replaceAll(target, 'DOCUMENT_ID')));
      assert.equal(own, foreign, 'An outage must not single out a foreign document');
      assert.equal(own, missing, 'An outage must not single out a missing document');
      if (path === save) {
        assert.ok(own.includes('typed in the outage</textarea>'), 'The page keeps the draft');
        assert.match(own, /Retry save/);
      }
    }
    for (const target of [ownId, id, absent]) {
      const reopened = await call(`/?/save&document=${target}`, other, 303);
      assert.equal(reopened.response.headers.get('location'), '/', 'The address of a refused save opens the editor');
    }
    const offline = new FormData();
    offline.set('revision', '');
    offline.set('file', new Blob(['Imported in the outage']), 'outage.md');
    await call('/?/import', other, 503, offline, outageOrigin);
    billingDown = true;
    await call(download, owner, 503);
    billingDown = false;
    members.get('owner').account_id = 'unrelated-account';
    await call(document, owner, 503);
    assert.equal(storageRequests, beforeDenials, 'Denials must not access body storage');
    delete members.get('owner').account_id;

    members.get('owner').apps = [];
    const expired = await call(document, owner, 403);
    assert.ok(expired.text.includes('href="/export"'), 'Export-only member needs a download link');
    const noAccess = await call(save, owner, 403, { ...draft, body: 'unentitled edit' });
    assert.ok(noAccess.text.includes('unentitled edit'), 'A denied save should keep the submitted draft');
    assert.equal((await call(download, owner, 200)).text, draft.body);
    members.get('owner').export_apps = [];
    await call(download, owner, 403);
    members.get('owner').apps = ['docs'];
    members.get('owner').export_apps = ['docs'];
    members.get('owner').delete_after = Math.floor(Date.now() / 1000) + 60;
    const closing = await call(document, owner, 200);
    assert.match(closing.text, /<textarea[^>]* readonly/);
    assert.ok(!closing.text.includes('Save changes'));
    const locked = await call(save, owner, 403, { ...draft, body: 'closing-account edit' });
    assert.ok(locked.text.includes('closing-account edit'));
    assert.equal((await call(download, owner, 200)).text, draft.body);

    delete members.get('owner').delete_after;
    const revision = async () => {
      const current = await call(document, owner, 200);
      return current.text.match(/name="revision" value="([^"]+)"/)[1];
    };
    const upload = (name, body, expected, field = 'file') => {
      const form = new FormData();
      form.set('revision', expected);
      form.set(field, new Blob([body]), name);
      return form;
    };
    const importPath = `/?/import&document=${id}`;
    const initialRevision = await revision();
    const markdown = '# Café\n\nKeep **this**.\n';
    await call(importPath, owner, 303, upload('fixture.md', markdown, initialRevision));
    assert.equal((await call(download, owner, 200)).text, markdown);
    await call(importPath, owner, 409, upload('stale.md', 'Stale import', initialRevision));
    assert.equal((await call(download, owner, 200)).text, markdown);

    const latestRevision = await revision();
    const unsafe = '<h1 onclick="fixture">Café</h1><p>Keep <strong>this</strong>.</p><script>drop me</script>';
    const html = (await call(downloads[1], owner, 200)).text;
    assert.ok(!html.includes('cloudflareinsights.com'));
    assert.equal((await call(downloads[2], owner, 200)).text, 'Café\n\nKeep this.\n');
    const beforeImports = storageRequests;
    await call(importPath, other, 403, upload('fixture.html', unsafe, latestRevision));
    await call(importPath, null, 401, upload('fixture.html', unsafe, latestRevision));
    await call(importPath, unentitled, 403, upload('fixture.html', unsafe, latestRevision));
    await call(importPath, owner, 400, upload('invalid.md', Uint8Array.of(0xff), latestRevision));
    await call(importPath, owner, 413, upload('oversize.md', 'x'.repeat(1_000_001), latestRevision));
    await call(importPath, owner, 415, upload('unsupported.txt', 'x', latestRevision));
    assert.equal(storageRequests, beforeImports, 'A rejected import must not write a body');
    await call(importPath, owner, 303, upload('fixture.html', unsafe, latestRevision));
    assert.equal((await call(downloads[1], owner, 200)).text, html);
    await call(importPath, owner, 303, upload('round-trip.html', html, await revision()));
    assert.equal((await call(downloads[1], owner, 200)).text, html);
    await call('/export?format=unknown', owner, 400);
    const importRevision = await revision();
    const beforeNested = storageRequests;
    const nestedMarkdown = '>'.repeat(256) + ' text';
    const nestedHtml = '<b><i><em><strong>x'.repeat(128);
    await call(importPath, owner, 422, upload('nested.md', nestedMarkdown, importRevision));
    await call(importPath, owner, 422, upload('nested.html', nestedHtml, importRevision));
    const nestedSave = await call(save, owner, 422, { body: nestedMarkdown, revision: importRevision });
    assert.match(nestedSave.text, /too many nested blocks/);
    assert.equal(storageRequests, beforeNested + 1, 'Only the failed save’s editor reload may read a body');
    assert.equal(await revision(), importRevision);
    assert.equal((await call(downloads[1], owner, 200)).text, html);

    const legacy = 'Replace <name> with your name.\nSet this **aside**.\n';
    documents.set(`/fixture/lanes/docsperm/docs/${ownerKey}/${importRevision}`, legacy);
    assert.equal((await call(download, owner, 200)).text, legacy.replace('<name>', '&lt;name&gt;'));
    assert.equal((await call(downloads[2], owner, 200)).text, 'Replace <name> with your name.\nSet this aside.\n');
    documents.set(`/fixture/lanes/docsperm/docs/${ownerKey}/${importRevision}`, nestedMarkdown);
    for (const route of downloads) await call(route, owner, 422);
    const megabyte = '# Large fixture\n\n'.padEnd(1_000_000, 'x');
    await call(importPath, owner, 303, upload('large.md', megabyte, await revision()));
    assert.equal((await call(download, owner, 200)).text, megabyte);
    const currentRevision = await revision();
    const member = owner;
    const foreign = other;
    const target = id;
    const lane = 'docsperm';

    const prefix = `/fixture/lanes/${lane}/docs/${ownerKey}/`;
    const controlOwner = createHash('sha256').update(issuer).update('\0').update('other').digest('hex');
    const controlRevision = await db.prepare('SELECT revision FROM documents WHERE owner = ?').bind(controlOwner).first('revision');
    const controlKey = `/fixture/lanes/${lane}/docs/${controlOwner}/${controlRevision}`;
    const controlBody = documents.get(controlKey);
    assert.ok(controlBody, 'The control member has a saved object');
    const countObjects = () => [...documents.keys()].filter(key => key.startsWith(prefix)).length;
    const verifyEmpty = async () => {
      assert.equal(countObjects(), 0);
      assert.equal(documents.get(controlKey), controlBody, 'Keep the control member’s saved object');
      for (const table of ['documents', 'retained_versions', 'erasures']) {
        assert.equal(await db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE owner = ?`).bind(ownerKey).first('count'), 0);
      }
    };
    const tick = () => apiWorker.scheduled({ cron: '*/5 * * * *' });
    const tracked = await db.prepare('SELECT revision FROM retained_versions WHERE owner = ?').bind(ownerKey).first('revision');
    assert.ok(tracked);
    documents.set(`/fixture/lanes/${lane}/docs/!malformed`, 'Malformed fixture key');
    const orphan = prefix + randomUUID();
    documents.set(orphan, 'Legacy unpublished fixture');
    await db.prepare('UPDATE retained_versions SET expires = 1 WHERE owner = ? AND revision = ?').bind(ownerKey, tracked).run();
    await tick();
    assert.ok(documents.has(prefix + tracked), 'Compaction keeps confirmed history past legacy expiry');
    assert.ok(!documents.has(orphan), 'Legacy orphan is gone');
    assert.ok(documents.has(prefix + currentRevision), 'Keep the current revision regardless of age');
    await db.prepare('INSERT INTO retained_versions (owner, revision, expires, writing) VALUES (?, ?, 0, 0)')
      .bind(ownerKey, 'invalid-revision').run();
    const legacyApi = await mf.getWorker('api-legacy-expiry');
    const legacyHeaders = { 'x-document-subject': 'owner' };
    const legacyHead = await legacyApi.fetch('https://documents.internal/document', { headers: legacyHeaders });
    assert.equal(legacyHead.status, 200);
    assert.equal(legacyHead.headers.get('x-version-history'), null);
    await legacyHead.body.cancel();
    const legacyHistory = await legacyApi.fetch('https://documents.internal/versions', { headers: legacyHeaders });
    assert.equal(legacyHistory.status, 404);
    await legacyHistory.body.cancel();
    await legacyApi.scheduled({ cron: '*/5 * * * *' });
    assert.ok(!documents.has(prefix + tracked), 'Flag-off cleanup deletes expired confirmed versions');
    const remaining = await db.prepare('SELECT revision FROM retained_versions WHERE owner = ? AND expires <= 1').bind(ownerKey).all();
    assert.deepEqual(remaining.results, [{ revision: 'invalid-revision' }], 'A malformed row stays for diagnosis');
    assert.ok(documents.has(prefix + currentRevision), 'Flag-off cleanup protects the current save');
    await db.prepare('DELETE FROM retained_versions WHERE owner = ? AND revision = ?').bind(ownerKey, 'invalid-revision').run();

    const beforeFailure = countObjects();
    await db.prepare("CREATE TRIGGER fixture_abort BEFORE UPDATE ON documents BEGIN SELECT RAISE(ABORT, 'fixture interruption'); END").run();
    const failedSave = await call(save, member, 503, { body: 'Failed publish', revision: currentRevision });
    assert.match(failedSave.text, /Failed publish/);
    assert.match(failedSave.text, /Retry save/);
    await db.prepare('DROP TRIGGER fixture_abort').run();
    assert.equal(countObjects(), beforeFailure + 1, 'The failed save left an object after PUT');
    const remove = `/?/delete&document=${target}`;
    const confirm = { revision: currentRevision, confirm: 'yes' };
    await call(remove, foreign, 403, confirm);
    assert.equal(countObjects(), beforeFailure + 1, 'Cross-member deletion cannot touch the prefix');
    // Exceed the first LIST page and interrupt deletion before the first DELETE.
    for (let i = 0; i < 21; i++) documents.set(prefix + randomUUID(), 'Unpublished fixture');
    failDeletes = true;
    await call(remove, member, 503, confirm);
    failDeletes = false;
    await tick();
    await tick();
    await verifyEmpty();
    assert.equal(await db.prepare('SELECT COUNT(*) AS count FROM documents').first('count'), 1);

    await call('/?/save', member, 303, { body: 'Delete synchronously', revision: '' });
    const recreated = await db.prepare('SELECT id, revision FROM documents WHERE owner = ?').bind(ownerKey).first();
    const beforeDelete = storageRequests;
    const deleted = await call(`/?/delete&document=${recreated.id}`, member, 303, { revision: recreated.revision, confirm: 'yes' });
    assert.equal(deleted.response.headers.get('location'), '/?deletion=complete');
    assert.equal(storageRequests - beforeDelete, 2, 'Tracked data needs one DELETE and one empty-prefix LIST');
    assert.equal(await admission('owner'), 204, 'Item deletion keeps enrollment');
    await verifyEmpty();

    const savedHead = () => db.prepare('SELECT id, revision FROM documents WHERE owner = ?').bind(ownerKey).first();
    const revisions = [];
    const bodies = Array.from({ length: 16 }, (_, i) => `Version ${i}`);
    bodies[2] = 'Retained daily checkpoint';
    for (let i = 0; i < bodies.length; i++) {
      await call('/?/save', member, 303, { body: bodies[i], revision: revisions.at(-1) ?? '' });
      revisions.push((await savedHead()).revision);
    }
    const versionsHead = await savedHead();
    const beforeStaleSave = storageRequests;
    const staleSave = await apiWorker.fetch('https://documents.internal/document', {
      method: 'PUT',
      headers: {
        'x-document-subject': 'owner',
        'x-write-checked-at': String(Math.floor(Date.now() / 1000)),
        'if-match': revisions[0]
      },
      body: 'Stale draft'
    });
    assert.equal(staleSave.status, 409, 'The reservation rejects a stale save without an explicit item ID');
    await staleSave.body?.cancel();
    assert.equal(storageRequests, beforeStaleSave, 'A stale reservation never reaches object storage');
    assert.deepEqual(await savedHead(), versionsHead);
    const saveVia = (worker, ifMatch, text, save = '') => worker.fetch('https://documents.internal/document', {
      method: 'PUT',
      headers: {
        'x-document-subject': 'owner',
        'x-write-checked-at': String(Math.floor(Date.now() / 1000)),
        'if-match': ifMatch,
        'x-save-id': save
      },
      body: text
    });
    // A head exists, so an empty If-Match is a stale first save.
    const emptyMatch = await saveVia(apiWorker, '', 'Blind overwrite');
    assert.equal(emptyMatch.status, 409, 'An empty If-Match cannot overwrite an existing head');
    await emptyMatch.body?.cancel();
    assert.equal(storageRequests, beforeStaleSave, 'An empty If-Match never reaches object storage');
    // With REVISION_BYTES_ENABLED the save keeps its head read; stale and empty still stop before storage.
    const bytesApi = await mf.getWorker('api-bytes');
    for (const ifMatch of [revisions[0], '']) {
      const staleBytes = await saveVia(bytesApi, ifMatch, 'Stale draft');
      assert.equal(staleBytes.status, 409, 'The flag-on save rejects a stale revision');
      await staleBytes.body?.cancel();
    }
    assert.equal(storageRequests, beforeStaleSave, 'Flag-on stale saves never reach object storage');
    assert.deepEqual(await savedHead(), versionsHead);
    const now = Math.floor(Date.now() / 1000);
    const hour = now - now % 3600;
    const day = now - now % 86400;
    const timestamps = [day - 31 * 86400, day - 4 * 86400, day - 4 * 86400 + 1,
      hour - 3 * 3600, hour - 3 * 3600 + 1, hour - 2 * 3600, hour - 2 * 3600 + 1];
    await db.batch(timestamps.map((time, i) => db.prepare('UPDATE retained_versions SET saved_at = ? WHERE owner = ? AND revision = ?')
      .bind(time, ownerKey, revisions[i])));
    // Include the owner even when the previous scan stopped at the end of its page.
    await db.prepare('DELETE FROM revision_compaction_cursor').run();
    const putStarted = Promise.withResolvers();
    const finishConcurrentPut = Promise.withResolvers();
    beforePut = async () => {
      putStarted.resolve();
      await finishConcurrentPut.promise;
    };
    const concurrentSave = call(`/?/save&document=${versionsHead.id}`, member, 303, { body: 'Concurrent save', revision: versionsHead.revision });
    await Promise.race([putStarted.promise, concurrentSave.then(() => assert.fail('Save never reached Kofra PUT'))]);
    try {
      const markStarted = Math.floor(Date.now() / 1000);
      await tick();
      const marked = await db.prepare('SELECT revision, compact_after FROM retained_versions WHERE owner = ? AND compact_after IS NOT NULL')
        .bind(ownerKey).all();
      assert.deepEqual(new Set(marked.results.map(row => row.revision)),
        new Set([0, 1, 3, 5, 7].map(i => revisions[i])));
      assert.ok(marked.results.every(row => row.compact_after > markStarted + 125),
        'Deletion starts after the restore authorization window, including clock skew');
      assert.equal(countObjects(), 16, 'Read grace keeps objects before the due time');
      await db.prepare('UPDATE retained_versions SET compact_after = 1 WHERE owner = ? AND compact_after IS NOT NULL').bind(ownerKey).run();
      failDeletes = true;
      try {
        await tick();
        assert.equal(countObjects(), 16, 'Failed deletions leave objects for retry');
      } finally {
        failDeletes = false;
      }
      documents.delete(prefix + revisions[0]); // Simulate an interrupted deletion after Kofra succeeded.
      await tick();
      assert.deepEqual(new Set([...documents.keys()].filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length))),
        new Set([2, 4, 6, 8, 9, 10, 11, 12, 13, 14, 15].map(i => revisions[i])));
      assert.equal((await savedHead()).revision, versionsHead.revision);
    } finally {
      beforePut = undefined;
      finishConcurrentPut.resolve();
      await concurrentSave;
    }
    const afterConcurrent = await savedHead();
    assert.notEqual(afterConcurrent.revision, versionsHead.revision);
    const reloaded = await call('/?document=' + versionsHead.id, member, 200);
    assert.ok(reloaded.text.includes('Concurrent save'));
    assert.ok(reloaded.text.includes('href="/versions?document=' + versionsHead.id + '"'));
    const history = (await call('/versions?document=' + versionsHead.id, member, 200)).text;
    assert.ok(history.includes(revisions[2]) && !history.includes(revisions[0]));
    await call('/versions?document=' + versionsHead.id, foreign, 403);
    const restorePath = `/versions?/restore&document=${versionsHead.id}`;
    const restoreForm = (source, expected) => ({ revision: expected, restore: source });
    const frozenHistory = await call(`/versions?document=${versionsHead.id}`, member, 200, undefined, readOnlyOrigin);
    assert.ok(!frozenHistory.text.includes('Restore as a new save'));
    const beforeBlockedRestore = storageRequests;
    const frozenRestore = await call(restorePath, member, 423, restoreForm(revisions[2], afterConcurrent.revision), readOnlyOrigin);
    assert.match(frozenRestore.text, /The editor is temporarily read-only/);
    assert.equal(storageRequests, beforeBlockedRestore, 'Read-only restore does not access object storage');
    assert.equal((await savedHead()).revision, afterConcurrent.revision);
    const frozenExport = await call(`/export?format=md&document=${versionsHead.id}`, member, 200, undefined, readOnlyOrigin);
    assert.equal(frozenExport.text, 'Concurrent save');
    await call(restorePath, member, 409, restoreForm(revisions[2], versionsHead.revision));
    await call(restorePath, member, 404, restoreForm(revisions[0], afterConcurrent.revision));
    await db.prepare("CREATE TRIGGER fixture_abort BEFORE UPDATE ON documents BEGIN SELECT RAISE(ABORT, 'fixture interruption'); END").run();
    try {
      await call(restorePath, member, 503, restoreForm(revisions[2], afterConcurrent.revision));
      assert.ok((await call('/?document=' + versionsHead.id, member, 200)).text.includes('Concurrent save'));
      assert.equal((await savedHead()).revision, afterConcurrent.revision);
    } finally {
      await db.prepare('DROP TRIGGER fixture_abort').run();
    }
    await call(restorePath, member, 303, restoreForm(revisions[2], afterConcurrent.revision));
    const restored = await savedHead();
    assert.equal(restored.id, afterConcurrent.id);
    assert.ok(!revisions.includes(restored.revision) && restored.revision !== afterConcurrent.revision);
    assert.ok((await call('/?document=' + restored.id, member, 200)).text.includes(bodies[2]));
    assert.equal((await call('/export?format=md&document=' + restored.id, member, 200)).text, bodies[2]);
    await call(`/?/delete&document=${restored.id}`, member, 303, { revision: restored.revision, confirm: 'yes' });
    await verifyEmpty();


    // A page names each save, so it knows its own save by ID and not by text.
    const ids = Array.from({ length: 6 }, () => randomUUID());
    const submit = (status, body, revision, save, ...sent) => call('/?/save', member, status,
      [['body', body], ['revision', revision], ['save', save], ...sent.map(name => ['sent', name])]);
    const savedText = async () => documents.get(prefix + (await savedHead()).revision);
    await submit(303, 'One', '', ids[0]);
    await submit(303, 'Two', ids[0], ids[1]);
    await submit(303, 'Two', ids[0], ids[1]);
    assert.equal((await savedHead()).revision, ids[1]);
    assert.equal(countObjects(), 2, 'A repeated form stores nothing');
    await submit(303, 'Two, three', ids[0], ids[2], ids[1]);
    assert.equal(await savedText(), 'Two, three', 'A save whose reply was lost can be continued');
    await submit(303, 'Two, three, four', ids[0], ids[2], ids[1]);
    assert.equal(await savedText(), 'Two, three, four', 'The same page can be sent again with more text');
    assert.equal(documents.get(prefix + ids[2]), 'Two, three', 'A stored revision is never rewritten');
    await submit(303, 'Another device', (await savedHead()).revision, ids[3]);
    await submit(303, 'Two, three', ids[3], ids[4]);
    const restoredElsewhere = await submit(409, 'Two, three, five', ids[0], ids[5], ids[1], ids[2]);
    assert.match(restoredElsewhere.text, /A newer revision exists/);
    assert.equal((await savedHead()).revision, ids[4], 'The same text saved by another device is not overwritten');
    await db.prepare("CREATE TRIGGER fixture_abort BEFORE UPDATE ON documents BEGIN SELECT RAISE(ABORT, 'fixture interruption'); END").run();
    const unconfirmed = await submit(503, 'Six', ids[4], ids[5]);
    await db.prepare('DROP TRIGGER fixture_abort').run();
    assert.ok(unconfirmed.text.includes(`name="sent" value="${ids[5]}"`), 'The retry page lists the save it could not confirm');
    assert.match((await submit(503, 'Six', ids[4], ids[5])).text, /Retry save/, 'A used ID can be retried and is not a conflict');
    const superseded = randomUUID();
    let latest = 'Two, three';
    for (const [text, save, expected] of [
      ['Seven', superseded, 200], ['Eight', randomUUID(), 200], ['Nine', randomUUID(), 200],
      ['Ten', superseded, 409], ['Seven', superseded, 409], ['Eight', superseded, 409], ['Nine', superseded, 200],
      ['Ten', ids[5], 409], ['Seven', ids[5], 409],
      ['Eight', randomUUID(), 200], ['Ten', randomUUID(), 200]
    ]) {
      const before = await savedHead();
      const response = await saveVia(bytesApi, before.revision, text, save);
      assert.equal(response.status, expected, `${text}: a save ID that already has a version stores nothing`);
      await response.body?.cancel();
      if (expected === 200) latest = text;
      else assert.deepEqual(await savedHead(), before, 'A refused save leaves the saved document alone');
      assert.equal((await call('/export?format=md', member, 200)).text, latest);
    }
    const named = await savedHead();
    assert.ok((await call('/', member, 200)).text.includes('Ten</textarea>'));
    await call(`/versions?/restore&document=${named.id}`, member, 303, restoreForm(superseded, named.revision));
    assert.equal((await call('/export?format=md', member, 200)).text, 'Seven', 'A stored version keeps its own text');
    named.revision = (await savedHead()).revision;
    await call(`/?/delete&document=${named.id}`, member, 303, { revision: named.revision, confirm: 'yes' });
    await verifyEmpty();

    // Another tab can sign in to a different account while a page stays open. Its first save names no document yet.
    members.set('writer', { apps: ['docs'], export_apps: ['docs'] });
    members.set('housemate', { apps: ['docs'], export_apps: ['docs'] });
    const housemate = await cookie('housemate');
    const fieldName = html => html.match(/<textarea[^>]*name="([^"]+)"/)?.[1];
    const importFieldName = html => html.match(/<input[^>]*id="import-file"[^>]*name="([^"]+)"/)?.[1];
    const hiddenInputs = html => [...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)].map(match => match.slice(1));
    const openPage = (await call('/', await cookie('writer'), 200)).text;
    const secondWriterPage = (await call('/', await cookie('writer'), 200)).text;
    const housematePage = (await call('/', housemate, 200)).text;
    const housemateReadOnlyPage = (await call('/', housemate, 200, undefined, readOnlyOrigin)).text;
    const hidden = hiddenInputs(openPage);
    const writerAccount = Object.fromEntries(hidden).account;
    const housemateAccount = Object.fromEntries(hiddenInputs(housematePage)).account;
    const writerBodyField = fieldName(openPage);
    const writerImportField = importFieldName(openPage);
    assert.equal(writerBodyField, `body-${writerAccount}`, 'Editor textarea name carries the signed-in account key');
    assert.equal(fieldName(secondWriterPage), writerBodyField, 'Same account keeps the same textarea name across sign-ins');
    assert.equal(fieldName(housematePage), `body-${housemateAccount}`, 'Second account gets its own textarea name');
    assert.notEqual(fieldName(housematePage), writerBodyField, 'Different accounts must not share a textarea name');
    assert.equal(fieldName(housemateReadOnlyPage), `body-${housemateAccount}`, 'Read-only editor keeps the account-scoped textarea name');
    assert.equal(writerImportField, `file-${writerAccount}`, 'Import input name carries the expected suffix');
    assert.equal(importFieldName(secondWriterPage), writerImportField, 'Import input name stays consistent for the same page key');
    assert.equal(importFieldName(housematePage), `file-${housemateAccount}`, 'Import input name matches the second page key');
    assert.notEqual(importFieldName(housematePage), writerImportField, 'Import input names differ across page keys');
    const draftText = 'Written by the first account';
    const written = { ...Object.fromEntries(hidden), revision: '', [writerBodyField]: draftText };
    const refused = await call('/?/save', housemate, 403, written);
    assert.match(refused.text, /A different account is signed in now\. Copy your draft/);
    assert.ok(refused.text.includes(draftText), 'The refused page keeps the draft');
    const imported = upload('notes.md', 'Imported by the first account', '');
    for (const [name, value] of hidden) imported.set(name, value);
    await call('/?/import', housemate, 403, imported);
    const scopedDenied = upload('notes.md', 'Scoped upload', '', writerImportField);
    for (const [name, value] of hidden) scopedDenied.set(name, value);
    await call('/?/import', housemate, 403, scopedDenied);
    await call('/export?format=md', housemate, 404);
    await call('/?/save', await cookie('writer'), 303, written);
    assert.equal((await call('/export?format=md', await cookie('writer'), 200)).text, draftText,
      'The same account can save after it signs in again');
    const writerReload = (await call('/', await cookie('writer'), 200)).text;
    const writerRevision = writerReload.match(/<option value="([a-f\d-]+)" selected/)?.[1];
    assert.ok(writerRevision, 'Writer saved document exposes a revision');
    await call('/?/save', housemate, 403, { ...Object.fromEntries(hidden), revision: '', body: draftText });
    await call('/?/save', await cookie('writer'), 303, {
      ...Object.fromEntries(hidden), save: randomUUID(), revision: writerRevision, [writerBodyField]: '', body: 'Should not override empty scoped text'
    });
    assert.equal((await call('/export?format=md', await cookie('writer'), 200)).text, '',
      'An empty scoped textarea value must not fall through to legacy body');
    const writerEmptyReload = (await call('/', await cookie('writer'), 200)).text;
    const writerEmptyRevision = writerEmptyReload.match(/<option value="([a-f\d-]+)" selected/)?.[1];
    await call('/?/save', await cookie('writer'), 303, {
      ...Object.fromEntries(hidden), save: randomUUID(), revision: writerEmptyRevision, body: 'Legacy body fallback'
    });
    assert.equal((await call('/export?format=md', await cookie('writer'), 200)).text, 'Legacy body fallback',
      'Legacy pages without the scoped field name still save');
    const writerImportRev = (await call('/', await cookie('writer'), 200)).text.match(/name="revision" value="([^"]+)"/)?.[1];
    assert.ok(writerImportRev, 'Import form exposes current revision');
    const wrongFieldImport = upload('notes.md', 'Wrong field import', writerImportRev, `file-${housemateAccount}`);
    wrongFieldImport.set('account', writerAccount);
    await call('/?/import', await cookie('writer'), 400, wrongFieldImport);
    const emptyScopedImport = new FormData();
    emptyScopedImport.set('revision', writerImportRev);
    emptyScopedImport.set('account', writerAccount);
    emptyScopedImport.set(writerImportField, new File([], ''));
    emptyScopedImport.set('file', new Blob(['Fallback file']), 'fallback.md');
    await call('/?/import', await cookie('writer'), 400, emptyScopedImport);
    const scopedImport = upload('notes.md', 'Scoped import body', writerImportRev, writerImportField);
    scopedImport.set('account', writerAccount);
    await call('/?/import', await cookie('writer'), 303, scopedImport);
    assert.equal((await call('/export?format=md', await cookie('writer'), 200)).text, 'Scoped import body');
    const legacyImportRev = (await call('/', await cookie('writer'), 200)).text.match(/name="revision" value="([^"]+)"/)?.[1];
    const legacyImport = upload('legacy.md', 'Legacy import body', legacyImportRev);
    legacyImport.set('account', writerAccount);
    await call('/?/import', await cookie('writer'), 303, legacyImport);
    assert.equal((await call('/export?format=md', await cookie('writer'), 200)).text, 'Legacy import body');

    await call('/?/save', member, 303, { body: 'Delete with in-flight save', revision: '' });
    const active = await db.prepare('SELECT id, revision FROM documents WHERE owner = ?').bind(ownerKey).first();
    const started = Promise.withResolvers();
    const finishPut = Promise.withResolvers();
    beforePut = async () => {
      started.resolve();
      await finishPut.promise;
    };
    const saving = call(`/?/save&document=${active.id}`, member, 403, { body: 'In-flight save', revision: active.revision });
    await Promise.race([started.promise, saving.then(() => assert.fail('Save never reached Kofra PUT'))]);
    try {
      const requested = await call(`/?/delete&document=${active.id}`, member, 303, { revision: active.revision, confirm: 'yes' });
      assert.equal(requested.response.headers.get('location'), '/?deletion=requested');
      assert.equal(countObjects(), 1, 'Delete must wait for the pending PUT');
    } finally {
      beforePut = undefined;
      finishPut.resolve();
    }
    assert.match((await saving).text, /In-flight save<\/textarea>/, 'A save overtaken by the deletion keeps its draft');
    await tick();
    await verifyEmpty();

    const afterDeletion = await call(`/?/save&document=${named.id}`, member, 403, { body: 'Typed after the deletion', revision: named.revision });
    assert.match(afterDeletion.text, /Typed after the deletion<\/textarea>/);
    assert.match((await call('/?/save', member, 403, { body: 'Older page', revision: named.revision })).text, /This document is no longer available/);
    await verifyEmpty();
    await call('/?/save', member, 303, { body: 'Typed after the deletion', revision: '' });
    const again = await savedHead();
    const replaced = await call(`/?/save&document=${named.id}`, member, 403, { body: 'Typed for the deleted one', revision: named.revision });
    assert.match(replaced.text, /This document is no longer available/);
    await call('/?/save', member, 409, { body: 'Typed for the deleted one', revision: '' });
    assert.equal((await call('/export?format=md', member, 200)).text, 'Typed after the deletion', 'A newer document is not overwritten');
    await call(`/?/delete&document=${again.id}`, member, 303, { revision: again.revision, confirm: 'yes' });
    await verifyEmpty();

    await call('/?/save', member, 303, { body: 'New closure data', revision: '' });
    documents.set(prefix + randomUUID(), 'Interrupted before the metadata update');
    members.delete('owner');
    const closure = { id: 'a'.repeat(43), sub: 'owner', closed_at: Math.floor(Date.now() / 1000) };
    closures.push(closure);
    await tick();
    assert.equal(closures.length, 1, 'Keep the delivery during the write grace period');
    assert.ok(countObjects() > 0, 'Keep stored objects during the write grace period');
    closure.closed_at -= 300;
    failAck = true;
    await tick();
    await verifyEmpty();
    assert.equal(await recordedAdmission(), null, 'Account closure erases enrollment');
    assert.equal(await admission('owner'), 403);
    assert.equal(closures.length, 1, 'Failed ACK leaves the delivery available');
    failAck = false;
    await tick();
    await verifyEmpty();
    assert.equal(closures.length, 0, 'Delivery is acknowledged only after deletion');
    await call(download, owner, 401);

  } finally {
    await mf.dispose();
  }
});
