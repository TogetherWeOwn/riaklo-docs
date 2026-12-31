export const helpDraftExpiry = `(() => {
  try {
    const key = 'editor-pending-save';
    const entry = sessionStorage.getItem(key);
    if (!entry) return;
    const expires = JSON.parse(entry)?.expires;
    if (!Number.isFinite(expires)) return;
    const forget = () => {
      if (sessionStorage.getItem(key) === entry) sessionStorage.removeItem(key);
    };
    setTimeout(forget, Math.max(0, Math.min(15 * 60 * 1000, expires - Date.now())));
  } catch {
    // Help remains available when the browser disables storage.
  }
})();`;
