/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Private files and the counted upload.

import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, files, PIECE, uploadBlobCounted } from "../src/index.ts";

const root = mkdtempSync(join(tmpdir(), "hmu-private-"));

describe("private files", () => {
  test("a save is whole, owner-only, in a private directory", () => {
    const dir = join(root, "a", "b");
    files.save(dir, "login.json", JSON.stringify({ token: "t" }));
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "login.json")).mode & 0o777).toBe(0o600);
    expect(files.loadJson(dir, "login.json")).toEqual({ token: "t" });
    files.save(dir, "login.json", "{}");
    expect(files.loadJson(dir, "login.json")).toEqual({});
    expect(readdirSync(dir)).toEqual(["login.json"]);
  });

  test("a staged body left uncommitted goes, and the target stays", () => {
    const dir = join(root, "s");
    files.save(dir, "f", "old");
    let tmp = "";
    {
      using s = files.stage(dir, "f", "new");
      tmp = s.tmp;
      expect(existsSync(tmp)).toBe(true);
    }
    expect(existsSync(tmp)).toBe(false);
    expect(readFileSync(join(dir, "f"), "utf8")).toBe("old");
    expect(readdirSync(dir)).toEqual(["f"]);
  });

  test("missing, damaged and removed files", () => {
    const dir = join(root, "m");
    expect(files.loadJson(dir, "none")).toBeUndefined();
    files.save(dir, "bad", "{");
    expect(() => files.loadJson(dir, "bad")).toThrow(/is damaged/);
    files.remove(dir, "bad");
    files.remove(dir, "bad");
    expect(existsSync(join(dir, "bad"))).toBe(false);
  });

  test("a symlink in place of the target is replaced, never written through", () => {
    const dir = join(root, "l");
    files.createDir(dir);
    const outside = join(root, "outside");
    files.save(root, "outside", "keep");
    symlinkSync(outside, join(dir, "f"));
    files.save(dir, "f", "mine");
    expect(readFileSync(outside, "utf8")).toBe("keep");
    expect(lstatSync(join(dir, "f")).isFile()).toBe(true);
    expect(readFileSync(join(dir, "f"), "utf8")).toBe("mine");
  });
});

describe("counted upload", () => {
  let got = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      got = (await req.arrayBuffer()).byteLength;
      return Response.json({ sha256: "x", size: got });
    },
  });
  afterAll(() => server.stop(true));

  test("progress grows piece by piece up to the whole content", async () => {
    const c = new Client(`http://127.0.0.1:${server.port}`).withToken("t");
    const content = new Uint8Array(PIECE * 2 + 10);
    const seen: number[] = [];
    const reply = await uploadBlobCounted(c, "p", "x", content, "application/octet-stream", (n) =>
      seen.push(n),
    );
    expect(reply).toEqual({ sha256: "x", size: content.length });
    expect(got).toBe(content.length);
    expect(seen).toEqual([PIECE, PIECE * 2, PIECE * 2 + 10]);
  });
});
