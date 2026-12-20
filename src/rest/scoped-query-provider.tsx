'use client';
/**
 * Identity-scoped TanStack Query provider.
 *
 * Computes a deterministic, byte-preserving scope key from the caller's
 * `(tenantId, userId, roles, permissions, sessionSource)` and renders a keyed
 * inner boundary. Whenever any identity field changes, React unmounts the
 * prior boundary and mounts a fresh one with a brand-new `QueryClient`,
 * clearing warm cache entries and resetting transient child UI state (open
 * drawers, hidden form drafts) in one step.
 *
 * Unmount cleanup (`cancelQueries` + `clear`) is deferred to a macrotask and
 * cancelled if the same client remounts synchronously under React StrictMode,
 * so a delayed query started in setup is never cancelled by StrictMode's
 * dev-only unmount/remount replay.
 *
 * Works in both Next.js (web) and Expo / React Native (zero DOM APIs, no
 * `Array.prototype.toSorted` for Hermes compatibility in RN 0.76).
 */
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';

import { createCuraQueryClient } from './query-client';

const DUPLICATE_CLIENT_ERROR =
  'ScopedQueryClientProvider requires createClient() to return a new QueryClient instance for each identity scope';

export interface QueryCacheIdentity {
  readonly tenantId?: string | null;
  readonly userId?: string | null;
  readonly roles?: readonly string[] | null;
  readonly permissions?: readonly string[] | null;
  readonly sessionSource?: string | null;
}

export interface ScopedQueryClientProviderProps {
  readonly identity: QueryCacheIdentity | null | undefined;
  /**
   * Factory creating a fresh `QueryClient` for each identity scope. Must return
   * a distinct instance on every call; returning an already-issued instance
   * throws so a singleton cannot expose cached data across scopes.
   */
  readonly createClient?: () => QueryClient;
  /**
   * Optional `QueryClientProvider` component. Pass your app's own
   * `QueryClientProvider` when the bundler requires the app's local
   * `@tanstack/react-query` context instance.
   */
  readonly Provider?: ComponentType<{ client: QueryClient; children?: ReactNode }>;
  readonly children?: ReactNode;
}

function opaqueString(value: string | null | undefined): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function sortedUniqueStrings(values: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(values) || values.length === 0) return [];
  const unique = new Set<string>();
  for (const item of values) {
    if (typeof item === 'string' && item.length > 0) unique.add(item);
  }
  // oxlint-disable-next-line unicorn/no-array-sort -- Hermes in driver-app (RN 0.76) lacks universal toSorted
  return [...unique].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Deterministic, collision-free cache scope key preserving opaque identifiers
 * byte for byte (no trimming).
 *
 * - `null` / `undefined` produces `["anonymous"]`.
 * - Any identity with `sessionSource` equal to `"invalid"` (case-insensitive)
 *   collapses to `["invalid"]` so stale tenant/user/role fields on an invalid
 *   session can never match any valid session scope.
 * - Valid identities encode `[tenantId, userId, sortedRoles, sortedPermissions, sessionSource]`.
 */
export function queryCacheScopeKey(identity: QueryCacheIdentity | null | undefined): string {
  if (identity == null) return JSON.stringify(['anonymous']);
  const sessionSource = opaqueString(identity.sessionSource);
  if (sessionSource !== null && sessionSource.toLowerCase() === 'invalid') {
    return JSON.stringify(['invalid']);
  }
  return JSON.stringify([
    'valid',
    opaqueString(identity.tenantId),
    opaqueString(identity.userId),
    sortedUniqueStrings(identity.roles),
    sortedUniqueStrings(identity.permissions),
    sessionSource,
  ]);
}

/**
 * Cancel in-flight queries and clear all cached data on a retired `QueryClient`.
 * Clears immediately and again once `cancelQueries()` settles so late microtask
 * writes do not linger on the retired instance.
 */
export function disposeQueryClient(client: QueryClient): void {
  const cancel = Promise.resolve(client.cancelQueries());
  client.clear();
  void cancel.then(
    () => client.clear(),
    () => client.clear(),
  );
}

interface ScopedQueryClientBoundaryProps {
  readonly committedClients: WeakSet<QueryClient>;
  readonly createClient: () => QueryClient;
  readonly Provider: ComponentType<{ client: QueryClient; children?: ReactNode }>;
  readonly children?: ReactNode;
}

function ScopedQueryClientBoundary(props: ScopedQueryClientBoundaryProps): ReactNode {
  const { committedClients, createClient, Provider, children } = props;
  const [queryClient] = useState<QueryClient>(() => {
    const client = createClient();
    if (committedClients.has(client)) {
      throw new Error(DUPLICATE_CLIENT_ERROR);
    }
    return client;
  });

  const ownedRef = useRef(false);
  const pendingDisposeRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (pendingDisposeRef.current !== null) {
      clearTimeout(pendingDisposeRef.current);
      pendingDisposeRef.current = null;
    }
    if (!ownedRef.current) {
      if (committedClients.has(queryClient)) {
        throw new Error(DUPLICATE_CLIENT_ERROR);
      }
      committedClients.add(queryClient);
      ownedRef.current = true;
    }
    return () => {
      pendingDisposeRef.current = setTimeout(() => {
        pendingDisposeRef.current = null;
        disposeQueryClient(queryClient);
      }, 0);
    };
  }, [committedClients, queryClient]);

  return <Provider client={queryClient}>{children}</Provider>;
}

/**
 * Wraps children in a `QueryClientProvider` keyed by `(tenantId, userId, roles,
 * permissions, sessionSource)`. Creates a new `QueryClient` on every identity
 * change and disposes the prior client asynchronously after unmount.
 */
export function ScopedQueryClientProvider(props: ScopedQueryClientProviderProps): ReactNode {
  const {
    identity,
    createClient = createCuraQueryClient,
    Provider = QueryClientProvider,
    children,
  } = props;
  const [committedClients] = useState(() => new WeakSet<QueryClient>());
  const scopeKey = queryCacheScopeKey(identity);

  return (
    <ScopedQueryClientBoundary
      key={scopeKey}
      committedClients={committedClients}
      createClient={createClient}
      Provider={Provider}
    >
      {children}
    </ScopedQueryClientBoundary>
  );
}
