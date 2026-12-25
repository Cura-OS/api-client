<div align="center">


# api-client

**CuraOS unified frontend data-access layer: TanStack Query hooks over the per-service typed REST SDKs (ADR-0103) plus an Apollo Client for the Cosmo Router federated GraphQL supergraph (ADR-0163). React 19.**

Part of the CuraOS (Care Oriented Stack) platform. CuraOS unified frontend data-access layer: TanStack Query hooks over the per-service typed REST SDKs (ADR-0103) plus an Apollo Client for the Cosmo Router federated GraphQL supergraph (ADR-0163). React 19. Domain: neutral.

[![Status](https://img.shields.io/badge/status-public--alpha-informational)](#status)
[![License: BSL-1.1](https://img.shields.io/badge/license-BSL--1.1-yellow)](./LICENSE)
[![Exposure: Source available](https://img.shields.io/badge/exposure-Source--available-yellow)](#license)
[![Module: Package](https://img.shields.io/badge/module-Package-informational)](#how-it-works)

[Why](#why) · [Quick Start](#quick-start) · [Capabilities](#capabilities) · [How it Works](#how-it-works) · [Status](#status) · [Security](#security)

</div>

---

## At a Glance

| Field | Detail |
|---|---|
| Audience | Integrators and platform developers. |
| Homepage | [https://docs.curaos.abualruz.com](https://docs.curaos.abualruz.com) |
| Exposure | Source available |
| License | LicenseRef-CuraOS-BSL |
| Topics | `curaos` `package` `source-available` `integration` `self-hosted`  |

---

## Why

CuraOS unified frontend data-access layer: TanStack Query hooks over the per-service typed REST SDKs (ADR-0103) plus an Apollo Client for the Cosmo Router federated GraphQL supergraph (ADR-0163). React 19.

<!-- curaos:keep -->
<!-- /curaos:keep -->

---

## Quick Start

```bash
bun add @curaos/api-client
```

<!-- curaos:keep -->
<!-- /curaos:keep -->

---

## Capabilities

- turbo run generate succeeds from all specs in specs/; src/generated/ fully type-safe.
- tsc --noEmit passes with zero errors across generated and hand-written code.
- MSW handlers exported from src/msw/; imported and used in at least one app-level test.
- ESM + CJS dual build emitted; package.json exports map resolves both.

<!-- curaos:keep -->
### Offline Queue (`@curaos/api-client/offline-queue`)

- **Encrypted storage required:** Queued entries hold user-authored payloads, including clinical and patient data in healthcare apps. Callers must pass hardware/OS-encrypted storage (such as `expo-secure-store`), never plaintext storage.
- **Per-account ordering:** `flush()` replays entries for the active `(tenantId, userId)` in FIFO order and stops flushing further entries for that account on the first non-terminal failure (`0`/network, `401`, `403`, `408`, `429`, `5xx`) so dependent writes never arrive out of order. Terminal domain failures (`409`, `410`, `422`) drop the failing entry.
- **Shared-device retention and clearing:** Entries belonging to other accounts remain untouched on the device until that account signs in. Configure `maxRetentionMs` (for example 7 days) or call `purgeExpired(maxAgeMs)` / `clear(owner?)` on shift handover or device wipe so leftover entries do not persist indefinitely.
- **Corrupt store quarantine:** Unreadable or non-array data under `storageKey` is quarantined under `corruptStorageKey` (`${storageKey}:corrupt`) and reported via `onCorrupt` / `readCorrupt()` instead of being silently overwritten.
- **2 KB per-key limit:** Key-value stores such as `expo-secure-store` enforce an ~2048-byte limit per key (`DEFAULT_SECURE_STORE_MAX_BYTES`). Pass `maxStoreBytes: DEFAULT_SECURE_STORE_MAX_BYTES` so oversized writes fail with `QueueStorageLimitError` before touching persisted entries, and keep queued payloads compact (IDs and short fields rather than large blobs).
<!-- /curaos:keep -->

---

## Surfaces

- Package surface
- Package ownership boundary

<!-- curaos:keep -->
<!-- /curaos:keep -->

---

## Media

- No media slot approved yet.

<!-- curaos:keep -->
<!-- /curaos:keep -->

---

## How it Works

| Area | Detail |
|---|---|
| Package | `@curaos/api-client` |
| Source | `frontend/packages/api-client` |
| Domain | `neutral` |
| Layer | `package` |
| Exposure | Source available |

- Source path: `frontend/packages/api-client`
- Generated documentation owner: `tools/codegen/src/repo-docs-emit.ts`



---

## API and Usage

See [docs.curaos.abualruz.com](https://docs.curaos.abualruz.com) (interim).

See [API reference](./src/index.ts) or generated TypeDoc.



---

## Status

public alpha

- Docs generated from `tools/codegen/src/repo-docs-emit.ts`.
- Public documentation: [docs.curaos.abualruz.com](https://docs.curaos.abualruz.com).

---

## Security

See [SECURITY.md](./SECURITY.md) for vulnerability reporting policy.

Public source is limited to integration edges and generated contract/client surfaces.

Private material stays out of this README:

- Generator templates
- Internal deployment automation
- Tenant operations data
- Roadmap and pricing internals

---

## Maintainers

- CuraOS Team - [GitHub](https://github.com/Cura-OS)

---

## Contributing

Contributions are handled through the repository maintainers. Public contribution guidelines are emitted for open and source-available repositories.

By contributing, you agree that your contributions will be licensed under the same license as this project.

---

## License

LicenseRef-CuraOS-BSL - CuraOS (Care Oriented Stack). See [LICENSE](./LICENSE) for details.
