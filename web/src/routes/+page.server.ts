import { error, fail, isHttpError, redirect } from '@sveltejs/kit';
import { maxDocumentBytes, readEditorForm, readImportForm } from '#lib/server/form.ts';
import { accountKey, documentMember, draftScope } from '#lib/server/account.ts';
import { documentRequest, readDocument, type DocumentWrite } from '#lib/server/document.ts';
import { failRequest, preview } from '#lib/server/platform.ts';
import { readOnly, readOnlyMessage } from '#lib/server/release-controls.ts';
import type { Actions, PageServerLoad, RequestEvent } from './$types';

const nativeSaveCookie = '__Host-document-native-save';

function isDraftSnapshot(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (/^unsent-\d{13}$/.test(value)) return true;
  return isUuid(value.slice(0, 36))
    && (value.length === 36 || /^-\d{13}$/.test(value.slice(36)));
}

function confirmNativeSave(event: RequestEvent, scope: string | undefined, document: { id: string; revision: string }, snapshot: unknown, saveId: string) {
  const validSnapshot = isDraftSnapshot(snapshot) ? snapshot : '';
  if (!scope || (!validSnapshot && !isUuid(saveId))) redirect(303, '/');
  const receipt = crypto.randomUUID();
  event.cookies.set(nativeSaveCookie + '-' + receipt, [scope, document.id, document.revision, validSnapshot, isUuid(saveId) ? saveId : ''].join('.'), {
    path: '/', httpOnly: true, secure: true, sameSite: 'lax', maxAge: 15 * 60
  });
  const params = new URLSearchParams({ document: document.id, saved: receipt });
  redirect(303, '/?' + params);
}

export const load: PageServerLoad = async (event) => {
  const { requestId } = event.locals;
  if (!preview(event)) return { enabled: false, requestId };
  // A page that answers a form keeps the address of its action. Going back to it or reloading it opens the editor.
  const [first] = event.url.searchParams.keys();
  if (first?.startsWith('/') && event.request.method !== 'POST') redirect(303, '/');
  switch (event.url.searchParams.get('signin')) {
    case 'paused':
      failRequest(event, 403, 'Sign-in stopped because new sign-ups are paused. Returning members can try again with their existing account.', 'signin');
    case 'start':
      failRequest(event, 503, 'Sign-in is temporarily unavailable. Try signing in again.', 'signin');
    case 'failed':
      failRequest(event, 400, 'Sign-in could not be completed. Try signing in again.', 'signin');
  }
  if (event.locals.deniedSave) {
    return { enabled: true, requestId, ...event.locals.deniedSave, canEdit: false, document: null };
  }

  const member = await documentMember(event).catch((problem: unknown) => {
    if (!isHttpError(problem) || problem.status < 500) throw problem;
    failRequest(event, 503, 'Could not open the editor. Try again.', 'open');
  });
  if (!member && event.url.searchParams.has('document')) failRequest(event, 401, 'Sign in before opening a document.');
  if (member && !member.canRead) {
    error(403, {
      message: 'You do not have access to this document.',
      requestId,
      canExport: member.canExport
    });
  }
  const frozen = !!member && readOnly(event);
  const canEdit = !!member?.canEdit && !frozen;
  const document = member && !event.locals.skipDocument
    ? await readDocument(event, member.subject).catch((problem: unknown) => {
      // Only a refused save renders this page for a POST. Its text must come back even if the document cannot be read.
      if (event.request.method !== 'POST') throw problem;
      return null;
    })
    : null;
  const scope = member ? await draftScope(event) : undefined;
  const receipt = event.url.searchParams.get('saved');
  const cookie = isUuid(receipt) ? nativeSaveCookie + '-' + receipt : undefined;
  const [receiptScope, savedDocumentId, savedRevision, snapshot, saveId] = (cookie ? event.cookies.get(cookie) ?? '' : '').split('.');
  const confirmedReceipt = cookie && scope && scope === receiptScope;
  if (cookie && confirmedReceipt) {
    event.cookies.delete(cookie, { path: '/' });
    const validSnapshot = isDraftSnapshot(snapshot) ? snapshot : '';
    const validSaveId = isUuid(saveId) ? saveId : '';
    if (document && savedDocumentId === document.id && isUuid(savedRevision) && (validSnapshot || validSaveId)) {
      event.setHeaders({ 'x-native-draft-confirmation': [scope, document.id, validSnapshot, validSaveId].join('.') });
    }
  }
  const restoredReceipt = event.url.searchParams.get('restored');
  const restoredCookie = isUuid(restoredReceipt) ? '__Host-document-restore-' + restoredReceipt : undefined;
  const [rScope, restoredDocument, restored, rSnapshot] = (restoredCookie ? event.cookies.get(restoredCookie) ?? '' : '').split('.');
  // A later save may already be visible. The receipt identifies the draft discarded by the restore.
  const nativeRestore = restoredCookie && scope && scope === rScope && document && restoredDocument === document.id
    && isUuid(restored) && isUuid(rSnapshot) ? rSnapshot : undefined;
  if (restoredCookie && nativeRestore) event.cookies.delete(restoredCookie, { path: '/' });
  return {
    requestId,
    readOnlyMessage: frozen ? readOnlyMessage : undefined,
    enabled: true,
    signinIssuer: member ? undefined : event.locals.env.CORE_ISSUER,
    signedIn: !!member,
    canViewVersions: document?.canViewVersions ?? false,
    canDelete: canEdit && event.locals.env.DATA_LIFECYCLE_ENABLED === 'true',
    deletion: member ? event.url.searchParams.get('deletion') : null,
    canEdit,
    draftScope: scope,
    nativeRestore,
    account: member ? await accountKey(member.subject) : undefined,
    canExport: member?.canExport ?? false,
    document
  };
};

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
}

function validRevision(revision: string) {
  return revision === '' || isUuid(revision);
}

const otherAccount = 'A different account is signed in now.';

// Tabs share one session, so another tab can sign in to a different account while a page stays open.
async function openedByOther(subject: string, account: unknown) {
  return !!account && account !== await accountKey(subject);
}

async function submit(event: RequestEvent, subject: string, draft: DocumentWrite, checkedAt: number) {
  try {
    return await documentRequest(event, subject, { save: draft, checkedAt });
  } catch (problem) {
    if (isHttpError(problem) && problem.status < 500) throw problem;
    return undefined;
  }
}

export const actions: Actions = {
  delete: async (event) => {
    const checkedAt = Math.floor(Date.now() / 1000);
    if (!preview(event)) failRequest(event, 404, 'Page unavailable.');
    if (event.request.headers.get('origin') !== event.url.origin) {
      failRequest(event, 403, 'Delete from the editor on this site.');
    }
    const member = await documentMember(event);
    if (!member) failRequest(event, 401, 'Sign in before deleting.');
    if (event.locals.env.DATA_LIFECYCLE_ENABLED !== 'true') failRequest(event, 404, 'Deletion is unavailable.');
    if (!member.canEdit) failRequest(event, 403, 'You cannot delete this document.');
    if (readOnly(event)) failRequest(event, 423, readOnlyMessage);
    const form = await readEditorForm(event);
    const revision = form.get('revision');
    if (!isUuid(revision) || form.get('confirm') !== 'yes') {
      failRequest(event, 400, 'Confirm permanent deletion of the saved document.');
    }
    const response = await documentRequest(event, member.subject, { remove: revision, checkedAt });
    if (response.status === 404) failRequest(event, 404, 'Saved document unavailable.');
    if (response.status === 409) failRequest(event, 409, 'Reopen the saved document before deleting.');
    if (response.status === 202) redirect(303, '/?deletion=requested');
    if (response.status !== 204) failRequest(event, 503, 'Deletion could not be confirmed. Reopen the editor to check.');
    redirect(303, '/?deletion=complete');
  },
  import: async (event) => {
    const checkedAt = Math.floor(Date.now() / 1000);
    if (!preview(event)) failRequest(event, 404, 'Page unavailable.');
    const member = await documentMember(event);
    if (!member) failRequest(event, 401, 'Sign in before importing.');
    if (!member.canEdit) failRequest(event, 403, 'You cannot import into this document.');
    if (readOnly(event)) failRequest(event, 423, readOnlyMessage);
    const file = await readImportForm(event);
    if (await openedByOther(member.subject, file.account)) failRequest(event, 403, otherAccount);
    if (!validRevision(file.revision)) failRequest(event, 400, 'Reopen the saved document before importing.');
    const status = (await submit(event, member.subject, file, checkedAt))?.status;
    if (status === 404) failRequest(event, 403, 'You do not have access to this document.');
    if (status === 409) failRequest(event, 409, 'A newer revision exists. Reopen the saved document before importing.');
    if (status === 400) failRequest(event, 400, 'The file could not be read as Markdown or HTML.');
    if (status === 413) failRequest(event, 413, 'The imported document exceeds the 1 MB limit.');
    if (status === 422) failRequest(event, 422, 'The file has too many nested blocks. Simplify the document and try again.');
    if (status !== 200) failRequest(event, 503, 'Import could not be confirmed. Try again.');
    redirect(303, '/');
  },
  save: async (event) => {
    const checkedAt = Math.floor(Date.now() / 1000);
    if (!preview(event)) failRequest(event, 404, 'Page unavailable.');
    const member = await documentMember(event);
    const form = await readEditorForm(event);
    const account = form.get('account');
    const body = ((account ? form.get(`body-${account}`) : null) ?? form.get('body') ?? '').replaceAll('\r\n', '\n');
    // Empty when a browser put typed text back on a page that had opened a newer revision.
    const revision = form.get('revision') ?? '';
    const target = event.url.searchParams.get('document') ?? '';
    const id = form.get('save') ?? '';
    const sent = [...new Set([...form.getAll('sent'), id])].filter(Boolean);
    const switched = !!member && await openedByOther(member.subject, account);
    const draft = {
      native: form.get('confirmation') === 'native' ? id : undefined,
      body, revision, target, sent, requestId: event.locals.requestId, retrySave: false, unavailable: false,
      // The page may keep the text in this tab only for the account that typed it.
      scope: member && account && !switched ? await draftScope(event) : undefined,
      deniedSave: undefined as typeof event.locals.deniedSave
    };
    if (!member?.canEdit || switched) {
      event.locals.deniedSave = { signedIn: !!member, canExport: !switched && (member?.canExport ?? false) };
      const denied = { ...draft, deniedSave: event.locals.deniedSave };
      if (!member) return fail(401, { ...denied, message: 'Sign in again before saving. Copy your draft first.' });
      // An already-loaded editor falls back to its previous scope only for a nullish value.
      if (switched) return fail(403, { ...denied, scope: '', switched, message: `${otherAccount} Copy your draft, then sign in to the account you wrote it in.` });
      return fail(403, { ...denied, message: 'You cannot save this document. Copy your draft to keep your changes.' });
    }
    if (readOnly(event)) return fail(423, { ...draft, message: `${readOnlyMessage} Copy your draft to keep your changes.` });
    if (new TextEncoder().encode(body).length > maxDocumentBytes) {
      return fail(413, { ...draft, message: 'The document is over 1 MB. Shorten it and try again.' });
    }
    if (!validRevision(revision) || !sent.every(isUuid)) {
      return fail(400, { ...draft, message: 'Reopen the saved document before editing.' });
    }
    const inline = form.get('confirmation') === 'inline';
    const unconfirmed = () => {
      event.locals.skipDocument = true;
      return fail(503, { ...draft, retrySave: true, message: 'Save could not be confirmed. Try again or reopen the saved document.' });
    };
    // A deleted document and another member's document get this same answer. Another account can be signed in by now,
    // so the page must not offer to store the draft again.
    const unavailable = () => {
      event.locals.skipDocument = true;
      return fail(403, {
        ...draft, target: '', unavailable: true,
        message: 'This document is no longer available. Copy your draft to keep your changes.'
      });
    };
    let response = await submit(event, member.subject, { body, revision, id }, checkedAt);
    if (response?.status === 409) {
      let current;
      try {
        current = await readDocument(event, member.subject);
      } catch (problem) {
        if (!isHttpError(problem) || problem.status >= 500) return unconfirmed();
      }
      // A dropped reply can leave the exact submitted text at the head, and browsers repeat some requests on their own.
      if (current?.body === body) {
        if (inline) return { savedHead: { id: current.id, revision: current.revision } };
        confirmNativeSave(event, draft.scope, current, form.get('draft-snapshot'), id);
      }
      const head = current?.revision ?? '';
      if (!head && (revision || target)) return unavailable();
      // The head is this page's own save, stored without a reply. The same text saved elsewhere has another ID.
      if (sent.includes(head)) response = await submit(event, member.subject, { body, revision: head, id }, checkedAt);
      else if (head !== revision) {
        return fail(409, { ...draft, message: 'A newer revision exists. Copy your draft, then reopen the saved document and retry.' });
      }
    }
    const status = response?.status;
    if (status === 404 && target) return unavailable();
    if (status === 422) {
      return fail(422, { ...draft, message: 'The document has too many nested blocks. Simplify the document and try again.' });
    }
    if (status === 400 || status === 413) {
      return fail(status, { ...draft, message: 'Reopen the saved document and submit UTF-8 text up to 1 MB.' });
    }
    if (!response || status !== 200) return unconfirmed();
    const stored = await response.json().catch(() => null) as { id?: unknown; revision?: unknown } | null;
    if (!isUuid(stored?.id) || !isUuid(stored?.revision)) return unconfirmed();
    if (inline) return { savedHead: { id: stored.id, revision: stored.revision } };
    confirmNativeSave(event, draft.scope, { id: stored.id, revision: stored.revision }, form.get('draft-snapshot'), id);
  }
};
