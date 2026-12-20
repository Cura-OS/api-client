import { beforeEach, describe, expect, it } from "bun:test";
import {
  createOfflineQueue,
  QueueOwnerMissingError,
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
    for (const tenantId of ["t-b", null]) {
      current = { ...A, tenantId };
      await queue.flush(async () => {
        sends += 1;
      });
    }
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
