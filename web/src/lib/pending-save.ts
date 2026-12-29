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
}

export function forgetPendingSave(expected?: string) {
  try {
    if (!expected || sessionStorage.getItem(key) === expected) sessionStorage.removeItem(key);
  } catch {
    // Browsers can disable storage. The open editor still keeps the draft.
  }
}

export function rememberPendingSave(scope: string | undefined, draft: PendingSave) {
  if (!scope) return;
  try {
    const value = JSON.stringify({ ...draft, scope, expires: Date.now() + lifetime });
    sessionStorage.setItem(key, value);
    return value;
  } catch {
    // A denied or full store does not block the save, and keeps the copy it already has.
  }
}

export function readPendingSave(scope: string | undefined): PendingSave | undefined {
  try {
    const value = JSON.parse(sessionStorage.getItem(key) ?? 'null');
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
