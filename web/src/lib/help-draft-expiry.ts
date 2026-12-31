export const helpDraftExpiry = `(() => {
  try {
    const key = 'editor-pending-save';
    const entry = sessionStorage.getItem(key);
    if (!entry) return;
    const { expires, end = Infinity } = JSON.parse(entry);
    if (!Number.isFinite(expires)) return;
    const deadline = Math.min(performance.now() + Math.min(15 * 60 * 1000, expires - Date.now()),
      end - performance.timeOrigin);
    const events = new AbortController();
    let timer;
    const check = () => {
      clearTimeout(timer);
      const remaining = Math.min(deadline - performance.now(), expires - Date.now());
      if (remaining > 0) {
        timer = setTimeout(check, Math.min(remaining, 60000));
        return;
      }
      events.abort();
      try {
        if (sessionStorage.getItem(key) === entry) sessionStorage.removeItem(key);
      } catch {
        // Storage may have been disabled while Help was open.
      }
    };
    for (const event of ['pageshow', 'visibilitychange', 'focus', 'resume']) {
      window.addEventListener(event, check, { capture: true, signal: events.signal });
    }
    check();
  } catch {
    // Help remains available when the browser disables storage.
  }
})();`;
