import type { RequestEvent } from '@sveltejs/kit';
import { failRequest } from './platform';

// Match the API's UTF-8 document limit. Native editor forms can encode each newline as %0D%0A,
// and list the ID of every save they could not confirm.
export const maxDocumentBytes = 1_000_000;
const maxEditorFormBytes = 6 * maxDocumentBytes + 16 * 1024;
const maxImportFormBytes = maxDocumentBytes + 16 * 1024;

async function readForm(event: RequestEvent, limit: number) {
  const reader = event.request.body?.getReader();
  if (!reader) failRequest(event, 400, 'Document text is missing.');
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) return new Blob(chunks);
    bytes += value.byteLength;
    if (bytes > limit) {
      void reader.cancel().catch(() => {});
      failRequest(event, 413, 'The document exceeds the 1 MB limit.');
    }
    chunks.push(value);
  }
}

export async function readEditorForm(event: RequestEvent) {
  if (event.request.headers.get('content-type')?.split(';')[0] !== 'application/x-www-form-urlencoded') {
    failRequest(event, 415, 'Submit text from the editor.');
  }
  return new URLSearchParams(await (await readForm(event, maxEditorFormBytes)).text());
}

export async function readImportForm(event: RequestEvent) {
  const contentType = event.request.headers.get('content-type');
  if (contentType?.split(';')[0] !== 'multipart/form-data') {
    failRequest(event, 415, 'Choose a Markdown or HTML file to import.');
  }
  const bytes = await readForm(event, maxImportFormBytes);
  const form = await new Response(bytes, { headers: { 'content-type': contentType } }).formData()
    .catch(() => failRequest(event, 400, 'The upload could not be read. Choose the file again.'));
  const account = form.get('account');
  const scoped = typeof account === 'string' && account ? form.getAll(`file-${account}`) : [];
  const [file, duplicate] = scoped.length ? scoped : form.getAll('file');
  if (!(file instanceof File) || !file.name || duplicate !== undefined) {
    failRequest(event, 400, 'Choose one Markdown or HTML file to import.');
  }
  const extension = /\.([a-z]+)$/i.exec(file.name)?.[1].toLowerCase();
  let format: 'md' | 'html';
  if (extension === 'md' || extension === 'markdown') format = 'md';
  else if (extension === 'html' || extension === 'htm') format = 'html';
  else failRequest(event, 415, 'Choose a Markdown or HTML file to import.');
  if (file.size > maxDocumentBytes) failRequest(event, 413, 'The file exceeds the 1 MB limit.');
  const content = await file.arrayBuffer();
  let body: string;
  try {
    body = new TextDecoder('utf-8', { fatal: true }).decode(content);
  } catch {
    failRequest(event, 400, 'Save the file as UTF-8 and try again.');
  }
  const revision = form.get('revision');
  return { body, revision: typeof revision === 'string' ? revision : '', format, account };
}
