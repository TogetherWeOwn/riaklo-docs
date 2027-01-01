const key = 'editor-pending-save';
const nativeKey = 'native-save';
const seenKey = 'seen';
export const confKey = 'confirmation';
const lifetime = 15 * 60 * 1000;
const parse = JSON.parse;
const str = JSON.stringify;
const isArray = Array.isArray;
const isFin = Number.isFinite;
export const isStr = (v: unknown): v is string => typeof v === 'string';
export const has = (a: string[], v: string) => a.includes(v);
export const len = (v: { length: number }) => v.length;
export const uuid = () => crypto.randomUUID();
let expiryTimer: ReturnType<typeof setTimeout> | undefined;
let editing: Deadline | undefined;
let checkExpiry: (() => void) | undefined;
let onHide: (() => void) | undefined;
const rem = (d: Deadline) => d.remaining();
const rm = (s: Storage, k: string) => s.removeItem(k);
const put = (s: Storage, k: string, v: string) => s.setItem(k, v);
export const setHide = (fn: () => void) => { onHide = fn; };

const listen = (event: string, fn: () => void, options?: boolean | AddEventListenerOptions) => addEventListener(event, fn, options);

// A suspended tab may resume before its timeout runs, including on an in-app Help page.
if (typeof window < 'u') {
  for (const event of ['pageshow', 'visibilitychange', 'focus', 'resume']) {
    listen(event, () => { editing && rem(editing); checkExpiry?.(); }, true);
  }
  listen('pagehide', () => onHide?.());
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
  snapshotId?: string;
  seen?: boolean;
}

const ss = () => sessionStorage;
const ls = () => localStorage;
const get = (k: string) => ss().getItem(k);
const stored = () => get(key) ?? 'null';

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

export const setDeadline = (next?: Deadline) => editing = next;

const ns = (id: FormDataEntryValue) => 'n-' + id;
const sig = (s: string) => {
  let h = len(s);
  for (let i = h; i--;) h = Math.imul(h, 31) + s.charCodeAt(i) | 0;
  return h;
};

// A native refusal may carry text across a full navigation. Only allow the
// outgoing page to authorize recovery, after its last expiry and input events.
export let nativeSave: FormDataEntryValue | null;
export function captureSubmission(data: FormData, deadline: Deadline) {
  data.set(confKey, 'native');
  try {
    const id = data.get('save');
    // Chromium can serialize the same form again while leaving the page.
    if (nativeSave === id) return;
    const original = stored();
    nativeSave = id;
    queueMicrotask(() => {
      if (data.get(confKey) !== 'native') {
        nativeSave = null;
        return;
      }
      listen('pagehide', () => {
        try {
          if (id && nativeSave === id && rem(deadline) > 0 && stored() === original) {
            const { expires, end } = deadline;
            const payload = str([id, expires, end, sig(original)]);
            try { put(ss(), nativeKey, payload); } catch { put(ls(), ns(id), payload); }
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
  const clear = (store: Storage, k: string, match?: string) => {
    try {
      const v = parse(store.getItem(k) ?? 'null');
      if (isArray(v) && len(v) === 4 && (!match || v[0] === match)
        && (v[0] === revision || rem(draftDeadline({ expires: v[1], end: v[2] })) <= 0)) {
        rm(store, k);
      }
    } catch {}
  };
  try { clear(ss(), nativeKey); } catch {}
  try {
    const store = ls();
    for (let i = len(store); i--;) {
      const k = store.key(i);
      if (k?.startsWith('n-')) clear(store, k, k.slice(2));
    }
  } catch {}
}

export function nativeDeadline(id: string) {
  const take = (fn: () => Storage, k: string) => {
    try {
      const s = fn();
      const v = s.getItem(k);
      rm(s, k);
      return v;
    } catch {}
  };
  try {
    const note = take(ss, nativeKey) ?? take(ls, ns(id));
    clearNative();
    if (!note) return;
    const [save, expires, end, expected] = parse(note);
    if (save === id && sig(stored()) === expected) return draftDeadline({ expires, end });
  } catch {
    // No authorization to replace the stored draft.
  }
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

function scheduleExpiry(value: string, deadline: Deadline) {
  checkExpiry = function check() {
    if (checkExpiry !== check) return;
    clearTimeout(expiryTimer);
    editing && rem(editing);
    const remaining = rem(deadline);
    // Check periodically for a forward clock jump even if the tab stays active.
    if (remaining > 0) expiryTimer = setTimeout(check, Math.min(remaining, 60_000));
    else forgetPendingSave(value);
  };
  checkExpiry();
}

export const markSeen = (id?: string) => { try { id && put(ss(), seenKey, id); } catch {} };

export function forgetPendingSave(expected?: string) {
  try {
    // A return read may have expired this copy before its confirmation arrived.
    const current = expected && stored();
    if (!expected || current === expected || current === 'null') {
      const s = ss();
      rm(s, key);
      rm(s, seenKey);
      clearTimeout(expiryTimer);
      checkExpiry = undefined;
      if (!expected) clearNative();
      return true;
    }
  } catch {
    // Browsers can disable storage. The open editor still keeps the draft.
  }
}

export function rememberPendingSave(scope: string | undefined, draft: PendingSave, deadline: Deadline, expected?: string) {
  if (!scope || rem(deadline) <= 0) return;
  try {
    const current = stored();
    // A refusal may update only the copy left by its own request.
    if (expected && current !== expected) return;
    // A delayed write may replace its own fallback, never a different edit.
    const fb = deadline.fallback;
    if (fb && current !== 'null' && current !== fb) return;
    const { expires, end } = deadline;
    let snapshotId: string | undefined;
    try {
      const existing = parse(current);
      const sid = existing?.snapshotId;
      if (existing?.scope === scope && existing.expires === expires
        && existing.end === end && isStr(sid)) {
        snapshotId = sid;
      }
    } catch {}
    const value = str({ ...draft, scope, expires, end, snapshotId: snapshotId ?? uuid() });
    try {
      put(ss(), key, value);
      deadline.fallback = '';
      scheduleExpiry(value, deadline);
      return value;
    } catch {
      // When the retry doesn't fit, it still supersedes the last stored attempt in this sign-in
      // if confirmed. Keep that exact copy until then, just as when the write succeeded.
      deadline.fallback = current;
      if (current === 'null') {
        scheduleExpiry(current, deadline);
        return current;
      }
      const pending = parse(current);
      const ps = pending?.sent;
      if (pending?.scope === scope && isArray(ps) && has(draft.sent, ps.at(-1))) {
        if (isFin(pending.expires)) scheduleExpiry(current, draftDeadline(pending));
        return current;
      }
    }
  } catch {
    // An unreadable store does not block the save.
  }
}

export function readPendingSave(scope: string | undefined): { pending: PendingSave & { deadline: Deadline }; raw: string } | undefined {
  try {
    const raw = stored();
    const pending = parse(raw);
    if (scope && pending?.scope === scope && isFin(pending.expires)
      && isStr(pending.revision) && isStr(pending.body)
      && isArray(pending.sent)) {
      const deadline = pending.deadline = draftDeadline(pending);
      if (rem(deadline) > 0) {
        const sid = pending.snapshotId;
        pending.seen = !!sid && get(seenKey) === sid;
        scheduleExpiry(raw, deadline);
        return { pending, raw };
      }
    }
  } catch {
    // Fall through and discard an unreadable draft.
  }
  forgetPendingSave();
}
