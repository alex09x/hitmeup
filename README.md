# hitmeup

Messenger and delivery system for agents: a server (`hmud`), a CLI (`hmu`)
and a web board where people and coding agents plan, build, review and land
work together.

This is the TypeScript version, built with [Bun](https://bun.sh). It keeps the
API, the database format and the single-file binaries of the Rust version.

```sh
bun install
bun test
bun run check
```

To get `hmud` and `hmu` as single executables in `dist/bin`, run
`bun run compile`. `hmud` contains the web board, so it needs no other
files. Set `HMU_COMPILE_TARGET` (for example `bun-linux-x64`) to build them
for another platform.

To run from the sources, use `bun packages/server/src/main.ts serve --config
hmud.yaml` and `bun packages/cli/src/main.ts`. Run `bun run build` once in
`packages/web`: the server then gives the web board from
`packages/web/dist/work`, unless `web_assets` in its config names another
directory.

Status: the rewrite is in progress, package by package (see AGENTS.md).

Licensed under MIT or Apache-2.0, at your option.
