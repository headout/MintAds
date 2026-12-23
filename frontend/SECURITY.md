# Security — dependency advisories

This file records reviewed dependency vulnerabilities and the decisions taken,
so scanner findings on the frontend toolchain have a documented rationale.

Last reviewed: **2026-12-23** · `vite@6.4.6`, `vitest@4.1.12`

## Threat-model context

`vite` and `vitest` are **dev/test-only `devDependencies`**. They are build and
test tooling and are **not shipped in the production bundle** (the deploy
artifact is static HTML/JS/CSS).

The Vite dev server is **localhost-only**: `vite.config.ts` sets no `host` and
`"dev": "vite"` passes no `--host`. Keep it that way: most Vite advisories need
the dev server to be reachable from the network.

---

## Resolved by upgrading

| Package | Advisory | Fixed in | Installed |
|---|---|---|---|
| vite | GHSA-4w7w-66w2-5vf9 | 6.4.2 | 6.4.6 |
| vite | GHSA-fx2h-pf6j-xcff (CVE-2026-53571) | 6.4.3 | 6.4.6 |
| vite | GHSA-v6wh-96g9-6wx3 | 6.4.3 | 6.4.6 |
| esbuild (via vite) | GHSA-67mh-4wv8-2f99 | 0.25.0 | 0.25.12 |
| vitest | GHSA-5xrq-8626-4rwp (CVE-2026-47429) | 3.2.6 | 4.1.12 |
| vitest | GHSA-82fw-gwwq-j7x9 | 4.1.11 | 4.1.12 |
| tinypool (via vitest) | GHSA-5gmw-xhrv-c9v3, GHSA-85c8-ppgw-ccpr | 2.1.2 | removed (vitest 4 does not use it) |

The esbuild and vitest advisories were previously accepted as dev-only risks.
Those exceptions are no longer needed.

## Still open

`npm audit` reports no critical advisories. High and moderate advisories remain
in other packages, including `react-router`, `jsdom` and `postcss`. They have not
been reviewed here; no risk has been accepted for them.
