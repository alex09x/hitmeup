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
import {prepare, isGitHubLink, LANDING_MODES, landingText} from "./worker-intake.mjs";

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

export function creationBlocker(): string | null {
  const {created, attempt, unknown, creating} = progress;
  if (creating) return "A project is being created. Wait until it ends.";
  if (created) return "Project " + created.name + " was created, but its worker team is not set up. Open «New project» and press «Retry worker setup».";
  if (unknown) return "Whether project " + (attempt?.name || "") + " was created is unknown. Open «New project» and press «Create project» again.";
  return null;
}
addSource({dirty: () => !!creationBlocker(), blockers: () => [creationBlocker()].filter((t): t is string => !!t), save: () => []});

/// Tests start each page afresh.
export function resetCreation(): void { progress = {unknown: false, creating: false}; }

/// The project's address part from the name typed: lower case, spaces and other signs as dashes.
export function slugOf(typed: string): string {
  return typed.trim().toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9_-]+/g, "-").replace(/-{2,}/g, "-").replace(/^[-_]+|-+$/g, "").slice(0, 64);
}

export async function newProject(ctx: WorkerContext): Promise<HTMLElement> {
  const root = el("section", "board-view", el("h1", "h1", "New project")), form = el("form", "panel worker-project-form"), note = status();
  const name = field("Project name"), repo = field("GitHub repository");
  const folder = field("Folder on the machine");
  repo.input.placeholder = "https://github.com/owner/name (a local path or git address also works)";
  const folderNote = el("p", "note");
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
  // How an accepted Ticket lands; used for a GitHub repository only.
  const landing = select("Landing mode", LANDING_MODES.map(m => [m, landingText(m)]));
  landing.input.value = "direct";
  const advanced = el("details", "worker-advanced", el("summary", "h3", "Project options"), base.node, group.node, machine.node, landing.node);
  // Prepare: the machine reads the repository and fills Name, Description and the base branch, all
  // still editable. No Git author: the machine's git config signs the commits.
  const prep = button("Prepare", "btn btn--line", async () => {
    const source = repo.input.value.trim(), on = machine.input.value;
    if (!source) { note.textContent = "Enter the repository: a GitHub URL or a path on your machine."; return; }
    if (!on && list.length > 1) { (advanced as any).open = true; note.textContent = "Choose the machine to read it on (Project options)."; return; }
    if (!on) { note.textContent = "No machine of yours is approved to read a repository. Enroll one, or fill the fields yourself."; return; }
    // Prepare and Create never run at once: what is sent is what is shown.
    const wasDisabled = submit.disabled;
    prep.disabled = true; submit.disabled = true; note.textContent = "Reading the repository on your machine…";
    // What the owner types while it reads stays: only a field left as it was is filled.
    const before = {name: name.input.value, description: description.value, base: base.input.value, folder: folder.input.value, landing: landing.input.value};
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
      const said: string[] = [];
      // A GitHub link also answers the folder (a clone found, or one proposed) and a landing mode.
      if (a.folder && folder.input.value === before.folder) {
        folder.input.value = a.folder;
        said.push(a.clone === "existing" ? "Found an existing clone: " + a.folder + "." : "No clone found. " + a.folder + " is proposed; the machine clones the repository there when the project is created.");
        if (a.others?.length) said.push("Other clones: " + a.others.join(", ") + ".");
      }
      if (a.landing && landing.input.value === before.landing) {
        landing.input.value = a.landing.mode;
        said.push("Landing mode: " + landingText(a.landing.mode) + " (" + a.landing.reason + ").");
      }
      folderNote.textContent = said.join(" ");
      note.textContent = a.note ?? (said.join(" ") + " Prepared. Check the fields, then create the project.").trim();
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
    for (const f of [name, base, group, machine, landing]) f.input.disabled = true;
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
      pending = url ? {worker_id: machine.input.value, group: group.input.value.trim(), repo: {name: "work", url, base: base.input.value.trim()}} : null;
      // A GitHub link sends its folder and landing mode; any other address works as before.
      if (pending && isGitHubLink(url)) {
        const dir = folder.input.value.trim();
        Object.assign(pending.repo, {github: url, ...(dir ? {folder: dir} : {}), ...(landing.input.value ? {landing: landing.input.value} : {})});
      }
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
  form.append(name.node, descriptionNode, repo.node, folder.node, folderNote, el("div", "row", prep), advanced,
    el("p", "note", "With a repository, your machine's agents plan, build and review in it; nothing lands in the base branch until you accept it."),
    el("p", "note", "Only the project's members see it. To invite someone, open Settings → People and make an invite link."), submit, note);
  root.append(form);
  // Typed fields are a draft. They come back when the form is opened again,
  // also after leaving it for another screen.
  const fields: Record<string, any> = {name: name.input, description, repo: repo.input, folder: folder.input, landing: landing.input, machine: machine.input, base: base.input, group: group.input};
  const kept = trackFields({key: "new-project", label: "New project", fields, signal: ctx.signal,
    onRestore: values => { if (Object.keys(values).some(k => ["base", "group", "machine", "landing"].includes(k))) (advanced as any).open = true; }});
  if (kept) showKept(kept);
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
