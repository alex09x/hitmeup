/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Name check: scans the files of the repository for words of a closed list
// (kept outside the repository) and for private addresses and home paths.
// HMU_NAME_LIST_FILE is the path of a list file, HMU_NAME_LIST holds the words
// (one on a line or separated by commas). With neither, only the generic
// checks run. A closed-list hit never prints the word.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type AllowEntry = { file: string; pattern: "ipv4" | "home-path"; reason: string };
export type Hit = { file: string; line: number; kind: "closed-list" | "ipv4" | "home-path" };

const OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const PRIVATE_IPV4 = new RegExp(
  `(?<![\\d.])(?:10\\.${OCTET}|172\\.(?:1[6-9]|2\\d|3[01])|192\\.168)\\.${OCTET}\\.${OCTET}(?![\\d])`,
);
const HOME_PATH = /(?<![\w.~-])\/(?:Users|home)\//;
const SKIP_DIRS = new Set([".git", "node_modules", ".tsbuild", "dist"]);

export function parseWords(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((w) => w.trim().toLowerCase())
    .filter((w) => w !== "" && !w.startsWith("#"));
}

export function loadWords(env: Record<string, string | undefined>): string[] {
  const words: string[] = [];
  const path = env.HMU_NAME_LIST_FILE;
  if (path) words.push(...parseWords(readFileSync(path, "utf8")));
  if (env.HMU_NAME_LIST) words.push(...parseWords(env.HMU_NAME_LIST));
  return words;
}

// The number of leading lines that are the author/contact header comment: the
// first comment counts only when it has a Contact: or Author: line.
export function headerLength(lines: string[]): number {
  const n = commentLength(lines);
  const block = lines.slice(0, n).join("\n");
  return /^[\s/*#]*(?:Contact|Author):/im.test(block) ? n : 0;
}

// Code that follows the closing `*/` of a block header on the same line.
export function headerTail(lines: string[], n: number): string {
  if (n === 0) return "";
  const first = lines[lines[0]?.startsWith("#!") ? 1 : 0]?.trimStart() ?? "";
  if (!first.startsWith("/*")) return "";
  const last = lines[n - 1] ?? "";
  const end = last.indexOf("*/");
  return end < 0 ? "" : last.slice(end + 2);
}

function commentLength(lines: string[]): number {
  let i = 0;
  if (lines[0]?.startsWith("#!")) i = 1;
  const first = lines[i]?.trimStart() ?? "";
  if (first.startsWith("/*")) {
    for (let j = i; j < lines.length; j++) if (lines[j]?.includes("*/")) return j + 1;
    return i;
  }
  const marker = first.startsWith("//") ? "//" : first.startsWith("#") ? "#" : "";
  if (marker === "") return i;
  let j = i;
  while (j < lines.length && lines[j]?.trimStart().startsWith(marker)) j++;
  return j;
}

function listFiles(root: string): string[] {
  const tracked = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: root });
  if (tracked.exitCode === 0) {
    return tracked.stdout.toString().split("\0").filter(Boolean);
  }
  // No usable Git history (a plain copy of the tree): walk the folder.
  const out: string[] = [];
  for (const f of new Bun.Glob("**/*").scanSync({ cwd: root, dot: true, onlyFiles: true })) {
    if (!f.split("/").some((p) => SKIP_DIRS.has(p))) out.push(f);
  }
  return out.sort();
}

function allowed(allow: AllowEntry[], file: string, kind: string): boolean {
  return allow.some((a) => a.pattern === kind && new Bun.Glob(a.file).match(file));
}

export function scan(root: string, words: string[], allow: AllowEntry[]): Hit[] {
  const hits: Hit[] = [];
  for (const file of listFiles(root)) {
    const path = join(root, file);
    if (!existsSync(path)) continue;
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    if (text.includes("\0")) continue;
    const lines = text.split("\n");
    const start = headerLength(lines);
    const tail = headerTail(lines, start);
    for (let n = tail.trim() === "" ? start : start - 1; n < lines.length; n++) {
      const line = n === start - 1 ? tail : (lines[n] ?? "");
      const lower = line.toLowerCase();
      if (words.some((w) => lower.includes(w))) hits.push({ file, line: n + 1, kind: "closed-list" });
      if (PRIVATE_IPV4.test(line) && !allowed(allow, file, "ipv4")) {
        hits.push({ file, line: n + 1, kind: "ipv4" });
      }
      if (HOME_PATH.test(line) && !allowed(allow, file, "home-path")) {
        hits.push({ file, line: n + 1, kind: "home-path" });
      }
    }
  }
  return hits;
}

export function loadAllow(path: string): AllowEntry[] {
  const list = JSON.parse(readFileSync(path, "utf8")) as AllowEntry[];
  for (const a of list) {
    if (!a.file || !a.pattern || !a.reason) throw new Error("allowlist entry needs file, pattern, reason");
  }
  return list;
}

export function main(root: string, env: Record<string, string | undefined>): number {
  const words = loadWords(env);
  if (words.length === 0) console.log("name-check: no closed list configured; generic checks only");
  const allowPath = join(root, "scripts/name-check-allow.json");
  const hits = scan(root, words, existsSync(allowPath) ? loadAllow(allowPath) : []);
  for (const h of hits) console.log(`${h.file}:${h.line}: ${h.kind} hit`);
  if (hits.length > 0) console.log(`name-check: ${hits.length} hit(s)`);
  return hits.length > 0 ? 1 : 0;
}

if (import.meta.main) process.exit(main(join(import.meta.dir, ".."), process.env));
