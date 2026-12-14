/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// Which model a Run used and who chose it, and a model's list price, as
// plain text for the Board and the Team. The server gives the summary.

export interface Route {
  summary?: string; why?: string; sent_to?: string;
  model?: string; effort?: string | null; source?: string; confidence?: number | null;
  same_family_review?: boolean;
  quota?: {weekly_left?: number; resets_at?: number};
}

/// "sonnet-5-5 medium, Jev 61 %": the model of a Run in a few words, for
/// the line of the Run that is always shown.
export function routeShort(r: Route | null | undefined): string {
  if (!r?.model) return "";
  const who = r.source === "jev"
    ? "Jev" + (typeof r.confidence === "number" ? " " + Math.round(r.confidence * 100) + " %" : "")
    : "default";
  return [r.model.replace(/^claude-/, ""), r.effort].filter(Boolean).join(" ") + ", " + who
    + (r.same_family_review ? " (same-family review)" : "");
}
export interface Offer { name: string; id: string; price?: {input_micros: number; output_micros: number} }

export function routeText(r: Route | null | undefined): string {
  if (!r?.summary) return "";
  const parts = [r.summary + (r.why ? ": " + r.why : "")];
  const left = r.quota?.weekly_left;
  if (typeof left === "number") {
    const until = r.quota?.resets_at ? " until " + new Date(r.quota.resets_at * 1000).toLocaleString() : "";
    parts.push(Math.round(left * 100) + " % of the week left" + until);
  }
  return parts.join(" · ");
}

export interface Machine { name?: string | null; running?: number; max: number; tools?: Record<string, number>; blocked?: string | null; project_only?: boolean }

/// "studio · 3 of 10 agents working · claude up to 10 · codex up to 10"
export function machineText(m: Machine | null | undefined): string {
  if (!m || !m.max) return "";
  const tools = Object.entries(m.tools || {}).map(([t, n]) => t + " up to " + n);
  const parts = [m.name || "A machine", (m.running || 0) + " of " + m.max + " agents working" + (m.project_only ? " on this project" : ""), ...tools];
  if (m.blocked) parts.push("no new work: " + m.blocked);
  return parts.join(" · ");
}

export interface Entry { n: number; at: number; kind: string; title: string; state?: string; output?: string }

/// The last line of a command's output that says something.
export function lastLine(output: string | null | undefined): string {
  const lines = (output || "").split("\n").map(l => l.trimEnd()).filter(l => l && !l.startsWith("… earlier output dropped"));
  return lines[lines.length - 1] || "";
}

/// "for 12 s", "for 3 min 5 s", "for 1 h 5 min": how long a Run has run.
/// Under an hour the seconds show, so a live Run's clock is seen to move.
export function since(startMs: number | null | undefined, nowMs: number): string {
  if (!startMs) return "";
  const s = Math.max(0, Math.floor((nowMs - startMs) / 1000));
  if (s < 60) return "for " + s + " s";
  const m = Math.floor(s / 60);
  if (m < 60) return "for " + m + " min " + (s % 60) + " s";
  return "for " + Math.floor(m / 60) + " h" + (m % 60 ? " " + (m % 60) + " min" : "");
}
export interface Activity { source?: string | null; entries?: Entry[]; total?: number }

/// "edit src/main.rs (done)"
export function entryText(e: Entry | null | undefined): string {
  if (!e?.title) return "";
  return e.kind + " " + e.title + (e.state ? " (" + e.state + ")" : "");
}

/// The lines of a Run's activity, oldest first, and a heading for them.
export function activityLines(a: Activity | null | undefined): {heading: string; lines: string[]} | null {
  if (!a) return null;
  const entries = a.entries || [], total = a.total ?? entries.length;
  if (!total) return a.source === "none"
    ? {heading: "Activity · none: its program gives no event stream", lines: []}
    : {heading: "Activity · nothing yet", lines: []};
  const time = (ms: number) => new Date(ms).toLocaleTimeString();
  const heading = "Activity · " + total + (total === 1 ? " entry" : " entries") +
    (total > entries.length ? ", the last " + entries.length + " shown" : "");
  return {heading, lines: entries.map(e => time(e.at) + " · " + entryText(e))};
}

export interface Usage { used?: number; size?: number; cost?: {amount?: number; currency?: string} | null }

/// "Context 12,345 of 200,000 tokens · cost 0.45 USD": what an ACP agent said
/// its session uses. Without a cost only the tokens; when the agent said
/// nothing (no tokens), an empty text, never zeros.
export function usageText(u: Usage | null | undefined): string {
  if (!u || typeof u.used !== "number" || typeof u.size !== "number") return "";
  const n = (v: number) => v.toLocaleString("en-US");
  const parts = ["Context " + n(u.used) + " of " + n(u.size) + " tokens"];
  const c = u.cost;
  if (c && typeof c.amount === "number" && Number.isFinite(c.amount) && c.currency)
    parts.push("cost " + amountText(c.amount) + " " + c.currency);
  return parts.join(" · ");
}

const trimmed = (s: string) => s.includes(".") ? s.replace(/\.?0+$/, "") : s;

/// An amount with four decimals, or four significant digits when it is
/// smaller ("0.00004"), so a cost that is not zero never reads as zero:
/// "0.45", "2", "0.1235", "0.0000008"; below a trillionth, "1.5e-13".
export function amountText(x: number): string {
  if (x === 0 || !Number.isFinite(x)) return "0";
  if (Math.abs(x) < 1e-12) {
    const [mantissa, exp] = x.toExponential(3).split("e");
    return trimmed(mantissa ?? "") + "e" + exp;
  }
  const places = Math.min(15, Math.max(4, 3 - Math.floor(Math.log10(Math.abs(x)))));
  return trimmed(x.toFixed(places));
}

const usd = (micros: number) => "$" + Number((micros / 1e6).toFixed(4));

export function offerText(o: Offer): string {
  const price = o.price ? " " + usd(o.price.input_micros) + " / " + usd(o.price.output_micros) : "";
  return o.name + price;
}

export function offersText(list: Offer[] | null | undefined): string {
  return (list || []).map(offerText).join(" · ");
}

export interface Limit { tool: string; left?: number | null; resets_at?: number | null; read_at?: number | null; threshold?: number | null; paused?: boolean; spend_rate?: number | null; forecast?: number | null; run_share?: number | null; build_fix_share?: number | null }
export type LimitState = "known" | "unknown" | "reset";
export interface LimitLine { tool: string; state: LimitState; text: string }

const local = (seconds: number) => new Date(seconds * 1000).toLocaleString();
const toolName = (t: string) => t === "claude" ? "Claude" : t === "codex" ? "Codex" : t;
const number = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
/// A share as a percent, rounded to one decimal.
const pct = (v: number) => Number((v * 100).toFixed(1)) + " %";
/// The weekly forecast at the reset: a remaining share, or a shortfall that runs out before the reset. Not clamped.
export function forecastPart(forecast: number): string {
  return forecast >= 0
    ? pct(forecast) + " projected remaining at reset"
    : pct(-forecast) + " short · runs out before the reset";
}

/// One provider's weekly limit as one line, with times in the viewer's zone.
/// No number: "limit not known yet". The reset time passed: the old share is
/// not shown as current, the week is said to be reset.
export function limitLine(l: Limit, nowMs: number): LimitLine {
  const name = toolName(l.tool);
  const updated = number(l.read_at) ? "updated " + local(l.read_at) : "update time not known";
  if (!number(l.left)) {
    const parts = [name, "limit not known yet"];
    if (number(l.resets_at)) parts.push("resets " + local(l.resets_at));
    return {tool: l.tool, state: "unknown", text: [...parts, updated].join(" · ")};
  }
  if (number(l.resets_at) && l.resets_at * 1000 <= nowMs)
    return {tool: l.tool, state: "reset", text: [name, "the week has reset, waiting for new data", "reset " + local(l.resets_at), "last " + updated].join(" · ")};
  const parts = [name, Math.round(l.left * 100) + " % of the week left",
    number(l.resets_at) ? "resets " + local(l.resets_at) : "reset time not known", updated];
  if (number(l.spend_rate)) parts.push("rate " + pct(l.spend_rate) + " of the week per hour");
  if (number(l.forecast))
    parts.push(forecastPart(l.forecast));
  if (number(l.run_share)) parts.push(pct(l.run_share) + " of Runs in 24 h");
  if (number(l.build_fix_share)) parts.push(pct(l.build_fix_share) + " of build/fix Runs in 24 h");
  if (l.paused) parts.push("no new Runs" + (number(l.threshold) ? " under " + Math.round(l.threshold * 100) + " %" : ""));
  return {tool: l.tool, state: "known", text: parts.join(" · ")};
}

/// The lines of a machine's limits, Claude first. An empty list says so.
export function limitLines(limits: Limit[] | null | undefined, nowMs: number): LimitLine[] {
  const order = (t: string) => t === "claude" ? 0 : t === "codex" ? 1 : 2;
  const lines = [...(limits || [])].sort((a, b) => order(a.tool) - order(b.tool)).map(l => limitLine(l, nowMs));
  return lines.length ? lines : [{tool: "", state: "unknown", text: "Weekly limits: not reported by this machine yet"}];
}

export interface Budget { agent: string; budget_usd?: number; spent_usd?: number; estimated_usd?: number; left_usd?: number; spend_rate_usd_per_hour?: number; expires_at?: number | null; forecast?: number | null; off?: string | null }

const money = (v: number) => "$" + Number(v.toFixed(2));

/// One API agent's dollar budget as a line: what is left, the rate per hour,
/// how much of the spend is an estimate, the expiry and the reason it is off.
export function budgetLine(b: Budget): LimitLine {
  const parts = [b.agent];
  if (number(b.left_usd))
    parts.push(money(b.left_usd) + " left" + (number(b.budget_usd) ? " of " + money(b.budget_usd) + " budget" : ""));
  if (number(b.spend_rate_usd_per_hour)) parts.push("rate " + money(b.spend_rate_usd_per_hour) + " per hour");
  if (number(b.spent_usd) && number(b.estimated_usd) && b.spent_usd > 0)
    parts.push(Math.round(b.estimated_usd / b.spent_usd * 100) + " % of the spend is an estimate");
  if (number(b.expires_at)) parts.push("credit ends " + local(b.expires_at));
  if (number(b.forecast))
    parts.push(b.forecast >= 0 ? "forecast " + money(b.forecast) + " left at the end" : "runs out before the end (forecast " + money(b.forecast) + ")");
  if (b.off) parts.push("switched off: " + b.off);
  return {tool: "", state: b.off ? "unknown" : "known", text: parts.join(" · ")};
}

const FAR = 2 ** 31 - 1;

export interface LimitsLive { take(next: LimitsLive): void; stop(): void; refresh?(): void; limits: Limit[] | null | undefined; budgets?: Budget[] | null; nowFn: () => number }

/// Fill `host` with the limit lines and keep them true while the page stays
/// open: when the nearest reset time arrives the lines are drawn again, so an
/// expired share is never left on screen as current. A timer only touches the
/// lines it made, also while they wait detached for their page. When a refresh keeps
/// this host in place of a new one, `take` moves the new data and its timer to
/// the kept lines and clears the old timer (see reconcile.mjs).
export function showLimits(host: HTMLElement, limits: Limit[] | null | undefined, cls: string, nowFn: () => number = Date.now, budgets?: Budget[] | null): void {
  const wrap = document.createElement("div");
  host.append(wrap);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const live: LimitsLive = {
    limits, budgets, nowFn,
    stop() { if (timer !== undefined) clearTimeout(timer); timer = undefined; },
    take(next) { live.stop(); next.stop(); live.limits = next.limits; live.budgets = next.budgets; live.nowFn = next.nowFn; draw(); arm(); },
  };
  const draw = () => {
    const spend = (live.budgets || []).map(budgetLine);
    // Budgets without weekly limits: the "not reported" line would be wrong.
    const weekly = !(live.limits || []).length && spend.length ? [] : limitLines(live.limits, live.nowFn());
    wrap.replaceChildren(...[...weekly, ...spend].map(l => {
      const p = document.createElement("p");
      p.className = cls; p.textContent = l.text; p.dataset.state = l.state;
      if (l.tool) p.dataset.tool = l.tool;
      return p;
    }));
  };
  const arm = () => {
    live.stop();
    const now = live.nowFn();
    const next = (live.limits || []).filter(l => number(l.left) && number(l.resets_at) && l.resets_at * 1000 > now).map(l => (l.resets_at as number) * 1000);
    if (!next.length) return;
    timer = setTimeout(() => {
      timer = undefined;
      // Also while the block waits detached for the rest of its page: it is
      // drawn true before it is mounted. The chain ends at the last reset.
      draw(); arm();
    }, Math.min(Math.min(...next) - now + 1, FAR));
  };
  live.refresh = () => { draw(); arm(); };
  (host as any).limitsLive = live;
  if (host.setAttribute) host.setAttribute("data-limits-live", "");
  draw(); arm();
}

export interface Held { tool: string; machine?: string | null; left?: number | null; threshold?: number | null; resets_at?: number | null }

/// A provider a machine of the project holds back, as one sentence: who, how
/// much is left, the threshold, and until when (the viewer's zone). The
/// machine's name is only there for its owner. Without a reset time it says so.
export function heldText(h: Held): string {
  const name = toolName(h.tool);
  const left = number(h.left) ? Math.round(h.left * 100) + " % of the week left" : "the week's limit is low";
  const under = number(h.threshold) ? ", under the " + Math.round(h.threshold * 100) + " % threshold" : ", under its threshold";
  const until = number(h.resets_at) ? "until " + local(h.resets_at) : "and the reset time is not known";
  return (h.machine || "A machine") + " holds back " + name + ": " + left + under + ". New Runs do not go to " + name + " " + until + ".";
}

export interface LimitWaitNote { reason?: string; role?: string; agents?: {agent: string; provider?: string | null; resets_at?: number | null}[]; resets_at?: number | null }

/// A Ticket that waits only for a weekly limit, as one line on its card: the
/// agents (with their providers) it awaits and the first reset in the viewer's
/// zone, or that the reset time is not known.
export function limitWaitText(w: LimitWaitNote): string {
  if (w.reason) return "Review waits for " + w.reason;
  const who = (w.agents || []).map(a => a.provider ? a.agent + " (" + toolName(a.provider) + ")" : a.agent).join(", ") || "an agent";
  const when = number(w.resets_at) ? "resets " + local(w.resets_at) : "reset time not known";
  return "Waits for " + who + " under its weekly limit · " + when;
}

/// The notes to show now: a provider whose reset time passed is not held.
export function heldNow(held: Held[] | null | undefined, nowMs: number): Held[] {
  return (held || []).filter(h => !(number(h.resets_at) && h.resets_at * 1000 <= nowMs));
}

/// Fill `host` with one note per held provider and keep them true while the
/// page stays open: at the nearest reset time the notes are drawn again, so a
/// note goes away without a reload. Same life as `showLimits` (a kept host
/// takes the new data through `take`, see reconcile.mjs).
export function showHeld(host: HTMLElement, held: Held[] | null | undefined, cls: string, nowFn: () => number = Date.now): void {
  const wrap = document.createElement("div");
  host.append(wrap);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const live: any = {
    limits: held, nowFn,
    stop() { if (timer !== undefined) clearTimeout(timer); timer = undefined; },
    take(next: any) { live.stop(); next.stop(); live.limits = next.limits; live.nowFn = next.nowFn; draw(); arm(); },
  };
  const draw = () => {
    wrap.replaceChildren(...heldNow(live.limits, live.nowFn()).map(h => {
      const p = document.createElement("p");
      p.className = cls; p.textContent = heldText(h); p.dataset.tool = h.tool;
      return p;
    }));
  };
  const arm = () => {
    live.stop();
    const now = live.nowFn();
    const next = heldNow(live.limits, now).filter(h => number(h.resets_at)).map(h => (h.resets_at as number) * 1000);
    if (!next.length) return;
    timer = setTimeout(() => { timer = undefined; draw(); arm(); }, Math.min(Math.min(...next) - now + 1, FAR));
  };
  live.refresh = () => { draw(); arm(); };
  (host as any).limitsLive = live;
  if (host.setAttribute) host.setAttribute("data-limits-live", "");
  draw(); arm();
}

/// Draw every limit block under `root` again against the clock. Called when a
/// page is mounted: a timer of a block that waited detached may have run late.
export function refreshLimits(root: {querySelectorAll?: (s: string) => ArrayLike<any>} | null | undefined): void {
  for (const h of Array.from(root?.querySelectorAll?.("[data-limits-live]") || [])) h.limitsLive?.refresh?.();
}

/// Which open page reads its machine limits again after the work stream came
/// back: reports of machines are not replayed after a gap. Personal Machines
/// reads "machines", the Team of a project reads "live"; others nothing.
export function rereadAfterGap(place: {view?: string; project?: string | null; tab?: string}, open: boolean): "machines" | "live" | "" {
  if (!open || place.view !== "settings") return "";
  if (!place.project && place.tab === "machines") return "machines";
  return place.project && place.tab === "team" ? "live" : "";
}
