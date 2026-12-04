import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { EncryptJWT } from 'jose';
import { convertV4MiniflareOptions, Miniflare, Response } from 'miniflare';

const origin = 'https://ts-riaklo-docsperm-web.example.workers.dev';
const issuer = 'https://ts-riaklo-docsperm-core.example.workers.dev';
const storageOrigin = 'https://storage.example.test';
const cookieName = '__Host-document-session';
const dir = resolve(process.env.DOCS_WEB_BUNDLE);
const api = resolve('../workers/api/build');

test('document permission matrix on built Workers with D1 and fake body storage', async () => {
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
  const mf = new Miniflare(convertV4MiniflareOptions({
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
        bindings: {
          DOCS_TEST_ENABLED: 'true', DOCS_ORIGIN: origin, CORE_ISSUER: issuer,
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
          DOCS_TEST_ENABLED: 'true', CORE_ISSUER: issuer, TEST_LANE: 'docsperm',
          KOFRA_ENDPOINT: storageOrigin, KOFRA_REGION: 'test', KOFRA_BUCKET: 'fixture',
          KOFRA_ACCESS_KEY_ID: 'fixture-id', KOFRA_SECRET_ACCESS_KEY: 'fixture-secret'
        },
        d1Databases: { DOCUMENTS_DB: 'docs-permission-matrix' },
        outboundService: async request => {
          const url = new URL(request.url);
          assert.equal(url.origin, storageOrigin);
          storageRequests += 1;
          if (request.method === 'PUT') {
            documents.set(url.pathname, await request.text());
            return new Response(null, { status: 200 });
          }
          assert.equal(request.method, 'GET');
          return documents.has(url.pathname)
            ? new Response(documents.get(url.pathname))
            : new Response(null, { status: 404 });
        }
      }
    ]
  }));

  async function cookie(subject, token = subject) {
    const value = await new EncryptJWT({ subject, token })
      .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
      .setAudience(cookieName)
      .setExpirationTime('5m')
      .encrypt(key);
    return `${cookieName}=${value}`;
  }
  async function call(path, cookieValue, status, form) {
    const requestBody = form instanceof FormData
      ? new Request(origin, { method: 'POST', body: form })
      : null;
    const response = await mf.dispatchFetch(origin + path, {
      method: form ? 'POST' : 'GET',
      redirect: 'manual',
      headers: {
        accept: 'text/html',
        ...(cookieValue && { cookie: cookieValue }),
        // Public request headers must not impersonate the owner at the private binding.
        'x-document-subject': 'owner',
        ...(form && { origin, 'content-type': requestBody?.headers.get('content-type') ?? 'application/x-www-form-urlencoded' })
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
    const db = await mf.getD1Database('DOCUMENTS_DB', 'api');
    const migration = async name => {
      const sql = await readFile(new URL(`../../workers/api/migrations/${name}`, import.meta.url), 'utf8');
      await db.batch(sql.replace(/^--.*$/gm, '').split(';').filter(part => part.trim()).map(part => db.prepare(part)));
    };
    await migration('0001_documents.sql');
    // Simulate a saved document from before document IDs were introduced.
    const id = randomUUID();
    const ownerKey = createHash('sha256').update(issuer).update('\0').update('owner').digest('hex');
    await db.prepare('INSERT INTO documents (owner, revision) VALUES (?, ?)').bind(ownerKey, id).run();
    documents.set(`/fixture/lanes/docsperm/docs/${ownerKey}/${id}`, 'Confidential fixture v1');
    await migration('0002_document_ids.sql');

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
      if (format === 'html') assert.ok(result.text.includes(`<p>${draft.body}</p>`));
      else assert.equal(result.text, draft.body);
      assert.equal(result.response.headers.get('content-disposition'), `attachment; filename="document.${format}"`);
    }
    await call(save, owner, 409, { ...draft, body: 'stale' });
    await call('/?/save', other, 303, { body: 'Other owned document' });

    const beforeDenials = storageRequests;
    const absent = randomUUID();
    for (const [path, form] of [[document], [save, { ...draft, body: 'foreign edit' }], ...downloads.map(path => [path])]) {
      const crossMember = await call(path, other, 404, form);
      const nonexistent = await call(path.replace(id, absent), other, 404, form);
      assert.equal(crossMember.text, nonexistent.text, 'Foreign and missing IDs must look alike');
      await call(path, null, 401, form);
      await call(path, revoked, 401, form);
      await call(path, unentitled, 403, form);
      await call(path, mismatchedSession, 503, form);
    }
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
    const upload = (name, body, expected) => {
      const form = new FormData();
      form.set('revision', expected);
      form.set('file', new Blob([body]), name);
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
    await call(importPath, other, 404, upload('fixture.html', unsafe, latestRevision));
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
  } finally {
    await mf.dispose();
  }
});
