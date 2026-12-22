import { env } from 'cloudflare:workers';
import { error } from '@sveltejs/kit';
import type { Handle, HandleServerError } from '@sveltejs/kit/hooks';
import { readOnlyMessage } from '#lib/server/release-controls.ts';

export const handle: Handle = async ({ event, resolve }) => {
  event.locals.env = env;
  event.locals.requestId = event.request.headers.get('x-request-id') ?? crypto.randomUUID();
  if (event.request.method === 'POST' && event.request.headers.get('origin') !== event.url.origin) {
    error(403, { message: 'Submit this form from the editor.', requestId: event.locals.requestId });
  }
  const response = await resolve(event);
  const { env: bindings, verifiedSession, dataFailureStatus } = event.locals;
  const finishedSignIn = event.route.id === '/auth/[step]' && dataFailureStatus === undefined;
  if (bindings.RELIABILITY_SIGNALS_ENABLED === 'true' && verifiedSession && !finishedSignIn && !event.isSubRequest) {
    try {
      // SvelteKit can serialize a failed page load in a successful data response.
      const status = response.status < 400 ? dataFailureStatus ?? response.status : response.status;
      bindings.RELIABILITY_REQUESTS?.writeDataPoint({ indexes: ['signed_in'], doubles: [status] });
    } catch {
      // Analytics delivery must not change the application's response.
    }
  }
  return response;
};

export const handleError: HandleServerError = ({ error, event, kind }) => {
  if (event.isDataRequest) {
    if (kind === 'unknown') event.locals.dataFailureStatus = 500;
    if (kind === 'framework' && error.status >= 500) event.locals.dataFailureStatus = error.status;
  }
  return {
    message: kind === 'app' && (error.retry || error.message === readOnlyMessage) ? error.message : 'The request could not be completed.',
    requestId: event.locals.requestId
  };
};
