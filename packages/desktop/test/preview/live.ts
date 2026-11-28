/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The window in a browser against a real server: a test hmud with alex
// signed in as a desktop owning project `shop` (and bob, a member, saying
// something in #all), the real network process (src/net/main.ts) on that
// sign-in, and the shell's preload played over a WebSocket. For looking at
// every board as it is; not part of the app. Serves on PREVIEW_HOST:PREVIEW_PORT
// (127.0.0.1:8471) for SECONDS (300); on an address that is not loopback,
// only over TLS (PREVIEW_CERT, PREVIEW_KEY) and with the token it says at
// start (guard.ts). Bob says more with
// `curl -X POST -H 'hmu-preview: 1' 'http://127.0.0.1:PORT/say?text=…'`
// (off loopback: `https://HOST:PORT/say?text=…&t=TOKEN`).

import { join } from "node:path";
import { messages } from "@hitmeup/client";
import { startTestHmud } from "@hitmeup/server/src/testing.ts";
import type { Subprocess } from "bun";
import { cli, desktopOf } from "../server-support.ts";
import { PreviewGuard, previewCommand, previewTls } from "./guard.ts";

const host = process.env.PREVIEW_HOST ?? "127.0.0.1";
const guard = new PreviewGuard(host);
// Off loopback the token crosses the network: only over TLS (PREVIEW_CERT and PREVIEW_KEY, PEM
// files, read and checked here, before anything starts).
const tls = previewTls(guard, process.env.PREVIEW_CERT, process.env.PREVIEW_KEY);
if (tls instanceof Error) {
  console.error(`live preview: ${tls.message}`);
  process.exit(2);
}

const here = import.meta.dir;
const assets = join(here, "../../assets");
const srv = startTestHmud();
const alex = await desktopOf(srv, "alex", "shop");
const bob = srv.createAccount("bob");
srv.addProjectMember(alex.pid, bob, "member");
const bobCli = await cli(srv, bob);
await messages.send(bobCli, alex.pid, { chat: "#all", body: "Release **2.4** is cut." });
await messages.send(bobCli, alex.pid, { chat: "dm:@alex", body: "@alex can you check `arm64`?" });

const build = async (entry: string) => {
  const r = await Bun.build({ entrypoints: [entry], target: "browser", format: "iife" });
  if (!r.success) throw new AggregateError(r.logs, `${entry} did not build`);
  return (await r.outputs[0]?.text()) ?? "";
};
const ui = await build(join(here, "../../src/ui/main.ts"));
// The preload's API over a WebSocket to this server, which runs the network process.
const shim = `(() => {
  const ws = new WebSocket(location.origin.replace(/^http/, "ws") + "/net" + location.search);
  // Lines are held until the page listens, as the shell does (src/shell/gate.ts).
  const out = []; const subs = []; const held = [];
  ws.onopen = () => { for (const l of out.splice(0)) ws.send(l); };
  ws.onmessage = (m) => { if (subs.length === 0) held.push(String(m.data)); for (const f of subs) f(String(m.data)); };
  globalThis.hitmeup = {
    send: (l) => (ws.readyState === 1 ? ws.send(l) : out.push(l)),
    onLine: (f) => { subs.push(f); for (const l of held.splice(0)) f(l); },
    openUrl: async (u) => console.log("open", u),
    copy: async (t) => console.log("copy", t),
    pickFile: async () => undefined,
  };
})();`;
const page = `<!doctype html><html><head><meta charset="utf-8"><title>hitmeup</title>
<link rel="stylesheet" href="style.css"><link rel="stylesheet" href="desk.css"><link rel="stylesheet" href="boards.css"></head>
<body><div class="starting">hitmeup</div><script src="shim.js"></script><script src="ui.js"></script></body></html>`;
const js = { "content-type": "text/javascript" };

const nets = new Map<unknown, Subprocess<"pipe", "pipe", "inherit">>();
const server = Bun.serve({
  hostname: host,
  ...(tls === undefined ? {} : { tls }),
  port: Number(process.env.PREVIEW_PORT ?? 8471),
  fetch(req, s) {
    const path = new URL(req.url).pathname;
    const no = new Response("no", { status: 403 });
    if (path === "/net") {
      if (!guard.ownPage(req)) return no;
      return s.upgrade(req) ? undefined : new Response("no", { status: 400 });
    }
    if (path === "/" && !guard.allows(req)) return no;
    if (path === "/say" && !guard.maySay(req)) return no;
    if (path === "/")
      return new Response(page, {
        // Its address may carry the token: never named to the next request, never in a cache
        // (the browser's history still has it, as any address it opened).
        headers: {
          "content-type": "text/html",
          "referrer-policy": "no-referrer",
          "cache-control": "no-store",
          // Never in another site's frame, which could hide or disguise what it clicks.
          "content-security-policy": "frame-ancestors 'none'",
        },
      });
    if (path === "/ui.js") return new Response(ui, { headers: js });
    if (path === "/shim.js") return new Response(shim, { headers: js });
    if (/^\/(style|desk|boards)\.css$/.test(path))
      return new Response(Bun.file(join(assets, path.slice(1))));
    if (path === "/say") {
      const text = new URL(req.url).searchParams.get("text") ?? "hello";
      return messages
        .send(bobCli, alex.pid, { chat: "#all", body: text })
        .then(() => new Response("said"))
        .catch((e) => new Response(String(e), { status: 500 }));
    }
    return new Response("not here", { status: 404 });
  },
  websocket: {
    open(ws) {
      const net = Bun.spawn([process.execPath, join(here, "../../src/net/main.ts")], {
        env: { ...process.env, HITMEUP_DESKTOP_DIR: alex.dir },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "inherit",
      });
      nets.set(ws, net);
      void (async () => {
        let buf = "";
        const reader = net.stdout.pipeThrough(new TextDecoderStream()).getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          buf += value;
          for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
            ws.send(buf.slice(0, nl));
            buf = buf.slice(nl + 1);
          }
        }
      })();
    },
    message(ws, line) {
      // One command a message, of those the preview uses: never a path of this machine (a CA file
      // staged, a sign-in's) nor the sign-in itself.
      const one = previewCommand(String(line));
      if (one === undefined) return;
      const net = nets.get(ws);
      net?.stdin.write(`${one}\n`);
      void net?.stdin.flush();
    },
    close(ws) {
      nets.get(ws)?.kill();
      nets.delete(ws);
    },
  },
});
// The token is said once, here, with the address it opens (on every address: this machine's own
// name or address goes in its place).
const wildcard = host === "0.0.0.0" || host === "::" || host === "[::]";
const hint = wildcard ? " (put this machine's address in place of the host)" : "";
const opens = guard.token === undefined ? `${server.url}` : `${server.url}?t=${guard.token}${hint}`;
console.log(`live preview on ${opens}`);
await Bun.sleep(Number(process.env.SECONDS ?? 300) * 1000);
for (const n of nets.values()) n.kill();
server.stop(true);
await srv.stop();
process.exit(0);
