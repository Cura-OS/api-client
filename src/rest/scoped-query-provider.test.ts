import { describe, expect, test } from 'bun:test';

import { createCuraQueryClient, disposeQueryClient, queryCacheScopeKey } from '../index';

describe('queryCacheScopeKey', () => {
  test('preserves tenant, user, roles, permissions, and sessionSource byte for byte without trimming', () => {
    const base = queryCacheScopeKey({
      tenantId: 'tenant-a',
      userId: 'usr',
      roles: ['tenant-admin'],
      permissions: ['hours:read'],
      sessionSource: 'authenticated',
    });

    // Trailing whitespace on any opaque identifier must produce a distinct scope.
    expect(
      queryCacheScopeKey({
        tenantId: 'tenant-a ',
        userId: 'usr',
        roles: ['tenant-admin'],
        permissions: ['hours:read'],
        sessionSource: 'authenticated',
      }),
    ).not.toBe(base);

    expect(
      queryCacheScopeKey({
        tenantId: 'tenant-a',
        userId: 'usr ',
        roles: ['tenant-admin'],
        permissions: ['hours:read'],
        sessionSource: 'authenticated',
      }),
    ).not.toBe(base);

    expect(
      queryCacheScopeKey({
        tenantId: 'tenant-a',
        userId: 'usr',
        roles: ['tenant-admin '],
        permissions: ['hours:read'],
        sessionSource: 'authenticated',
      }),
    ).not.toBe(base);

    expect(
      queryCacheScopeKey({
        tenantId: 'tenant-a',
        userId: 'usr',
        roles: ['tenant-admin'],
        permissions: ['hours:read '],
        sessionSource: 'authenticated',
      }),
    ).not.toBe(base);

    // Whitespace-only identifier is distinct from null/empty.
    expect(
      queryCacheScopeKey({ tenantId: ' ', userId: 'usr', roles: ['user'] }),
    ).not.toBe(
      queryCacheScopeKey({ tenantId: null, userId: 'usr', roles: ['user'] }),
    );

    // Reordered or duplicated roles/permissions collapse to the exact same key.
    expect(
      queryCacheScopeKey({
        tenantId: 'tenant-a',
        userId: 'usr',
        roles: ['clinician', 'tenant-admin', 'clinician'],
        permissions: ['b', 'a', 'b'],
        sessionSource: 'authenticated',
      }),
    ).toBe(
      queryCacheScopeKey({
        tenantId: 'tenant-a',
        userId: 'usr',
        roles: ['tenant-admin', 'clinician'],
        permissions: ['a', 'b'],
        sessionSource: 'authenticated',
      }),
    );

    // Invalid sessions collapse regardless of stale fields and never match valid or anonymous.
    const invalidStale = queryCacheScopeKey({
      tenantId: 'tenant-a',
      userId: 'usr',
      roles: ['tenant-admin'],
      sessionSource: 'invalid',
    });
    const invalidEmpty = queryCacheScopeKey({
      tenantId: null,
      userId: null,
      roles: [],
      sessionSource: 'invalid',
    });
    expect(invalidStale).toBe(invalidEmpty);
    expect(invalidStale).not.toBe(base);
    expect(queryCacheScopeKey(null)).not.toBe(invalidEmpty);
    expect(queryCacheScopeKey(null)).toBe(queryCacheScopeKey(undefined));
  });
});

describe('createCuraQueryClient cache isolation', () => {
  test('each createCuraQueryClient() call creates a distinct QueryCache sharing no data', () => {
    const first = createCuraQueryClient();
    const second = createCuraQueryClient();
    expect(first).not.toBe(second);
    expect(first.getQueryCache()).not.toBe(second.getQueryCache());
    expect(first.getMutationCache()).not.toBe(second.getMutationCache());

    first.setQueryData(['site', 'detail', 's-1'], { name: 'Tenant A Clinic' });
    expect(second.getQueryData(['site', 'detail', 's-1'])).toBeUndefined();
  });
});

describe('disposeQueryClient', () => {
  test('aborts in-flight queries and clears cached values', async () => {
    const client = createCuraQueryClient();
    client.setQueryData(['site', 'detail', 's-1'], { name: 'Secret Clinic' });

    let aborted = false;
    const inflight = client
      .fetchQuery({
        queryKey: ['site', 'inflight'],
        queryFn: ({ signal }) =>
          new Promise<string>((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              aborted = true;
              reject(new Error('aborted'));
            });
          }),
        retry: false,
      })
      .catch(() => 'cancelled');

    disposeQueryClient(client);
    await inflight;

    expect(aborted).toBe(true);
    expect(client.getQueryData(['site', 'detail', 's-1'])).toBeUndefined();
    expect(client.getQueryData(['site', 'inflight'])).toBeUndefined();
  });
});
