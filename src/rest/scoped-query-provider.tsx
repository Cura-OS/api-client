'use client';
/**
 * Identity-scoped TanStack Query provider (client-only module: because this
 * file carries the `'use client'` directive, its helpers including
 * `queryIdentityFromSession` and `decodeJwtPayloadClaims` must be imported from
 * client components only, never React Server Components).
 *
 * Computes a deterministic, byte-preserving scope key from the caller's
 * `(tenantId, userId, roles, permissions, sessionSource)` and renders a keyed
 * inner boundary that always constructs a fresh `QueryClient` (with its own
 * isolated `QueryCache`) via `createCuraQueryClient()`. Whenever any identity
 * field changes, React unmounts the prior boundary and mounts a fresh one,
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
import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from 'react';

import { createCuraQueryClient } from './query-client';

export interface QueryCacheIdentity {
  readonly tenantId?: string | null;
  readonly userId?: string | null;
  readonly roles?: readonly string[] | null;
  readonly permissions?: readonly string[] | null;
  readonly sessionSource?: string | null;
}

export interface QueryCacheSessionLike {
  readonly tenantId?: string | null;
  readonly userId?: string | null;
  readonly roles?: readonly string[] | null;
  readonly permissions?: readonly string[] | null;
  readonly source?: string | null;
  readonly sessionSource?: string | null;
}

/**
 * Convert any CuraOS session object (`{ tenantId, userId, roles, permissions, source }`)
 * into a `QueryCacheIdentity` preserving all opaque strings byte for byte.
 */
export function queryIdentityFromSession(
  session: QueryCacheSessionLike | null | undefined,
): QueryCacheIdentity | null {
  if (session == null) return null;
  return {
    tenantId: session.tenantId ?? null,
    userId: session.userId ?? null,
    roles: session.roles ?? null,
    permissions: session.permissions ?? null,
    sessionSource: session.sessionSource ?? session.source ?? null,
  };
}

function decodeBinaryUtf8(binary: string): string {
  // Percent-encode every byte and decode with decodeURIComponent so multi-byte
  // UTF-8 claims (Arabic, umlauts, CJK, emoji) decode identically across
  // browsers, Node/Bun, and React Native Hermes without relying on TextDecoder.
  let encoded = '';
  for (let i = 0; i < binary.length; i += 1) {
    const hex = binary.charCodeAt(i).toString(16).padStart(2, '0');
    encoded += `%${hex}`;
  }
  return decodeURIComponent(encoded);
}

/**
 * Decode a JWT payload without verifying the signature (signature verification
 * happens upstream at the gateway / identity service). Pads base64url strings
 * and decodes UTF-8 bytes so unpadded tokens and non-ASCII claims decode safely
 * in browsers, Node/Bun, and React Native Hermes.
 */
export function decodeJwtPayloadClaims(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const segment = parts[1];
  if (!segment) return null;
  try {
    const base64 = segment.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const json = decodeBinaryUtf8(globalThis.atob(padded));
    const parsed: unknown = JSON.parse(json);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const MAX_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_EXPIRY_MARGIN_MS = 50;
const DEFAULT_EXPIRY_RETRY_MS = 1_000;

export interface ResolvedReactiveSession<TSession> {
  readonly session: TSession;
  readonly expiresAtMs?: number | null;
}

export interface ReactiveSessionStoreOptions<TSession> {
  readonly resolve: () => ResolvedReactiveSession<TSession>;
  readonly snapshotKey?: (session: TSession) => string;
  readonly now?: () => number;
  readonly expiryMarginMs?: number;
  readonly expiryRetryMs?: number;
}

export interface ReactiveSessionStore<TSession> {
  readonly getSnapshot: () => TSession;
  readonly refresh: () => TSession;
  readonly subscribe: (listener: () => void) => () => void;
  readonly Provider: ComponentType<{ readonly children?: ReactNode }>;
  readonly useSession: () => TSession;
}

function defaultSessionSnapshotKey(session: unknown): string {
  return JSON.stringify(session) ?? 'undefined';
}

/**
 * Create a single reactive session store + React Provider + `useSession` hook
 * shared by `ScopedQueryClientProvider` and descendant screens.
 *
 * Client-only: a module-level store holds singleton state for browser and
 * native apps and must never be shared across requests on a Next.js server.
 *
 * Guarantees:
 * - Same session object reference while the serialized session is unchanged;
 *   any changed field (including accessToken, email, or locale) produces a new
 *   snapshot.
 * - `getSnapshot()` never mutates state silently without notifying listeners.
 * - Automatic clamped expiry timer with a small margin (`+50ms` default) and
 *   bounded retry (`1000ms` default) whenever `resolve()` still reports an
 *   expiry after a wake (for example clock-skew leeway or long-lived clamp).
 * - `useSession()` reads the Provider's exact context value (preventing root vs
 *   screen identity drift) and triggers `refresh()` on mount so an external
 *   token swap rotates both root and children atomically.
 */
export function createReactiveSessionStore<TSession>(
  options: ReactiveSessionStoreOptions<TSession>,
): ReactiveSessionStore<TSession> {
  const {
    resolve,
    snapshotKey = defaultSessionSnapshotKey,
    now = () => Date.now(),
    expiryMarginMs = DEFAULT_EXPIRY_MARGIN_MS,
    expiryRetryMs = DEFAULT_EXPIRY_RETRY_MS,
  } = options;
  const safeRetryMs = Math.max(
    10,
    Number.isFinite(expiryRetryMs) ? expiryRetryMs : DEFAULT_EXPIRY_RETRY_MS,
  );

  type Meta = {
    readonly session: TSession;
    readonly expiresAtMs: number | null;
    readonly tick: number;
  };

  const listeners = new Set<() => void>();
  let cachedMeta: Meta | null = null;
  let cachedKey: string | null = null;

  function sync(notify: boolean, forceTick = false): Meta {
    const resolved = resolve();
    const nextExpiry =
      typeof resolved.expiresAtMs === 'number' && Number.isFinite(resolved.expiresAtMs)
        ? resolved.expiresAtMs
        : null;
    const nextKey = snapshotKey(resolved.session);
    const keyChanged = cachedKey !== nextKey;
    const expiryChanged = cachedMeta?.expiresAtMs !== nextExpiry;
    if (cachedMeta === null || keyChanged || expiryChanged || forceTick) {
      const nextTick = (cachedMeta?.tick ?? 0) + (forceTick ? 1 : 0);
      cachedMeta = {
        session: keyChanged || cachedMeta === null ? resolved.session : cachedMeta.session,
        expiresAtMs: nextExpiry,
        tick: nextTick,
      };
      cachedKey = nextKey;
      if (notify && (keyChanged || expiryChanged || forceTick)) {
        for (const listener of listeners) listener();
      }
    }
    return cachedMeta;
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function getMetaSnapshot(): Meta {
    if (cachedMeta === null) {
      sync(false);
    }
    return cachedMeta!;
  }

  function getSnapshot(): TSession {
    return getMetaSnapshot().session;
  }

  function refresh(): TSession {
    return sync(true).session;
  }

  const SessionContext = createContext<TSession | null>(null);

  function Provider({ children }: { readonly children?: ReactNode }): ReactNode {
    const { session, expiresAtMs, tick } = useSyncExternalStore(
      subscribe,
      getMetaSnapshot,
      getMetaSnapshot,
    );

    useEffect(() => {
      if (expiresAtMs === null) return;
      const remaining = expiresAtMs - now();
      if (remaining <= 0) {
        const after = sync(true);
        if (after.expiresAtMs === null) return;
        // resolve() still returned a session with an expiry (for example clock-skew
        // leeway): retry after safeRetryMs until expiry clears or unmounts.
        const retryTimer = setTimeout(() => {
          const retried = sync(true);
          if (retried.expiresAtMs !== null) {
            sync(true, true);
          }
        }, safeRetryMs);
        return () => clearTimeout(retryTimer);
      }
      const delay = Math.min(remaining + expiryMarginMs, MAX_TIMEOUT_MS);
      const timer = setTimeout(() => {
        const after = sync(true);
        // If resolve() still reports an expiry after waking (long-lived clamp,
        // clock jitter, or clock-skew leeway), bump tick so the effect re-arms
        // cleanly until the session actually expires.
        if (after.expiresAtMs !== null) {
          sync(true, true);
        }
      }, delay);
      return () => clearTimeout(timer);
    }, [expiresAtMs, tick]);

    return createElement(SessionContext.Provider, { value: session }, children);
  }

  function useSession(): TSession {
    const fromContext = useContext(SessionContext);
    const fallback = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
    useEffect(() => {
      refresh();
    }, []);
    return fromContext ?? fallback;
  }

  return {
    getSnapshot,
    refresh,
    subscribe,
    Provider,
    useSession,
  };
}

export interface ScopedQueryClientProviderProps {
  readonly identity: QueryCacheIdentity | null | undefined;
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
  readonly Provider: ComponentType<{ client: QueryClient; children?: ReactNode }>;
  readonly children?: ReactNode;
}

function ScopedQueryClientBoundary(props: ScopedQueryClientBoundaryProps): ReactNode {
  const { Provider, children } = props;
  const [queryClient] = useState<QueryClient>(() => createCuraQueryClient());
  const pendingDisposeRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (pendingDisposeRef.current !== null) {
      clearTimeout(pendingDisposeRef.current);
      pendingDisposeRef.current = null;
    }
    return () => {
      pendingDisposeRef.current = setTimeout(() => {
        pendingDisposeRef.current = null;
        disposeQueryClient(queryClient);
      }, 0);
    };
  }, [queryClient]);

  return <Provider client={queryClient}>{children}</Provider>;
}

/**
 * Wraps children in a `QueryClientProvider` keyed by `(tenantId, userId, roles,
 * permissions, sessionSource)`. Always constructs a fresh `QueryClient` with a
 * fresh `QueryCache` via `createCuraQueryClient()` on every identity change and
 * disposes the prior client asynchronously after unmount.
 */
export function ScopedQueryClientProvider(props: ScopedQueryClientProviderProps): ReactNode {
  const { identity, Provider = QueryClientProvider, children } = props;
  const scopeKey = queryCacheScopeKey(identity);

  return (
    <ScopedQueryClientBoundary key={scopeKey} Provider={Provider}>
      {children}
    </ScopedQueryClientBoundary>
  );
}
