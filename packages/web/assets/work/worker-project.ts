/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {el, button, message, status, field, select, workers, approved} from "./worker-ui.mjs";
import type {WorkerContext} from "./worker-ui.ts";
import {prepare} from "./worker-intake.mjs";

import {trackFields,showKept} from "./form-drafts.mjs";
import {addSource} from "./draft-store.mjs";

/// New project: a name (as the list shows it), a short description, and
/// optionally a repository. With a repository the owner's machine (picked
/// without asking when there is one) gets its team in the project: no check
/// template (the builder and the reviewer decide what to run) and no Git
/// author fields (the machine's git config signs the commits).
///
/// The creation of a project outlives its form. A creation under way, a
/// project created without its worker team, or a POST whose result is unknown
/// (the project may exist) holds every reload, on every screen, until the
/// form opened again finishes it. `unknown` is settled only by an answer to a
/// later attempt.
interface Progress {
  created?: {id: string; name: string};
  attempt?: {name: string; key: string};
  unknown: boolean;
  creating: boolean;
}
let progress: Progress = {unknown: false, creating: false};
/// The Git author Prepare found (and as the owner edited it), for the repository and machine it was
/// found for: the form opened again shows it back with them.
/// Kept for the tab's session too, so a reload keeps it as the rest of the draft is kept (any
/// storage failing loses only this, never the form).
type KeptAuthor = {name: string; email: string; source: string; machine: string};
const AUTHOR_KEY = "hmu-new-project-author";
const store = (): Storage | undefined => { try { return globalThis.sessionStorage; } catch { return undefined; } };
let keptAuthor: KeptAuthor | undefined = (() => {
  try { const v = JSON.parse(store()?.getItem(AUTHOR_KEY) ?? "null"); return v && typeof v.name === "string" && typeof v.email === "string" && typeof v.source === "string" && typeof v.machine === "string" ? v : undefined; }
  catch { return undefined; }
})();
function keepAuthor(a: KeptAuthor | undefined): void {
  keptAuthor = a;
  try { if (a) store()?.setItem(AUTHOR_KEY, JSON.stringify(a)); else store()?.removeItem(AUTHOR_KEY); } catch { /* not kept past this page */ }
}

export function creationBlocker(): string | null {
  const {created, attempt, unknown, creating} = progress;
  if (creating) return "A project is being created. Wait until it ends.";
  if (created) return "Project " + created.name + " was created, but its worker team is not set up. Open «New project» and press «Retry worker setup».";
  if (unknown) return "Whether project " + (attempt?.name || "") + " was created is unknown. Open «New project» and press «Create project» again.";
  return null;
}
addSource({dirty: () => !!creationBlocker(), blockers: () => [creationBlocker()].filter((t): t is string => !!t), save: () => []});

/// Tests start each page afresh.
export function resetCreation(): void { progress = {unknown: false, creating: false}; keepAuthor(undefined); }

/// The project's address part from the name typed: lower case, spaces and other signs as dashes.
export function slugOf(typed: string): string {
  return typed.trim().toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9_-]+/g, "-").replace(/-{2,}/g, "-").replace(/^[-_]+|-+$/g, "").slice(0, 64);
}

export async function newProject(ctx: WorkerContext): Promise<HTMLElement> {
  const root = el("section", "board-view", el("h1", "h1", "New project")), form = el("form", "panel worker-project-form"), note = status();
  const name = field("Project name"), repo = field("Repository (GitHub URL or local path, optional)");
  const description = el("textarea", "field") as HTMLTextAreaElement;
  description.setAttribute("aria-label", "Description"); description.rows = 3;
  description.placeholder = "What the project is about, in a sentence or two";
  const descriptionNode = el("label", "stack", "Description", description);
  const base = field("Base branch", "main"), group = field("Working group", "dev");
  // The machines are needed only for a repository; a project without one is created anyway.
  let list: any[] = [];
  try { list = workers(await ctx.api("/me/workers", {signal: ctx.readSignal || ctx.signal})).filter(approved); }
  catch { list = []; }
  const machine = select("Machine", list.map(w => [w.id, w.name]));
  // One machine is picked without asking; with several, the owner chooses (the choice is shown only then).
  if (list.length === 1) machine.input.value = list[0].id;
  machine.node.hidden = list.length < 2;
  const advanced = el("details", "worker-advanced", el("summary", "h3", "Project options"), base.node, group.node, machine.node);
  // Prepare: the machine reads the repository and fills the fields (all still editable).
  // The Git author found, and the repository and machine it was found for (it goes only with them).
  let author: {name: ReturnType<typeof field>; email: ReturnType<typeof field>; source: string; machine: string} | undefined;
  const dropAuthor = () => {
    // What is kept goes too, whether its fields are shown now or not.
    keepAuthor(undefined);
    if (!author) return;
    const gone = [author.name.node, author.email.node] as any[];
    const parent = advanced as any;
    for (const n of gone) if (typeof n.remove === "function") n.remove();
    if (Array.isArray(parent.children)) parent.children = parent.children.filter((n: any) => !gone.includes(n));
    author = undefined; keepAuthor(undefined);
  };
  /// The author fields with `a` in them, for repository `source` on machine `on` (kept as edited).
  const showAuthor = (a: {name: string; email: string}, source: string, on: string) => {
    if (!author) {
      const f = {name: field("Git author name"), email: field("Git author email")};
      advanced.append(f.name.node, f.email.node);
      author = {...f, source, machine: on};
      const keep = () => { if (author) keepAuthor({name: author.name.input.value, email: author.email.input.value, source: author.source, machine: author.machine}); };
      f.name.input.addEventListener("input", keep); f.email.input.addEventListener("input", keep);
    }
    author.source = source; author.machine = on;
    author.name.input.value = a.name; author.email.input.value = a.email;
    keepAuthor({name: a.name, email: a.email, source, machine: on});
  };
  const prep = button("Prepare", "btn btn--line", async () => {
    const source = repo.input.value.trim(), on = machine.input.value;
    if (!source) { note.textContent = "Enter the repository: a GitHub URL or a path on your machine."; return; }
    if (!on && list.length > 1) { (advanced as any).open = true; note.textContent = "Choose the machine to read it on (Project options)."; return; }
    if (!on) { note.textContent = "No machine of yours is approved to read a repository. Enroll one, or fill the fields yourself."; return; }
    // Prepare and Create never run at once: what is sent is what is shown.
    const wasDisabled = submit.disabled;
    prep.disabled = true; submit.disabled = true; note.textContent = "Reading the repository on your machine…";
    // What the owner types while it reads stays: only a field left as it was is filled.
    const before = {name: name.input.value, description: description.value, base: base.input.value};
    try {
      const r = await prepare(ctx, on, source, ctx.prepareOptions);
      // Another repository or machine chosen meanwhile: this answer is not theirs.
      if (repo.input.value.trim() !== source || machine.input.value !== on) { note.textContent = "The repository or the machine changed: prepare again."; return; }
      if (!r.ok) { note.textContent = r.why; return; }
      const a = r.answer;
      if (!state.created && name.input.value === before.name) name.input.value = a.name;
      // An empty description (none made) leaves the one there as it is.
      if (a.description && description.value === before.description) description.value = a.description;
      if (a.base && !base.input.disabled && base.input.value === before.base) base.input.value = a.base;
      // An author only for this repository: one found for an earlier one goes.
      if (a.author) showAuthor(a.author, source, on);
      else dropAuthor();
      note.textContent = a.note ?? "Prepared. Check the fields, then create the project.";
    } catch (e) { note.textContent = message(e); }
    finally { prep.disabled = false; submit.disabled = wasDisabled; }
  });
  let pending: any;
  const state = progress;
  const submit = button("Create project", "btn btn--primary", async () => {
    if (submit.disabled) return;
    state.creating = true; prep.disabled = true;
    try { await create(); } finally { state.creating = false; prep.disabled = false; }
  });
  function lock(created: {id: string; name: string}) {
    root.dataset.projectId = created.id;
    if (!name.input.value.trim()) name.input.value = created.name;
    for (const f of [name, base, group, machine]) f.input.disabled = true;
    description.disabled = true;
  }
  async function create() {
    const typed = name.input.value.trim(), slug = slugOf(typed), url = repo.input.value.trim();
    if (!state.created && !/^[a-z0-9][a-z0-9_-]*$/.test(slug)) { note.textContent = "Enter the project's name."; return; }
    if (url && !machine.input.value && list.length > 1) { (advanced as any).open = true; note.textContent = "Choose the machine to work on the repository (Project options)."; return; }
    if (url && !machine.input.value) { note.textContent = "No machine of yours is approved to work on a repository. Enroll one, or create the project without a repository."; return; }
    if (url && (!base.input.value.trim() || !group.input.value.trim())) { note.textContent = "Enter the base branch and the working group (Project options)."; return; }
    submit.disabled = true;
    try {
      // The Git author only when Prepare found one for this very repository and machine, and both
      // its fields are kept.
      const mine = author && author.source === url && author.machine === machine.input.value;
      const who = mine && author && author.name.input.value.trim() && author.email.input.value.trim()
        ? {name: author.name.input.value.trim(), email: author.email.input.value.trim()} : undefined;
      pending = url ? {worker_id: machine.input.value, group: group.input.value.trim(),
        repo: {name: "work", url, base: base.input.value.trim(), ...(who ? {author: who} : {})}} : null;
      if (!state.created) {
        if (state.attempt?.name !== slug) state.attempt = {name: slug, key: crypto.randomUUID()};
        let result: any;
        const body = {name: slug, display_name: typed, description: description.value.trim() || null};
        try { result = await ctx.api("/projects", {method: "POST", key: state.attempt.key, body, signal: ctx.signal}); }
        catch (e: any) { state.unknown = !e?.status || e.status >= 500 || e.status === 408 || e.status === 429; throw e; }
        state.unknown = false;
        state.created = {id: result.id || result.project?.id || slug, name: result.name || result.project?.name || slug};
        lock(state.created);
      }
      if (pending) await ctx.api("/projects/" + encodeURIComponent(state.created.name) + "/worker-team", {method: "PUT", body: pending, signal: ctx.signal});
      // Finished: nothing holds a reload any more.
      const done = state.created;
      if (progress === state) resetCreation();
      note.textContent = pending ? "Project and worker team created." : "Project created."; submit.textContent = "Project created";
      await ctx.go?.({project: done.name, view: "board"});
    } catch (e) {
      note.textContent = (state.created ? "Project " + state.created.name + " created (" + state.created.id + "). Worker setup failed. Retry safely. " : "") + message(e);
      submit.textContent = state.created ? "Retry worker setup" : "Create project"; submit.disabled = false;
    }
  }
  form.addEventListener("submit", (event: Event) => {event.preventDefault(); submit.click();});
  // As the owner shaped it: Name and Description, or a repository that fills them (Prepare).
  form.append(name.node, descriptionNode, repo.node, el("div", "row", prep), advanced,
    el("p", "note", "With a repository, your machine's agents plan, build and review in it; nothing lands in the base branch until you accept it."), submit, note);
  root.append(form);
  // Typed fields are a draft. They come back when the form is opened again,
  // also after leaving it for another screen.
  const fields: Record<string, any> = {name: name.input, description, repo: repo.input, machine: machine.input, base: base.input, group: group.input};
  const kept = trackFields({key: "new-project", label: "New project", fields, signal: ctx.signal,
    onRestore: values => { if (Object.keys(values).some(k => ["base", "group", "machine"].includes(k))) (advanced as any).open = true; }});
  if (kept) showKept(kept);
  // The author Prepare found comes back with the same repository and machine, as the owner left it.
  if (keptAuthor && keptAuthor.source === repo.input.value.trim() && keptAuthor.machine === machine.input.value)
    showAuthor(keptAuthor, keptAuthor.source, keptAuthor.machine);
  // (Otherwise it is kept, not shown: a machine list that failed to load this time loses nothing.)
  // A creation left unfinished on an earlier visit goes on here.
  if (state.created) {
    lock(state.created);
    submit.textContent = "Retry worker setup";
    note.textContent = "Project " + state.created.name + " created (" + state.created.id + "). Worker setup is not finished. Check the fields and retry safely.";
  } else if (state.unknown && state.attempt) {
    if (!name.input.value.trim()) name.input.value = state.attempt.name;
    note.textContent = "The result of creating project " + state.attempt.name + " is unknown. Create it again: the same name is safe to retry.";
  }
  return root;
}
