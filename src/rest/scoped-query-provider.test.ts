import { describe, expect, test } from 'bun:test';

import {
  createCuraQueryClient,
  createReactiveSessionStore,
  decodeJwtPayloadClaims,
  disposeQueryClient,
  queryCacheScopeKey,
} from '../index';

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

describe('decodeJwtPayloadClaims UTF-8 handling', () => {
  test('decodes non-ASCII UTF-8 claims (German umlaut, Arabic, emoji) and rejects invalid UTF-8', () => {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({ sub: 'u-1', name: 'Müller محمد 🏥', locale: 'ar-SA' }),
      'utf8',
    ).toString('base64url');

    const claims = decodeJwtPayloadClaims(`${header}.${payload}.sig`);
    expect(claims).not.toBeNull();
    expect(claims?.name).toBe('Müller محمد 🏥');
    expect(claims?.locale).toBe('ar-SA');

    // Invalid UTF-8 byte sequence (0xff) must return null rather than throwing or garbling.
    const badPayload = Buffer.from([0x7b, 0x22, 0x6e, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]).toString(
      'base64url',
    );
    expect(decodeJwtPayloadClaims(`${header}.${badPayload}.sig`)).toBeNull();
  });
});

describe('createReactiveSessionStore default snapshotKey', () => {
  test('detects changes to extra session fields (accessToken, email, locale) while keeping identity when unchanged', () => {
    let current = {
      source: 'jwt' as const,
      tenantId: 'tenant-a',
      userId: 'u-1',
      roles: ['tenant-admin'],
      accessToken: 'one',
      email: 'a@example.test',
      locale: 'en',
    };

    const store = createReactiveSessionStore({
      resolve: () => ({ session: { ...current }, expiresAtMs: null }),
    });

    const first = store.getSnapshot();
    expect(first.accessToken).toBe('one');
    expect(store.refresh()).toBe(first);

    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });
    try {
      current = { ...current, accessToken: 'two' };
      const afterToken = store.refresh();
      expect(afterToken).not.toBe(first);
      expect(afterToken.accessToken).toBe('two');
      expect(notifications).toBe(1);

      current = { ...current, locale: 'ar' };
      const afterLocale = store.refresh();
      expect(afterLocale).not.toBe(afterToken);
      expect(afterLocale.locale).toBe('ar');
      expect(notifications).toBe(2);
    } finally {
      unsubscribe();
    }
  });
});
