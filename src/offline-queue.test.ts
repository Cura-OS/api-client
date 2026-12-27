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

const refuse = (status: number) => async (action: QueuedAction) => {
  if (action.kind === "bad") throw Object.assign(new Error("refused"), { status });
};
const flushTimes = async (q: typeof queue, times: number, sender: (a: QueuedAction) => Promise<void>) => {
  if (times === 0) return;
  await q.flush(sender);
  await flushTimes(q, times - 1, sender);
};

describe("offline-queue - an entry the server always refuses", () => {
  it("is set aside after eight refusals, and the entries behind it go out", async () => {
    await queue.enqueue("bad", { n: 1 });
    await queue.enqueue("punch", { n: 2 });
    await flushTimes(queue, 7, refuse(400));
    expect(await queueDepth()).toBe(2);
    expect(await queue.readSetAside()).toEqual([]);
    await flushTimes(queue, 1, refuse(400));
    expect(await queueDepth()).toBe(0);
    expect((await queue.readSetAside()).map((a) => [a.kind, a.payload, a.attempts])).toEqual([["bad", { n: 1 }, 8]]);
  });

  it("a lost connection, a new sign-in or a busy server never sets anything aside", async () => {
    await queue.enqueue("bad", { n: 1 });
    await flushTimes(queue, 10, async () => {
      throw new Error("offline");
    });
    await [0, 401, 403, 408, 429, 500, 503].reduce(
      (previous, status) => previous.then(() => flushTimes(queue, 9, refuse(status))),
      Promise.resolve(),
    );
    expect(await queueDepth()).toBe(1);
    expect(await queue.readSetAside()).toEqual([]);
  });

  it("can be sent again with the same id, and only by its own account", async () => {
    await queue.enqueue("bad", { n: 1 });
    const id = (await queue.read())[0]!.id;
    await flushTimes(queue, 8, refuse(404));
    current = B;
    expect(await queue.readSetAside()).toEqual([]);
    expect(await queue.retrySetAside()).toEqual([]);
    current = A;
    expect((await queue.retrySetAside()).map((a) => a.id)).toEqual([id]);
    expect(await queue.readSetAside()).toEqual([]);
    const sent: string[] = [];
    await queue.flush(async (a) => {
      sent.push(a.id);
    });
    expect(sent).toEqual([id]);
  });

  it("goes with the account when its entries are cleared", async () => {
    await queue.enqueue("bad", { n: 1 });
    await flushTimes(queue, 8, refuse(400));
    await queue.clear(B);
    expect(await queue.readSetAside()).toHaveLength(1);
    await queue.clear(A);
    expect(await queue.readSetAside()).toEqual([]);
  });

  it("stays in the queue when there is no room to set it aside, and says what expired", async () => {
    let time = 1_000;
    const expired: string[] = [];
    const small = createOfflineQueue({
      storage: {
        getItemAsync: async (k) => store[k] ?? null,
        setItemAsync: async (k, v) => {
          store[k] = v;
        },
      },
      currentOwner: () => current,
      ownerForSave: () => saveAs,
      maxStoreBytes: 260,
      maxRetentionMs: 500,
      onExpired: (entries) => expired.push(...entries.map((e) => e.kind)),
      now: () => time,
    });
    await small.enqueue("bad", { n: 1 });
    await flushTimes(small, 8, refuse(400));
    await small.enqueue("bad", { n: 2 });
    await flushTimes(small, 9, refuse(400));
    expect((await small.readSetAside()).map((a) => a.payload)).toEqual([{ n: 1 }]);
    expect((await small.read()).map((a) => a.payload)).toEqual([{ n: 2 }]);
    time = 2_000;
    expect(await small.read()).toEqual([]);
    expect(await small.readSetAside()).toEqual([]);
    expect(expired).toEqual(["bad", "bad"]);
  });
});
