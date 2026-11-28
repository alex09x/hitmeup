/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `bun run build` in packages/desktop: the app in dist/app, ready for
// `electron dist/app` or a packager. The page (ui.js, index.html,
// style.css), the shell (main.js, preload.js; Electron's main process, Node)
// and the network process compiled to one executable (hitmeup-net, Bun). Set
// HMU_COMPILE_TARGET (for example bun-darwin-arm64) to compile the network
// process for another platform.

import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const here = import.meta.dir;
const out = join(here, "dist", "app");
mkdirSync(out, { recursive: true });

async function bundle(
  entry: string,
  target: "browser" | "node",
  format: "iife" | "cjs",
  name: string,
) {
  const r = await Bun.build({
    entrypoints: [join(here, entry)],
    target,
    format,
    minify: true,
    external: target === "node" ? ["electron"] : [],
  });
  if (!r.success) {
    for (const l of r.logs) console.error(l);
    throw new Error(`${entry} did not build`);
  }
  const [first] = r.outputs;
  if (first === undefined) throw new Error(`${entry} gave nothing`);
  writeFileSync(join(out, name), await first.text());
}

await bundle("src/ui/main.ts", "browser", "iife", "ui.js");
await bundle("src/shell/main.ts", "node", "cjs", "main.js");
await bundle("src/shell/preload.ts", "node", "cjs", "preload.js");
for (const f of ["index.html", "style.css", "desk.css", "boards.css"])
  copyFileSync(join(here, "assets", f), join(out, f));
const pkg = {
  name: "hitmeup",
  productName: "hitmeup",
  version: "0.1.0",
  main: "main.js",
  private: true,
};
writeFileSync(join(out, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);

const exe =
  process.platform === "win32" && !process.env.HMU_COMPILE_TARGET
    ? "hitmeup-net.exe"
    : "hitmeup-net";
const args = [
  "build",
  "--compile",
  "--minify",
  join(here, "src/net/main.ts"),
  "--outfile",
  join(out, exe),
];
if (process.env.HMU_COMPILE_TARGET) args.push(`--target=${process.env.HMU_COMPILE_TARGET}`);
const c = Bun.spawnSync([process.execPath, ...args], { stdout: "inherit", stderr: "inherit" });
if (!c.success) throw new Error("the network process did not compile");
console.log(`Built the desktop app in ${out}`);
