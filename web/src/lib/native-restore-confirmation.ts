export const captureRestoreDraft = `document.addEventListener('formdata', event => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement) || !new URL(form.action).searchParams.has('/restore')) return;
  try {
    const draft = JSON.parse(sessionStorage.getItem('editor-pending-save') || 'null');
    if (draft && !draft.unavailable && draft.snapshotId) event.formData.set('draft-snapshot', draft.snapshotId);
  } catch {
    // Restore remains available when tab storage is unavailable.
  }
}, true);`;
