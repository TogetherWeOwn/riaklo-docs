import { documentMember } from '#lib/server/account.ts';
import { readDocument } from '#lib/server/document.ts';
import { failRequest, preview } from '#lib/server/platform.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
  if (!preview(event)) failRequest(event, 404, 'Page unavailable.');
  const member = await documentMember(event);
  if (!member) failRequest(event, 401, 'Sign in before exporting.');
  if (!member.canExport) failRequest(event, 403, 'You do not have access to this document.');
  const markdown = event.url.searchParams.get('format') === 'md';
  const document = await readDocument(event, member.subject);
  if (!document) failRequest(event, 404, 'Document unavailable.');
  return new Response(document.body, {
    headers: {
      'content-type': markdown ? 'text/markdown; charset=utf-8' : 'text/plain; charset=utf-8',
      'content-disposition': markdown ? 'attachment; filename="document.md"' : 'attachment; filename="document.txt"'
    }
  });
};
