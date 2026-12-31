export const clearConfirmedNativeDraft = `(() => {
  try {
    const [scope, id, snapshot] = document.currentScript.dataset.confirmedDraft.split('.');
    const key = 'editor-pending-save';
    const draft = JSON.parse(sessionStorage.getItem(key) || 'null');
    if (draft && draft.scope === scope && draft.snapshotId === snapshot && !draft.unavailable && (draft.target ? draft.target === id : !draft.revision)) {
      sessionStorage.removeItem(key);
    }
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
    const draft = JSON.parse(sessionStorage.getItem('editor-pending-save') || 'null');
    const target = action.get('document') || '';
    if (draft?.snapshotId && !draft.unavailable &&
        (draft.target ? draft.target === target : !target && !event.formData.get('revision'))) {
      event.formData.set('draft-snapshot', draft.snapshotId);
    }
  } catch {
    // Tab storage is optional and a native save can proceed without a receipt.
  }
}, true);`;
