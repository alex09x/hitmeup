/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A local stand-in for https://github.com as git sees it: an https git server
// (git http-backend behind Bun.serve, a self-signed certificate for
// github.com) that wants one Basic login, and a CONNECT proxy that sends
// github.com:443 to it. A test points a repository at them with the
// repository's own `http.proxy` and `http.sslCAInfo`, never the owner's
// config; the address stays https://github.com/OWNER/NAME.git, so the
// `credential.https://github.com.helper` option applies as it does for real.
// Also a fake `gh` that serves git credentials and records its calls.

import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { join } from "node:path";

export interface GithubHttps {
  /** The `http.proxy` value for the repository under test. */
  proxy: string;
  /** The `http.sslCAInfo` value (the certificate of the server). */
  ca: string;
  stop: () => void;
}

/** Serve the bare repositories under `root` (`root/owner/name.git`) to `user` with `token`. */
export function githubHttps(
  dir: string,
  root: string,
  user: string,
  token: string,
  anonymousRead = false,
): GithubHttps {
  const key = join(dir, "key.pem");
  const ca = join(dir, "cert.pem");
  const made = spawnSync("openssl", [
    ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2"],
    ...["-keyout", key, "-out", ca, "-subj", "/CN=github.com"],
    ...["-addext", "subjectAltName=DNS:github.com"],
  ]);
  if (made.status !== 0) throw new Error(`openssl: ${made.stderr}`);
  const want = `Basic ${btoa(`${user}:${token}`)}`;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    tls: { cert: readFileSync(ca, "utf8"), key: readFileSync(key, "utf8") },
    async fetch(req) {
      const url = new URL(req.url);
      // A public repository: anyone reads, only a push needs the login.
      const push = url.pathname.endsWith("git-receive-pack") || url.search.includes("receive-pack");
      if (req.headers.get("authorization") !== want && !(anonymousRead && !push))
        return new Response("login needed", {
          status: 401,
          headers: { "WWW-Authenticate": 'Basic realm="github"' },
        });
      const body = new Uint8Array(await req.arrayBuffer());
      const cgi = Bun.spawn(["git", "http-backend"], {
        env: {
          PATH: process.env.PATH ?? "",
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: "1",
          REQUEST_METHOD: req.method,
          PATH_INFO: url.pathname,
          QUERY_STRING: url.search.slice(1),
          CONTENT_TYPE: req.headers.get("content-type") ?? "",
          CONTENT_LENGTH: String(body.length),
          HTTP_CONTENT_ENCODING: req.headers.get("content-encoding") ?? "",
          REMOTE_USER: user,
          REMOTE_ADDR: "127.0.0.1",
        },
        stdin: body,
        stdout: "pipe",
        stderr: "ignore",
      });
      const out = Buffer.from(await new Response(cgi.stdout).arrayBuffer());
      const cut = out.indexOf("\r\n\r\n");
      const headers = new Headers();
      let status = 200;
      for (const line of out.subarray(0, cut).toString().split("\r\n")) {
        const [name = "", ...rest] = line.split(": ");
        if (name === "Status") status = Number.parseInt(rest.join(": "), 10);
        else headers.set(name, rest.join(": "));
      }
      return new Response(out.subarray(cut + 4), { status, headers });
    },
  });
  const proxy = createServer((client) => {
    client.once("data", (head) => {
      if (!head.toString().startsWith("CONNECT github.com:443 ")) {
        client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        return;
      }
      const up = connect(server.port ?? 0, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection established\r\n\r\n");
        client.pipe(up);
        up.pipe(client);
      });
      up.on("error", () => client.destroy());
      client.on("error", () => up.destroy());
    });
  });
  proxy.listen(0, "127.0.0.1");
  const port = (proxy.address() as { port: number }).port;
  return {
    proxy: `http://127.0.0.1:${port}`,
    ca,
    stop: () => {
      proxy.close();
      void server.stop(true);
    },
  };
}

/**
 * A fake `gh`: `auth git-credential get` answers with `token` (or fails when it is
 * undefined); every call is appended to `calls`, with the HOME it ran with.
 */
export function fakeGhCredential(dir: string, token: string | undefined, calls: string): string {
  const path = join(dir, "gh");
  const serve =
    token === undefined
      ? 'echo "not logged in" >&2\nexit 1'
      : `printf 'username=x-access-token\\npassword=%s\\n' ${token}`;
  writeFileSync(
    path,
    `#!/bin/sh
echo "$* HOME=$HOME" >> '${calls}'
[ "$1 $2" = "auth git-credential" ] || exit 2
[ "$3" = get ] || exit 0
cat > /dev/null
${serve}
`,
  );
  chmodSync(path, 0o755);
  return path;
}
