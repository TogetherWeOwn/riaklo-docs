const key = 'editor-pending-save';
const lifetime = 15 * 60 * 1000;
const parse = JSON.parse;
const str = JSON.stringify;
let ss: Storage | undefined;
let ls: Storage | undefined;
let expiryTimer: ReturnType<typeof setTimeout> | undefined;
let editing: Deadline | undefined;
let checkExpiry: (() => void) | undefined;
let onHide: (() => void) | undefined;
export const setHide = (fn: () => void) => { onHide = fn; };

// A suspended tab may resume before its timeout runs, including on an in-app Help page.
if (typeof window !== 'undefined') {
  try { ss = sessionStorage; } catch {}
  try { ls = localStorage; } catch {}
  for (const event of ['pageshow', 'visibilitychange', 'focus', 'resume']) {
    window.addEventListener(event, () => { editing?.remaining(); checkExpiry?.(); }, true);
  }
  window.addEventListener('pagehide', () => onHide?.());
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
  /** Outgoing save ID when a pre-hydration edit was flushed on pagehide. */
  after?: string;
}

function stored() {
  return ss!.getItem(key) ?? 'null';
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
      return (this.end = Math.min(this.end, now + lifetime, now + expires - Date.now())) - now;
    }
  };
}

type Deadline = ReturnType<typeof draftDeadline>;

export function setDeadline(next?: Deadline) {
  return editing = next;
}

const ns = (id: FormDataEntryValue) => 'n-' + id;
const sig = (s: string) => {
  let h = s.length;
  for (let i = h; i--;) h = Math.imul(h, 31) + s.charCodeAt(i) | 0;
  return h;
};

// A native refusal may carry text across a full navigation. Only allow the
// outgoing page to authorize recovery, after its last expiry and input events.
export let nativeSave: FormDataEntryValue | null;
export function captureSubmission(data: FormData, deadline: Deadline) {
  data.set('confirmation', 'native');
  try {
    const id = data.get('save');
    // Chromium can serialize the same form again while leaving the page.
    if (nativeSave === id) return;
    const original = stored();
    nativeSave = id;
    queueMicrotask(() => {
      if (data.get('confirmation') !== 'native') {
        nativeSave = null;
        return;
      }
      window.addEventListener('pagehide', () => {
        try {
          if (id && nativeSave === id && deadline.remaining() > 0 && stored() === original) {
            const payload = str([id, deadline.expires, deadline.end, sig(original)]);
            try { ss!.setItem('native-save', payload); } catch { ls!.setItem(ns(id), payload); }
          }
        } catch {
          // A refusal still shows the submitted text if storage is disabled.
        }
      }, { once: true });
    });
  } catch {
    // The native submission can proceed without storage.
  }
}

export function clearNative(revision?: string) {
  try {
    const note = ss?.getItem('native-save');
    if (note) {
      const v = parse(note);
      if (Array.isArray(v) && v.length === 4 && (v[0] === revision || draftDeadline({ expires: v[1], end: v[2] }).remaining() <= 0)) {
        ss!.removeItem('native-save');
      }
    }
  } catch {}
  try {
    if (!ls) return;
    for (let i = ls.length; i--;) {
      const k = ls.key(i);
      if (!k?.startsWith('n-')) continue;
      try {
        const v = parse(ls.getItem(k) ?? 'null');
        if (Array.isArray(v) && v.length === 4 && v[0] === k.slice(2)
          && (v[0] === revision || draftDeadline({ expires: v[1], end: v[2] }).remaining() <= 0)) {
          ls.removeItem(k);
        }
      } catch {}
    }
  } catch {
    // Storage may be disabled.
  }
}

export function nativeDeadline(id: string) {
  try {
    const k = ns(id);
    let note: string | null = null;
    try { note = ss!.getItem('native-save'); ss!.removeItem('native-save'); } catch {}
    try { note ??= ls!.getItem(k); ls!.removeItem(k); } catch {}
    clearNative();
    if (!note) return;
    const [save, expires, end, expected] = parse(note);
    if (save === id && sig(stored()) === expected) return draftDeadline({ expires, end });
  } catch {
    // No authorization to replace the stored draft.
  }
}

function scheduleExpiry(value: string, deadline: Deadline) {
  checkExpiry = function check() {
    if (checkExpiry !== check) return;
    clearTimeout(expiryTimer);
    editing?.remaining();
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
      ss!.removeItem(key);
      clearTimeout(expiryTimer);
      checkExpiry = undefined;
    }
    if (!expected) clearNative();
  } catch {
    // Browsers can disable storage. The open editor still keeps the draft.
  }
}

export function rememberPendingSave(scope: string | undefined, draft: PendingSave, deadline: Deadline, expected?: string) {
  if (!scope || deadline.remaining() <= 0) return;
  try {
    const current = stored();
    // A refusal may update only the copy left by its own request.
    if (expected && current !== expected) return;
    // A delayed write may replace its own fallback, never a different edit.
    if (deadline.fallback && current !== 'null' && current !== deadline.fallback) return;
    let snapshotId: string | undefined;
    try {
      const existing = parse(current);
      if (existing?.scope === scope && existing.expires === deadline.expires
        && existing.end === deadline.end && typeof existing.snapshotId === 'string') {
        snapshotId = existing.snapshotId;
      }
    } catch {}
    const value = str({ ...draft, scope, expires: deadline.expires, end: deadline.end, snapshotId: snapshotId ?? crypto.randomUUID() });
    try {
      ss!.setItem(key, value);
      deadline.fallback = '';
      scheduleExpiry(value, deadline);
      return value;
    } catch {
      // When the retry doesn't fit, it still supersedes the last stored attempt in this sign-in
      // if confirmed. Keep that exact copy until then, just as when the write succeeded.
      const previous = stored();
      deadline.fallback = previous;
      if (previous === 'null') scheduleExpiry(previous, deadline);
      const pending = parse(previous);
      if (pending?.scope === scope && draft.sent.includes(pending.sent.at(-1))) {
        if (Number.isFinite(pending.expires)) scheduleExpiry(previous, draftDeadline(pending));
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
    const value = parse(snapshot);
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
