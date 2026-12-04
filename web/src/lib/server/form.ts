import type { RequestEvent } from '@sveltejs/kit';
import { failRequest } from './platform';

// The native form can encode each newline as %0D%0A.
export const maxDocumentBytes = 128 * 1024;
const maxFormBytes = 6 * maxDocumentBytes + 256;

export async function readEditorForm(event: RequestEvent) {
  if (event.request.headers.get('content-type')?.split(';')[0] !== 'application/x-www-form-urlencoded') {
    failRequest(event, 415, 'Submit text from the editor.');
  }
  const reader = event.request.body?.getReader();
  if (!reader) failRequest(event, 400, 'Document text is missing.');
  const decoder = new TextDecoder();
  let bytes = 0;
  let form = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) return new URLSearchParams(form + decoder.decode());
    bytes += value.byteLength;
    if (bytes > maxFormBytes) {
      void reader.cancel().catch(() => {});
      failRequest(event, 413, 'The document exceeds the text limit.');
    }
    form += decoder.decode(value, { stream: true });
  }
}
