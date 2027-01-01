import { WorkerEntrypoint } from 'cloudflare:workers';
import errorPage from './src/error.html';
import { helpDraftExpiry } from './src/lib/help-draft-expiry';
import { captureNativeDraft, clearConfirmedNativeDraft } from './src/lib/native-draft-confirmation';
import { captureRestoreDraft } from './src/lib/native-restore-confirmation';
import { secureResponse } from 'suite-web-shell/edge-security';
import { cleanSupportUrl } from 'suite-web-shell/support-navigation';
import { previewEnabled, type WorkerEnv } from './src/lib/server/platform';
// @ts-expect-error The adapter writes this module at build time.
import app from './.svelte-kit/cloudflare/worker/index.js';

export class RequestLog extends WorkerEntrypoint {
  write(requestId: string, status: number) {
    console.error({ event: 'document_request_failed', requestId, status });
  }
}

function failure(status: number) {
  return new Response(errorPage, {
    status, headers: { 'content-type': 'text/html; charset=utf-8' }
  });
}

export default {
  async fetch(request, env, ctx) {
    const id = crypto.randomUUID();
    const cleanup = cleanSupportUrl(request, id);
    if (cleanup) {
      secureResponse(cleanup.headers);
      return cleanup;
    }
    const headers = new Headers(request.headers);
    headers.set('x-request-id', id);
    let response: Response;
    try {
      const result = await app.fetch(new Request(request, { headers }), env) as Response;
      response = new Response(result.body, result);
    } catch {
      response = failure(500);
    }
    if (response.status >= 400) {
      const log = ctx.exports?.RequestLog as unknown as Service<RequestLog> | undefined;
      const status = response.status;
      if (log) ctx.waitUntil(log.write(id, status).catch(() => {}));
      const contentType = response.headers.get('content-type');
      if (!contentType || contentType.startsWith('text/plain')) {
        if (request.headers.get('accept')?.includes('text/html')) {
          response.headers.set('content-type', 'text/html; charset=utf-8');
          response = new Response(errorPage, response);
        } else {
          const message = await response.text();
          response.headers.set('content-type', 'text/plain; charset=utf-8');
          response = new Response(`${message || 'Request failed.'}\nRequest ID ${id}`, response);
        }
        response.headers.delete('content-length');
      }
    }
    response.headers.set('x-request-id', id);
    response.headers.set('cache-control', 'private, no-store');
    response.headers.set('x-robots-tag', 'noindex, nofollow');
    if (env.GIT_SHA) response.headers.set('x-app-revision', env.GIT_SHA);
    const confirmedDraft = response.headers.get('x-native-draft-confirmation');
    response.headers.delete('x-native-draft-confirmation');
    const url = new URL(request.url);
    const html = response.headers.get('content-type')?.toLowerCase().startsWith('text/html');
    const attachment = response.headers.has('content-disposition');
    // Web Analytics needs an origin referrer without document paths or queries.
    if (html && !attachment) response.headers.set('referrer-policy', 'strict-origin');
    // A native sign-in form can redirect only to the configured issuer.
    const formRedirectOrigins = url.pathname === '/' && previewEnabled(env, url) && env.CORE_ISSUER
      ? [env.CORE_ISSUER] : [];
    const nonce = secureResponse(response.headers, formRedirectOrigins);
    if (html && attachment) response.headers.append('content-security-policy', 'sandbox');
    if (!nonce || !response.body || attachment || request.method === 'HEAD') return response;
    const rewriter = new HTMLRewriter().on('[data-request-id]', {
      element(element) { element.setInnerContent(id); }
    });
    const help = response.ok && ['/support', '/support/export', '/support/report'].includes(url.pathname);
    const restore = response.ok && (url.pathname === '/' || url.pathname === '/versions');
    // An unavailable editor cannot recover a draft, but the tab can still expire it.
    const outage = url.pathname === '/' && (!previewEnabled(env, url) || response.status >= 500);
    if (html && (help || restore || url.pathname === '/')) {
      const confirmed = response.ok && url.pathname === '/' && confirmedDraft
        && /^[A-Za-z0-9_-]+\.[a-f0-9-]{36}\.(?:(?:[a-f0-9-]{36}(?:-\d{13})?|unsent-\d{13})(?:\.[a-f0-9-]{36})?|\.[a-f0-9-]{36})$/.test(confirmedDraft);
      rewriter.on('head', {
        element(element) {
          const attribute = confirmed ? ' data-confirmed-draft="' + confirmedDraft + '"' : '';
          const script = (help || outage ? helpDraftExpiry : '')
            + (url.pathname === '/' ? (confirmed ? clearConfirmedNativeDraft : '') + captureNativeDraft : '')
            + (restore ? captureRestoreDraft : '');
          element.append('<script nonce="' + nonce + '"' + attribute + '>' + script + '</script>', { html: true });
        }
      });
    }
    const token = env.CF_WEB_ANALYTICS_TOKEN;
    if (token && /^[a-f\d]{32}$/i.test(token)) {
      rewriter.on('body', {
        element(element) {
          element.append(`<script nonce="${nonce}" defer fetchpriority="low" src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon='{"token":"${token}"}'></script>`, { html: true });
        }
      });
    }
    response.headers.delete('content-length');
    return rewriter.transform(response);
  }
} satisfies ExportedHandler<WorkerEnv>;
