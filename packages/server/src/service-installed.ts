/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What an installed hmud job file says: the config it serves with and the
// directory it starts in, read back from the plist or the systemd unit.

import { existsSync, readFileSync } from "node:fs";

export interface InstalledJob {
  /** The absolute path after `--config`, when the job has one. */
  config?: string;
  /** The directory the job starts in. */
  cwd?: string;
}

const unxml = (t: string): string =>
  t
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");

function fromPlist(text: string): InstalledJob {
  const args = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1] ?? "";
  const words = [...args.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => unxml(m[1] ?? ""));
  const at = words.indexOf("--config");
  const out: InstalledJob = {};
  const config = at < 0 ? undefined : words[at + 1];
  if (config !== undefined) out.config = config;
  const cwd = /<key>WorkingDirectory<\/key>\s*<string>([\s\S]*?)<\/string>/.exec(text)?.[1];
  if (cwd !== undefined) out.cwd = unxml(cwd);
  return out;
}

function fromUnit(text: string): InstalledJob {
  const line = /^ExecStart=(.*)$/m.exec(text)?.[1] ?? "";
  const words = [...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) =>
    (m[1] ?? "").replaceAll(/\\(.)/g, "$1").replaceAll("%%", "%").replaceAll("$$", "$"),
  );
  const at = words.indexOf("--config");
  const out: InstalledJob = {};
  const config = at < 0 ? undefined : words[at + 1];
  if (config !== undefined) out.config = config;
  const cwd = /^WorkingDirectory=(.*)$/m.exec(text)?.[1];
  if (cwd !== undefined) out.cwd = cwd.replaceAll("%%", "%");
  return out;
}

/** Reads the job file; empty when it is missing or unreadable. */
export function readInstalled(file: string): InstalledJob {
  if (!existsSync(file)) return {};
  try {
    const text = readFileSync(file, "utf8");
    return file.endsWith(".plist") ? fromPlist(text) : fromUnit(text);
  } catch {
    return {};
  }
}
