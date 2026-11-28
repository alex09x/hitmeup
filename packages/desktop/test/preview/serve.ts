/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Serve the window's preview (page.ts before the window's own page) on
// `PREVIEW_HOST:PREVIEW_PORT` (127.0.0.1:8470 by default) for SECONDS (120).

import { join } from "node:path";

const here = import.meta.dir;
const assets = join(here, "../../assets");
const build = async (entry: string) => {
  const r = await Bun.build({ entrypoints: [entry], target: "browser", format: "iife" });
  if (!r.success) throw new AggregateError(r.logs, `${entry} did not build`);
  return (await r.outputs[0]?.text()) ?? "";
};
const ui = await build(join(here, "../../src/ui/main.ts"));
const fake = await build(join(here, "page.ts"));
const page = `<!doctype html><html><head><meta charset="utf-8"><title>hitmeup</title>
<link rel="stylesheet" href="style.css"><link rel="stylesheet" href="desk.css"><link rel="stylesheet" href="boards.css"></head>
<body><div class="starting">hitmeup</div><script src="fake.js"></script><script src="ui.js"></script></body></html>`;
const server = Bun.serve({
  hostname: process.env.PREVIEW_HOST ?? "127.0.0.1",
  port: Number(process.env.PREVIEW_PORT ?? 8470),
  fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/") return new Response(page, { headers: { "content-type": "text/html" } });
    if (path === "/ui.js")
      return new Response(ui, { headers: { "content-type": "text/javascript" } });
    if (path === "/fake.js")
      return new Response(fake, { headers: { "content-type": "text/javascript" } });
    if (/^\/(style|desk|boards)\.css$/.test(path))
      return new Response(Bun.file(join(assets, path.slice(1))));
    return new Response("not here", { status: 404 });
  },
});
console.log(`preview on ${server.url}`);
await Bun.sleep(Number(process.env.SECONDS ?? 120) * 1000);
server.stop(true);
