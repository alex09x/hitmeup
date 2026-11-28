/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import { watch } from "node:fs";
import { mkdir, readdir, rename, unlink } from "node:fs/promises";
import { extname, join, relative, resolve } from "node:path";

const source = resolve(import.meta.dir, "assets/work");
const args = Bun.argv.slice(2);
const watchMode = args.includes("--watch");
const output = resolve(args.find(arg => arg !== "--watch") ?? join(import.meta.dir, "dist/work"));
const within = (parent: string, child: string) => !relative(parent, child).split("/").includes("..");
if (within(source, output) || within(output, source)) throw Error("Choose an output directory separate from assets/work.");

const publicName = (name: string) => name.replace(/\.(?:ts|js)$/, ".mjs");
let previous = new Set<string>();
async function build() {
  const files = (await readdir(source, {withFileTypes: true})).filter(f => f.isFile()).map(f => f.name).sort();
  const names = new Set(files.map(publicName));
  if (files.length !== names.size) throw Error("Two web sources have the same public name.");
  const modules = files.filter(f => [".mjs",".js",".ts"].includes(extname(f)));
  const assets = new Map<string, Blob>();
  if (modules.length) {
    const result = await Bun.build({
      entrypoints: modules.map(f => join(source, f)), root: source,
      target: "browser", format: "esm", external: ["*"], naming: "[name].mjs",
    });
    if (!result.success) throw new Error(result.logs.map(log => log.message).join("\n"));
    for (const artifact of result.outputs) assets.set(artifact.path.replace(/^\.\//, ""), artifact);
  }
  for (const f of files) if (!modules.includes(f)) assets.set(f, Bun.file(join(source, f)));
  if (assets.size !== names.size || [...assets.keys()].some(f => !names.has(f))) throw Error("Unexpected build output.");
  await mkdir(output, {recursive:true});
  for (const [name, bytes] of assets) {
    const path = join(output, name);
    const tmp = path + "." + crypto.randomUUID() + ".tmp";
    try { await Bun.write(tmp, bytes); await rename(tmp, path); }
    finally { await unlink(tmp).catch(e => { if (e.code !== "ENOENT") throw e; }); }
  }
  for (const name of previous) if (!names.has(name)) {
    await unlink(join(output, name)).catch(e => { if (e.code !== "ENOENT") throw e; });
  }
  previous = names;
  console.log("Built", assets.size, "web assets in", output);
}

if (watchMode) {
  let changed = false, running = false;
  async function refresh() {
    changed = true;
    if (running) return;
    running = true;
    do {
      changed = false;
      try { await build(); } catch (error) { console.error(error); }
    } while (changed);
    running = false;
  }
  watch(source, refresh);
  await refresh();
} else {
  await build();
}
