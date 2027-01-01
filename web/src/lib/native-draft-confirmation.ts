export const clearConfirmedNativeDraft = `(() => {
  try {
    const [scope, id, snapshot, saveId] = document.currentScript.dataset.confirmedDraft.split('.');
    if (saveId) {
      try {
        const note = JSON.parse(sessionStorage.getItem('native-save') || 'null');
        if (Array.isArray(note) && note[0] === saveId) sessionStorage.removeItem('native-save');
      } catch {}
      try { localStorage.removeItem('n-' + saveId); } catch {}
    }
    if (!snapshot) return;
    const key = 'editor-pending-save';
    const draft = JSON.parse(sessionStorage.getItem(key) || 'null');
    if (!draft || draft.scope !== scope || draft.unavailable || (draft.target ? draft.target !== id : draft.revision)) return;
    const identity = draft.snapshotId ?? ((draft.sent?.at(-1) ?? 'unsent') + '-' + draft.expires);
    if (identity === snapshot) sessionStorage.removeItem(key);
  } catch {
    // Successful saves remain readable when tab storage is unavailable.
  }
})();`;

export const captureNativeDraft = `document.addEventListener('formdata', event => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  const action = new URL(form.action).searchParams;
  if (!action.has('/save')) return;
  try {
    const key = 'editor-pending-save';
    const draft = JSON.parse(sessionStorage.getItem(key) || 'null');
    if (!draft || draft.unavailable || !draft.scope || draft.scope !== form.dataset.draftScope) return;
    const target = action.get('document') || '';
    if (draft.target ? draft.target !== target : target || draft.revision || event.formData.get('revision')) return;
    // Give an unexpired draft from an older editor an identity before submitting it.
    if (draft.snapshotId === undefined && draft.expires > Date.now() && typeof draft.body === 'string'
        && typeof draft.revision === 'string' && Array.isArray(draft.sent)) {
      draft.snapshotId = crypto.randomUUID();
      try {
        sessionStorage.setItem(key, JSON.stringify(draft));
      } catch (error) {
        // A full tab cannot grow the legacy entry. Keep it intact until the save succeeds.
        if (error.name !== 'QuotaExceededError') return;
        // Navigating away can store a draft before the first save attempt.
        draft.snapshotId = (draft.sent.at(-1) ?? 'unsent') + '-' + draft.expires;
      }
    }
    if (draft.snapshotId) event.formData.set('draft-snapshot', draft.snapshotId);
  } catch {
    // Tab storage is optional and a native save can proceed without a receipt.
  }
}, true);`;
