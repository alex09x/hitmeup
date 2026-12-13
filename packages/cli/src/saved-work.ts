/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The resume record of a Run whose work was saved (`resume.json` in the Run's
// folder): why and when it was saved, the purpose and subject of the Run, the
// commit it started from and the HEAD of its checkout, and a manifest of the
// saved work with content hashes: the changed and untracked files of the
// checkout, and the report file. A purpose without a checkout lists the files
// it wrote. A record is read without ever being deleted: readable, of an
// unknown format, or unreadable. The manifest check tells whether a folder is
// still the work the record describes.

import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { files } from "@hitmeup/client";
import { z } from "zod";
import { filesUnder, hashed, hashOf, SavedFile, writtenFiles } from "./saved-files.ts";

export { filesUnder, hashOf, SavedFile };

/** The resume record's file in the Run's folder. */
export const RESUME_FILE = "resume.json";
/** The format of the records this version writes and reads. */
export const RESUME_FORMAT = 1;

export const ResumeRecord = z.object({
  format: z.literal(RESUME_FORMAT),
  run_id: z.string(),
  reason: z.string(),
  /** When the work was saved (RFC 3339). */
  at: z.string(),
  purpose: z.string(),
  /** The Ticket, or the subject the claim names. */
  subject: z.string(),
  start_commit: z.string().nullable(),
  head_commit: z.string().nullable(),
  /** The checkout, relative to the Run's folder; null for a purpose without one. */
  tree: z.string().nullable(),
  /** Relative to the checkout, or to the Run's folder without one. */
  files: z.array(SavedFile),
  /** The report file, relative to the Run's folder. */
  report: SavedFile.nullable(),
  /** Whether the agent had already ended its work well when it was saved (absent: it had not). */
  agent_complete: z.boolean().optional(),
  /**
   * Folders of a purpose without a checkout, relative to the Run's folder,
   * that the manifest leaves out: a copy of the repository the agent only reads.
   */
  skip: z.array(z.string()).optional(),
  /**
   * Folders of a purpose without a checkout, relative to the Run's folder, that
   * the Run filled and its agent may write in (a copy of the repository): the
   * manifest lists of them only what differs from the listing made when they
   * were filled (baselineOf): a written, changed or deleted file.
   */
  baselines: z.array(z.string()).optional(),
});
export type ResumeRecord = z.infer<typeof ResumeRecord>;

/** What reading a record found. Nothing is deleted in any case. */
export type ResumeRead =
  | { kind: "readable"; record: ResumeRecord }
  | { kind: "unknown-format"; format: unknown }
  | { kind: "unreadable"; why: string }
  | { kind: "missing" };

/** Read the resume record of Run folder `folder`. */
export function readResume(folder: string): ResumeRead {
  const path = join(folder, RESUME_FILE);
  let text: string;
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) return { kind: "unreadable", why: "not a regular file" };
      text = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    return { kind: "unreadable", why: (e as Error).message };
  }
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (e) {
    return { kind: "unreadable", why: `not JSON: ${(e as Error).message}` };
  }
  if (v === null || typeof v !== "object" || Array.isArray(v))
    return { kind: "unreadable", why: "not a JSON object" };
  const format = (v as Record<string, unknown>).format;
  if (format !== RESUME_FORMAT) return { kind: "unknown-format", format: format ?? null };
  const parsed = ResumeRecord.safeParse(v);
  if (!parsed.success) return { kind: "unreadable", why: parsed.error.issues[0]?.message ?? "" };
  return { kind: "readable", record: parsed.data };
}

/** git in `dir` (see gitBytes); its output as text. */
export async function gitIn(dir: string, args: string[], okCodes = [0]): Promise<string> {
  return (await gitBytes(dir, args, okCodes)).toString("utf8");
}

/** git in `dir`, read-only (no optional locks), with no user or system configuration; its output as bytes, or it throws. */
export async function gitBytes(
  dir: string,
  args: string[],
  okCodes = [0],
  more: Record<string, string> = {},
): Promise<Buffer> {
  const p = Bun.spawn(["git", ...args], {
    cwd: dir,
    env: {
      ...more,
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      LC_ALL: "C",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).arrayBuffer(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  if (!okCodes.includes(code)) throw new Error(`git ${args[0]}: ${err.trim() || `exit ${code}`}`);
  return Buffer.from(out);
}

const nul = (s: string) => s.split("\0").filter((x) => x !== "");

/** The commit HEAD names in checkout `tree`; undefined when there is none. */
export async function headOf(tree: string): Promise<string | undefined> {
  if (!existsSync(join(tree, ".git"))) return undefined;
  try {
    return (
      await gitIn(tree, ["rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"])
    ).trim();
  } catch {
    return undefined;
  }
}

/** Whether checkout `tree` has commit `sha`. */
export async function hasCommit(tree: string, sha: string): Promise<boolean> {
  try {
    await gitIn(tree, ["cat-file", "-e", "--end-of-options", `${sha}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

/** The paths of checkout `tree` that differ from `start` (committed or not), and the untracked ones. */
export async function changedPaths(tree: string, start: string): Promise<string[]> {
  const changed = nul(
    await gitIn(tree, [
      "diff",
      "--name-only",
      "-z",
      "--no-renames",
      "--end-of-options",
      start,
      "--",
    ]),
  );
  const untracked = nul(await gitIn(tree, ["ls-files", "-z", "--others", "--exclude-standard"]));
  return [...new Set([...changed, ...untracked])].sort();
}

/** The saved work as a manifest: HEAD and the changed and untracked files of the checkout, or every file the Run wrote. */
export async function manifestOf(
  folder: string,
  tree: string | null,
  start: string | null,
  skip: string[] = [],
  baselines: string[] = [],
): Promise<{ head: string | null; files: SavedFile[] }> {
  if (tree === null)
    return { head: null, files: writtenFiles(folder, [RESUME_FILE, ...skip], baselines) };
  const dir = join(folder, tree);
  const head = await headOf(dir);
  if (head === undefined) throw new Error(`the checkout ${tree} has no HEAD`);
  if (start === null || !(await hasCommit(dir, start)))
    throw new Error(`the checkout ${tree} does not have the start commit ${start ?? "(none)"}`);
  return { head, files: hashed(dir, await changedPaths(dir, start)) };
}

export interface SaveInput {
  run_id: string;
  reason: string;
  purpose: string;
  subject: string;
  start_commit: string | null;
  /** The checkout relative to the Run's folder (`agent/tree`), or null. */
  tree: string | null;
  /** The report file relative to the Run's folder, or null. */
  report: string | null;
  /** The agent had already ended its work well. */
  agent_complete?: boolean;
  /** Without a checkout: folders the manifest leaves out (see ResumeRecord.skip). */
  skip?: string[];
  /** Without a checkout: folders listed when filled (see ResumeRecord.baselines). */
  baselines?: string[];
  at?: Date;
}

/** Write the resume record of the work in Run folder `folder`. */
export async function writeResume(folder: string, input: SaveInput): Promise<ResumeRecord> {
  const m = await manifestOf(folder, input.tree, input.start_commit, input.skip, input.baselines);
  const record: ResumeRecord = {
    format: RESUME_FORMAT,
    run_id: input.run_id,
    reason: input.reason,
    at: (input.at ?? new Date()).toISOString(),
    purpose: input.purpose,
    subject: input.subject,
    start_commit: input.start_commit,
    head_commit: m.head,
    tree: input.tree,
    files: m.files,
    report:
      input.report === null
        ? null
        : { path: input.report, sha256: hashOf(join(folder, input.report)) },
    ...(input.agent_complete !== undefined ? { agent_complete: input.agent_complete } : {}),
    ...(input.skip !== undefined && input.skip.length > 0 ? { skip: input.skip } : {}),
    ...(input.baselines !== undefined && input.baselines.length > 0
      ? { baselines: input.baselines }
      : {}),
  };
  files.save(folder, RESUME_FILE, JSON.stringify(record, null, 2));
  return record;
}

const key = (f: SavedFile) => `${f.path}\0${f.sha256 ?? "-"}`;

/** Whether `folder` is still the saved work `record` names: undefined when it is, else what differs. */
export async function checkManifest(
  folder: string,
  record: ResumeRecord,
): Promise<string | undefined> {
  let now: { head: string | null; files: SavedFile[] };
  try {
    now = await manifestOf(folder, record.tree, record.start_commit, record.skip, record.baselines);
  } catch (e) {
    return (e as Error).message;
  }
  if (now.head !== record.head_commit)
    return `the head commit is ${now.head ?? "(none)"}, not ${record.head_commit ?? "(none)"}`;
  const was = new Map(record.files.map((f) => [f.path, key(f)]));
  const is = new Map(now.files.map((f) => [f.path, key(f)]));
  for (const [path, k] of was) {
    if (!is.has(path)) return `${path} is no longer changed`;
    if (is.get(path) !== k) return `${path} differs from its recorded hash`;
  }
  for (const path of is.keys()) if (!was.has(path)) return `${path} is not in the record`;
  if (record.report !== null) {
    const h = hashOf(join(folder, record.report.path));
    if (h !== record.report.sha256)
      return `the report ${record.report.path} differs from its record`;
  }
  return undefined;
}

/** The empty tree of checkout `tree`'s hash format: the base of a patch that holds everything. */
export async function emptyTree(tree: string): Promise<string> {
  return (await gitIn(tree, ["hash-object", "-t", "tree", "--stdin"])).trim();
}

/**
 * The saved changes of checkout `tree` since `start` as a binary patch,
 * untracked files as new ones. Bytes, not text: git writes a file in a
 * single-byte encoding into its hunks as it is, and a patch that went through
 * a text decoding would not apply to the same content.
 */
export async function savedPatch(tree: string, start: string): Promise<Buffer> {
  const plain = ["--binary", "--no-renames", "--no-ext-diff", "--no-textconv"];
  const untracked = nul(await gitIn(tree, ["ls-files", "-z", "--others", "--exclude-standard"]));
  // The untracked files are added as intended new files to a private copy of the
  // index (the checkout's own index is not touched), so that git itself writes
  // them as new files, a link to a folder or a dangling link included.
  const dir = mkdtempSync(join(tmpdir(), "hmu-patch-"));
  try {
    const index = join(dir, "index");
    const own = resolve(tree, (await gitIn(tree, ["rev-parse", "--git-path", "index"])).trim());
    if (existsSync(own)) copyFileSync(own, index);
    const env = { GIT_INDEX_FILE: index };
    for (let i = 0; i < untracked.length; i += 200)
      await gitBytes(
        tree,
        ["--literal-pathspecs", "add", "--intent-to-add", "--", ...untracked.slice(i, i + 200)],
        [0],
        env,
      );
    return await gitBytes(tree, ["diff", ...plain, "--end-of-options", start, "--"], [0], env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
