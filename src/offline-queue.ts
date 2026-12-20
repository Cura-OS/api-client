// oxlint-disable eslint/no-await-in-loop -- the queue replays in recorded order; sending the
// actions together would reorder dependent writes against the server.
import { useCallback, useEffect, useState } from 'react';

// Durable action queue for the Expo apps. Storage and account lookup are passed in,
// so this package needs no native module.

const DEFAULT_STORAGE_KEY = 'curaos-offline-queue';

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
}

export interface QueueStatus {
  /** Entries of the current account. */
  readonly pending: number;
  /** Held entries per other account; `label` is null when the entry has no owner. */
  readonly waiting: ReadonlyArray<{ readonly label: string | null; readonly count: number }>;
}

export type QueueSender = (action: QueuedAction) => Promise<void>;

export interface OfflineQueueOptions {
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
}

export interface OfflineQueue {
  /** Throws {@link QueueOwnerMissingError} when no account is known. */
  enqueue(
    kind: string,
    payload: Record<string, unknown>,
    owner?: QueueOwner | null,
  ): Promise<QueuedAction[]>;
  flush(sender: QueueSender): Promise<QueuedAction[]>;
  read(): Promise<QueuedAction[]>;
  status(queue: readonly QueuedAction[]): QueueStatus;
}

/** Thrown instead of queueing an action nobody can be held to. */
export class QueueOwnerMissingError extends Error {
  constructor() {
    super('No signed-in account to queue this action for');
    this.name = 'QueueOwnerMissingError';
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
// applied, 410 gone, 422 invalid). Everything else is RETAINED: transient
// failures (network status 0 / 408 / 429 / any 5xx) AND auth-required failures
// (401 expired, 403 revoked), which replay after re-auth.
const TERMINAL_STATUSES = new Set([409, 410, 422]);
function isTerminal(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === 'number' && TERMINAL_STATUSES.has(status);
}

function fingerprint(kind: string, payload: Record<string, unknown>): string {
  return `${kind}:${JSON.stringify(payload)}`;
}

/** Create one queue per device store; its lock only covers calls through this instance. */
export function createOfflineQueue(options: OfflineQueueOptions): OfflineQueue {
  const { storage, currentOwner, ownerForSave, storageKey = DEFAULT_STORAGE_KEY } = options;

  async function load(): Promise<QueuedAction[]> {
    const raw = await storage.getItemAsync(storageKey);
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as QueuedAction[]) : [];
    } catch {
      return [];
    }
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
        q.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          owner,
          kind,
          payload,
          enqueuedAt: Date.now(),
        });
        await storage.setItemAsync(storageKey, JSON.stringify(q));
        return q;
      });
    },

    /**
     * Send the entries of the current account in order. A send that RESOLVES or fails
     * terminally drops the entry; any other failure keeps it with its `id`. The account
     * check runs again before every send, because the account can change while an
     * earlier send is in flight. Everything else stays in the queue untouched.
     */
    flush(sender) {
      return withLock(async () => {
        const kept: QueuedAction[] = [];
        for (const action of await load()) {
          if (!sameOwner(action.owner, currentOwner())) {
            kept.push(action);
            continue;
          }
          try {
            await sender(action);
          } catch (err) {
            if (!isTerminal(err)) kept.push(action);
          }
        }
        await storage.setItemAsync(storageKey, JSON.stringify(kept));
        return kept;
      });
    },

    read: load,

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
 * no account is known. Pass the screen's session as `session` so the counts follow a
 * sign-in or sign-out.
 */
export function useOfflineQueue(
  queue: OfflineQueue,
  sender: QueueSender,
  session: unknown,
): QueueStatus & {
  readonly refused: boolean;
  readonly enqueue: (
    kind: string,
    payload: Record<string, unknown>,
    owner?: QueueOwner | null,
  ) => Promise<boolean>;
  readonly flush: () => Promise<void>;
} {
  const [status, setStatus] = useState<QueueStatus>({ pending: 0, waiting: [] });
  const [refused, setRefused] = useState(false);

  useEffect(() => {
    let live = true;
    void queue.read().then((entries) => {
      if (live) setStatus(queue.status(entries));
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
  }, [queue, sender]);

  return { ...status, refused, enqueue, flush };
}
