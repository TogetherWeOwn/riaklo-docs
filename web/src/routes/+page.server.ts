import { fail, isHttpError, redirect } from '@sveltejs/kit';
import { maxDocumentBytes, readEditorForm } from '$lib/server/form';
import { documentMember } from '$lib/server/account';
import { documentRequest, readDocument } from '$lib/server/document';
import { failRequest, preview } from '$lib/server/platform';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) => {
  if (!preview(event)) return { enabled: false };
  if (event.url.searchParams.get('signin') === 'failed') {
    failRequest(event, 400, 'Sign-in could not be completed. Return to the editor and try again.');
  }
  const subject = await documentMember(event, 'read');
  if (!subject && event.url.searchParams.has('document')) failRequest(event, 401, 'Sign in before opening a document.');
  return { enabled: true, signedIn: !!subject, document: subject && await readDocument(event, subject) };
};

export const actions: Actions = {
  save: async (event) => {
    if (!preview(event)) failRequest(event, 404, 'Page unavailable.');
    const subject = await documentMember(event, 'write');
    const form = await readEditorForm(event);
    const body = (form.get('body') ?? '').replaceAll('\r\n', '\n');
    const revision = form.get('revision') ?? '';
    const draft = { body, revision, requestId: event.locals.requestId };
    if (!subject) return fail(401, { ...draft, message: 'Sign in again before saving. Copy your draft first.' });
    if (new TextEncoder().encode(body).length > maxDocumentBytes) {
      return fail(413, { ...draft, message: 'The document is over 128 KiB. Shorten it and try again.' });
    }
    if (revision && !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(revision)) {
      return fail(400, { ...draft, message: 'Reopen the saved document before editing.' });
    }
    let response: Response;
    try {
      response = await documentRequest(event, subject, draft);
    } catch (problem) {
      if (isHttpError(problem)) throw problem;
      return fail(503, { ...draft, message: 'Save could not be confirmed. Try again or reopen the saved document.' });
    }
    if (response.status === 404) failRequest(event, 404, 'Document unavailable.');
    if (response.status === 409) {
      return fail(409, { ...draft, message: 'A newer revision exists. Copy your draft, then reopen the saved document.' });
    }
    if (response.status === 400) {
      return fail(400, { ...draft, message: 'Reopen the saved document and submit UTF-8 text up to 128 KiB.' });
    }
    if (!response.ok) return fail(503, { ...draft, message: 'Save could not be confirmed. Try again.' });
    redirect(303, '/');
  }
};
