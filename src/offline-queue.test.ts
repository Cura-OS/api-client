import { beforeEach, describe, expect, it } from "bun:test";
import {
  createOfflineQueue,
  DEFAULT_SECURE_STORE_MAX_BYTES,
  QueueOwnerMissingError,
  QueueStorageLimitError,
  queueOwnerFromSession,
  type QueuedAction,
  type QueueOwner,
} from "./offline-queue";

const A: QueueOwner = { tenantId: "t-a", userId: "user-a", label: "Amal" };
const B: QueueOwner = { tenantId: "t-b", userId: "user-b", label: "Basem" };

let store: Record<string, string> = {};
let current: QueueOwner | null = A;
let saveAs: QueueOwner | null = A;
const queue = createOfflineQueue({
  storage: {
    getItemAsync: async (k) => store[k] ?? null,
    setItemAsync: async (k, v) => {
      store[k] = v;
    },
  },
  currentOwner: () => current,
  ownerForSave: () => saveAs,
});
const queueDepth = async () => (await queue.read()).length;

beforeEach(() => {
  store = {};
  current = A;
  saveAs = A;
});

describe("offline-queue - idempotency + poison drop", () => {
  it("dedups enqueue by kind+payload (no offline double-submit)", async () => {
    await queue.enqueue("pod.delivered", { tripId: "t-1", note: "left at door" });
    await queue.enqueue("pod.delivered", { tripId: "t-1", note: "left at door" });
    expect(await queueDepth()).toBe(1);
    // A different payload is a distinct action.
    await queue.enqueue("pod.delivered", { tripId: "t-2", note: "left at door" });
    expect(await queueDepth()).toBe(2);
  });

  it("drops a terminal 4xx so a poison action cannot re-POST forever", async () => {
    await queue.enqueue("pod.delivered", { tripId: "t-1", note: "n" });
    await queue.flush(async () => {
      throw { status: 409 };
    });
    expect(await queueDepth()).toBe(0);
  });

  it("retains transient failures (network / timeout / 5xx) with a STABLE id", async () => {
    await queue.enqueue("pod.delivered", { tripId: "t-1", note: "n" });
    // Network error (status 0) is retryable.
    let seen: QueuedAction | null = null;
    await queue.flush(async (a) => {
      seen = a;
      throw { status: 0 };
    });
    expect(await queueDepth()).toBe(1);
    const firstId = seen!.id;
    // 5xx also retryable; the replay carries the SAME id (idempotency key).
    await queue.flush(async (a) => {
      seen = a;
      throw { status: 503 };
    });
    expect(await queueDepth()).toBe(1);
    expect(seen!.id).toBe(firstId);
    // A clean send drops it.
    await queue.flush(async () => {});
    expect(await queueDepth()).toBe(0);
  });

  it("retains 401 + 403 (auth expired/revoked) so a PoD proof replays after re-auth", async () => {
    await queue.enqueue("pod.delivered", { tripId: "t-1", note: "n" });
    await queue.flush(async () => {
      throw { status: 401 };
    });
    expect(await queueDepth()).toBe(1);
    await queue.flush(async () => {
      throw { status: 403 };
    });
    expect(await queueDepth()).toBe(1);
  });

  it("429 + 408 are retryable, not terminal", async () => {
    await queue.enqueue("pod.delivered", { tripId: "t-1", note: "n" });
    await queue.flush(async () => {
      throw { status: 429 };
    });
    expect(await queueDepth()).toBe(1);
    await queue.flush(async () => {
      throw { status: 408 };
    });
    expect(await queueDepth()).toBe(1);
  });
});

describe("offline-queue - every entry belongs to one account", () => {
  it("holds A's delivery proof while B is signed in, then sends it once as A", async () => {
    await queue.enqueue("pod.delivered", { tripId: "t-1", note: "n" });
    const before = await queue.read();
    const sent: string[] = [];
    const send = async (a: QueuedAction) => {
      sent.push(a.id);
    };

    current = B;
    await queue.flush(send);
    expect(sent).toEqual([]);
    expect(await queue.read()).toEqual(before);

    current = A;
    await queue.flush(send);
    expect(sent).toEqual([before[0]!.id]);
    expect(await queue.read()).toEqual([]);
  });

  it("treats the same user id in another tenant as another account", async () => {
    await queue.enqueue("pod.delivered", { tripId: "t-1" });
    let sends = 0;
    const send = async () => {
      sends += 1;
    };
    current = { ...A, tenantId: "t-b" };
    await queue.flush(send);
    current = { ...A, tenantId: null };
    await queue.flush(send);
    expect(sends).toBe(0);
    expect(await queueDepth()).toBe(1);
  });

  it("stops sending when the account changes between two sends, and keeps the order", async () => {
    await queue.enqueue("pod.delivered", { tripId: "t-1" });
    await queue.enqueue("pod.delivered", { tripId: "t-2" }, B);
    await queue.enqueue("pod.delivered", { tripId: "t-3" });
    const sent: unknown[] = [];
    await queue.flush(async (a) => {
      sent.push(a.payload.tripId);
      current = null;
    });
    expect(sent).toEqual(["t-1"]);
    expect((await queue.read()).map((a) => a.payload.tripId)).toEqual(["t-2", "t-3"]);
  });

  it("sends nothing while nobody is signed in", async () => {
    await queue.enqueue("pod.delivered", { tripId: "t-1" });
    let sends = 0;
    current = null;
    await queue.flush(async () => {
      sends += 1;
    });
    expect(sends).toBe(0);
    expect(await queueDepth()).toBe(1);
  });

  it("holds entries from before owners were recorded, byte for byte", async () => {
    const old = { id: "old-1", kind: "pod.delivered", payload: { tripId: "t-0" }, enqueuedAt: 1 };
    store["curaos-offline-queue"] = JSON.stringify([old]);
    await queue.enqueue("pod.delivered", { tripId: "t-0" });
    const sent: string[] = [];
    await queue.flush(async (a) => {
      sent.push(a.id);
    });
    expect(sent).not.toContain("old-1");
    expect(await queue.read()).toEqual([old]);
  });

  it("queues the same action separately for two accounts", async () => {
    await queue.enqueue("shift.claim", {});
    await queue.enqueue("shift.claim", {}, B);
    await queue.enqueue("shift.claim", {});
    expect((await queue.read()).map((a) => a.owner?.userId)).toEqual(["user-a", "user-b"]);
  });

  it("refuses to queue without an account and leaves the queue alone", async () => {
    await queue.enqueue("pod.delivered", { tripId: "t-1" });
    await expect(queue.enqueue("pod.delivered", { tripId: "t-2" }, null)).rejects.toBeInstanceOf(
      QueueOwnerMissingError,
    );
    expect(await queueDepth()).toBe(1);
  });

  it("shows what waits for whom", async () => {
    store["curaos-offline-queue"] = JSON.stringify([{ id: "old-1", kind: "k", payload: {}, enqueuedAt: 1 }]);
    await queue.enqueue("pod.delivered", { tripId: "t-1" });
    await queue.enqueue("pod.delivered", { tripId: "t-2" });
    await queue.enqueue("pod.delivered", { tripId: "t-3" }, B);
    const entries = await queue.read();
    current = B;
    expect(queue.status(entries)).toEqual({
      pending: 1,
      setAside: 0,
      waiting: [
        { label: null, count: 1 },
        { label: "Amal", count: 2 },
      ],
    });
    current = null;
    expect(queue.status(entries).pending).toBe(0);
  });

  it("keeps the account of the moment enqueue was called, not of a later sign-in", async () => {
    const first = queue.enqueue("pod.delivered", { tripId: "t-1" });
    const second = queue.enqueue("pod.delivered", { tripId: "t-2" });
    saveAs = B;
    await Promise.all([first, second]);
    expect((await queue.read()).map((a) => a.owner?.userId)).toEqual(["user-a", "user-a"]);
  });

  it("takes an owner only from a signed-in session with a user", () => {
    const session = { source: "jwt", tenantId: "t-a", userId: "user-a", displayName: "Amal" };
    expect(queueOwnerFromSession(session)).toEqual(A);
    expect(queueOwnerFromSession({ ...session, userId: null })).toBeNull();
    expect(queueOwnerFromSession({ ...session, source: "invalid" })).toBeNull();
  });
});

describe("offline-queue - ordering, corruption safety, retention, and size limit", () => {
  it.each([503, 401, 403])(
    "stops flushing later actions for the same account when an earlier action fails transiently (%i)",
    async (status) => {
      store = {};
      current = A;
      saveAs = A;
      await queue.enqueue("step.one", { seq: 1 });
      await queue.enqueue("step.two", { seq: 2 });
      await queue.enqueue("other.account", { seq: 99 }, B);

      const attempted: string[] = [];
      await queue.flush(async (a) => {
        attempted.push(a.kind);
        if (a.kind === "step.one") throw { status };
      });

      expect(attempted).toEqual(["step.one"]);
      expect((await queue.read()).map((a) => a.kind)).toEqual([
        "step.one",
        "step.two",
        "other.account",
      ]);
    },
  );

  it("drops a terminal 409 action and continues flushing subsequent actions for the same account", async () => {
    await queue.enqueue("step.poison", { seq: 1 });
    await queue.enqueue("step.next", { seq: 2 });
    const attempted: string[] = [];
    await queue.flush(async (a) => {
      attempted.push(a.kind);
      if (a.kind === "step.poison") throw { status: 409 };
    });
    expect(attempted).toEqual(["step.poison", "step.next"]);
    expect(await queueDepth()).toBe(0);
  });

  it("quarantines unreadable storage payloads under a second key and reports them instead of silently overwriting", async () => {
    const reported: string[] = [];
    const safeQueue = createOfflineQueue({
      storage: {
        getItemAsync: async (k) => store[k] ?? null,
        setItemAsync: async (k, v) => {
          store[k] = v;
        },
      },
      currentOwner: () => current,
      ownerForSave: () => saveAs,
      onCorrupt: (raw) => reported.push(raw),
    });

    store["curaos-offline-queue"] = "{not-valid-json";
    await safeQueue.enqueue("pod.delivered", { tripId: "t-1" });
    expect(reported).toEqual(["{not-valid-json"]);
    expect(await safeQueue.readCorrupt()).toEqual(["{not-valid-json"]);
    expect((await safeQueue.read()).map((a) => a.payload.tripId)).toEqual(["t-1"]);

    // A second corruption appends without clobbering the first quarantined snapshot.
    store["curaos-offline-queue"] = '{"not":"an-array"}';
    await safeQueue.read();
    expect(reported).toEqual(["{not-valid-json", '{"not":"an-array"}']);
    expect(await safeQueue.readCorrupt()).toEqual(["{not-valid-json", '{"not":"an-array"}']);
  });

  it("enforces maxRetentionMs, purgeExpired, and owner-scoped or full clear on shared devices", async () => {
    let clock = 1_000_000;
    const boundedQueue = createOfflineQueue({
      storage: {
        getItemAsync: async (k) => store[k] ?? null,
        setItemAsync: async (k, v) => {
          store[k] = v;
        },
      },
      currentOwner: () => current,
      ownerForSave: () => saveAs,
      maxRetentionMs: 60_000,
      now: () => clock,
    });

    await boundedQueue.enqueue("old.a", { seq: 1 }, A);
    clock += 50_000;
    await boundedQueue.enqueue("fresh.b", { seq: 2 }, B);
    clock += 20_000; // old.a is now 70s old (> 60s), fresh.b is 20s old.

    expect((await boundedQueue.read()).map((a) => a.kind)).toEqual(["fresh.b"]);

    await boundedQueue.enqueue("fresh.a", { seq: 3 }, A);
    await boundedQueue.clear(B);
    expect((await boundedQueue.read()).map((a) => a.kind)).toEqual(["fresh.a"]);

    await boundedQueue.clear();
    expect(await boundedQueue.read()).toEqual([]);
  });

  it("rejects enqueue before writing when the serialized queue exceeds maxStoreBytes (e.g. 2 KB SecureStore limit)", async () => {
    const cappedQueue = createOfflineQueue({
      storage: {
        getItemAsync: async (k) => store[k] ?? null,
        setItemAsync: async (k, v) => {
          store[k] = v;
        },
      },
      currentOwner: () => current,
      ownerForSave: () => saveAs,
      maxStoreBytes: DEFAULT_SECURE_STORE_MAX_BYTES,
    });

    await cappedQueue.enqueue("small.ok", { note: "fits" });
    const hugeNote = "x".repeat(DEFAULT_SECURE_STORE_MAX_BYTES);
    await expect(cappedQueue.enqueue("too.big", { note: hugeNote })).rejects.toBeInstanceOf(
      QueueStorageLimitError,
    );
    expect((await cappedQueue.read()).map((a) => a.kind)).toEqual(["small.ok"]);
  });
});

describe("offline-queue - an entry the server always refuses", () => {
  it("is set aside after eight refusals, and the entries behind it go out", async () => {
    await queue.enqueue("bad", { n: 1 });
    await queue.enqueue("punch", { n: 2 });
    await flushTimes(queue, 7, refuse(400));
    expect(queue.status(await queue.read())).toEqual({ pending: 2, setAside: 0, waiting: [] });
    await flushTimes(queue, 1, refuse(400));
    expect(queue.status(await queue.read())).toEqual({ pending: 0, setAside: 1, waiting: [] });
    expect((await queue.readSetAside()).map((a) => [a.kind, a.payload])).toEqual([["bad", { n: 1 }]]);
    const sent: string[] = [];
    await queue.flush(async (a) => {
      sent.push(a.id);
    });
    expect(sent).toEqual([]);
  });

  it("a lost connection, a new sign-in or a busy server never sets anything aside", async () => {
    await queue.enqueue("bad", { n: 1 });
    await flushTimes(queue, 7, refuse(400));
    await [undefined, 0, 401, 403, 408, 429, 500, 503].reduce(
      (previous, status) => previous.then(() => flushTimes(queue, 9, refuse(status))),
      Promise.resolve(),
    );
    expect(queue.status(await queue.read())).toEqual({ pending: 1, setAside: 0, waiting: [] });
  });

  it("can be sent again with the same id and in its old place, only by its own account", async () => {
    await queue.enqueue("bad", { n: 1 });
    await flushTimes(queue, 8, refuse(404));
    await queue.enqueue("punch", { n: 2 });
    const ids = (await queue.read()).map((a) => a.id);
    current = B;
    expect(await queue.readSetAside()).toEqual([]);
    expect(await queue.retrySetAside()).toBe(0);
    current = A;
    expect(await queue.retrySetAside()).toBe(1);
    const sent: string[] = [];
    await queue.flush(async (a) => {
      sent.push(a.id);
    });
    expect(sent).toEqual(ids);
  });

  it("stays with the account that asked, although another one signs in while it waits", async () => {
    await queue.enqueue("bad", { n: 1 });
    await flushTimes(queue, 8, refuse(404));
    current = B;
    await queue.enqueue("bad", { n: 2 }, B);
    await flushTimes(queue, 8, refuse(404));
    current = A;
    const asked = queue.retrySetAside();
    current = B;
    expect(await asked).toBe(1);
    const status = queue.status(await queue.read());
    expect([status.pending, status.setAside]).toEqual([0, 1]);
  });

  it("is sent again, once, when the person enters the same thing again", async () => {
    const [first] = await queue.enqueue("bad", { n: 1 });
    await flushTimes(queue, 8, refuse(404));
    const again = await queue.enqueue("bad", { n: 1 });
    expect(again.map((a) => a.id)).toEqual([first!.id]);
    expect(queue.status(again).pending).toBe(1);
  });

  it("an interrupted write leaves the entry once, before or after it", async () => {
    let fail: "before" | "after" | null = null;
    const shaky = createOfflineQueue({
      storage: {
        getItemAsync: async (k) => store[k] ?? null,
        setItemAsync: async (k, v) => {
          if (fail === "before") throw new Error("killed");
          store[k] = v;
          if (fail === "after") throw new Error("killed");
        },
      },
      currentOwner: () => current,
      ownerForSave: () => saveAs,
    });
    await shaky.enqueue("bad", { n: 1 });
    await flushTimes(shaky, 7, refuse(400));
    fail = "before";
    await expect(shaky.flush(refuse(400))).rejects.toThrow("killed");
    fail = null;
    expect(shaky.status(await shaky.read())).toMatchObject({ pending: 1, setAside: 0 });
    fail = "after";
    await expect(shaky.flush(refuse(400))).rejects.toThrow("killed");
    fail = null;
    expect(shaky.status(await shaky.read())).toMatchObject({ pending: 0, setAside: 1 });
    expect(await shaky.retrySetAside()).toBe(1);
    expect(await shaky.read()).toHaveLength(1);
  });

  it("counting never outgrows the phone store, and every key is one it accepts", async () => {
    const strict = createOfflineQueue({
      storage: {
        getItemAsync: async (k) => {
          expect(k).toMatch(/^[\w.-]+$/);
          return store[k] ?? null;
        },
        setItemAsync: async (k, v) => {
          expect(k).toMatch(/^[\w.-]+$/);
          expect(new TextEncoder().encode(v).byteLength).toBeLessThanOrEqual(DEFAULT_SECURE_STORE_MAX_BYTES);
          store[k] = v;
        },
      },
      currentOwner: () => current,
      ownerForSave: () => saveAs,
      maxStoreBytes: DEFAULT_SECURE_STORE_MAX_BYTES,
      maxAttempts: 12,
    });
    const fill = async (length: number): Promise<void> => {
      try {
        await strict.enqueue("bad", { text: "x".repeat(length) });
      } catch (err) {
        if (!(err instanceof QueueStorageLimitError)) throw err;
        await fill(length - 1);
      }
    };
    await fill(DEFAULT_SECURE_STORE_MAX_BYTES);
    await flushTimes(strict, 12, refuse(400));
    expect(await strict.readSetAside()).toHaveLength(1);
    store["curaos-offline-queue"] = "{broken";
    expect(await strict.read()).toEqual([]);
    expect(await strict.readCorrupt()).toEqual(["{broken"]);
  });

  it("goes with its account when cleared, and expiry is told in numbers only", async () => {
    let time = 1_000;
    const expired: unknown[] = [];
    const aging = createOfflineQueue({
      storage: {
        getItemAsync: async (k) => store[k] ?? null,
        setItemAsync: async (k, v) => {
          store[k] = v;
        },
      },
      currentOwner: () => current,
      ownerForSave: () => saveAs,
      maxRetentionMs: 500,
      onExpired: (status) => expired.push(status),
      now: () => time,
    });
    await aging.enqueue("bad", { n: 1 });
    await flushTimes(aging, 8, refuse(400));
    await aging.clear(B);
    expect(await aging.readSetAside()).toHaveLength(1);
    await aging.enqueue("proof", { n: 2 }, B);
    time = 2_000;
    expect(await aging.read()).toEqual([]);
    expect(expired).toEqual([{ pending: 0, setAside: 1, waiting: [{ label: "Basem", count: 1 }] }]);
    await aging.enqueue("bad", { n: 1 });
    await flushTimes(aging, 8, refuse(400));
    await aging.clear(A);
    expect(await aging.readSetAside()).toEqual([]);
  });
});

const refuse = (status: number | undefined) => async (action: QueuedAction) => {
  if (action.kind === "bad") throw Object.assign(new Error("refused"), { status });
};

async function flushTimes(
  target: typeof queue,
  times: number,
  sender: (action: QueuedAction) => Promise<void>,
): Promise<void> {
  if (times === 0) return;
  await target.flush(sender);
  await flushTimes(target, times - 1, sender);
}
