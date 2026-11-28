# AGENTS.md

Rules for coding agents that work on hitmeup-ts, the TypeScript rewrite of
hitmeup (the Rust code is in ../hitmeup.sh and stays the reference).

## Tools

- Runtime, package manager and test runner: Bun (see `bun --version`, 1.4.5).
  `bun install`, `bun test`, `bun run check` (tsc -b and Biome).
- No Node, npm or yarn. No other test runner.
- Run the tests of the package you changed while you work:
  `bun test packages/store`. The full suite is the final gate.

## The rewrite

- Same behaviour as the Rust code, module by module. Read the Rust module
  first and port its rules, its error codes and its tests with it.
- Same API v1: the same routes, JSON shapes and error codes, so the web UI
  and the Rust `hmu` keep working against the TypeScript server.
- Same database files: the SQLite schema and migrations are copied as they
  are (bun:sqlite), so a server can open the data a Rust server wrote.
- `hmud` and `hmu` ship as single files: `bun build --compile`.

## Packages

| Package | Rust crate | What |
|---|---|---|
| packages/proto | hitmeup-proto | wire types, limits, validation |
| packages/client | hitmeup-client | the HTTP client of the API |
| packages/store | hitmeup-store | SQLite schema, migrations, queries |
| packages/server | hitmeup-server | hmud: HTTP API, stream, federation, work board, web UI |
| packages/cli | hmu | the CLI, the worker, the runner, the queue |

## Source files

- Strict TypeScript; no `any` unless a comment says why.
- Keep each source file at 400 lines or fewer.
- Start each new source file with the project header (copy it from
  packages/proto/src/index.ts).
- No tool signatures (`Co-Authored-By`, `Generated with`) in commits or files.
