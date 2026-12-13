/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// The agents of a machine as the web reads and writes them: paths, plain
// values, the approval step for the terminal, prices, the check line, and
// the live hints of the work stream.

export const EFFORTS = ["low", "medium", "high"];
export const FAMILIES = ["anthropic", "openai", "google"];
export const KEYCHAIN_PREFIX = "hitmeup-";
export const BUDGET_DEFAULT_USD = 200;
const BUDGET_MAX_USD = 100000;

// Where an API agent's credential is kept (the Keychain service name, never a key) and its dollar budget.
export interface ApiKeySetting { keychain: string; budget_usd: number; expires_at: number | null }

export interface Model { id: string; enabled: boolean; gone?: boolean; description: string; input: number | null; output: number | null }
export interface CheckResult { answered: boolean; version?: string; models?: Array<{id: string; name?: string}>; efforts?: string[]; reason?: string }
export interface Check { id: string; state: string; result?: CheckResult | null; reason?: string | null }
export interface Agent {
  name: string; program: string; args: string[]; family: string; description: string; enabled: boolean;
  // Percent of the weekly limit left under which the agent is not chosen.
  threshold: number | null; review_threshold?: number | null; efforts: string[]; fallback_model: string; models: Model[];
  digest: string; awaiting: boolean; open_check: Check | null; last_check: Check | null;
  // The latest limits report of this agent; null until the machine sends one.
  limits: AgentLimits | null;
  // Absent for an agent on a subscription.
  api_key?: ApiKeySetting | null;
}
export interface SubscriptionLimits {
  weekly_left: number; resets_at: number | null; pace_per_hour: number | null; forecast_left: number | null;
  // Absent in the ordinary case: neither a burn-out nor an early end.
  forecast_kind: "burns_out" | "runs_out_early" | null; forecast_hours: number | null; floor: number | null;
}
export interface KeyBudgetLimits {
  budget_usd: number | null; spent_usd: number | null; left_usd: number | null; rate_usd_per_hour: number | null;
  bonus_until: number | null; state: "working" | "off"; off_reason: string | null;
}
export interface Runs24h { total: number; by_role: Array<[string, number]>; by_project: Array<[string, number]> }
export interface AgentLimits {
  subscription: SubscriptionLimits | null; key_budget: KeyBudgetLimits | null; runs_24h: Runs24h | null;
  held: {reason: string; text: string} | null;
}
export interface Limits { total: number; per_agent: Record<string, number> }
export interface Catalog { rev: number; agents: Agent[]; limits: Limits; editable: boolean }

const enc = encodeURIComponent;
export const paths = {
  // The machines whose agents this account sees, and one's catalog by the
  // key it knows the machine by: its id for the owner, another key for a
  // project member, who reads it only.
  machines: "/me/agent-machines",
  read: (k: string) => "/me/agent-machines/" + enc(k) + "/agents",
  list: (w: string) => "/me/workers/" + enc(w) + "/agents",
  agent: (w: string, a: string) => paths.list(w) + "/" + enc(a),
  checks: (w: string, a: string) => paths.agent(w, a) + "/checks",
  check: (w: string, a: string, c: string) => paths.checks(w, a) + "/" + enc(c),
  apply: (w: string, a: string) => paths.agent(w, a) + "/models/apply",
};

const num = (v: any): number | null => typeof v === "number" && Number.isFinite(v) ? v : null;
const text = (v: any): string => typeof v === "string" ? v : "";

// A word that only a shell would need quoted is quoted (a blank one too),
// so the line can be pasted into the terminal as it is shown.
export function quote(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : "'" + word.replace(/'/g, "'\\''") + "'";
}
export function commandLine(program: string, args: string[]): string {
  return [program, ...args].map(quote).join(" ");
}
// The exact step the machine's owner runs in its terminal.
export function approvalStep(name: string): string {
  return "hmu worker trust agent " + (name.startsWith("-") ? "-- " : "") + quote(name);
}

function check(c: any): Check | null {
  if (!c || typeof c !== "object" || !text(c.id)) return null;
  return {id: text(c.id), state: text(c.state), result: c.result && typeof c.result === "object" ? c.result : null, reason: text(c.reason) || null};
}
export function normalizeModel(m: any): Model {
  const gone = m?.gone === true;
  // A gone model counts as off, also when an older server sends it enabled.
  return {id: text(m?.id), enabled: m?.enabled === true && !gone, ...(gone ? {gone: true} : {}), description: text(m?.description),
    input: num(m?.price?.input_usd), output: num(m?.price?.output_usd)};
}
export function normalizeAgent(a: any, checks: any = {}): Agent {
  const models = Array.isArray(a?.models) ? a.models.map(normalizeModel).filter((m: Model) => m.id) : [];
  const t = num(a?.weekly_threshold);
  const review = num(a?.review_weekly_threshold);
  const name = text(a?.name), c = checks && typeof checks === "object" && own(checks, name) ? checks[name] || {} : {};
  return {
    name: text(a?.name), program: text(a?.command?.program), args: Array.isArray(a?.command?.args) ? a.command.args.map(String) : [],
    family: text(a?.family), description: text(a?.description), enabled: a?.enabled !== false,
    threshold: t === null ? null : Math.round(t * 10000) / 100,
    review_threshold: review === null ? null : Math.round(review * 10000) / 100,
    // No efforts listed means none is on, as the machine reads it.
    efforts: Array.isArray(a?.efforts) ? EFFORTS.filter(e => a.efforts.includes(e)) : [],
    fallback_model: text(a?.fallback_model), models, digest: text(a?.digest), awaiting: a?.approval !== "approved",
    open_check: check(c.open), last_check: check(c.last), limits: normalizeLimits(a?.limits),
    ...(obj(a?.api_key) && text(a.api_key.keychain)
      ? {api_key: {keychain: a.api_key.keychain, budget_usd: num(a.api_key.budget_usd) ?? BUDGET_DEFAULT_USD, expires_at: num(a.api_key.expires_at)}} : {}),
  };
}
const obj = (v: any) => v && typeof v === "object" && !Array.isArray(v) ? v : null;
function counts(v: any): Array<[string, number]> {
  const o = obj(v);
  return o ? Object.keys(o).filter(k => own(o, k) && num(o[k]) !== null).map(k => [k, o[k]] as [string, number]) : [];
}
// A report is read as tolerantly as it can be: a part that is missing or
// not the expected shape is left out, never an error; no forecast category
// is the ordinary case.
export function normalizeLimits(raw: any): AgentLimits | null {
  const l = obj(raw);
  if (!l) return null;
  const s = obj(l.subscription), k = obj(l.key_budget), r = obj(l.runs_24h), h = obj(l.held);
  const kind = s?.forecast_kind === "burns_out" || s?.forecast_kind === "runs_out_early" ? s.forecast_kind : null;
  return {
    subscription: s && num(s.weekly_left) !== null ? {weekly_left: s.weekly_left, resets_at: num(s.resets_at), pace_per_hour: num(s.pace_per_hour),
      forecast_left: num(s.forecast_left), forecast_kind: kind, forecast_hours: num(s.forecast_hours), floor: num(s.floor)} : null,
    key_budget: k ? {budget_usd: num(k.budget_usd), spent_usd: num(k.spent_usd), left_usd: num(k.left_usd), rate_usd_per_hour: num(k.rate_usd_per_hour),
      bonus_until: num(k.bonus_until), state: k.state === "off" ? "off" : "working", off_reason: text(k.off_reason) || null} : null,
    runs_24h: r ? {total: num(r.total) ?? 0, by_role: counts(r.by_role), by_project: counts(r.by_project)} : null,
    held: h && text(h.text) ? {reason: text(h.reason), text: text(h.text)} : null,
  };
}
// Limits are kept by agent name, and any label may be one: `__proto__`,
// `constructor`, `toString`. A name is only ever a key of its own: read
// with `limitOf`, written with `withLimit`, never by `obj[name]` alone.
const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
export function limitOf(per: Record<string, number>, name: string): number | null {
  return own(per, name) ? per[name] : null;
}
function setOwn(o: Record<string, number>, k: string, value: number) {
  Object.defineProperty(o, k, {value, enumerable: true, writable: true, configurable: true});
}
export function copyLimits(per: Record<string, number>): Record<string, number> {
  const next: Record<string, number> = {};
  for (const k of Object.keys(per)) setOwn(next, k, per[k]);
  return next;
}
// A copy of `per` with `name` set to `value`, or without it for none.
export function withLimit(per: Record<string, number>, name: string, value: number | null): Record<string, number> {
  const next: Record<string, number> = {};
  for (const k of Object.keys(per)) if (k !== name) setOwn(next, k, per[k]);
  if (value !== null) setOwn(next, name, value);
  return next;
}
export function normalizeCatalog(data: any, editable: boolean): Catalog {
  const agents = (Array.isArray(data?.agents) ? data.agents : []).map((a: any) => normalizeAgent(a, data?.checks)).filter((a: Agent) => a.name);
  let per: Record<string, number> = {};
  for (const [k, v] of Object.entries(data?.concurrency?.per_agent || {})) if (num(v) !== null) per = withLimit(per, k, v as number);
  return {rev: num(data?.rev) ?? 0, agents, editable: editable && data?.can_edit !== false,
    limits: {total: num(data?.concurrency?.total) ?? 1, per_agent: per}};
}

// What the server takes for an agent: the whole of it.
export function agentBody(a: Agent, rev: number) {
  const body: Record<string, any> = {if_rev: rev, name: a.name, command: {program: a.program, args: a.args}, protocol: "acp",
    family: a.family, description: a.description, enabled: a.enabled, efforts: a.efforts,
    models: a.models.map(m => ({id: m.id, enabled: m.enabled && !m.gone, ...(m.gone ? {gone: true} : {}),...(m.description ? {description: m.description} : {}),
      ...(m.input !== null && m.output !== null ? {price: {input_usd: m.input, output_usd: m.output}} : {})}))};
  if (a.threshold !== null) body.weekly_threshold = a.threshold / 100;
  if (a.review_threshold != null) body.review_weekly_threshold = a.review_threshold / 100;
  if (a.fallback_model) body.fallback_model = a.fallback_model;
  if (a.api_key) body.api_key = {keychain: a.api_key.keychain, budget_usd: a.api_key.budget_usd,
    ...(a.api_key.expires_at !== null ? {expires_at: a.api_key.expires_at} : {})};
  return body;
}

// A price: US dollars per million tokens, empty for none.
export function price(value: string): number | null {
  const v = value.trim();
  if (!v) return null;
  if (!/^\d+(\.\d{1,6})?$/.test(v) || Number(v) > 100000) throw new Error("A price is a plain number of dollars from 0 to 100000, such as 3 or 0.25.");
  return Number(v);
}
// The three fields of the API setting as typed; all empty is none. The words
// are the server's. A date is the start of that day, UTC.
export function readApiKey(keychain: string, budget: string, expiry: string): ApiKeySetting | null {
  const k = keychain.trim(), b = budget.trim(), d = expiry.trim();
  if (!k && !b && !d) return null;
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(k) || !k.startsWith(KEYCHAIN_PREFIX))
    throw new Error("The Keychain service is a short label that starts with `" + KEYCHAIN_PREFIX + "`.");
  const n = b ? (/^\d+(\.\d+)?$/.test(b) ? Number(b) : NaN) : BUDGET_DEFAULT_USD;
  if (!Number.isFinite(n) || n <= 0 || n > BUDGET_MAX_USD) throw new Error("The budget is a number of dollars above 0 and at most " + BUDGET_MAX_USD + ".");
  let at: number | null = null;
  if (d) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d), t = m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : NaN;
    if (!m || !Number.isFinite(t) || t <= 0 || new Date(t).toISOString().slice(0, 10) !== d)
      throw new Error("The expiry is a date such as 2027-03-31, or empty for none.");
    at = t / 1000;
  }
  return {keychain: k, budget_usd: n, expires_at: at};
}
export const expiryText = (at: number | null | undefined) => at == null ? "" : new Date(at * 1000).toISOString().slice(0, 10);
export const priceText =(v: number | null) => v === null ? "" : String(v);
export function percentOrNull(value: string, label: string): number | null {
  const v = value.trim();
  if (!v) return null;
  if (!/^\d+(\.\d{1,2})?$/.test(v) || Number(v) > 100) throw new Error(label + " is a number from 0 to 100.");
  return Number(v);
}
export function wholeOrNull(value: string, label: string, min: number, max: number): number | null {
  const v = value.trim();
  if (!v) return null;
  if (!/^\d+$/.test(v) || Number(v) < min || Number(v) > max) throw new Error(label + " is a whole number from " + min + " to " + max + ".");
  return Number(v);
}

// Each agent signs in itself on the machine: a command passes no value under an
// option whose name says secret, and no key. The server decides; this tells it
// before anything is sent.
const SECRET_WORDS = ["token", "secret", "key", "password", "passwd", "credential", "auth", "bearer"];
const KEY_PREFIXES = ["sk-", "sk_", "pk_", "rk_", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "glpat-", "xox", "xapp-", "AKIA", "AIza", "eyJ",
  "npm_", "hf_", "pypi-", "shpat_", "ya29.", "dop_v1_"];
// A value that looks like a key: it begins as a known key does, or it is 32 or
// more letters and digits. No other value (`acp`, `--verbose`, a path) is guessed at.
const keyValue = (v: string) => KEY_PREFIXES.some(p => v.startsWith(p)) || (v.length >= 32 && /^[A-Za-z0-9]+$/.test(v));
// An option (it starts with `-`) whose name, split on `-` and `_`, has a whole
// word that says secret, in any case, whatever value it is given: `--api-key`
// and `--auth_token` do, `--monkey`, `--keyboard` and `--author` do not.
const secretName = (name: string) => name.startsWith("-") && name.split(/[-_]/).some(t => SECRET_WORDS.includes(t.toLowerCase()));
export function secretLike(word: string): boolean {
  const [name, value = ""] = word.split(/=(.*)/s);
  return secretName(name) || keyValue(word) || keyValue(value);
}
export function checkCommand(program: string, args: string[]): string | null {
  if (!program.trim()) return "Enter the path of the program on the machine.";
  const plain = /^[A-Za-z0-9\-_./:=@+,%]*$/;
  if (!plain.test(program) || program.includes("=")) return "The program is a path without spaces or shell syntax.";
  if (args.length > 32) return "At most 32 arguments.";
  for (const a of args) {
    if (!plain.test(a) || a.length > 256) return "An argument is plain text without spaces or shell syntax: " + quote(a);
    if (secretLike(a)) return "No keys or logins in a command: each agent signs in itself on the machine.";
  }
  return null;
}
// A name is what the server takes: a label of at most 80 letters, digits, dots,
// dashes and underscores, and not `.` or `..`, which a request path folds away.
export function checkName(name: string): string | null {
  if (!name) return "Enter the agent's name.";
  if (name.length > 80 || !/^[A-Za-z0-9._-]+$/.test(name) || name === "." || name === "..")
    return "A name is a short label of letters, digits, dots, dashes and underscores, and not . or ..";
  return null;
}
// A family is a short lowercase word, as the server takes it.
export function checkFamily(family: string): string | null {
  if (!family) return "Enter the agent's family, such as anthropic, openai or google.";
  if (family.length > 64 || !/^[a-z0-9][a-z0-9_.-]*$/.test(family)) return "A family is a short lowercase word such as anthropic, openai or google.";
  return null;
}

// What a check says, in one line.
export function checkLine(c: Check | null): {state: string; text: string} {
  if (!c) return {state: "none", text: "Not checked yet."};
  if (c.state === "pending") return {state: "pending", text: "Check pending: waiting for the machine to take it."};
  if (c.state === "taken") return {state: "pending", text: "Check pending: the machine is starting the agent."};
  const r = c.result;
  if (c.state === "done" && r?.answered) {
    const n = r.models?.length || 0;
    return {state: "answered", text: ["Answered", r.version ? "version " + r.version : "no version given",
      n + " model" + (n === 1 ? "" : "s"), "efforts: " + (r.efforts?.length ? r.efforts.join(", ") : "none")].join(" · ")};
  }
  return {state: "failed", text: "Not answered: " + (c.reason || "no reason given.")};
}
export const running = (c: Check | null | undefined) => Boolean(c && ["pending", "taken"].includes(c.state));
export const stale = (e: any) => e?.status === 409 && /stale/.test(String(e?.code || ""));
export const errorText = (e: any) => e?.status === 403 ? "Only the machine's owner can change its agents." : e?.message || "Request failed. Try again.";

// Live hints about agents: the machines whose catalog changed (by the key
// this page knows them by), or a reset when the stream may have missed some.
export interface Hint { machines?: string[]; reset?: boolean }
type Listener = (hint: Hint) => void;
const listeners = new Set<Listener>();
export function onAgents(listener: Listener, signal?: AbortSignal): () => void {
  listeners.add(listener);
  const stop = () => { listeners.delete(listener); };
  signal?.addEventListener("abort", stop, {once: true});
  return stop;
}
// Never throws: a listener's failure must not break the stream.
export function agentsChanged(hint: Hint) {
  for (const listener of [...listeners]) {
    try { listener(hint); } catch (e) { console.error(e); }
  }
}
export function listenerCount() { return listeners.size; }
