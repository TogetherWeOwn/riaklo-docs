import { json } from '@sveltejs/kit';
import { failRequest } from '#lib/server/platform.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
  const { env, requestId } = event.locals;
  if (!env.DOCUMENTS || !env.GIT_SHA) failRequest(event, 503, 'Document service unavailable.');
  const result = await env.DOCUMENTS.fetch('https://documents.internal/health', {
    headers: { 'x-request-id': requestId }
  });
  const api = result.ok ? await result.text() : null;
  if (api !== env.GIT_SHA) failRequest(event, 503, 'Document service unavailable.');
  return json({ status: 'ok', revision: env.GIT_SHA });
};
