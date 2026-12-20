import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { StrictMode, act, useEffect, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  QueryClientProvider,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';

import {
  ScopedQueryClientProvider,
  createReactiveSessionStore,
  decodeJwtPayloadClaims,
  queryIdentityFromSession,
  type QueryCacheIdentity,
} from '../index';

const DOM_GLOBAL_KEYS = [
  'IS_REACT_ACT_ENVIRONMENT',
  'window',
  'document',
  'HTMLElement',
  'Node',
] as const;

const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
let win: Window;
let container: HTMLDivElement;
let root: Root;

beforeAll(() => {
  for (const key of DOM_GLOBAL_KEYS) {
    savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }
  win = new Window();
  Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Node: win.Node,
  });
});

afterAll(() => {
  win?.close();
  for (const key of DOM_GLOBAL_KEYS) {
    const prev = savedGlobals.get(key);
    if (prev) {
      Object.defineProperty(globalThis, key, prev);
    } else {
      Reflect.deleteProperty(globalThis, key);
    }
  }
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root.unmount();
    });
  }
  container?.remove();
});

function mountTree(): { render: (node: ReactNode) => Promise<void>; text: () => string } {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  return {
    render: async (node: ReactNode) => {
      await act(async () => {
        root.render(node);
      });
    },
    text: () => container.textContent ?? '',
  };
}

const flushMacrotask = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

describe('ScopedQueryClientProvider React StrictMode lifecycle', () => {
  test('delayed query completes under StrictMode; role downgrade, tenant, user, trailing-space, and invalid session isolate cache and reset child UI state', async () => {
    const clients: QueryClient[] = [];
    let resolveDelayed!: (val: { name: string }) => void;
    let latestSignal: AbortSignal | null = null;
    const delayedPromise = new Promise<{ name: string }>((resolve) => {
      resolveDelayed = resolve;
    });

    function Panel({ canRead, openOnRead }: { canRead: boolean; openOnRead: boolean }) {
      const qc = useQueryClient();
      const [drawerOpen, setDrawerOpen] = useState(false);

      useEffect(() => {
        if (!clients.includes(qc)) clients.push(qc);
        if (canRead && openOnRead) setDrawerOpen(true);
      }, [qc, canRead, openOnRead]);

      const query = useQuery({
        queryKey: ['site', 'detail', 's-1'],
        enabled: canRead,
        staleTime: 30_000,
        retry: false,
        queryFn: ({ signal }) => {
          latestSignal = signal;
          return delayedPromise;
        },
      });

      return (
        <div>
          <span>{query.data?.name ?? 'EMPTY'}</span>
          <span>{drawerOpen ? 'OPEN' : 'CLOSED'}</span>
        </div>
      );
    }

    const { render, text } = mountTree();
    const adminId: QueryCacheIdentity = {
      tenantId: 'tenant-a',
      userId: 'usr',
      roles: ['tenant-admin'],
      sessionSource: 'authenticated',
    };

    // 1) Mount under React StrictMode with delayed query in flight.
    await render(
      <StrictMode>
        <ScopedQueryClientProvider identity={adminId} Provider={QueryClientProvider}>
          <Panel canRead={true} openOnRead={false} />
        </ScopedQueryClientProvider>
      </StrictMode>,
    );

    // Wait a macrotask so any uncancelled StrictMode cleanup timer would have fired.
    await flushMacrotask();
    expect(latestSignal).not.toBeNull();
    expect(latestSignal!.aborted).toBe(false);

    await act(async () => {
      resolveDelayed({ name: 'Clinic Alpha' });
      await delayedPromise;
      await flushMacrotask();
    });
    expect(text()).toContain('Clinic Alpha');
    const adminClient = clients.at(-1)!;
    expect(adminClient.getQueryData(['site', 'detail', 's-1'])).toEqual({ name: 'Clinic Alpha' });

    // Open drawer in warm state, then downgrade role -> name gone, drawer closed, old client cleared.
    await render(
      <StrictMode>
        <ScopedQueryClientProvider identity={adminId} Provider={QueryClientProvider}>
          <Panel canRead={true} openOnRead={true} />
        </ScopedQueryClientProvider>
      </StrictMode>,
    );
    expect(text()).toContain('OPEN');

    await render(
      <StrictMode>
        <ScopedQueryClientProvider
          identity={{ ...adminId, roles: ['user'] }}
          Provider={QueryClientProvider}
        >
          <Panel canRead={false} openOnRead={true} />
        </ScopedQueryClientProvider>
      </StrictMode>,
    );
    expect(text()).toContain('EMPTY');
    expect(text()).not.toContain('Clinic Alpha');
    expect(text()).toContain('CLOSED');
    await flushMacrotask();
    expect(adminClient.getQueryData(['site', 'detail', 's-1'])).toBeUndefined();

    // 2) Trailing-space userId ('usr' vs 'usr ') rotates client and isolates cache.
    const downgradedClient = clients.at(-1)!;
    downgradedClient.setQueryData(['site', 'detail', 's-1'], { name: 'Usr Data' });
    await render(
      <StrictMode>
        <ScopedQueryClientProvider
          identity={{ ...adminId, userId: 'usr ', roles: ['user'] }}
          Provider={QueryClientProvider}
        >
          <Panel canRead={false} openOnRead={false} />
        </ScopedQueryClientProvider>
      </StrictMode>,
    );
    const trailingUserClient = clients.at(-1)!;
    expect(trailingUserClient).not.toBe(downgradedClient);
    expect(text()).toContain('EMPTY');
    await flushMacrotask();
    expect(downgradedClient.getQueryData(['site', 'detail', 's-1'])).toBeUndefined();

    // 3) Tenant change rotates client and isolates cache.
    trailingUserClient.setQueryData(['site', 'detail', 's-1'], { name: 'Tenant A Data' });
    await render(
      <StrictMode>
        <ScopedQueryClientProvider
          identity={{ ...adminId, tenantId: 'tenant-b', userId: 'usr ', roles: ['user'] }}
          Provider={QueryClientProvider}
        >
          <Panel canRead={false} openOnRead={false} />
        </ScopedQueryClientProvider>
      </StrictMode>,
    );
    const tenantBClient = clients.at(-1)!;
    expect(tenantBClient).not.toBe(trailingUserClient);
    expect(text()).toContain('EMPTY');
    await flushMacrotask();
    expect(trailingUserClient.getQueryData(['site', 'detail', 's-1'])).toBeUndefined();

    // 4) Invalid session with stale fields rotates client and isolates cache.
    tenantBClient.setQueryData(['site', 'detail', 's-1'], { name: 'Tenant B Data' });
    await render(
      <StrictMode>
        <ScopedQueryClientProvider
          identity={{
            tenantId: 'tenant-b',
            userId: 'usr ',
            roles: ['user'],
            sessionSource: 'invalid',
          }}
          Provider={QueryClientProvider}
        >
          <Panel canRead={false} openOnRead={false} />
        </ScopedQueryClientProvider>
      </StrictMode>,
    );
    expect(clients.at(-1)).not.toBe(tenantBClient);
    expect(text()).toContain('EMPTY');
    await flushMacrotask();
    expect(tenantBClient.getQueryData(['site', 'detail', 's-1'])).toBeUndefined();
  });

  test('late non-abortable response from old client never populates new client after switch', async () => {
    let resolveLate!: (val: { name: string }) => void;
    const latePromise = new Promise<{ name: string }>((resolve) => {
      resolveLate = resolve;
    });
    let activeClient!: QueryClient;

    function Reader({ enableFetch }: { enableFetch: boolean }) {
      activeClient = useQueryClient();
      const query = useQuery({
        queryKey: ['hours', 'secret'],
        enabled: enableFetch,
        staleTime: 30_000,
        retry: false,
        queryFn: () => latePromise,
      });
      return <span>{query.data?.name ?? 'NONE'}</span>;
    }

    const { render, text } = mountTree();
    await render(
      <StrictMode>
        <ScopedQueryClientProvider
          identity={{
            tenantId: 'tenant-a',
            userId: 'u1',
            roles: ['tenant-admin'],
            sessionSource: 'authenticated',
          }}
          Provider={QueryClientProvider}
        >
          <Reader enableFetch={true} />
        </ScopedQueryClientProvider>
      </StrictMode>,
    );
    const clientA = activeClient;

    await render(
      <StrictMode>
        <ScopedQueryClientProvider
          identity={{
            tenantId: 'tenant-b',
            userId: 'u1',
            roles: ['tenant-admin'],
            sessionSource: 'authenticated',
          }}
          Provider={QueryClientProvider}
        >
          <Reader enableFetch={false} />
        </ScopedQueryClientProvider>
      </StrictMode>,
    );
    const clientB = activeClient;
    expect(clientB).not.toBe(clientA);

    await act(async () => {
      resolveLate({ name: 'Tenant A Payroll Secret' });
      await latePromise;
      await flushMacrotask();
    });

    expect(text()).toBe('NONE');
    expect(clientB.getQueryData(['hours', 'secret'])).toBeUndefined();
  });

  test('createReactiveSessionStore rotates QueryClient on admin A -> admin B swap, expiry timer, and logout while outer SessionLock stays locked', async () => {
    type TestSession = {
      readonly userId: string | null;
      readonly tenantId: string | null;
      readonly roles: readonly string[];
      readonly source: 'jwt' | 'invalid';
    };

    const makeJwt = (claims: Record<string, unknown>) => {
      const h = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url');
      const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
      return `${h}.${p}.sig`;
    };

    let rawToken: string | null = null;
    const store = createReactiveSessionStore<TestSession>({
      expiryMarginMs: 25,
      resolve: () => {
        const claims = rawToken ? decodeJwtPayloadClaims(rawToken) : null;
        const expMs = typeof claims?.exp === 'number' ? claims.exp * 1000 : null;
        if (!claims || (expMs !== null && expMs <= Date.now())) {
          return {
            session: { userId: null, tenantId: null, roles: [], source: 'invalid' },
            expiresAtMs: null,
          };
        }
        return {
          session: {
            userId: typeof claims.sub === 'string' ? claims.sub : null,
            tenantId: typeof claims.tenant_id === 'string' ? claims.tenant_id : null,
            roles: Array.isArray(claims.roles) ? (claims.roles as string[]) : [],
            source: 'jwt',
          },
          expiresAtMs: expMs,
        };
      },
    });

    const seenClients: QueryClient[] = [];
    let fetchCount = 0;

    function OuterLock({ children }: { children: ReactNode }) {
      // Mirrors the real SessionLockProvider: starts UNLOCKED (false) so a
      // remount would silently reset it back to UNLOCKED.
      const [locked, setLocked] = useState(false);
      return (
        <div>
          <span data-testid="lock-state" data-lock={locked ? 'LOCKED' : 'UNLOCKED'}>
            {locked ? 'LOCKED' : 'UNLOCKED'}
          </span>
          <button type="button" data-testid="lock-btn" onClick={() => setLocked(true)}>
            lock
          </button>
          <button type="button" data-testid="unlock-btn" onClick={() => setLocked(false)}>
            unlock
          </button>
          {children}
        </div>
      );
    }

    function DetailScreen() {
      const session = store.useSession();
      const qc = useQueryClient();
      useEffect(() => {
        if (!seenClients.includes(qc)) seenClients.push(qc);
      }, [qc]);
      const canRead = session.roles.includes('tenant-admin');
      const query = useQuery({
        queryKey: ['documents', 'detail', 'doc-1'],
        enabled: canRead,
        staleTime: 30_000,
        retry: false,
        queryFn: async () => {
          fetchCount += 1;
          return { name: `Secret for ${session.tenantId}/${session.userId}` };
        },
      });
      return (
        <span>
          {canRead ? (query.data?.name ?? 'LOADING') : 'DENIED'}|roles={session.roles.join(',')}
        </span>
      );
    }

    function ScopedInner() {
      const session = store.useSession();
      return (
        <ScopedQueryClientProvider
          identity={queryIdentityFromSession(session)}
          Provider={QueryClientProvider}
        >
          <DetailScreen />
        </ScopedQueryClientProvider>
      );
    }

    function AppRoot() {
      return (
        <store.Provider>
          <OuterLock>
            <ScopedInner />
          </OuterLock>
        </store.Provider>
      );
    }

    const futureSec = Math.floor(Date.now() / 1000) + 60;
    rawToken = makeJwt({
      sub: 'admin-a',
      tenant_id: 'tenant-a',
      roles: ['tenant-admin'],
      exp: futureSec,
    });

    const { render, text } = mountTree();
    await render(
      <StrictMode>
        <AppRoot />
      </StrictMode>,
    );
    await act(async () => {
      await flushMacrotask();
    });

    const lockAttr = () =>
      container.querySelector('[data-testid="lock-state"]')?.getAttribute('data-lock');

    expect(lockAttr()).toBe('UNLOCKED');
    expect(text()).toContain('Secret for tenant-a/admin-a');
    expect(fetchCount).toBe(1);
    const clientA = seenClients.at(-1)!;

    // Lock the screen before any identity change (matching user idle/background lock).
    await act(async () => {
      (container.querySelector('[data-testid="lock-btn"]') as HTMLButtonElement).click();
    });
    expect(lockAttr()).toBe('LOCKED');

    // Admin A -> Admin B swap on same route & same record ID (doc-1), persistent outer root + lock.
    rawToken = makeJwt({
      sub: 'admin-b',
      tenant_id: 'tenant-b',
      roles: ['tenant-admin'],
      exp: futureSec,
    });
    await act(async () => {
      store.refresh();
      await flushMacrotask();
    });

    expect(lockAttr()).toBe('LOCKED');
    expect(text()).not.toContain('Secret for tenant-a/admin-a');
    expect(text()).toContain('Secret for tenant-b/admin-b');
    expect(fetchCount).toBe(2);
    const clientB = seenClients.at(-1)!;
    expect(clientB).not.toBe(clientA);
    expect(clientA.getQueryData(['documents', 'detail', 'doc-1'])).toBeUndefined();

    // Short-lived JWT expiry: timer fires automatically -> invalidates session, clears cache, lock stays LOCKED.
    rawToken = makeJwt({
      sub: 'admin-b',
      tenant_id: 'tenant-b',
      roles: ['tenant-admin'],
      exp: (Date.now() + 60) / 1000,
    });
    await act(async () => {
      store.refresh();
      await new Promise<void>((resolve) => setTimeout(resolve, 140));
    });

    expect(lockAttr()).toBe('LOCKED');
    expect(text()).toContain('DENIED|roles=');
    expect(text()).not.toContain('Secret for tenant-b/admin-b');
    expect(seenClients.at(-1)).not.toBe(clientB);
    expect(clientB.getQueryData(['documents', 'detail', 'doc-1'])).toBeUndefined();

    // Re-login then logout clears session and rotates client while outer lock stays LOCKED.
    rawToken = makeJwt({
      sub: 'admin-a',
      tenant_id: 'tenant-a',
      roles: ['tenant-admin'],
      exp: futureSec,
    });
    await act(async () => {
      store.refresh();
      await flushMacrotask();
    });
    expect(lockAttr()).toBe('LOCKED');
    expect(text()).toContain('Secret for tenant-a/admin-a');
    const reloginClient = seenClients.at(-1)!;

    rawToken = null;
    await act(async () => {
      store.refresh();
      await flushMacrotask();
    });
    expect(text()).toContain('DENIED|roles=');
    expect(lockAttr()).toBe('LOCKED');
    expect(seenClients.at(-1)).not.toBe(reloginClient);
    expect(reloginClient.getQueryData(['documents', 'detail', 'doc-1'])).toBeUndefined();
  });

  test('control: placing SessionLock INSIDE ScopedQueryClientProvider loses locked state on identity rotation', async () => {
    function InnerLock() {
      const [locked, setLocked] = useState(false);
      return (
        <div>
          <span data-testid="inner-lock-state" data-lock={locked ? 'LOCKED' : 'UNLOCKED'}>
            {locked ? 'LOCKED' : 'UNLOCKED'}
          </span>
          <button type="button" data-testid="inner-lock-btn" onClick={() => setLocked(true)}>
            lock
          </button>
        </div>
      );
    }

    const { render } = mountTree();
    await render(
      <StrictMode>
        <ScopedQueryClientProvider
          identity={{
            tenantId: 'tenant-a',
            userId: 'admin-a',
            roles: ['tenant-admin'],
            sessionSource: 'jwt',
          }}
          Provider={QueryClientProvider}
        >
          <InnerLock />
        </ScopedQueryClientProvider>
      </StrictMode>,
    );

    const innerLockAttr = () =>
      container.querySelector('[data-testid="inner-lock-state"]')?.getAttribute('data-lock');
    expect(innerLockAttr()).toBe('UNLOCKED');
    await act(async () => {
      (container.querySelector('[data-testid="inner-lock-btn"]') as HTMLButtonElement).click();
    });
    expect(innerLockAttr()).toBe('LOCKED');

    // Identity rotation remounts the subtree inside ScopedQueryClientProvider,
    // resetting an inner lock back to UNLOCKED (proving why SessionLock MUST sit outside).
    await render(
      <StrictMode>
        <ScopedQueryClientProvider
          identity={{
            tenantId: 'tenant-b',
            userId: 'admin-b',
            roles: ['tenant-admin'],
            sessionSource: 'jwt',
          }}
          Provider={QueryClientProvider}
        >
          <InnerLock />
        </ScopedQueryClientProvider>
      </StrictMode>,
    );
    expect(innerLockAttr()).toBe('UNLOCKED');
  });

  test('expiry timer re-arms when resolve() has clock-skew leeway so stale user is not stuck', async () => {
    const startMs = Date.now();
    const expMs = startMs + 80;
    const leewayMs = 200;

    const store = createReactiveSessionStore<{
      readonly userId: string | null;
      readonly source: 'jwt' | 'invalid';
    }>({
      expiryMarginMs: 25,
      resolve: () => {
        if (Date.now() < expMs + leewayMs) {
          return {
            session: { userId: 'user-a', source: 'jwt' },
            expiresAtMs: expMs,
          };
        }
        return {
          session: { userId: null, source: 'invalid' },
          expiresAtMs: null,
        };
      },
    });

    function CurrentUser() {
      const session = store.useSession();
      return <span>{session.userId ?? 'INVALID'}</span>;
    }

    const { render, text } = mountTree();
    await render(
      <StrictMode>
        <store.Provider>
          <CurrentUser />
        </store.Provider>
      </StrictMode>,
    );

    expect(text()).toBe('user-a');

    // First wake happens at ~105ms (within the 280ms leeway window), so user-a
    // is still valid; the default 1000ms retry timer must re-arm and clear it.
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 1_250));
    });

    expect(text()).toBe('INVALID');
  });
});
