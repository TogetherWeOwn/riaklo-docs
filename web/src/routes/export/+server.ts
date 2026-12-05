import { documentMember } from '#lib/server/account.ts';
import { documentRequest } from '#lib/server/document.ts';
import { failRequest, preview } from '#lib/server/platform.ts';
import type { RequestHandler } from './$types';

const contentTypes = {
  md: 'text/markdown',
  html: 'text/html',
  txt: 'text/plain'
};

export const GET: RequestHandler = async (event) => {
  if (!preview(event)) failRequest(event, 404, 'Page unavailable.');
  const member = await documentMember(event);
  if (!member) failRequest(event, 401, 'Sign in before exporting.');
  if (!member.canExport) failRequest(event, 403, 'You do not have access to this document.');
  const format = event.url.searchParams.get('format') ?? 'txt';
  if (format !== 'md' && format !== 'html' && format !== 'txt') {
    failRequest(event, 400, 'Choose a supported export format.');
  }
  const response = await documentRequest(event, member.subject, { download: format });
  if (response.status === 404) failRequest(event, 404, 'Document unavailable.');
  if (response.status === 422) failRequest(event, 422, 'The document has too many nested blocks to export.');
  if (!response.ok) failRequest(event, 503, 'Could not export the saved document. Try again.');
  return new Response(response.body, {
    headers: {
      'content-type': contentTypes[format] + '; charset=utf-8',
      'content-disposition': `attachment; filename="document.${format}"`
    }
  });
};
