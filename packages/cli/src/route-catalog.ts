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
// catalog's order, its fallback model, effort medium. A review goes to
// another family than the build.

import { type Agent, type Effort, label, routeError } from "@hitmeup/proto";
import { at } from "./json.ts";
import { limitKey } from "./limit-key.ts";
import { type Chosen, RefusedError, type Route } from "./route.ts";
import { effortFor, fallback, urlHost } from "./route-catalog-util.ts";
import { FLOOR, type Jev, loadRouting } from "./route-config.ts";
import { divert } from "./route-divert.ts";
import { JevError, type Judged, jevBody, judge } from "./route-jev.ts";
import { held, localText, utcText } from "./route-limits.ts";
import { corrections, type Entry, note, preferred, reorder } from "./route-pace-choice.ts";
import { pool } from "./route-pool.ts";
import { type Quota, stored } from "./route-quota.ts";
import { record } from "./route-runs.ts";
import { escalationOf, type Failed, leadOf, leadOrder, strongerOrder } from "./route-stronger.ts";
import { type Cached, cap, launch, modelNames, total } from "./worker-catalog.ts";
import { takeSeat } from "./worker-lanes-util.ts";
import { loadPolicy, type Role } from "./worker-policy.ts";

const EFFORTS: Effort[] = ["low", "medium", "high"];
const EFFORT_TEXT: Record<Effort, string> = {
  low: "Mechanical, well-specified work: little reasoning.",
  medium: "Ordinary work: some reasoning.",
  high: "Subtle or risky work: careful reasoning.",
};

/** An agent under its threshold: the line for the console (local time) and for the record (UTC). */
function underRefused(tool: string, q: Quota, floor: number): RefusedError {
  const text = (until?: string) =>
    `the ${tool} weekly limit has ${(q.weekly_left * 100).toFixed(0)} % left${until !== undefined ? ` until ${until}` : ""}, under the floor of ${(floor * 100).toFixed(0)} %`;
  const r = q.resets_at;
  return new RefusedError({
    said: text(r === null ? undefined : localText(r)),
    kept: text(r === null ? undefined : utcText(r)),
  });
}

const refused = (why: string) => new RefusedError({ said: why, kept: why });

/** The stored week of `a`'s provider, or why its own threshold refuses it. */
function under(config: string, a: Agent, now: number): Quota | undefined | RefusedError {
  // An API agent has no weekly threshold: its own rule is the floor of its budget (agent-budget.ts).
  if (a.api_key !== undefined) return undefined;
  const q = stored(config, limitKey(a).key, now);
  const floor = a.weekly_threshold ?? FLOOR;
  if (q !== undefined && held(q.weekly_left, floor)) return underRefused(a.name, q, floor);
  return q;
}

interface Candidate {
  agent: Agent;
  argv: string[];
  /** Below its threshold when the choice began: not offered to Jev, but a fallback. */
  held: boolean;
}

/** Every agent that may take a Run now, none of the family `avoid`; else why none may. */
function candidates(config: string, c: Cached, now: number, avoid?: string): Candidate[] {
  const trust = loadPolicy(config).trust;
  // The pool the report of the limits reads too (route-pool.ts).
  let p: ReturnType<typeof pool>;
  try {
    p = pool(config, c, trust, avoid, now);
  } catch (e) {
    throw refused((e as Error).message);
  }
  const out: Candidate[] = [];
  let low: RefusedError | undefined;
  const full = p.full;
  for (const a of p.open) {
    const u = under(config, a, now);
    if (u instanceof RefusedError) {
      low ??= u;
      try {
        out.push({ agent: a, argv: launch(trust, a), held: true });
      } catch {
        // Not launchable: no fallback either.
      }
    } else out.push({ agent: a, argv: launch(trust, a), held: false });
  }
  if (out.some((x) => !x.held)) return out;
  if (low !== undefined) throw low;
  if (full !== undefined) {
    throw refused(
      `every agent that may take this work runs as many Runs as the limits allow (the agent ${full}; the limits of parallel Runs in all or per agent)`,
    );
  }
  if (p.shut.length > 0) throw refused(p.shut.map((x) => x.why).join("; "));
  throw refused("no agent of this machine's catalog may take this work");
}

/** Why no work is taken now: no agent of the catalog may take it. */
export function catalogBlocked(config: string, c: Cached, now: number): string | undefined {
  try {
    candidates(config, c, now);
    return undefined;
  } catch (e) {
    if (e instanceof RefusedError) return `${e.refused.said}; no work is taken`;
    throw e;
  }
}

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

/** The agent, model and effort of a Run of role `role` with hand-off `h`; throws a RefusedError. */
export function chooseRun(
  config: string,
  c: Cached,
  role: Role,
  h: unknown,
  v: (k: string) => string | undefined,
  now: number,
  note: (line: string) => void = () => {},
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
  return pick(config, c, role, workText(h), avoid, v, now, stronger, leadOf(h));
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
): Promise<Chosen> {
  const began = performance.now();
  let cands = candidates(config, c, now, avoid);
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
  {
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
          .filter((m) => m.enabled)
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
  const corr = corrections(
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
  let taken: [number, string, () => void, Quota | undefined] | undefined;
  let at = 0;
  for (; at < order.length; at++) {
    const [i, m] = order[at] as [number, string];
    const a = (cands[i] as Candidate).agent;
    const q = under(config, a, later);
    if (q instanceof RefusedError) {
      low ??= q;
      continue;
    }
    const seat = takeSeat(config, a.name, cap(c, a.name), total(c));
    if (seat !== undefined) {
      taken = [i, m, seat, q];
      break;
    }
  }
  if (taken === undefined)
    throw (
      low ?? refused("every agent that may take this work just reached its limit of parallel Runs")
    );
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
    record(config, { tool: limitKey(cand.agent).key, role, at: later });
  } catch {
    // The journal only feeds a report: a Run is not refused for it.
  }
  const want =
    e !== undefined
      ? { model: modelNames(cand.agent, model), effort: e }
      : { model: modelNames(cand.agent, model) };
  return {
    argv: cand.argv,
    route,
    want,
    acp: true,
    agent: cand.agent.name,
    limit: limitKey(cand.agent),
    release,
  };
}
