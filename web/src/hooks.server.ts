import { env } from 'cloudflare:workers';
import { error } from '@sveltejs/kit';
import type { Handle, HandleServerError } from '@sveltejs/kit/hooks';

export const handle: Handle = async ({ event, resolve }) => {
  event.locals.env = env;
  event.locals.requestId = event.request.headers.get('x-request-id') ?? crypto.randomUUID();
  if (event.request.method === 'POST' && event.request.headers.get('origin') !== event.url.origin) {
    error(403, { message: 'Submit this form from the editor.', requestId: event.locals.requestId });
  }
  const response = await resolve(event);
  const { env: bindings, verifiedSession } = event.locals;
  if (bindings.RELIABILITY_SIGNALS_ENABLED === 'true' && verifiedSession && !event.isSubRequest) {
    try {
      bindings.RELIABILITY_REQUESTS?.writeDataPoint({ indexes: ['signed_in'], doubles: [response.status] });
    } catch {
      // Analytics delivery must not change the application's response.
    }
  }
  return response;
};

export const handleError: HandleServerError = ({ event }) => ({
  message: 'The request could not be completed.',
  requestId: event.locals.requestId
});
