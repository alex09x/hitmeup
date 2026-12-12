/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A new project's intake on the owner's machine (proto intake.ts; the server
// keeps it, src/worker/intakes.ts there). The repository is read as
// worker-intake-git.ts says, in a private temporary folder deleted after.
// The catalog's agent, chosen by Jev as for any Run, reads the clone and
// answers the project's name and a short description; when it cannot, the
// form still gets the name from the address and says the description was not
// made. No checks: the agents decide what to check. Every answer is checked
// against the shared shape before it goes.

import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { type Client, ClientError, files, segment } from "@hitmeup/client";
import {
  INTAKE_DESCRIPTION_MAX,
  INTAKE_NAME_MAX,
  type IntakeAnswer,
  IntakeResult,
} from "@hitmeup/proto";
import { z } from "zod";
import type { RunOut } from "./host-reply.ts";
import type { Stop } from "./host-stop.ts";
import { chatRun, workFolder } from "./worker-chat.ts";
import { nameOfSource, readRepo, scrub } from "./worker-intake-git.ts";
import {
  type GithubOptions,
  githubFor,
  githubPlace,
  originRepo,
  suggestLanding,
} from "./worker-intake-github.ts";
import { stateDir } from "./worker-state.ts";
import { workspaceFolders } from "./worker-workspaces.ts";

/** How long the agent may take (s). */
const AGENT_S = 180;
/** How long a take and a hand-back may take (ms): a shutdown waits for them only so long. */
const TAKE_MS = 10_000;
const RELEASE_MS = 3_000;
/** Per worker (its config folder), the take key still without an answer. */
const pendingKeys = new Map<string, string>();
/** How many times an answer is sent again when the server could not be reached. */
const SENDS = 3;

/** What the agent is asked: one JSON object, nothing else. */
export const PROMPT = `You are reading a code repository in the current folder to set up a new project for it.
Read only what you need (the README, the package or build files); change nothing and run nothing that writes.
Answer with exactly one JSON object and nothing else:
{"name": "<the project's name, as a person would call it, at most 64 characters>",
 "description": "<one or two sentences in English: what the project is and does>"}`;

const AgentAnswer = z.object({ name: z.string(), description: z.string() });

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
/** At most `max` characters (code points, as the shared shape and the projects count them). */
const cut = (s: string, max: number) => {
  const cs = [...s];
  return cs.length <= max ? s : cs.slice(0, max).join("");
};
const chars = (s: string) => [...s].length;

/** The agent's answer, checked: its name and description, or why not. */
export function parseAnswer(text: string): { name: string; description: string } | string {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return "the agent answered no JSON object";
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch {
    return "the agent's JSON did not parse";
  }
  const a = AgentAnswer.safeParse(raw);
  if (!a.success) return "the agent's JSON has no name and description";
  const name = oneLine(a.data.name);
  const description = oneLine(a.data.description);
  if (name === "" || chars(name) > INTAKE_NAME_MAX) return "the agent's name is empty or too long";
  if (description === "" || chars(description) > INTAKE_DESCRIPTION_MAX)
    return "the agent's description is empty or too long";
  return { name, description };
}

/** How the agent is run: `prompt` in folder `cwd` (chatRun, through the catalog and Jev). */
export type Run = (prompt: string, cwd: string) => Promise<RunOut>;

/** `r`, as the shared shape takes it; else a failure saying so. */
function checked(r: IntakeResult): IntakeResult {
  if (!r.ok) r = { ok: false, why: cut(r.why, 500) };
  const p = IntakeResult.safeParse(r);
  return p.success
    ? p.data
    : { ok: false, why: "The machine's answer was malformed; prepare again." };
}

/** What an intake may be given besides the agent: the workspace folders to search, and GitHub's addresses (tests). */
export type IntakeOptions = GithubOptions & { folders?: string[] | undefined };

/** The intake of `source`: read here, described by the agent `run` gives. */
export async function intake(
  source: string,
  run: Run,
  signal?: AbortSignal,
  opts: IntakeOptions = {},
): Promise<IntakeResult> {
  // Its folder made inside: a machine that cannot make one still answers why.
  let work: ReturnType<typeof workFolder> | undefined;
  try {
    work = workFolder();
    const repo = originRepo(source);
    const where = repo ? await githubPlace(source, repo, opts, signal) : undefined;
    const from = where?.read ?? source;
    const read = await readRepo(from, work.dir, signal);
    if (typeof read === "string") return checked({ ok: false, why: read });
    const answer: IntakeAnswer = {
      name: cut(nameOfSource(source), INTAKE_NAME_MAX),
      description: "",
      base: read.base,
      note: null,
      ...where?.fields,
    };
    if (repo && read.base !== null) {
      try {
        answer.landing = await suggestLanding(githubFor(repo, opts), read.base);
      } catch (e) {
        return checked({
          ok: false,
          why: `The rules of ${read.base} on GitHub could not be read: ${scrub((e as Error).message)}`,
        });
      }
    }
    let said: RunOut;
    try {
      said = await run(PROMPT, read.clone);
    } catch (e) {
      said = { text: "", failed: (e as Error).message };
    }
    const got = said.failed === undefined ? parseAnswer(said.text) : said.failed;
    if (typeof got === "string")
      return checked({
        ok: true,
        answer: { ...answer, note: cut(`The description was not made: ${got}.`, 500) },
      });
    return checked({ ok: true, answer: { ...answer, ...got } });
  } catch (e) {
    const why = scrub((e as Error).message);
    return checked({ ok: false, why: `The repository could not be read: ${why}` });
  } finally {
    // A whole checkout goes without holding the worker's loop.
    if (work !== undefined) await rm(work.dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** The machine's workspace folders; the default ones when the setting cannot be read. */
function safeFolders(config: string): string[] | undefined {
  try {
    return workspaceFolders(config);
  } catch {
    return undefined;
  }
}

/** Whether the server says the intake is no longer this machine's (gone, or taken again). */
const over = (e: unknown) =>
  e instanceof ClientError &&
  (e.server?.code === "address.not_found" || e.server?.code === "work.stale");

/** Whether `e` is the server not reached (worth sending again). */
const unreached = (e: unknown) => e instanceof ClientError && e.kind === "transport";

/** Send `result` for intake `id` under `claim`, again a few times when the server cannot be reached. */
async function send(c: Client, id: string, claim: string, result: IntakeResult): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      await c.call("PUT", `/v1/worker/intakes/${segment(id)}`, { body: { claim, result } });
      return;
    } catch (e) {
      if (!unreached(e) || i >= SENDS) throw e;
      await Bun.sleep(1000 * i);
    }
  }
}

/** What letGo gives when the stop came first. */
const STOPPED = Symbol("stopped");

/** What `p` gives, or STOPPED as soon as `stop` is set; a request let go is not waited for. */
function letGo<T>(p: Promise<T>, stop?: Stop): Promise<T | typeof STOPPED> {
  if (stop === undefined) return p;
  p.catch(() => {});
  let off = () => {};
  const stopped = new Promise<typeof STOPPED>((r) => {
    off = stop.onStop(() => r(STOPPED));
  });
  return Promise.race([p, stopped]).finally(off);
}

/** The file of the worker's state that keeps the take key still without an answer. */
const KEY_FILE = "intake-take.json";

/** The take key of `config` still without an answer (this process's, else the file's), else a new one, kept. */
function takeKey(config: string): string {
  let key = pendingKeys.get(config);
  if (key === undefined) {
    try {
      const kept = (files.loadJson(stateDir(config), KEY_FILE) as { key?: unknown } | undefined)
        ?.key;
      if (typeof kept === "string" && kept !== "") key = kept;
    } catch {
      // An unreadable file is no key.
    }
  }
  key ??= randomUUID();
  pendingKeys.set(config, key);
  try {
    files.createDir(stateDir(config));
    files.save(stateDir(config), KEY_FILE, JSON.stringify({ key }));
  } catch {
    // The key is kept in this process still.
  }
  return key;
}

/** The take of `config` was answered: its key is done. */
function dropKey(config: string): void {
  pendingKeys.delete(config);
  try {
    files.remove(stateDir(config), KEY_FILE);
  } catch {
    // A file that cannot be removed holds a key the server knows: the next take finds its answer.
  }
}

/** Answer the intakes the server holds for this machine, one at a time; how many. */
export async function serveIntakes(
  c: Client,
  config: string,
  v: (k: string) => string | undefined,
  stop?: Stop,
  /** One line of the worker's log (the agent and model chosen for an intake), without a newline. */
  log: (line: string) => void = () => {},
): Promise<number> {
  let done = 0;
  for (;;) {
    if (stop?.isSet) return done;
    // A shutdown waits for a take or a hand-back only a little. A take whose reply was lost is
    // asked again under its key: the same intake and claim come back, never left to its lease.
    // A key whose take never reached an answer (the server not reached twice, or the worker
    // stopping or draining while it waited) is kept, in a file of the worker's state too, and used
    // again on the next pass or by the next worker: the take the server may have made under it is
    // then found, not left to its lease.
    const key = takeKey(config);
    const takeOnce = () =>
      c.call("POST", "/v1/worker/intakes/take", { body: { key }, timeoutMs: TAKE_MS });
    let reply: unknown;
    try {
      reply = await letGo(takeOnce(), stop);
    } catch (e) {
      if (!unreached(e)) throw e;
      // Once the stop is set the take is not asked again: the key stays for the next worker.
      if (stop?.isSet) return done;
      reply = await letGo(takeOnce(), stop);
    }
    // The stop came while the take was asked: nothing waits for its answer, and the key stays.
    if (reply === STOPPED) return done;
    // Answered: this key is done.
    dropKey(config);
    const taken = reply as { id?: unknown; claim?: unknown; source?: unknown } | null;
    if (
      typeof taken?.id !== "string" ||
      typeof taken.claim !== "string" ||
      typeof taken.source !== "string"
    )
      return done;
    const handBack = () =>
      c
        .call("POST", `/v1/worker/intakes/${segment(taken.id as string)}/release`, {
          body: { claim: taken.claim },
          timeoutMs: RELEASE_MS,
        })
        .catch(() => {});
    // Stopped while it was taken: handed back at once, never started.
    if (stop?.isSet) {
      await handBack();
      return done;
    }
    // The worker stopping ends this intake's git and agent at once (and is waited for only while
    // it runs: nothing of it is kept on the stop after).
    const ended = new AbortController();
    let say: (why: string) => void = () => {};
    const cancel = new Promise<string>((r) => {
      say = r;
    });
    const off = stop?.onStop(() => {
      ended.abort();
      say("the worker stopped");
    });
    const run: Run = (prompt, cwd) =>
      chatRun(
        config,
        { timeout_s: AGENT_S, max_output_bytes: 64 * 1024 },
        prompt,
        cancel,
        v,
        cwd,
        (started) => log(`intake ${taken.id as string}: ${started}`),
      );
    let result: IntakeResult;
    try {
      result = await intake(taken.source, run, ended.signal, {
        folders: safeFolders(config),
      });
    } finally {
      off?.();
    }
    // Stopped meanwhile: its answer is not sent; it is handed back to wait for the next start.
    if (stop?.isSet) {
      await handBack();
      return done;
    }
    try {
      await send(c, taken.id, taken.claim, result);
      done += 1;
    } catch (e) {
      // Gone or taken again meanwhile: nothing to say. Anything else is the pass's to say.
      if (!over(e)) throw e;
    }
  }
}
