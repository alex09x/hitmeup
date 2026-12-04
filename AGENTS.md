# AGENTS.md

Rules for coding agents that work on hitmeup, the TypeScript rewrite of the
Rust version of hitmeup (the Rust code stays the reference until this one
replaces it).

## Tools

- Runtime, package manager and test runner: Bun (see `bun --version`, 1.4.5).
  `bun install`, `bun test`, `bun run check` (tsc -b and Biome).
- No Node, npm or yarn. No other test runner.
- Run the tests of the package you changed while you work:
  `bun test packages/store`. The full suite is the final gate.
- Before you stop, when the change is complete: format and lint the files
  you changed, once: `bunx biome check --write FILE...`. The final check
  (`bun run check`) fails on code that Biome would format in another way,
  and a result that fails it is not kept.

## The rewrite

- Same behaviour as the Rust code, module by module. Read the Rust module
  first and port its rules, its error codes and its tests with it.
- Not a line-by-line translation: write it the way TypeScript code is
  written. The usual tools, which contributors know:
  - zod for every wire shape and its limits: one schema gives the type and
    the check (no hand-written `validate()`); error texts stay the Rust ones;
  - Hono for HTTP on Bun, with zod validation of requests;
  - bun:sqlite with the same SQL schema files, no ORM;
  - commander for the CLI;
  - @simplewebauthn/server (pinned to an exact version) for the passkey
    ceremonies; passkeys are stored in the webauthn-rs JSON the Rust server
    wrote, and converted at the edge;
  - bun:test for tests; plain objects and functions over classes, except
    where a class is the plain choice (an error type).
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

## Commits

Every commit message is in English: the subject and the body, whatever
language the request or the card it comes from is in. Do not put tool
signatures (`Co-Authored-By`, `Generated with`) in commit messages.
