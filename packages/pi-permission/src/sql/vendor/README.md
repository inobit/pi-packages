# Vendored SQL parser assets

This directory contains unmodified upstream runtime assets plus minimal wrappers,
kept in the package so the permission extension has no runtime npm dependencies.

- `omni/`: bytebase/dbhub Omni parser prebuilt assets (v2.9.0, commit `4776bfd`).
  `adapter.wasm`, `wasm_exec.cjs` and `NOTICES` are copied verbatim from the
  `omni-assets` release archive pinned by DBHub's `omni/prebuilt.json`.
- `libpg-query/`: `libpg-query` 18.2.4 (`wasm/libpg-query.js`,
  `wasm/libpg-query.wasm`, `LICENSE`). `index.cjs` is the upstream
  `wasm/index.cjs` with the unused runtime re-export of `@pgsql/types`
  removed; `index.d.cts` is a minimal type declaration.
- `DBHUB-LICENSE`: MIT license for the DBHub source adapted under `src/sql/`.

The SQL statement classification code under `src/sql/` is adapted from
DBHub v2.9.0 (`4776bfd`) under the MIT license; see `DBHUB-LICENSE`.
