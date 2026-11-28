/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu --as project/agent runner trust repo|profile NAME [--yes]`
// (crates/hmu/src/runner_cmd.rs): the owner of THIS machine allows a
// repository or a check profile here, as the project has it now, after the
// command showed what it is (the address; the commands that will run).

import { segment } from "@hitmeup/client";
import { work } from "@hitmeup/proto";
import { clientAs } from "./agent.ts";
import type { Env } from "./env.ts";
import { api, fail } from "./failure.ts";
import { at } from "./json.ts";
import { allow, type Grant, loadRunnerConfig, runnerConfigPath } from "./runner-config.ts";

const usage = (why: string) => fail("client.usage", why);
const NO_CHECKS = "    no checks: the builder and the reviewer run the tests\n";

/** What the profile `p` is, checked against its digest: the text shown and the allowance. */
export function profileToTrust(p: unknown): [string, string, { rev: number; sha256: string }] {
  const invalid = () => usage("the server gave an invalid check profile");
  const [name, repo, rev, timeout, raw] = [
    at(p, "name"),
    at(p, "repo"),
    at(p, "rev"),
    at(p, "timeout_s"),
    at(p, "checks"),
  ];
  if (
    typeof name !== "string" ||
    typeof repo !== "string" ||
    !Number.isInteger(rev) ||
    !Number.isInteger(timeout)
  )
    throw invalid();
  if (
    !Array.isArray(raw) ||
    !raw.every((c) => Array.isArray(c) && c.length > 0 && c.every((x) => typeof x === "string"))
  )
    throw invalid();
  const checks = raw as string[][];
  const sha256 = work.profileDigest(name, rev as number, repo, checks, timeout as number);
  if (at(p, "sha256") !== sha256)
    throw usage("the server's profile digest does not match its commands");
  let shown = `Profile ${JSON.stringify(name)} revision ${rev} for repository ${JSON.stringify(repo)} (${timeout} s per command)\n`;
  for (const argv of checks) shown += `    ${JSON.stringify(argv).replaceAll(",", ", ")}\n`;
  if (checks.length === 0) shown += NO_CHECKS;
  shown += `  Digest ${sha256}\n`;
  return [shown, name, { rev: rev as number, sha256 }];
}

export async function runnerTrust(
  env: Env,
  addr: string | undefined,
  what: string,
  wanted: string,
  yes: boolean,
): Promise<void> {
  if (addr === undefined)
    throw usage("which agent? `hmu --as project/agent runner trust repo|profile NAME`.");
  const { client: c, key: k } = await clientAs(env, addr);
  const file = runnerConfigPath(env.configDir, k.project, k.agent);
  try {
    loadRunnerConfig(file, k.agent_id);
  } catch (e) {
    throw fail("client.config", (e as Error).message);
  }
  const base = `/v1/projects/${segment(k.project_id)}`;
  let said: string;
  let name: string;
  let grant: Grant;
  if (what === "repo") {
    const v = await c.call("GET", `${base}/repos`).catch((e) => Promise.reject(api(e)));
    const items = Array.isArray(at(v, "items")) ? (at(v, "items") as unknown[]) : [];
    const r = items.find(
      (x) =>
        typeof at(x, "name") === "string" &&
        (at(x, "name") as string).toLowerCase() === wanted.toLowerCase(),
    );
    if (r === undefined) throw usage(`the project has no repository \`${wanted}\``);
    const [url, b, n] = [at(r, "url"), at(r, "base"), at(r, "name") as string];
    if (typeof url !== "string" || url === "" || typeof b !== "string" || b === "")
      throw usage("repository address or base is missing");
    said = `Repository ${JSON.stringify(n)}: address ${JSON.stringify(url)}, base ${JSON.stringify(b)}\n`;
    name = n;
    grant = { repo: { url, base: b } };
  } else if (what === "profile") {
    const p = await c
      .call("GET", `${base}/profiles/${segment(wanted)}`)
      .catch((e) => Promise.reject(api(e)));
    const [shown, n, allowance] = profileToTrust(p);
    const none = Array.isArray(at(p, "checks")) && (at(p, "checks") as unknown[]).length === 0;
    said = `${shown}${none ? "No check command will run" : "These commands will run"} on this machine for Tickets of ${addr}.\n`;
    name = n;
    grant = { profile: allowance };
  } else throw usage("trust `repo NAME` or `profile NAME`");
  env.out(said);
  if (!yes && env.prompt("Allow it on this machine? Type yes: ")?.trim() !== "yes") {
    throw usage("not allowed: nothing was written (answer `yes`, or pass --yes)");
  }
  try {
    await allow(file, k.agent_id, name, grant);
  } catch (e) {
    throw fail("client.config", (e as Error).message);
  }
  env.out(`allowed in ${file}\n`);
}
