/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {el, button, message, status, field, select, workers, machinePicker, templates, approved, overrideFields} from "./worker-ui.mjs";
import type {WorkerContext} from "./worker-ui.ts";

import {authorFields} from "./repository-author.mjs";
import {trackFields,showKept} from "./form-drafts.mjs";
import {addSource} from "./draft-store.mjs";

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
  if (creating) return "Идёт создание проекта. Дождитесь его конца.";
  if (created) return "Проект " + created.name + " создан, но его рабочая команда не настроена. Откройте «New project» и нажмите «Retry worker setup».";
  if (unknown) return "Результат создания проекта " + (attempt?.name || "") + " неизвестен. Откройте «New project» и нажмите «Create project» ещё раз.";
  return null;
}
addSource({dirty: () => !!creationBlocker(), blockers: () => [creationBlocker()].filter((t): t is string => !!t), save: () => []});

/// Tests start each page afresh.
export function resetCreation(): void { progress = {unknown: false, creating: false}; }

export async function newProject(ctx: WorkerContext): Promise<HTMLElement> {
  const root = el("section", "board-view", el("h1", "h1", "New project")), form = el("form", "panel worker-project-form"), note = status();
  const name = field("Project name"), repo = field("Repository URL or local path"), base = field("Base branch", "main"), group = field("Working group", "dev"), overrides = overrideFields();
  const author=authorFields();
  let list: any[];
  try { list = workers(await ctx.api("/me/workers", {signal: ctx.readSignal || ctx.signal})).filter(approved); }
  catch(e) { root.append(el("p", "error", message(e))); return root; }
  const machine = machinePicker(list), template = select("Template", []);
  function showTemplates(){
    template.input.replaceChildren();
    const names=templates(list.find(w=>w.id===machine.input.value));
    for(const value of ["",...names]){
      const option=el("option","",value||"Select…");option.value=value;template.input.append(option);
    }
    template.input.value=names.length===1?names[0]:"";
  }
  machine.input.addEventListener("change",showTemplates);
  if(list.length===1)machine.input.value=list[0].id;
  showTemplates();
  let pending: any;
  const state = progress;
  const submit = button("Create project", "btn btn--primary", async () => {
    if (submit.disabled) return;
    state.creating = true;
    try { await create(); } finally { state.creating = false; }
  });
  function lock(created: {id: string; name: string}) {
    name.input.value = created.name;
    root.dataset.projectId = created.id;
    for (const f of [name, repo, base, group, machine, template,author.name,author.email]) f.input.disabled = true;
    overrides.node.disabled = true;
  }
  async function create() {
    if (!state.created && (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name.input.value.trim()) || !author.value() || !repo.input.value.trim() || !base.input.value.trim() || !group.input.value.trim() || !templates(list.find(w => w.id === machine.input.value)).includes(template.input.value))) {
      note.textContent = "Enter the project, repository, Git author name and email, and choose a machine and template."; return;
    }
    submit.disabled = true;
    try {
      pending={worker_id:machine.input.value,group:group.input.value.trim(),repo:{name:"work",url:repo.input.value.trim(),base:base.input.value.trim(),author:author.value()},template:template.input.value,overrides:overrides.value()};
      if (!state.created) {
        const projectName = name.input.value.trim();
        if(state.attempt?.name!==projectName)state.attempt={name:projectName,key:crypto.randomUUID()};
        let result: any;
        try { result = await ctx.api("/projects", {method:"POST",key:state.attempt.key,body:{name:projectName},signal:ctx.signal}); }
        catch (e: any) { state.unknown = !e?.status || e.status >= 500 || e.status === 408 || e.status === 429; throw e; }
        state.unknown = false;
        state.created = {id: result.id || result.project?.id || projectName, name: result.name || result.project?.name || projectName};
        lock(state.created);
      }
      await ctx.api("/projects/" + encodeURIComponent(state.created.name) + "/worker-team", {method: "PUT", body: pending, signal: ctx.signal});
      // Finished: nothing holds a reload any more.
      const done = state.created;
      if (progress === state) resetCreation();
      note.textContent = "Project and worker team created."; submit.textContent = "Project created";
      await ctx.go?.({project: done.name, view: "settings", tab: "team"});
    } catch(e) {
      note.textContent = (state.created ? "Project " + state.created.name + " created (" + state.created.id + "). Worker setup failed. Retry safely. " : "") + message(e);
      submit.textContent = state.created ? "Retry worker setup" : "Create project"; submit.disabled = false;
    }
  }
  form.addEventListener("submit", (event: Event) => {event.preventDefault(); submit.click();});
  submit.disabled = !list.length;
  if (!list.length) note.textContent = "No approved machines available. Enroll and trust a machine locally first.";
  const advanced=el("details","worker-advanced",el("summary","h3","Project options"),base.node,group.node,overrides.node);
  form.append(name.node,repo.node,author.name.node,author.email.node,machine.node,template.node,advanced,
    el("p","note","The selected machine will check its local repository and profile approvals before taking work."),submit,note);
  root.append(form);
  // Typed fields are a draft. They come back when the form is opened again,
  // also after leaving it for another screen.
  const fields: Record<string, any> = {name: name.input, repo: repo.input, authorName: author.name.input, authorEmail: author.email.input,
    machine: machine.input, template: template.input, base: base.input, group: group.input};
  for (const f of overrides.fields) fields["override:" + f.role] = f.input;
  const kept = trackFields({key: "new-project", label: "Новый проект", fields, signal: ctx.signal,
    onRestore: values => { if (Object.keys(values).some(k => ["base", "group"].includes(k) || k.startsWith("override:"))) (advanced as any).open = true; }});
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
