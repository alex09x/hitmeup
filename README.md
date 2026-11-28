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

Status: the rewrite is in progress, package by package (see AGENTS.md).

Licensed under MIT or Apache-2.0, at your option.
