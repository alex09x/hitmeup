/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu --as project/agent queue [--once]` (crates/hmu/src/queue.rs and
// queue_cleanup.rs): the protected landing worker, with a recoverable claim
// and remote read-back. A pass claims an entry, prepares it under a renewed
// lease (checks again on the base as it is now), lands it, and records what
// the remote shows; a landing the server recorded Done is observed again
// after a restart, and its recovery ref removed.

import { join } from "node:path";
import { files, segment } from "@hitmeup/client";
import type { LandingMode } from "@hitmeup/proto";
import { agentApi, type OwnSession } from "./agent.ts";
import type { Env } from "./env.ts";
import type { Failure } from "./failure.ts";
import { failed, openHost, signedIn } from "./host-lease.ts";
import { nextWait } from "./host-reply.ts";
import { Stop } from "./host-stop.ts";
import { at } from "./json.ts";
import { line } from "./msgfmt.ts";
import { makeBranches } from "./queue-branches.ts";
import { checkBinding, cleanRecovery, observation, readJson } from "./queue-cleanup.ts";
import { runEnd } from "./queue-end-io.ts";
import { folderNote, landingMode } from "./queue-folder.ts";
import { landGreen, withTicket } from "./queue-green.ts";
import { config, noWord, prepareRuled, reconcile, staging } from "./queue-job.ts";
import { landBranch, landPerson } from "./queue-person.ts";
import { forChecks, queuePolicyPath, readQueuePolicy } from "./queue-policy.ts";
import { newTally, pruneClosed, pruneGithub, tallyLine } from "./queue-prune.ts";
import type { RunnerConfig } from "./runner-config.ts";
import { runGone } from "./runner-settle.ts";
import * as kept from "./runner-state.ts";
import { Watch } from "./runner-watch.ts";
import { noteWork } from "./worker-lanes.ts";
import { current, policyPath } from "./worker-scope.ts";

type Obj = Record<string, unknown>;
const OBSERVATION = "observed.json";
const name = (q: unknown) => (typeof at(q, "name") === "string" ? (at(q, "name") as string) : "?");

class QueueWorker {
  constructor(
    readonly env: Env,
    readonly own: OwnSession,
    readonly addr: string,
    readonly state: string,
    readonly repo: string,
    readonly cfg: RunnerConfig,
    readonly root: string,
    readonly stop: Stop,
  ) {}

  say(t: string): void {
    this.env.out(`${t}\n`);
  }

  async run(once: boolean): Promise<void> {
    const st = { resigned: false };
    let down: number | undefined;
    while (!this.stop.isSet) {
      let delay: number;
      try {
        const work = await this.pass();
        await this.prune();
        if (once) return;
        // Nothing more is taken under a drain: the pass that took nothing ends the Queue.
        if (!work && this.stop.isDraining) {
          this.say("drained: the Queue takes no new work");
          return;
        }
        st.resigned = false;
        down = undefined;
        delay = work ? 0 : 5000;
      } catch (e) {
        const step = await failed(this.own, agentApi(e), once, st);
        if (step.kind === "again") continue;
        if (step.kind === "end") throw step.failure;
        if (down === undefined) this.say(`Queue will retry. ${step.why}`);
        down = nextWait(down);
        delay = down;
      }
      if (await this.stop.sleep(this.env.sleep(delay))) break;
    }
  }

  async #post(path: string, body: unknown): Promise<Obj> {
    return (await this.own.client.call("POST", path, { body })) as Obj;
  }

  async step(q: Obj, body: Obj): Promise<Obj> {
    await signedIn(this.env, this.own);
    const id = at(q, "id");
    if (!Number.isInteger(id)) throw config("Queue entry id is missing.");
    try {
      return await this.#post(`${this.root}/${id}/step`, {
        ...body,
        key: kept.randomHex(16),
        fence: at(q, "fence") ?? null,
      });
    } catch (e) {
      if (runGone(e)) {
        kept.nextClaim(this.state);
        throw noWord("The Queue entry changed. The next pass will claim it again if needed.");
      }
      throw agentApi(e);
    }
  }

  keepObservation(q: Obj, body: Obj): void {
    files.save(this.state, OBSERVATION, JSON.stringify(observation(q, body, kept.randomHex(16))));
  }

  /** A restart may come after the server recorded Done but before the worker heard it. */
  async finishObservation(): Promise<boolean> {
    let record: Obj;
    try {
      record = readJson(join(this.state, OBSERVATION));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw config((e as Error).message);
    }
    const id = record.id;
    if (!Number.isInteger(id)) throw config("Saved landing has no id.");
    noteWork(typeof record.ticket_id === "string" ? record.ticket_id : undefined);
    try {
      const v = await this.#post(`${this.root}/${id}/step`, record.body);
      if (v.state === "done") {
        const dir = join(this.state, "cleanup");
        files.createDir(dir);
        files.save(dir, `${id}.json`, JSON.stringify(record));
        await this.cleanRecoveryRefs();
        await this.followFolder(id as number, record);
        this.say(`${name(record)}: done`);
      }
    } catch (e) {
      if (!runGone(e)) throw agentApi(e);
    } finally {
      noteWork(undefined);
    }
    files.remove(this.state, OBSERVATION);
    kept.nextClaim(this.state);
    return true;
  }

  async cleanRecoveryRefs(): Promise<void> {
    await cleanRecovery(this.cfg, this.state, (t) => this.say(t));
  }

  /** The working folder follows the landing when it can; else the Ticket carries why not. */
  async followFolder(id: number, record: Obj): Promise<void> {
    const note = await folderNote(this.cfg, record);
    if (note === undefined) return;
    const fence = at(record.body, "fence") ?? null;
    const body = { action: "folder_note", note, key: kept.randomHex(16), fence };
    await this.#post(`${this.root}/${id}/step`, body);
  }

  /** Renew the entry's lease, unless the Queue is stopped first; whether it stopped. */
  async #renew(q: Obj): Promise<boolean> {
    const r = await Promise.race([
      this.step(q, { action: "renew" }),
      this.stop.stopped().then(() => "stop" as const),
    ]);
    if (r === "stop") return true;
    // The server sent the entry back to waiting: the base turned red. Nothing is pushed.
    if (r.phase !== "waiting") return false;
    this.say(`${name(q)}: not landing, the base branch is red; the entry waits`);
    kept.nextClaim(this.state);
    return true;
  }

  /**
   * Make the branch of each group that started and has none, from the base as
   * it is now. A branch that could not be made now is tried again in the next
   * pass; it does not hold back the entries of other groups or of none.
   */
  async branches(): Promise<void> {
    try {
      await makeBranches({
        cfg: this.cfg,
        state: this.state,
        repo: this.repo,
        root: this.root,
        call: (path, body) => this.#post(path, body),
        say: (t) => this.say(t),
      });
    } catch (e) {
      const f = e as Failure;
      if (f.errorCode === "client.test") throw e;
      this.say(`Group branches wait. ${line(f.message ?? String(e), 600)}`);
    }
  }

  /** The next step of the end of each group of the repository; a step that could not be done now is tried again in the next pass. */
  async ends(): Promise<void> {
    try {
      await runEnd({
        env: this.env,
        cfg: this.cfg,
        state: this.state,
        repo: this.repo,
        call: (path, body) => this.#post(`${this.root}${path}`, body),
        say: (t) => this.say(t),
      });
    } catch (e) {
      const f = e as Failure;
      if (f.errorCode === "client.test") throw e;
      this.say(`Group end steps wait. ${line(f.message ?? String(e), 600)}`);
    }
  }

  /** Delete the Run branches of closed Requests; it never fails a pass, and a branch that stays is tried again in the next one. */
  async prune(): Promise<void> {
    if (this.stop.isSet || this.env.var("HMU_WORKER_RECOVER_ONLY") === "1") return;
    try {
      await pruneClosed({
        cfg: this.cfg,
        state: this.state,
        repo: this.repo,
        root: this.root,
        call: (path, body) => this.#post(path, body),
        say: (t) => this.say(t),
        pulls: pruneGithub(this.env, this.cfg, this.repo),
      });
    } catch (e) {
      const f = e as Failure;
      if (f.errorCode === "client.test") throw e;
      this.say(`Run branch cleaning waits. ${line(f.message ?? String(e), 600)}`);
    }
  }

  /** The one-off cleanup: one pass over the closed Requests; its failures are not hidden. */
  async pruneOnce(): Promise<void> {
    await signedIn(this.env, this.own);
    const tally = newTally();
    await pruneClosed({
      cfg: this.cfg,
      state: this.state,
      repo: this.repo,
      root: this.root,
      call: (path, body) => this.#post(path, body),
      say: (t) => this.say(t),
      pulls: pruneGithub(this.env, this.cfg, this.repo),
      tally,
    });
    this.say(tallyLine(tally));
  }

  async pass(): Promise<boolean> {
    await signedIn(this.env, this.own);
    if (await this.finishObservation()) return true;
    await this.cleanRecoveryRefs();
    const recoveryOnly = this.env.var("HMU_WORKER_RECOVER_ONLY") === "1";
    const replay = await Bun.file(join(this.state, "claim.json")).exists();
    if (recoveryOnly && !replay) return false;
    // A drain takes no new candidate; the replay of a claim already made is recovery and goes on.
    if (this.stop.isDraining && !replay) return false;
    const binding = this.cfg.repos[this.repo];
    if (binding === undefined) throw config("The Queue policy has no repository binding.");
    if (!replay && !recoveryOnly) {
      await this.branches();
      await this.ends();
    }
    const allowed = Object.entries(this.cfg.profiles).map(([profile, p]) => ({
      repo: this.repo,
      url: binding.url,
      base: binding.base,
      profile,
      rev: p.rev,
      sha256: p.sha256,
    }));
    const body = kept.queueAsking(this.state, (key) => ({ key, repo: this.repo, allowed }));
    let reply: Obj;
    try {
      reply = await this.#post(
        `${this.root}/claim${recoveryOnly || this.stop.isDraining ? "?replay_only=true" : ""}`,
        body,
      );
    } catch (e) {
      if (runGone(e)) {
        kept.nextClaim(this.state);
        return true;
      }
      throw agentApi(e);
    }
    const q = reply.entry as Obj | null | undefined;
    noteWork(typeof q?.ticket_id === "string" ? q.ticket_id : undefined);
    if (q === null || q === undefined) {
      kept.nextClaim(this.state);
      if (typeof reply.why === "string") this.say(`The Queue took nothing. ${reply.why}`);
      return false;
    }
    checkBinding(this.cfg, q);
    const mode = landingMode(q);
    const begun = performance.now();
    if (await this.#renew(q)) return false;
    const leaseMs = at(q, "lease_ms");
    if (typeof leaseMs !== "number") throw config("Queue lease is missing.");
    const watch = new Watch(begun, leaseMs);
    let cancel: (why: string) => void = () => {};
    const cut = new Promise<string>((r) => {
      cancel = r;
    });
    const landing: Obj = { ...q };
    if (q.phase === "checking") {
      const said = (t: string) => this.say(`${name(q)}: ${t}`);
      const prepared = prepareRuled(
        this.state,
        this.cfg,
        this.addr,
        q,
        cut,
        said,
        this.env.configDir,
      ).then((v) => ({ done: v }));
      let body: Obj | undefined;
      while (body === undefined) {
        const r = await Promise.race([
          prepared,
          this.stop.stopped().then(() => "stop" as const),
          Bun.sleep(Math.max(watch.deadline - performance.now(), 0)).then(() => "late" as const),
          this.env.sleep(watch.every).then(() => "tick" as const),
        ]);
        if (r === "stop") {
          cancel("the Queue was stopped");
          return false;
        }
        if (r === "late") {
          cancel("The check lease could not be confirmed.");
          throw noWord("The check lease could not be confirmed.");
        }
        if (r === "tick") {
          const asked = performance.now();
          const renewed = await Promise.race([
            this.step(q, { action: "renew" }).then(() => "ok" as const),
            this.stop.stopped().then(() => "stop" as const),
            Bun.sleep(Math.max(watch.deadline - performance.now(), 0)).then(() => "late" as const),
          ]);
          if (renewed === "stop") {
            cancel("the Queue was stopped");
            return false;
          }
          if (renewed === "late") {
            cancel("The check lease could not be confirmed.");
            throw noWord("The check lease could not be confirmed.");
          }
          watch.confirmed(asked);
          continue;
        }
        body = r.done;
      }
      const answer = await this.step(q, body);
      if (typeof body.checked_by === "string")
        this.say(`${name(q)}: checked by Run ${body.checked_by}; its checks are not run again`);
      if (answer.phase !== "landing") {
        this.say(`${name(q)}: ${typeof answer.state === "string" ? answer.state : "?"}`);
        kept.nextClaim(this.state);
        return true;
      }
      landing.old = body.old;
      landing.head = body.head;
      landing.staging_ref = staging(q, typeof body.head === "string" ? body.head : "");
    }
    const asked = performance.now();
    if (await this.#renew(q)) return false;
    watch.confirmed(asked);
    if (mode !== "direct") return this.github(q, landing, mode);
    const publish = reconcile(
      this.state,
      this.cfg,
      landing,
      this.env.var("HMU_QUEUE_ENDS_AFTER_PUSH") !== undefined,
    ).then(
      (v) => ({ ok: true as const, v }),
      (e: Failure) => ({ ok: false as const, e }),
    );
    const result = await Promise.race([
      publish,
      this.stop.stopped().then(() => "stop" as const),
      Bun.sleep(Math.max(watch.deadline - performance.now(), 0)).then(() => "late" as const),
    ]);
    if (result === "stop") return false;
    let evidence: Obj;
    if (result !== "late" && result.ok) evidence = result.v;
    else {
      if (result !== "late" && result.e.errorCode === "client.test") throw result.e;
      const why = line(
        result === "late" ? "The landing lease expired before Git answered." : result.e.message,
        600,
      );
      await this.step(q, { action: "unknown", why });
      throw noWord(`Landing, result unknown. ${why}`);
    }
    if (evidence.action === "observed" && evidence.contains_head === true) {
      this.keepObservation(landing, evidence);
      return this.finishObservation();
    }
    return this.settle(q, evidence);
  }

  /** A landing through GitHub: on green checks, by a person's merge, or on the Ticket's branch alone. */
  async github(q: Obj, entry: Obj, mode: LandingMode): Promise<boolean> {
    const landing = withTicket(this.state, entry);
    const lands = { pr_green: landGreen, pr_person: landPerson, branch: landBranch };
    const land = lands[mode as keyof typeof lands];
    const out = await land({
      env: this.env,
      state: this.state,
      cfg: this.cfg,
      landing,
      say: (t) => this.say(t),
      renew: () => this.#renew(q),
      report: (body) => this.step(q, body),
      flaky: (body) => this.#post(`${this.root}/flaky`, body),
      stopped: this.stop.stopped(),
    });
    if (out === undefined) return false;
    if (out.action === "github_merged" || out.action === "github_branch") {
      this.keepObservation(landing, out);
      return this.finishObservation();
    }
    return this.settle(q, out);
  }

  /** Report what a landing showed; the worker goes on with the next entry. */
  async settle(q: Obj, evidence: Obj): Promise<boolean> {
    const final = await this.step(q, evidence);
    if (evidence.action === "refused") {
      const n = typeof final.refusals === "number" ? final.refusals : 0;
      const why = line(
        typeof final.problem === "string" ? final.problem : "The remote refused the update.",
        600,
      );
      if (n < 3) throw noWord(`The remote refused the update (${n} of 3). ${why}`);
      this.say(`Landing waits for a person. ${why}`);
    }
    this.say(`${name(q)}: ${typeof final.state === "string" ? final.state : "?"}`);
    kept.nextClaim(this.state);
    return true;
  }
}

/** Serve `addr` as the Queue; with `once`, one pass; with `pruneOnly`, only the one-off Run branch cleanup. */
export async function serveQueue(
  env: Env,
  addr: string | undefined,
  once: boolean,
  given?: Stop,
  pruneOnly = false,
): Promise<void> {
  if (addr === undefined) throw config("Pass --as project/agent for the Queue device.");
  if (process.platform !== "darwin" && env.var("HMU_WORKER_ANY_OS") === undefined)
    throw config("This Queue worker is supported on macOS.");
  const stop = given ?? new Stop();
  using _ = given === undefined ? stop : undefined;
  const own = await openHost(env, addr, once, stop);
  if (own === undefined) return;
  const k = own.key;
  let policy: ReturnType<typeof readQueuePolicy>;
  try {
    policy = readQueuePolicy(
      policyPath(queuePolicyPath(env.configDir, k.project, k.agent)),
      k.agent_id,
    );
  } catch (e) {
    throw config((e as Error).message);
  }
  const state = current()?.state ?? join(env.configDir, "queue-state", k.project, k.agent);
  let lock: ReturnType<typeof kept.lockState>;
  try {
    lock = kept.lockState(state);
  } catch (e) {
    throw config((e as Error).message);
  }
  using _lock = lock;
  const w = new QueueWorker(
    env,
    own,
    addr,
    state,
    policy.repo,
    forChecks(policy),
    `/v1/projects/${segment(k.project_id)}/queue`,
    stop,
  );
  if (pruneOnly) await w.pruneOnce();
  else await w.run(once);
}
