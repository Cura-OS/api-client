'use client';
/**
 * Identity-scoped TanStack Query client lifecycle and provider.
 *
 * Creates a fresh `QueryClient` whenever the caller's tenant, user, roles,
 * permissions, or session validity changes. Cancels in-flight queries and
 * clears the previous client so late responses or warm cache entries from a
 * prior principal, tenant, or higher role cannot appear under the new identity.
 *
 * Keying the rendered provider subtree by `providerKey` also resets transient
 * child UI state (open drawers, hidden form drafts) on any identity change.
 * Works in both Next.js (web) and Expo / React Native (zero DOM APIs).
 */
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { useEffect, useRef, type ComponentType, type ReactNode } from 'react';

import { createCuraQueryClient } from './query-client';

export interface QueryCacheIdentity {
  readonly tenantId?: string | null;
  readonly userId?: string | null;
  readonly roles?: readonly string[] | null;
  readonly permissions?: readonly string[] | null;
  readonly sessionSource?: string | null;
}

export interface ScopedQueryClientSnapshot {
  readonly scopeKey: string;
  readonly providerKey: string;
  readonly queryClient: QueryClient;
}

export interface ScopedQueryClientManager {
  /**
   * Synchronously resolve the active snapshot for `identity`.
   * If `identity` changed scope, creates a fresh `QueryClient` immediately and
   * queues the previous client for disposal via `flushRetired()`.
   */
  resolve(identity: QueryCacheIdentity | null | undefined): ScopedQueryClientSnapshot;
  /** Cancels in-flight queries and clears all retired clients. */
  flushRetired(): number;
  /** Cancels in-flight queries and clears retired clients and the active client. */
  dispose(): void;
}

export interface ScopedQueryClientProviderProps {
  readonly identity: QueryCacheIdentity | null | undefined;
  readonly createClient?: () => QueryClient;
  readonly Provider?: ComponentType<{ client: QueryClient; children?: ReactNode }>;
  readonly children?: ReactNode;
}

function normalizeString(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeSet(values: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(values) || values.length === 0) return [];
  const unique = new Set<string>();
  for (const item of values) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.length > 0) unique.add(trimmed);
  }
  return [...unique].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Deterministic, collision-free cache scope key for a session identity.
 *
 * - `null` / `undefined` produces `["anonymous"]`.
 * - Any identity with `sessionSource === "invalid"` (case-insensitive)
 *   collapses to `["invalid"]` so stale tenant/user/role fields on an invalid
 *   session can never match any valid session scope.
 * - Valid identities encode `[tenantId, userId, sortedRoles, sortedPermissions, sessionSource]`.
 */
export function queryCacheScopeKey(identity: QueryCacheIdentity | null | undefined): string {
  if (identity == null) return JSON.stringify(['anonymous']);
  const sessionSource = normalizeString(identity.sessionSource);
  if (sessionSource !== null && sessionSource.toLowerCase() === 'invalid') {
    return JSON.stringify(['invalid']);
  }
  const tenantId = normalizeString(identity.tenantId);
  const userId = normalizeString(identity.userId);
  const roles = normalizeSet(identity.roles);
  const permissions = normalizeSet(identity.permissions);
  return JSON.stringify(['valid', tenantId, userId, roles, permissions, sessionSource]);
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

/**
 * Stateful controller managing one active `QueryClient` per session identity.
 * Switching tenant, user, roles, permissions, or session validity creates a new
 * `QueryClient` synchronously and queues the old one for cancellation and clear.
 */
export function createScopedQueryClientManager(
  createClient: () => QueryClient = createCuraQueryClient,
): ScopedQueryClientManager {
  let current: ScopedQueryClientSnapshot | null = null;
  let generation = 0;
  const retired: QueryClient[] = [];

  return {
    resolve(identity: QueryCacheIdentity | null | undefined): ScopedQueryClientSnapshot {
      const scopeKey = queryCacheScopeKey(identity);
      if (current === null || current.scopeKey !== scopeKey) {
        if (current !== null) retired.push(current.queryClient);
        generation += 1;
        current = {
          scopeKey,
          providerKey: `${generation}:${scopeKey}`,
          queryClient: createClient(),
        };
      }
      return current;
    },

    flushRetired(): number {
      const count = retired.length;
      while (retired.length > 0) {
        const oldClient = retired.shift();
        if (oldClient) disposeQueryClient(oldClient);
      }
      return count;
    },

    dispose(): void {
      this.flushRetired();
      if (current !== null) disposeQueryClient(current.queryClient);
    },
  };
}

/**
 * React hook returning a fresh `QueryClient` and monotonic `providerKey`
 * whenever tenant, user, roles, permissions, or session validity changes.
 */
export function useScopedQueryClient(
  identity: QueryCacheIdentity | null | undefined,
  createClient: () => QueryClient = createCuraQueryClient,
): ScopedQueryClientSnapshot {
  const managerRef = useRef<ScopedQueryClientManager | null>(null);
  if (managerRef.current === null) {
    managerRef.current = createScopedQueryClientManager(createClient);
  }
  const snapshot = managerRef.current.resolve(identity);

  useEffect(() => {
    managerRef.current?.flushRetired();
  }, [snapshot.providerKey]);

  useEffect(() => {
    return () => {
      managerRef.current?.dispose();
    };
  }, []);

  return snapshot;
}

/**
 * Wraps children in a `QueryClientProvider` keyed by `(tenant, user, roles,
 * permissions, sessionSource)`. Pass your app's own `QueryClientProvider` via
 * `Provider` if the bundler needs the app's local react-query context instance.
 */
export function ScopedQueryClientProvider(props: ScopedQueryClientProviderProps): ReactNode {
  const {
    identity,
    createClient = createCuraQueryClient,
    Provider = QueryClientProvider,
    children,
  } = props;
  const { providerKey, queryClient } = useScopedQueryClient(identity, createClient);
  return (
    <Provider key={providerKey} client={queryClient}>
      {children}
    </Provider>
  );
}
