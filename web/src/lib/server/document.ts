import { isHttpError, type RequestEvent } from '@sveltejs/kit';
import { failRequest } from './platform';

export interface Draft {
  body: string;
  revision: string;
}

export interface Document extends Draft {
  id: string;
}

export interface DocumentWrite extends Draft {
  id?: string;
  format?: 'md' | 'html';
}

export type DownloadFormat = 'md' | 'html' | 'txt';

type Operation = { save: DocumentWrite; checkedAt: number } | { download: DownloadFormat }
  | { remove: string; checkedAt: number }
  | { versions: true }
  | { versions: true; restore: string; revision: string; checkedAt: number };

export async function documentRequest(event: RequestEvent, subject: string, operation?: Operation) {
  const save = operation && 'save' in operation ? operation.save : undefined;
  const remove = operation && 'remove' in operation ? operation.remove : undefined;
  const download = operation && 'download' in operation ? operation.download : undefined;
  const binding = event.locals.env.DOCUMENTS;
  if (!binding) failRequest(event, 503, 'The editor is temporarily unavailable.');
  const headers = new Headers({
    'x-document-subject': subject,
    'x-request-id': event.locals.requestId
  });
  const targets = event.url.searchParams.getAll('document');
  if (targets.length && (targets.length !== 1 || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(targets[0]))) {
    failRequest(event, 403, 'You do not have access to this document.');
  }
  if (targets.length) headers.set('x-document-id', targets[0]);
  if (operation && 'checkedAt' in operation) headers.set('x-write-checked-at', String(operation.checkedAt));
  const versions = operation && 'versions' in operation;
  const restore = operation && 'restore' in operation ? operation : undefined;
  const revision = remove ?? save?.revision ?? restore?.revision;
  if (restore) headers.set('x-restore-revision', restore.restore);
  if (revision) headers.set('if-match', revision);
  if (save?.id) headers.set('x-save-id', save.id);
  if (save?.format) headers.set('x-document-import', save.format);
  if (download) headers.set('x-document-export', download);
  const response = await binding.fetch(versions ? 'https://documents.internal/versions' : 'https://documents.internal/document', {
    headers, method: restore ? 'POST' : remove ? 'DELETE' : save ? 'PUT' : 'GET', body: save?.body
  });
  // The save action answers a missing document itself, so that it can return the draft.
  if (!versions && !save && targets.length && response.status === 404) {
    failRequest(event, 403, 'You do not have access to this document.');
  }
  return response;
}

export async function readDocument(event: RequestEvent, subject: string) {
  const response = await documentRequest(event, subject).catch((problem) => {
    if (isHttpError(problem)) throw problem;
    failRequest(event, 503, 'Could not open the saved document. Try again.', 'open');
  });
  if (response.status === 404) failRequest(event, 404, 'Document unavailable.');
  if (!response.ok) failRequest(event, 503, 'Could not open the saved document. Try again.', 'open');
  const document = await response.json().catch(() => {
    failRequest(event, 500, 'Could not read the saved document.', 'open');
  }) as Document | null;
  return document && { ...document, canViewVersions: response.headers.get('x-version-history') === 'true' };
}
