import type { RequestEvent } from '@sveltejs/kit';
import { failRequest } from './platform';

export interface Document {
  body: string;
  revision: string;
}

export async function documentRequest(event: RequestEvent, subject: string, save?: Document) {
  const binding = event.platform?.env.DOCUMENTS;
  if (!binding) failRequest(event, 503, 'The editor is temporarily unavailable.');
  const headers = new Headers({
    'x-document-subject': subject,
    'x-request-id': event.locals.requestId
  });
  if (save && save.revision) headers.set('if-match', save.revision);
  return binding.fetch('https://documents.internal/document', {
    headers, method: save ? 'PUT' : 'GET', body: save?.body
  });
}

export async function readDocument(event: RequestEvent, subject: string) {
  const response = await documentRequest(event, subject);
  if (!response.ok) failRequest(event, 503, 'Could not open the saved document. Try again.');
  return await response.json() as Document | null;
}
