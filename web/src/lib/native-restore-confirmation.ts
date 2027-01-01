export const captureRestoreDraft = `document.addEventListener('formdata', event => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  const action = new URL(form.action).searchParams;
  if (!action.has('/restore')) return;
  // The enhanced handler marks its FormData synchronously. A later enhanced
  // retry must leave an outstanding native redirect alone.
  queueMicrotask(() => {
    if (event.formData.get('confirmation') !== 'enhanced') {
      document.documentElement.dataset.restoring = action.get('document');
    }
  });
  try {
    const draft = JSON.parse(sessionStorage.getItem('editor-pending-save') || 'null');
    if (draft && !draft.unavailable && draft.snapshotId) event.formData.set('draft-snapshot', draft.snapshotId);
  } catch {
    // Restore remains available when tab storage is unavailable.
  }
}, true);`;
