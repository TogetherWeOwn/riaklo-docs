export const clearConfirmedNativeDraft = `(() => {
  try {
    const [scope, id] = document.currentScript.dataset.confirmedDraft.split('.');
    const key = 'editor-pending-save';
    const draft = JSON.parse(sessionStorage.getItem(key) || 'null');
    if (draft && draft.scope === scope && !draft.unavailable && (draft.target ? draft.target === id : !draft.revision)) {
      sessionStorage.removeItem(key);
    }
  } catch {
    // Successful saves remain readable when tab storage is unavailable.
  }
})();`;
