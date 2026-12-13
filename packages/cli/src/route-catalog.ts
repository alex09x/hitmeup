/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Run of a machine whose agent catalog was set (crates/hmu/src/route_catalog.rs
// and the work text of route.rs): no role is bound to an agent. Every agent
// that is on, allowed here, has a model on, is not under its weekly
// threshold and has a free place is a candidate; Jev chooses one (agent,
// model) among them and an effort. Without Jev: the first candidate in the
// catalog's order, its fallback model, effort medium. Reviews prefer a
// different family and may use a different model after the fallback delay.

import { type Effort, label, type ReviewOrigin, reviewSelection, routeError } from "@hitmeup/proto";
import { withKey } from "./agent-key-route.ts";
import { at } from "./json.ts";
import { limitKey } from "./limit-key.ts";
import { type Chosen, RefusedError, type Route } from "./route.ts";
import {
  type Candidate,
  candidates,
  capacityRefused,
  refused,
  reviewCandidates,
  under,
} from "./route-candidates.ts";
import { effortFor, fallback, urlHost } from "./route-catalog-util.ts";
import { type Jev, loadRouting } from "./route-config.ts";
import { divert } from "./route-divert.ts";
import { pinnedAgent, usable } from "./route-gone.ts";
import { JevError, type Judged, jevBody, judge } from "./route-jev.ts";
import { corrections, type Entry, note, preferred, reorder } from "./route-pace-choice.ts";
import { pool } from "./route-pool.ts";
import type { Quota } from "./route-quota.ts";
import { reviewRouting } from "./route-review.ts";
import { record } from "./route-runs.ts";
import { escalationOf, type Failed, leadOf, leadOrder, strongerOrder } from "./route-stronger.ts";
import { type Cached, cap, modelNames, storedRevision, total } from "./worker-catalog.ts";
import { takeSeat } from "./worker-lanes-util.ts";
import { loadPolicy, type Role } from "./worker-policy.ts";

const EFFORTS: Effort[] = ["low", "medium", "high"];
const EFFORT_TEXT: Record<Effort, string> = {
  low: "Mechanical, well-specified work: little reasoning.",
  medium: "Ordinary work: some reasoning.",
  high: "Subtle or risky work: careful reasoning.",
};

export { catalogBlocked } from "./route-candidates.ts";

/** The work as Jev reads it: what the Ticket (or the Request) asks. */
export function workText(h: unknown): string {
  const s = (v: unknown, k: string) =>
    typeof at(v, k) === "string" ? (at(v, k) as string).trim() : "";
  const purpose = at(at(h, "run"), "purpose");
  if (purpose === "shape" || purpose === "plan_review" || purpose === "plan_lead")
    return `${s(at(h, "request"), "title")}\n${s(at(h, "request"), "text")}`;
  const t = at(h, "ticket");
  let out = `${s(t, "title")}\n${s(t, "text")}\n`;
  const criteria = at(t, "criteria");
  for (const c of Array.isArray(criteria) ? criteria : []) out += `- ${s(c, "text")}\n`;
  return out;
}

/**
 * The agent, model and effort of a Run of role `role` with hand-off `h`, for
 * `project` when known (the Run journal counts it there); throws a RefusedError.
 */
export function chooseRun(
  config: string,
  c: Cached,
  role: Role,
  h: unknown,
  v: (k: string) => string | undefined,
  now: number,
  note: (line: string) => void = () => {},
  project?: string,
) {
  const purpose = at(at(h, "run"), "purpose");
  let avoid: string | undefined;
  if (role === "review" && purpose === "plan_review") {
    // A plan has no build: the family to avoid is the planner's, and an unknown one avoids none.
    const pf = at(at(h, "planner"), "family");
    const planner = typeof pf === "string" ? pf.trim() : "";
    if (planner !== "") avoid = planner;
    else note("The planner's family is unknown, so the plan review goes to any available agent.\n");
  } else if (role === "review") {
    const fam = at(at(h, "candidate"), "family");
    avoid = typeof fam === "string" ? fam.trim() : "";
  }
  // A build that was escalated asks for a stronger agent than the one that failed review.
  const stronger = role === "build" ? escalationOf(h) : undefined;
  // A fix is a build Run of its own kind in the journal.
  const journal = { role: role === "build" && purpose === "fix" ? "fix" : role, project };
  const ready = at(h, "review_ready_at");
  const model = at(at(h, purpose === "plan_review" ? "planner" : "candidate"), "model");
  const origin =
    role === "review" && avoid !== "" && typeof ready === "number"
      ? { family: avoid ?? null, model: typeof model === "string" ? model : null, ready_at: ready }
      : undefined;
  const pin = pinnedAgent(at(at(h, "run"), "id"));
  return pick(
    config,
    c,
    role,
    workText(h),
    avoid,
    v,
    now,
    stronger,
    leadOf(h),
    journal,
    origin,
    pin,
  );
}

/** The order of a lead Run's choices, or the refusal when nothing can run it. */
function leadRule(cands: Candidate[], c: Cached, model: string): [number, string][] {
  // An agent under its weekly threshold is skipped when the choice is taken, as for an escalation.
  const out = leadOrder(
    cands.map((x) => x.agent),
    c.catalog.agents,
    model,
  );
  if (out.length > 0) return out;
  const why =
    model === ""
      ? "no agent of this machine's catalog may take the lead's work"
      : `the lead model ${model} (the setting lead_model) is not an enabled model of an agent that may take this work now`;
  throw refused(why);
}

/** The chat role: the same chooser, the message as the work Jev reads. */
export const chooseChat = (
  config: string,
  c: Cached,
  message: string,
  v: (k: string) => string | undefined,
  now: number,
) => pick(config, c, "chat", [...message].slice(0, 4000).join(""), undefined, v, now);

async function pick(
  config: string,
  c: Cached,
  role: Role,
  work: string,
  avoid: string | undefined,
  v: (k: string) => string | undefined,
  now: number,
  stronger?: Failed,
  lead?: { model: string },
  journal: { role: string; project?: string | undefined } = { role },
  origin?: ReviewOrigin,
  pin?: string,
): Promise<Chosen> {
  const began = performance.now();
  const previousRevision = storedRevision(config);
  // Apply the retry pin before capacity, review and escalation decisions.
  const offered =
    pin === undefined
      ? c
      : { ...c, catalog: { ...c.catalog, agents: c.catalog.agents.filter((a) => a.name === pin) } };
  const selected =
    origin === undefined
      ? undefined
      : reviewSelection(reviewRouting(config, c, loadPolicy(config).trust, now), origin, now);
  if (pin && selected?.why === "a free reviewer slot") throw capacityRefused(selected.why);
  if (selected?.why !== undefined) throw refused(selected.why);
  let cands =
    selected === undefined
      ? candidates(config, offered, now, avoid, role)
      : reviewCandidates(config, offered, selected.agents);
  // A Run whose agent offered no such model stays with that agent: another model of it, or a wait.
  if (pin !== undefined) {
    if (!cands.some((x) => x.agent.models.some((m) => usable(x.agent.name, m)))) {
      throw refused(`the agent ${pin} has no model switched on that it offers`);
    }
  }
  // A lead Run's model is a rule too: the setting's model, else the strongest.
  let strongest: [number, string][] | undefined;
  if (lead !== undefined) strongest = leadRule(cands, c, lead.model);
  else if (stronger !== undefined)
    strongest = strongerOrder(
      cands.map((x) => x.agent),
      stronger,
      c.catalog.agents,
    );
  if (stronger !== undefined && (strongest === undefined || strongest.length === 0)) {
    const available = pool(config, offered, loadPolicy(config).trust, avoid, now);
    const full = available.kept.filter((agent) => !available.open.includes(agent));
    if (strongerOrder(full, stronger, c.catalog.agents)?.length) {
      throw capacityRefused("the stronger agents have reached their limits of parallel Runs");
    }
    const was = [stronger.tool, stronger.model, stronger.effort && `effort ${stronger.effort}`]
      .filter((x) => x !== undefined && x !== "")
      .join(" ");
    const lookup = strongest === undefined ? "looked up: " : "";
    const tail = was === "" ? "" : ` (${lookup}${was})`;
    const why =
      strongest === undefined
        ? `the agent and model that failed review are not in this machine's catalog, so no stronger one can be told${tail}`
        : `no agent of this machine's catalog is stronger than the one that failed review${tail}`;
    throw new RefusedError({ said: why, kept: why, stronger: true });
  }
  // A subscription held or ahead of its pace gives way to the family's open API agents by rule.
  let diverted: string | undefined;
  if (role !== "review") {
    // A lead or stronger Run keeps its constraint: only API agents in its order can take it.
    const was = cands;
    const inOrder = strongest === undefined ? undefined : new Set(strongest.map(([at]) => at));
    const d = divert(
      config,
      was,
      now,
      inOrder === undefined ? undefined : (x) => inOrder.has(was.indexOf(x)) || false,
    );
    cands = d.cands;
    diverted = d.why;
    if (strongest !== undefined && cands !== was)
      strongest = strongest.flatMap(([at, model]) => {
        const i = cands.indexOf(was[at] as (typeof was)[number]);
        return i < 0 ? [] : [[i, model] as [number, string]];
      });
  }
  const opts = cands.flatMap((cand, i) =>
    cand.held
      ? []
      : cand.agent.models
          .filter((m) => usable(cand.agent.name, m))
          .map((m) => {
            const what = m.description.trim() === "" ? `the model ${m.id}` : m.description;
            const price =
              m.price !== undefined && m.price !== null
                ? ` List price: ${m.price.input_usd} USD in, ${m.price.output_usd} USD out per million tokens.`
                : "";
            return {
              key: `${cand.agent.name}/${m.id}`,
              at: i,
              model: m.id,
              text: `${cand.agent.description} (${cand.agent.family} family): ${what}.${price}`,
            };
          }),
  );
  const keys = opts.map((o) => o.key);
  const on = EFFORTS.filter((e) => cands.some((x) => !x.held && x.agent.efforts.includes(e)));
  const efforts = on.length > 0 ? on : EFFORTS;
  const texts = efforts.map((e) => c.catalog.effort_descriptions[e] ?? EFFORT_TEXT[e]);
  const jev: Jev = loadRouting(config)?.jev ?? {
    key_field: "/jev/typesafeApiKey",
    endpoint: "https://api.typesafe.ai/v1/systemone",
    model: "jev-latest",
    timeout_ms: 8000,
  };
  const body = jevBody(
    jev,
    work,
    role,
    opts.map((o) => [o.key, o.text]),
    texts,
  );
  let judged: Judged | undefined;
  let failure: JevError | undefined;
  // An escalation is a rule, not a question for Jev.
  if (strongest === undefined) {
    try {
      judged = await judge(jev, body, keys, efforts.length, v);
    } catch (e) {
      if (!(e instanceof JevError)) throw e;
      failure = e;
    }
  }
  const sent = judged !== undefined || failure?.sent === true;
  const find = (k: string) => opts.find((o) => o.key === k);
  let order: [number, string][] = [];
  let effort: Effort = "medium";
  let source: Route["source"] = "default";
  let confidence: number | undefined;
  let second: Route["second"];
  let why: string | undefined;
  // The pace of each provider's week corrects the order; the floor stays a hard rule below.
  const names = cands.map((x) => x.agent.name);
  const corr =
    role === "review"
      ? []
      : corrections(
          config,
          cands.map((x) => x.agent),
          now,
        );
  const prefer = preferred(config, role);
  let paceNote: string | undefined;
  if (judged !== undefined) {
    const entries = judged.models.flatMap(([k, p]) => {
      const o = find(k);
      return o === undefined ? [] : [{ at: o.at, model: o.model, p }];
    });
    const preferenceOrder = reorder(entries, [], prefer);
    const paced = reorder(entries, corr, prefer);
    order = paced.map((e) => [e.at, e.model] as [number, string]);
    paceNote =
      [
        note(entries, preferenceOrder, names, "the review model preference"),
        note(preferenceOrder, paced, names, "the pace of the weekly limits"),
      ]
        .filter(Boolean)
        .join("; ") || undefined;
    const two = judged.models[1];
    const o2 = two !== undefined && two[1] > 0 ? find(two[0]) : undefined;
    if (o2 !== undefined && two !== undefined && label(o2.model))
      second = { model: o2.model, probability: two[1] };
    if (judged.named !== undefined)
      why = `Jev named ${judged.named[0]} (confidence ${judged.named[1].toFixed(2)}); the more probable choice runs`;
    effort = efforts[Math.min(judged.effort, efforts.length - 1)] as Effort;
    source = "jev";
    confidence = judged.confidence;
  } else if (strongest !== undefined) {
    order = strongest;
    effort = "high";
    if (lead === undefined) why = "escalation: the most capable model at the highest effort";
    else if (lead.model === "") why = "lead: the most capable model at the highest effort";
    else why = "lead: the model of the setting lead_model at the highest effort";
  } else {
    why = `Jev did not answer: ${failure?.why}`;
  }
  // Jev's own order first; after it, each agent's fallback model (agents Jev was not offered too).
  // An escalation has no fallback: a weaker model is no escalation.
  const fromJev = order.length;
  if (strongest === undefined) {
    const base: Entry[] = cands.map((x, i) => ({ at: i, model: fallback(x.agent), p: 0 }));
    const preferenceOrder = reorder(base, [], prefer);
    const paced = reorder(base, corr, prefer);
    order.push(...paced.map((e) => [e.at, e.model] as [number, string]));
    if (judged === undefined)
      paceNote =
        [
          note(base, preferenceOrder, names, "the review model preference"),
          note(preferenceOrder, paced, names, "the pace of the weekly limits"),
        ]
          .filter(Boolean)
          .join("; ") || undefined;
  }
  // A newer week may have come meanwhile: the threshold is checked again on the store as it is now.
  const later = now + Math.round(performance.now() - began);
  let low: RefusedError | undefined;
  let full = false;
  let taken: [number, string, () => void, Quota | undefined] | undefined;
  let at = 0;
  const latest = storedRevision(config);
  if (latest === null || latest !== previousRevision || (latest !== undefined && latest !== c.rev))
    throw capacityRefused("The agent catalog changed during model selection; choose again.");
  for (; at < order.length; at++) {
    const [i, m] = order[at] as [number, string];
    const a = (cands[i] as Candidate).agent;
    const q = under(config, a, later, role);
    if (q instanceof RefusedError) {
      low ??= q;
      continue;
    }
    // Another session may have refused the model while Jev was answering.
    if (!a.models.some((model) => model.id === m && usable(a.name, model))) continue;
    const seat = takeSeat(config, a.name, cap(c, a.name), total(c));
    if (seat !== undefined) {
      taken = [i, m, seat, q];
      break;
    }
    full = true;
  }
  if (taken === undefined) {
    if (full)
      throw capacityRefused(
        "every agent that may take this work just reached its limit of parallel Runs",
      );
    throw low ?? refused("no agent of this machine's catalog may take this work");
  }
  const [i, model, release, quota] = taken;
  const cand = cands[i] as Candidate;
  // None of Jev's choices could run (a limit or every seat taken): a fallback model is no choice of Jev.
  if (source === "jev" && at >= fromJev) {
    source = "default";
    confidence = undefined;
    second = undefined;
    why =
      "none of Jev's choices could run now (a limit or every seat taken); the first suitable agent's fallback model runs";
  }
  const e = effortFor(cand.agent, effort);
  const route: Route = { tool: cand.agent.name, family: cand.agent.family, model, source };
  if (selected?.sameFamily) route.same_family_review = true;
  if (e !== undefined) route.effort = e;
  if (confidence !== undefined) route.confidence = confidence;
  if (second !== undefined) route.second = second;
  // Jev's order is the one that ran (source jev) or the fallback order was paced (no Jev).
  if (paceNote !== undefined && (source === "jev" || judged === undefined))
    why = why === undefined ? paceNote : `${why}; ${paceNote}`;
  if (diverted !== undefined && cand.agent.api_key !== undefined)
    why = why === undefined ? diverted : `${why}; ${diverted}`;
  if (why !== undefined) route.why = [...why].slice(0, 200).join("");
  const host = sent ? urlHost(jev.endpoint) : undefined;
  if (host !== undefined) route.sent_to = host;
  if (quota !== undefined)
    route.quota =
      quota.resets_at === null
        ? { weekly_left: quota.weekly_left }
        : { weekly_left: quota.weekly_left, resets_at: quota.resets_at };
  const bad = routeError(route);
  if (bad !== undefined) {
    release();
    throw refused(bad);
  }
  try {
    const tool = limitKey(cand.agent).key;
    record(config, { ...journal, tool, at: later, agent: cand.agent.name });
  } catch {
    // The journal only feeds a report: a Run is not refused for it.
  }
  const want =
    e !== undefined
      ? { model: modelNames(cand.agent, model), effort: e }
      : { model: modelNames(cand.agent, model) };
  return withKey(config, cand.agent, {
    catalogRevision: c.rev,
    argv: cand.argv,
    route,
    want,
    acp: true,
    agent: cand.agent.name,
    limit: limitKey(cand.agent),
    release,
  });
}
