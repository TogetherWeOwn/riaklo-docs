export const captureRestoreDraft = `document.addEventListener('formdata', event => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement) || !new URL(form.action).searchParams.has('/restore')) return;
  // A native redirect can still arrive after client-side navigation back to the editor.
  document.documentElement.dataset.restoring = new URL(form.action).searchParams.get('document');
  try {
    const draft = JSON.parse(sessionStorage.getItem('editor-pending-save') || 'null');
    if (draft && !draft.unavailable && draft.snapshotId) event.formData.set('draft-snapshot', draft.snapshotId);
  } catch {
    // Restore remains available when tab storage is unavailable.
  }
}, true);`;
