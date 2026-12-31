const key = 'editor-pending-save';
const lifetime = 15 * 60 * 1000;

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
  snapshotId?: string;
}

function stored() {
  return sessionStorage.getItem(key) ?? 'null';
}

export function forgetPendingSave(expected?: string) {
  try {
    if (!expected || stored() === expected) sessionStorage.removeItem(key);
  } catch {
    // Browsers can disable storage. The open editor still keeps the draft.
  }
}

export function rememberPendingSave(scope: string | undefined, draft: PendingSave) {
  if (!scope) return;
  try {
    const value = JSON.stringify({ ...draft, scope, expires: Date.now() + lifetime, snapshotId: crypto.randomUUID() });
    try {
      sessionStorage.setItem(key, value);
      return value;
    } catch {
      // When the retry doesn't fit, it still supersedes the last stored attempt in this sign-in
      // if confirmed. Keep that exact copy until then, just as when the write succeeded.
      const previous = stored();
      const pending = JSON.parse(previous);
      if (pending?.scope === scope && draft.sent.includes(pending.sent.at(-1))) return previous;
    }
  } catch {
    // An unreadable store does not block the save.
  }
}

export function pendingSaveForDocument(scope: string | undefined, target: string) {
  try {
    const value = stored();
    const draft = JSON.parse(value);
    if (scope && draft?.scope === scope && draft.target === target) return value;
  } catch {
    // Restore can proceed when tab storage is unavailable.
  }
}

export function readPendingSave(scope: string | undefined): PendingSave | undefined {
  try {
    const value = JSON.parse(stored());
    if (scope && value?.scope === scope && value.expires > Date.now()
      && typeof value.revision === 'string' && typeof value.body === 'string'
      && Array.isArray(value.sent)) {
      return value;
    }
  } catch {
    // Fall through and discard an unreadable draft.
  }
  forgetPendingSave();
}
