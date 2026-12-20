import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { StrictMode, act, useEffect, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  QueryClientProvider,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';

import { ScopedQueryClientProvider, type QueryCacheIdentity } from '../index';

// Enable React 19 act() support in happy-dom.
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let win: Window;
let container: HTMLDivElement;
let root: Root;

beforeAll(() => {
  win = new Window();
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Node: win.Node,
  });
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
});
