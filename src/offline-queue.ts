// oxlint-disable eslint/no-await-in-loop -- the queue replays in recorded order; sending the
// actions together would reorder dependent writes against the server.
import { useCallback, useEffect, useState } from 'react';

// Durable action queue for the Expo apps. Storage and account lookup are passed in,
// so this package needs no native module.

const DEFAULT_STORAGE_KEY = 'curaos-offline-queue';
const DEFAULT_MAX_ATTEMPTS = 8;
const DEFAULT_CORRUPT_SUFFIX = ':corrupt';

/**
 * Typical single-key byte limit for native encrypted key-value stores such as
 * Expo SecureStore (iOS Keychain / Android Keystore warn or reject values above
 * 2048 UTF-8 bytes). Pass as `maxStoreBytes` when backed by SecureStore.
 */
export const DEFAULT_SECURE_STORE_MAX_BYTES = 2048;

/** The account an action was made with. `label` is only for display. */
export interface QueueOwner {
  readonly tenantId: string | null;
  readonly userId: string;
  readonly label: string;
}

export interface QueuedAction {
  readonly id: string;
  // Absent on entries written before owners were recorded. Those are held, never sent.
  readonly owner?: QueueOwner;
  readonly kind: string;
  readonly payload: Record<string, unknown>;
  readonly enqueuedAt: number;
  /** How often the server refused this entry. A lost connection does not count. */
  readonly attempts?: number;
}

export interface QueueStatus {
  /** Entries of the current account. */
  readonly pending: number;
  /** Held entries per other account; `label` is null when the entry has no owner. */
  readonly waiting: ReadonlyArray<{ readonly label: string | null; readonly count: number }>;
}

export type QueueSender = (action: QueuedAction) => Promise<void>;

export interface OfflineQueueOptions {
  /**
   * Encrypted key-value storage supplied by the host app (for example
   * `expo-secure-store`). Queued payloads carry user-authored input, including
   * clinical/patient data in healthcare apps, so never back this with plaintext
   * storage.
   */
  readonly storage: {
    getItemAsync(key: string): Promise<string | null>;
    setItemAsync(key: string, value: string): Promise<void>;
  };
  /**
   * The account requests go out as right now, or null. Read it from the token the
   * sender attaches, and have the sender read that token before its first await, so
   * the account cannot change between this check and the request.
   */
  readonly currentOwner: () => QueueOwner | null;
  /**
   * The account a new entry belongs to. Unlike `currentOwner` it may still name the
   * account of an expired token: the entry is kept and sent after the next sign-in.
   */
  readonly ownerForSave: () => QueueOwner | null;
  readonly storageKey?: string;
  /**
   * Secondary key used to quarantine raw unreadable storage payloads before any
   * subsequent write can overwrite `storageKey`. Defaults to `${storageKey}:corrupt`.
   */
  readonly corruptStorageKey?: string;
  /** Called whenever `storageKey` holds unreadable or non-array data that was quarantined. */
  readonly onCorrupt?: (raw: string, error: unknown) => void;
  /**
   * Optional UTF-8 byte ceiling for the serialized queue value under `storageKey`
   * (for example {@link DEFAULT_SECURE_STORE_MAX_BYTES} for 2 KB stores). When
   * exceeded, `enqueue` throws {@link QueueStorageLimitError} without modifying
   * the persisted queue.
   */
  readonly maxStoreBytes?: number;
  /**
   * Optional maximum retention age in milliseconds. When set, entries older than
   * `now() - maxRetentionMs` are dropped on `read`, `enqueue`, and `flush` so
   * leftover entries from another account on a shared device do not persist
   * indefinitely.
   */
  readonly maxRetentionMs?: number;
  /**
   * How often the server may refuse an entry before it is set aside, so that it does
   * not hold back the entries behind it. Defaults to 8.
   */
  readonly maxAttempts?: number;
  /** Called with the entries that `maxRetentionMs` removed, so nothing disappears unseen. */
  readonly onExpired?: (entries: readonly QueuedAction[]) => void;
  /** Clock seam for timestamps and retention checks. Defaults to `Date.now`. */
  readonly now?: () => number;
}

export interface OfflineQueue {
  /** Throws {@link QueueOwnerMissingError} when no account is known, or {@link QueueStorageLimitError} when `maxStoreBytes` would be exceeded. */
  enqueue(
    kind: string,
    payload: Record<string, unknown>,
    owner?: QueueOwner | null,
  ): Promise<QueuedAction[]>;
  flush(sender: QueueSender): Promise<QueuedAction[]>;
  read(): Promise<QueuedAction[]>;
  /** Raw snapshots quarantined from unreadable `storageKey` values, oldest first. */
  readCorrupt(): Promise<string[]>;
  /** Drop entries older than `maxAgeMs` and persist the remaining queue. */
  purgeExpired(maxAgeMs: number, nowMs?: number): Promise<QueuedAction[]>;
  /**
   * Clear queued entries. When `owner` is supplied, removes only that account's
   * entries; when omitted, clears the entire queue (e.g. shared-device wipe).
   */
  clear(owner?: QueueOwner): Promise<QueuedAction[]>;
  status(queue: readonly QueuedAction[]): QueueStatus;
  /** The current account's entries that the server refused too often. They are kept, not sent. */
  readSetAside(): Promise<QueuedAction[]>;
  /** Put the current account's set aside entries back at the end of the queue. */
  retrySetAside(): Promise<QueuedAction[]>;
}

/** Thrown instead of queueing an action nobody can be held to. */
export class QueueOwnerMissingError extends Error {
  constructor() {
    super('No signed-in account to queue this action for');
    this.name = 'QueueOwnerMissingError';
  }
}

/** Thrown when serializing the queue would exceed the configured per-key byte limit. */
export class QueueStorageLimitError extends Error {
  readonly bytes: number;
  readonly limit: number;

  constructor(bytes: number, limit: number) {
    super(`Offline queue payload (${bytes} bytes) exceeds storage limit (${limit} bytes)`);
    this.name = 'QueueStorageLimitError';
    this.bytes = bytes;
    this.limit = limit;
  }
}

/** The owner a session stands for, or null when it names no user. */
export function queueOwnerFromSession(session: {
  readonly source: string;
  readonly tenantId: string | null;
  readonly userId: string | null;
  readonly displayName: string;
}): QueueOwner | null {
  if (session.source !== 'jwt' || !session.userId) return null;
  return { tenantId: session.tenantId, userId: session.userId, label: session.displayName };
}

function sameOwner(a: QueueOwner | null | undefined, b: QueueOwner | null | undefined): boolean {
  return Boolean(a && b) && a!.userId === b!.userId && a!.tenantId === b!.tenantId;
}

// A terminal domain failure means the action is DONE-with-error: drop it so it
// cannot poison the queue by re-POSTing the same error forever (409 already
// applied, 410 gone, 422 invalid). Everything else is RETAINED and halts the
// current account's remaining flush to preserve FIFO order: transient failures
// (network status 0 / 408 / 429 / any 5xx) AND auth-required failures (401
// expired, 403 revoked/missing scope). 403 also halts the account's queue
// rather than skipping ahead, because later queued actions may depend on the
// earlier blocked step succeeding first.
const TERMINAL_STATUSES = new Set([409, 410, 422]);
// Answers that say nothing about the entry itself: sign in again, or try later.
const NOT_ABOUT_THE_ENTRY = new Set([401, 403, 408, 429]);

function isRefusal(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  return (
    typeof status === 'number' && status >= 400 && status < 500 && !NOT_ABOUT_THE_ENTRY.has(status)
  );
}

function isTerminal(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === 'number' && TERMINAL_STATUSES.has(status);
}

function fingerprint(kind: string, payload: Record<string, unknown>): string {
  return `${kind}:${JSON.stringify(payload)}`;
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function filterExpired(
  entries: readonly QueuedAction[],
  maxAgeMs: number | undefined,
  nowMs: number,
): QueuedAction[] {
  if (maxAgeMs === undefined || !Number.isFinite(maxAgeMs) || maxAgeMs <= 0) {
    return [...entries];
  }
  const cutoff = nowMs - maxAgeMs;
  return entries.filter((entry) => entry.enqueuedAt >= cutoff);
}

/** Create one queue per device store; its lock only covers calls through this instance. */
export function createOfflineQueue(options: OfflineQueueOptions): OfflineQueue {
  const {
    storage,
    currentOwner,
    ownerForSave,
    storageKey = DEFAULT_STORAGE_KEY,
    corruptStorageKey = `${storageKey}${DEFAULT_CORRUPT_SUFFIX}`,
    onCorrupt,
    maxStoreBytes,
    maxRetentionMs,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    onExpired,
    now = Date.now,
  } = options;
  const setAsideKey = `${storageKey}:set-aside`;

  async function readCorruptSnapshots(): Promise<string[]> {
    const raw = await storage.getItemAsync(corruptStorageKey);
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) {
        return parsed;
      }
    } catch {
      // Legacy or non-JSON quarantine value: keep it intact as one entry.
    }
    return [raw];
  }

  async function quarantineCorrupt(raw: string, error: unknown): Promise<void> {
    const prior = await readCorruptSnapshots();
    if (!prior.includes(raw)) {
      prior.push(raw);
      await storage.setItemAsync(corruptStorageKey, JSON.stringify(prior));
    }
    onCorrupt?.(raw, error);
  }

  async function load(key = storageKey): Promise<QueuedAction[]> {
    const raw = await storage.getItemAsync(key);
    if (!raw) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      await quarantineCorrupt(raw, error);
      return [];
    }
    if (!Array.isArray(parsed)) {
      await quarantineCorrupt(raw, new Error('Offline queue storage payload is not an array'));
      return [];
    }
    const entries = parsed as QueuedAction[];
    const active = filterExpired(entries, maxRetentionMs, now());
    if (active.length !== entries.length) {
      await storage.setItemAsync(key, JSON.stringify(active));
      onExpired?.(entries.filter((entry) => !active.includes(entry)));
    }
    return active;
  }

  function fits(serialized: string): boolean {
    return maxStoreBytes === undefined || utf8ByteLength(serialized) <= maxStoreBytes;
  }

  // Written before the entry leaves the queue: a crash in between leaves it twice, never lost.
  // False when there is no room; the entry then stays where it is.
  async function setAside(action: QueuedAction): Promise<boolean> {
    const others = (await load(setAsideKey)).filter((entry) => entry.id !== action.id);
    const serialized = JSON.stringify([...others, action]);
    if (!fits(serialized)) return false;
    await storage.setItemAsync(setAsideKey, serialized);
    return true;
  }

  // Serialize every load -> modify -> persist so a concurrent enqueue and flush
  // cannot read the same snapshot and clobber each other.
  let lock: Promise<unknown> = Promise.resolve();
  function withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = lock.then(fn, fn);
    lock = run.catch(() => {});
    return run;
  }

  return {
    /**
     * Append an action, deduped by owner+kind+payload so a double tap submits ONCE.
     * The stable `id` is the idempotency key the sender transmits. Pass `owner` when
     * the action was made earlier than this call; by default it is read right here,
     * before waiting for the lock.
     */
    async enqueue(kind, payload, owner = ownerForSave()) {
      if (!owner) throw new QueueOwnerMissingError();
      return withLock(async () => {
        const q = await load();
        const fp = fingerprint(kind, payload);
        if (q.some((a) => sameOwner(a.owner, owner) && fingerprint(a.kind, a.payload) === fp)) {
          return q;
        }
        const ts = now();
        const next: QueuedAction[] = [
          ...q,
          {
            id: `${ts}-${Math.random().toString(36).slice(2, 8)}`,
            owner,
            kind,
            payload,
            enqueuedAt: ts,
          },
        ];
        const serialized = JSON.stringify(next);
        if (maxStoreBytes !== undefined) {
          const bytes = utf8ByteLength(serialized);
          if (bytes > maxStoreBytes) {
            throw new QueueStorageLimitError(bytes, maxStoreBytes);
          }
        }
        await storage.setItemAsync(storageKey, serialized);
        return next;
      });
    },

    /**
     * Send the entries of the current account in order. A send that RESOLVES or fails
     * terminally drops the entry. An entry the server refuses `maxAttempts` times is set
     * aside and no longer holds back the rest. Any other failure keeps the entry with its
     * `id` and stops sending later entries for the same account in this flush so
     * dependent mutations cannot arrive out of order. The account check runs again
     * before every send, because the account can change while an earlier send is in
     * flight. Everything else stays in the queue untouched.
     */
    flush(sender) {
      return withLock(async () => {
        const kept: QueuedAction[] = [];
        const haltedOwners: QueueOwner[] = [];
        for (const action of await load()) {
          const active = currentOwner();
          if (!sameOwner(action.owner, active)) {
            kept.push(action);
            continue;
          }
          if (haltedOwners.some((owner) => sameOwner(owner, active))) {
            kept.push(action);
            continue;
          }
          try {
            await sender(action);
          } catch (err) {
            if (isTerminal(err)) continue;
            const refused = isRefusal(err)
              ? { ...action, attempts: (action.attempts ?? 0) + 1 }
              : action;
            if ((refused.attempts ?? 0) >= maxAttempts && (await setAside(refused))) continue;
            kept.push(refused);
            if (active) haltedOwners.push(active);
          }
        }
        await storage.setItemAsync(storageKey, JSON.stringify(kept));
        return kept;
      });
    },

    read: () => withLock(() => load()),

    readCorrupt: () => withLock(readCorruptSnapshots),

    readSetAside() {
      return withLock(async () => {
        const active = currentOwner();
        return (await load(setAsideKey)).filter((entry) => sameOwner(entry.owner, active));
      });
    },

    retrySetAside() {
      return withLock(async () => {
        const active = currentOwner();
        const aside = await load(setAsideKey);
        const again = aside.filter((entry) => sameOwner(entry.owner, active));
        const queued = await load();
        if (again.length === 0) return queued;
        const ids = new Set(again.map((entry) => entry.id));
        const next = [
          ...queued.filter((entry) => !ids.has(entry.id)),
          ...again.map(({ attempts: _refusals, ...entry }) => entry),
        ];
        const serialized = JSON.stringify(next);
        if (maxStoreBytes !== undefined && !fits(serialized)) {
          throw new QueueStorageLimitError(utf8ByteLength(serialized), maxStoreBytes);
        }
        await storage.setItemAsync(storageKey, serialized);
        await storage.setItemAsync(
          setAsideKey,
          JSON.stringify(aside.filter((entry) => !ids.has(entry.id))),
        );
        return next;
      });
    },

    purgeExpired(maxAgeMs, nowMs = now()) {
      return withLock(async () => {
        const active = filterExpired(await load(), maxAgeMs, nowMs);
        await storage.setItemAsync(storageKey, JSON.stringify(active));
        return active;
      });
    },

    clear(owner) {
      return withLock(async () => {
        if (!owner) {
          await storage.setItemAsync(storageKey, JSON.stringify([]));
          await storage.setItemAsync(setAsideKey, JSON.stringify([]));
          return [];
        }
        const aside = (await load(setAsideKey)).filter((entry) => !sameOwner(entry.owner, owner));
        await storage.setItemAsync(setAsideKey, JSON.stringify(aside));
        const remaining = (await load()).filter((entry) => !sameOwner(entry.owner, owner));
        await storage.setItemAsync(storageKey, JSON.stringify(remaining));
        return remaining;
      });
    },

    status(queue) {
      const current = currentOwner();
      let pending = 0;
      const waiting = new Map<string, { label: string | null; count: number }>();
      for (const { owner } of queue) {
        if (sameOwner(owner, current)) {
          pending += 1;
          continue;
        }
        const key = owner ? JSON.stringify([owner.tenantId, owner.userId]) : '';
        const entry = waiting.get(key) ?? { label: owner?.label ?? null, count: 0 };
        entry.count += 1;
        waiting.set(key, entry);
      }
      return { pending, waiting: [...waiting.values()] };
    },
  };
}

/**
 * React state over a queue. `enqueue` resolves to false, and `refused` turns true, when
 * no account is known. `corrupt` reflects whether unreadable stored snapshots have been
 * quarantined. Pass the screen's session as `session` so the counts follow a sign-in or
 * sign-out.
 */
export function useOfflineQueue(
  queue: OfflineQueue,
  sender: QueueSender,
  session: unknown,
): QueueStatus & {
  readonly refused: boolean;
  readonly corrupt: boolean;
  readonly enqueue: (
    kind: string,
    payload: Record<string, unknown>,
    owner?: QueueOwner | null,
  ) => Promise<boolean>;
  readonly flush: () => Promise<void>;
} {
  const [status, setStatus] = useState<QueueStatus>({ pending: 0, waiting: [] });
  const [refused, setRefused] = useState(false);
  const [corrupt, setCorrupt] = useState(false);

  useEffect(() => {
    let live = true;
    void Promise.all([queue.read(), queue.readCorrupt()]).then(([entries, snapshots]) => {
      if (live) {
        setStatus(queue.status(entries));
        setCorrupt(snapshots.length > 0);
      }
    });
    return () => {
      live = false;
    };
  }, [queue, session]);

  const enqueue = useCallback(
    async (kind: string, payload: Record<string, unknown>, owner?: QueueOwner | null) => {
      try {
        const entries = await queue.enqueue(kind, payload, owner);
        setRefused(false);
        setStatus(queue.status(entries));
        setCorrupt((await queue.readCorrupt()).length > 0);
        return true;
      } catch (err) {
        if (!(err instanceof QueueOwnerMissingError)) throw err;
        setRefused(true);
        return false;
      }
    },
    [queue],
  );

  const flush = useCallback(async () => {
    setStatus(queue.status(await queue.flush(sender)));
    setCorrupt((await queue.readCorrupt()).length > 0);
  }, [queue, sender]);

  return { ...status, refused, corrupt, enqueue, flush };
}
