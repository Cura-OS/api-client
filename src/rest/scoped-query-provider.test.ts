import { describe, expect, test } from 'bun:test';

import {
  createCuraQueryClient,
  createScopedQueryClientManager,
  queryCacheScopeKey,
} from '../index';

describe('queryCacheScopeKey', () => {
  test('separates tenant, user, roles, permissions, invalid, and anonymous sessions', () => {
    const base = queryCacheScopeKey({
      tenantId: 'tenant-a',
      userId: 'user-1',
      roles: ['tenant-admin'],
      sessionSource: 'authenticated',
    });

    // Reordered or duplicated roles produce the exact same key.
    expect(
      queryCacheScopeKey({
        tenantId: 'tenant-a',
        userId: 'user-1',
        roles: ['clinician', 'tenant-admin', 'clinician'],
        sessionSource: 'authenticated',
      }),
    ).toBe(
      queryCacheScopeKey({
        tenantId: 'tenant-a',
        userId: 'user-1',
        roles: ['tenant-admin', 'clinician'],
        sessionSource: 'authenticated',
      }),
    );

    // Every identity axis produces a distinct key.
    expect(
      queryCacheScopeKey({
        tenantId: 'tenant-b',
        userId: 'user-1',
        roles: ['tenant-admin'],
        sessionSource: 'authenticated',
      }),
    ).not.toBe(base);

    expect(
      queryCacheScopeKey({
        tenantId: 'tenant-a',
        userId: 'user-2',
        roles: ['tenant-admin'],
        sessionSource: 'authenticated',
      }),
    ).not.toBe(base);

    expect(
      queryCacheScopeKey({
        tenantId: 'tenant-a',
        userId: 'user-1',
        roles: ['user'],
        sessionSource: 'authenticated',
      }),
    ).not.toBe(base);

    expect(
      queryCacheScopeKey({
        tenantId: 'tenant-a',
        userId: 'user-1',
        roles: ['tenant-admin'],
        permissions: ['hours:read'],
        sessionSource: 'authenticated',
      }),
    ).not.toBe(base);

    // Invalid session collapses regardless of stale tenant/user/roles.
    const invalidWithStaleFields = queryCacheScopeKey({
      tenantId: 'tenant-a',
      userId: 'user-1',
      roles: ['tenant-admin'],
      sessionSource: 'invalid',
    });
    const invalidEmpty = queryCacheScopeKey({
      tenantId: null,
      userId: null,
      roles: [],
      sessionSource: 'invalid',
    });
    expect(invalidWithStaleFields).toBe(invalidEmpty);
    expect(invalidWithStaleFields).not.toBe(base);
    expect(queryCacheScopeKey(null)).not.toBe(invalidEmpty);
    expect(queryCacheScopeKey(null)).toBe(queryCacheScopeKey(undefined));
  });
});

describe('createScopedQueryClientManager', () => {
  test('reuses client while identity is unchanged and rotates on role downgrade, tenant switch, user switch, and invalid session', () => {
    const manager = createScopedQueryClientManager(() => createCuraQueryClient());

    const admin = manager.resolve({
      tenantId: 'tenant-a',
      userId: 'user-1',
      roles: ['tenant-admin'],
      sessionSource: 'authenticated',
    });
    admin.queryClient.setQueryData(['site', 'detail', 's-1'], { name: 'Secret Clinic A' });

    // Stable across re-renders with equivalent identity.
    const adminAgain = manager.resolve({
      tenantId: 'tenant-a',
      userId: 'user-1',
      roles: ['tenant-admin'],
      sessionSource: 'authenticated',
    });
    expect(adminAgain.queryClient).toBe(admin.queryClient);
    expect(adminAgain.providerKey).toBe(admin.providerKey);
    expect(adminAgain.queryClient.getQueryData(['site', 'detail', 's-1'])).toEqual({
      name: 'Secret Clinic A',
    });

    // 1) Role downgrade: brand-new empty QueryClient, old client cleared on flush.
    const downgraded = manager.resolve({
      tenantId: 'tenant-a',
      userId: 'user-1',
      roles: ['user'],
      sessionSource: 'authenticated',
    });
    expect(downgraded.queryClient).not.toBe(admin.queryClient);
    expect(downgraded.providerKey).not.toBe(admin.providerKey);
    expect(downgraded.queryClient.getQueryData(['site', 'detail', 's-1'])).toBeUndefined();
    expect(manager.flushRetired()).toBe(1);
    expect(admin.queryClient.getQueryData(['site', 'detail', 's-1'])).toBeUndefined();

    // 2) Tenant switch: populated under tenant-a, empty under tenant-b.
    downgraded.queryClient.setQueryData(['hours', 'list'], [{ id: 'h-a' }]);
    const tenantB = manager.resolve({
      tenantId: 'tenant-b',
      userId: 'user-1',
      roles: ['user'],
      sessionSource: 'authenticated',
    });
    expect(tenantB.queryClient).not.toBe(downgraded.queryClient);
    expect(tenantB.queryClient.getQueryData(['hours', 'list'])).toBeUndefined();
    expect(manager.flushRetired()).toBe(1);
    expect(downgraded.queryClient.getQueryData(['hours', 'list'])).toBeUndefined();

    // 3) User switch: populated under user-1, empty under user-2.
    tenantB.queryClient.setQueryData(['ratings', 'detail', 'r-1'], { score: 5 });
    const user2 = manager.resolve({
      tenantId: 'tenant-b',
      userId: 'user-2',
      roles: ['user'],
      sessionSource: 'authenticated',
    });
    expect(user2.queryClient).not.toBe(tenantB.queryClient);
    expect(user2.queryClient.getQueryData(['ratings', 'detail', 'r-1'])).toBeUndefined();
    expect(manager.flushRetired()).toBe(1);
    expect(tenantB.queryClient.getQueryData(['ratings', 'detail', 'r-1'])).toBeUndefined();

    // 4) Invalid session: even with stale tenant/user/roles, gets fresh empty client.
    user2.queryClient.setQueryData(['vehicles', 'detail', 'v-1'], { plate: 'ABC-123' });
    const invalid = manager.resolve({
      tenantId: 'tenant-b',
      userId: 'user-2',
      roles: ['user'],
      sessionSource: 'invalid',
    });
    expect(invalid.queryClient).not.toBe(user2.queryClient);
    expect(invalid.queryClient.getQueryData(['vehicles', 'detail', 'v-1'])).toBeUndefined();
    expect(manager.flushRetired()).toBe(1);
    expect(user2.queryClient.getQueryData(['vehicles', 'detail', 'v-1'])).toBeUndefined();

    // 5) Returning to an earlier identity produces a new monotonic providerKey and fresh empty client.
    const adminReturned = manager.resolve({
      tenantId: 'tenant-a',
      userId: 'user-1',
      roles: ['tenant-admin'],
      sessionSource: 'authenticated',
    });
    expect(adminReturned.providerKey).not.toBe(admin.providerKey);
    expect(adminReturned.queryClient).not.toBe(admin.queryClient);
    expect(adminReturned.queryClient.getQueryData(['site', 'detail', 's-1'])).toBeUndefined();

    manager.dispose();
  });

  test('cancels in-flight reads on identity switch and prevents late responses from populating the new client', async () => {
    const manager = createScopedQueryClientManager(() => createCuraQueryClient());

    const tenantA = manager.resolve({
      tenantId: 'tenant-a',
      userId: 'user-1',
      roles: ['tenant-admin'],
      sessionSource: 'authenticated',
    });

    let aborted = false;
    let resolveLate!: (value: { name: string }) => void;
    const latePromise = new Promise<{ name: string }>((resolve) => {
      resolveLate = resolve;
    });

    // Start two concurrent in-flight fetches on tenant A:
    // one abort-aware and one non-abortable promise that resolves AFTER the switch.
    const abortableFetch = tenantA.queryClient
      .fetchQuery({
        queryKey: ['site', 'abortable'],
        queryFn: ({ signal }) =>
          new Promise<{ name: string }>((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              aborted = true;
              reject(new Error('aborted'));
            });
          }),
        retry: false,
      })
      .catch(() => 'cancelled');

    const nonAbortableFetch = tenantA.queryClient
      .fetchQuery({
        queryKey: ['site', 'late'],
        queryFn: () => latePromise,
        retry: false,
      })
      .catch(() => 'cancelled');

    // Switch tenant BEFORE either fetch finishes.
    const tenantB = manager.resolve({
      tenantId: 'tenant-b',
      userId: 'user-1',
      roles: ['tenant-admin'],
      sessionSource: 'authenticated',
    });
    expect(manager.flushRetired()).toBe(1);
    await abortableFetch;
    expect(aborted).toBe(true);

    // Late non-abortable response resolves AFTER switch.
    resolveLate({ name: 'Leaked Tenant A Site' });
    await nonAbortableFetch;

    // Neither key may exist in tenant B's QueryClient.
    expect(tenantB.queryClient.getQueryData(['site', 'abortable'])).toBeUndefined();
    expect(tenantB.queryClient.getQueryData(['site', 'late'])).toBeUndefined();

    manager.dispose();
  });
});
