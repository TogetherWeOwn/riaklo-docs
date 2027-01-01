const key = 'editor-pending-save';
const lifetime = 15 * 60 * 1000;
let expiryTimer: ReturnType<typeof setTimeout> | undefined;
let checkExpiry: (() => void) | undefined;

// A suspended tab may resume before its timeout runs, including on an in-app Help page.
if (typeof window !== 'undefined') {
  for (const event of ['pageshow', 'visibilitychange', 'focus', 'resume']) {
    window.addEventListener(event, () => checkExpiry?.(), true);
  }
}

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

function stored() {
  return sessionStorage.getItem(key) ?? 'null';
}

// timeOrigin puts each page's monotonic clock on the same timeline across navigation.
// Keep the wall deadline too, since the monotonic clock can pause during sleep.
const elapsed = () => performance.now() + performance.timeOrigin;

// Legacy drafts only recorded the wall deadline. Use its epoch timestamp as the
// elapsed limit too, so loading one after a clock rollback cannot restart its lifetime.
export function draftDeadline({ expires, end = expires }: { expires: number; end?: number } = {
  expires: Date.now() + lifetime, end: elapsed() + lifetime
}) {
  return {
    expires,
    end,
    // On a failed write, keep the exact storage snapshot (including 'null' for an empty tab).
    fallback: '',
    remaining() {
      const now = elapsed();
      this.end = Math.min(this.end, now + Math.min(lifetime, expires - Date.now()));
      return this.end - now;
    }
  };
}

type Deadline = ReturnType<typeof draftDeadline>;

function scheduleExpiry(value: string, deadline: Deadline, live?: Deadline) {
  checkExpiry = function check() {
    if (checkExpiry !== check) return;
    clearTimeout(expiryTimer);
    // A clock jump observed while cleaning up the fallback also counts for the edit that didn't fit.
    live?.remaining();
    const remaining = deadline.remaining();
    // Check periodically for a forward clock jump even if the tab stays active.
    if (remaining > 0) expiryTimer = setTimeout(check, Math.min(remaining, 60_000));
    else {
      checkExpiry = undefined;
      forgetPendingSave(value);
    }
  };
  checkExpiry();
}

export function forgetPendingSave(expected?: string) {
  try {
    if (!expected || stored() === expected) {
      sessionStorage.removeItem(key);
      clearTimeout(expiryTimer);
      checkExpiry = undefined;
    }
  } catch {
    // Browsers can disable storage. The open editor still keeps the draft.
  }
}

export function rememberPendingSave(scope: string | undefined, draft: PendingSave, deadline: Deadline, expected?: string) {
  if (!scope || deadline.remaining() <= 0) return;
  try {
    // A refusal may update only the copy left by its own request.
    if (expected && stored() !== expected) return;
    // A delayed write may replace its own fallback, never a different edit.
    if (deadline.fallback) {
      const current = stored();
      if (current !== 'null' && current !== deadline.fallback) return;
    }
    const value = JSON.stringify({ ...draft, scope, expires: deadline.expires, end: deadline.end });
    try {
      sessionStorage.setItem(key, value);
      deadline.fallback = '';
      scheduleExpiry(value, deadline);
      return value;
    } catch {
      // When the retry doesn't fit, it still supersedes the last stored attempt in this sign-in
      // if confirmed. Keep that exact copy until then, just as when the write succeeded.
      const previous = stored();
      deadline.fallback = previous;
      if (previous === 'null') scheduleExpiry(previous, deadline);
      const pending = JSON.parse(previous);
      if (pending?.scope === scope && draft.sent.includes(pending.sent.at(-1))) {
        if (Number.isFinite(pending.expires)) scheduleExpiry(previous, draftDeadline(pending), deadline);
        return previous;
      }
    }
  } catch {
    // An unreadable store does not block the save.
  }
}

export function readPendingSave(scope: string | undefined): (PendingSave & { deadline: Deadline }) | undefined {
  try {
    const snapshot = stored();
    const value = JSON.parse(snapshot);
    if (scope && value?.scope === scope && Number.isFinite(value.expires)
      && typeof value.revision === 'string' && typeof value.body === 'string'
      && Array.isArray(value.sent)) {
      value.deadline = draftDeadline(value);
      if (value.deadline.remaining() > 0) {
        scheduleExpiry(snapshot, value.deadline);
        return value;
      }
    }
  } catch {
    // Fall through and discard an unreadable draft.
  }
  forgetPendingSave();
}
