const key = 'editor-pending-save';
const lifetime = 15 * 60 * 1000;
const parse = JSON.parse;
const isArray = Array.isArray;

/** A save without a confirmation: what it was aimed at, and why it was refused if that is known. */
export interface SaveAttempt {
  /** The revision the text was typed on. Empty for a first save, or when going back cleared it. */
  revision: string;
  /** The document it was aimed at. Empty for a first save. */
  target?: string;
  /** Every save sent since the last confirmed one. A lost reply can leave any of them as the saved document. */
  sent: string[];
  /** The document it was aimed at is gone, so the text can only be copied. */
  unavailable?: boolean;
}

/** The newest text the member typed, with the save it still needs. A tab stores one. */
interface PendingSave extends SaveAttempt {
  body: string;
}

const storage = () => sessionStorage;
function stored() {
  return storage().getItem(key) ?? 'null';
}

// A save that never fit cannot replace a draft typed on a later visit.
// Check storage even if the return read is still loading the editor.
export function canRefresh(id: string) {
  try {
    return parse(stored())?.target !== id;
  } catch {
    return false;
  }
}

export function forgetPendingSave(expected?: string) {
  try {
    // A return read may have expired this copy before its confirmation arrived.
    const current = expected && stored();
    if (!expected || current === expected || current === 'null') {
      storage().removeItem(key);
      return true;
    }
  } catch {
    // Browsers can disable storage. The open editor still keeps the draft.
  }
}

export function rememberPendingSave(scope: string | undefined, draft: PendingSave, { edited = false } = {}) {
  if (!scope) return;
  let expires = Date.now() + lifetime;
  let snapshotId: string | undefined;
  let fallback: string | undefined;
  try {
    const previous = stored();
    const pending = parse(previous);
    // Keep the exact entry a confirmation can retire if the draft doesn't fit.
    if (pending === null) fallback = previous;
    else if (pending.scope === scope && isArray(pending.sent) && draft.sent.includes(pending.sent.at(-1))) {
      fallback = previous;
      // Resubmitting or reopening carries the deadline and snapshot identity for the same draft.
      if (!edited && Number.isFinite(pending.expires)) {
        expires = pending.expires;
        if (typeof pending.snapshotId === 'string') snapshotId = pending.snapshotId;
      }
    }
  } catch {
    // A replacement may still fit when the old entry is unreadable.
  }
  try {
    const value = JSON.stringify({ ...draft, scope, expires, snapshotId: snapshotId ?? crypto.randomUUID() });
    storage().setItem(key, value);
    return value;
  } catch {
    return fallback;
  }
}

export function readPendingSave(scope: string | undefined): { pending: PendingSave; raw: string } | undefined {
  try {
    const raw = stored();
    const pending = parse(raw);
    if (scope && pending?.scope === scope && pending.expires > Date.now()
      && typeof pending.revision === 'string' && typeof pending.body === 'string'
      && isArray(pending.sent)) {
      return { pending, raw };
    }
  } catch {
    // Fall through and discard an unreadable draft.
  }
  forgetPendingSave();
}
