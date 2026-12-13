/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// The owner's actions in «Agents» and what a project member sees.
import {test, expect, beforeEach, afterEach} from "bun:test";
import {dom, all, byLabel, buttonText, settle, server} from "./agents-fixture.ts";
const {agentsSettings} = await import("../assets/work/agents.ts");
const {secretLike, checkCommand, checkName, approvalStep, commandLine} = await import("../assets/work/agents-api.ts");

const old = globalThis.document;
let visit: AbortController;
beforeEach(() => { globalThis.document = dom(); visit = new AbortController(); });
afterEach(() => { visit.abort(); globalThis.document = old; });
const open = (s: ReturnType<typeof server>) => agentsSettings({api: s.api, signal: visit.signal});
const sent = (s: ReturnType<typeof server>, method: string) => s.calls.filter(c => c[0] === method);

test("the list shows each agent, its approval step and the command it allows", async () => {
  const s = server(), root = await open(s);
  const text = root.textContent;
  expect(text).toContain("claude-code");
  expect(text).toContain("Waiting for approval on the machine.");
  expect(text).toContain("hmu worker trust agent codex");
  expect(text).toContain("/opt/bin/codex-acp --quiet");
  expect(text).toContain("Roles are not bound to agents.");
  expect(byLabel(root, "Check connection · codex").disabled).toBe(true);
  expect(byLabel(root, "Check connection · claude-code").disabled).toBe(false);
  expect(byLabel(root, "Most runs at once on Studio").value).toBe("4");
  expect(byLabel(root, "Most runs at once · codex").value).toBe("2");
  expect(byLabel(root, "Skip under % of the weekly limit left · codex").value).toBe("10");
  // No field takes a key or a login.
  expect(all(root).some(n => /\bkey\b|\btoken\b|secret|password|login/i.test(n.attributes["aria-label"] || ""))).toBe(false);
});

test("an added agent keeps a blank argument and goes last, waiting for approval", async () => {
  const s = server(), root = await open(s), on = " · new agent on Studio";
  byLabel(root, "Name" + on).value = "gemini";
  byLabel(root, "Program path" + on).value = "/opt/bin/gemini-acp";
  await byLabel(root, "Add an argument" + on).click();
  byLabel(root, "Argument 1" + on).value = "--experimental-acp";
  await byLabel(root, "Add an argument" + on).click();
  await byLabel(root, "Add an argument" + on).click();
  byLabel(root, "Argument 3" + on).value = "--fast";
  byLabel(root, "Family" + on).value = "Google";
  byLabel(root, "Description for Jev" + on).value = "Large context.";
  await byLabel(root, "Add agent · Studio").click(); await settle();
  const [, path, body] = sent(s, "POST")[0];
  expect(path).toBe("/me/workers/w1/agents");
  expect(body).toMatchObject({if_rev: 3, name: "gemini", family: "google", protocol: "acp", enabled: true,
    command: {program: "/opt/bin/gemini-acp", args: ["--experimental-acp", "", "--fast"]}, efforts: ["low", "medium", "high"]});
  expect(s.agents.at(-1).command.args).toEqual(["--experimental-acp", "", "--fast"]);
  expect(root.textContent).toContain("hmu worker trust agent gemini");
  expect(root.textContent).toContain("/opt/bin/gemini-acp --experimental-acp '' --fast");
});

test("keys and logins are refused under any option name before anything is sent", async () => {
  for (const w of ["--client-secret", "--client-secret=x", "--my-github-token=1", "--auth_token", "--api-key=x", "sk-abc", "ghp_x"]) expect(secretLike(w)).toBe(true);
  for (const w of ["--model=x", "-v", "", "--quiet", "acp", "--verbose", "agent-full-access", "/opt/bin/x", "--monkey", "--keyboard", "--author=me"]) expect(secretLike(w)).toBe(false);
  expect(checkCommand("/bin/a", ["--prompt", ""])).toBeNull();
  const s = server(), root = await open(s), on = " · new agent on Studio";
  byLabel(root, "Name" + on).value = "x";
  byLabel(root, "Program path" + on).value = "/opt/bin/x";
  await byLabel(root, "Add an argument" + on).click();
  byLabel(root, "Argument 1" + on).value = "--client-secret";
  byLabel(root, "Family" + on).value = "openai";
  byLabel(root, "Description for Jev" + on).value = "x";
  await byLabel(root, "Add agent · Studio").click(); await settle();
  expect(sent(s, "POST")).toEqual([]);
  expect(root.textContent).toContain("No keys or logins in a command");
  expect(approvalStep("-odd")).toBe("hmu worker trust agent -- -odd");
  expect(commandLine("/a", ["x y"])).toBe("/a 'x y'");
});

test("a credential is refused under a secret option or as a key, any other value is not guessed at", async () => {
  const key32 = "Zk3Lm9Qw7Xc2Vb5Nh8JdPq4Rt6Yu1Wxz";
  // A value of any length under an option that says secret, in any case, with - or _.
  for (const w of ["--token", "--token=1", "--Api_Key", "--API-KEY=x", "--password", "--passwd=1", "--credential=1", "--Auth", "--bearer=1",
    "--SECRET", "--client-secret=1", "--auth_token", "-key=1"]) expect(secretLike(w)).toBe(true);
  // A name is read by whole words: these say nothing secret.
  for (const w of ["--monkey", "--keyboard", "--author", "--authority=x", "--keys", "--tokens=3", "--pass_word=x", "--pwd=x", "--passphrase", "--jwt", "--login", "--username=me",
    "--keystone"]) expect(secretLike(w)).toBe(false);
  // A key as a value: a known prefix, or 32 letters and digits.
  for (const w of ["sk-abc", "ghp_x", "ghu_x", "glpat-x", "npm_x", "hf_x", "AKIAIOSFODNN7EXAMPLE", "xoxb-1", key32, "--foo=" + key32, "--foo=sk-proj-1"]) expect(secretLike(w)).toBe(true);
  // Any other value is not guessed at.
  for (const w of ["--foo=123456", "--foo=orange", "--foo=hunter2", "hunter2", "--profile", "Zk3Lm9Qw7Xc2Vb5Nh8Jd", key32.slice(1), "--foo=" + key32.slice(1),
    "--endpoint=https://me:pw@host", "me:pw@host", "correct-horse-battery-staple", "--package=npm:@scope/pkg",
    "--model=claude-sonnet-4-5-20250929", "/srv/a/agent/config.toml", "--model=gpt-5.1-codex", "opus"]) expect(secretLike(w)).toBe(false);
  expect(checkCommand("/bin/a", ["--token", "1"])).toContain("No keys or logins");
  expect(checkCommand("/bin/a", ["--profile", key32])).toContain("No keys or logins");
  expect(checkCommand("/bin/a", ["--foo", "hunter2", "--bar=123456"])).toBeNull();
  // What only the server can tell comes back as its reason, and the page shows it.
  const s = server(), reason = "An argument is an option that says key, token, secret, password, credential, auth or bearer, or it looks like a key. Each agent signs in itself on the machine: no credential goes in a command.";
  const refusing = {...s, api: async (path: string, o: any = {}) => {
    if (o.method === "POST" && /--foo/.test(JSON.stringify(o.body))) throw Object.assign(new Error(reason), {status: 400});
    return s.api(path, o);
  }};
  const root = await open(refusing as any), on = " · new agent on Studio";
  byLabel(root, "Name" + on).value = "x";
  byLabel(root, "Program path" + on).value = "/opt/bin/x";
  await byLabel(root, "Add an argument" + on).click();
  byLabel(root, "Argument 1" + on).value = "--foo";
  await byLabel(root, "Add an argument" + on).click();
  byLabel(root, "Argument 2" + on).value = "hunter2";
  byLabel(root, "Family" + on).value = "openai";
  byLabel(root, "Description for Jev" + on).value = "x";
  await byLabel(root, "Add agent · Studio").click(); await settle();
  expect(root.textContent).toContain(reason);
  expect(s.agents.some((a: any) => a.name === "x")).toBe(false);
});

test("a short value under a secret option is refused by the page before anything is sent", async () => {
  const s = server(), root = await open(s), on = " · new agent on Studio";
  byLabel(root, "Name" + on).value = "x";
  byLabel(root, "Program path" + on).value = "/opt/bin/x";
  await byLabel(root, "Add an argument" + on).click();
  byLabel(root, "Argument 1" + on).value = "--token=1";
  byLabel(root, "Family" + on).value = "openai";
  byLabel(root, "Description for Jev" + on).value = "x";
  await byLabel(root, "Add agent · Studio").click(); await settle();
  expect(sent(s, "POST")).toEqual([]);
  expect(root.textContent).toContain("No keys or logins in a command");
});

test("the page accepts exactly the names the server accepts, without changing them", () => {
  for (const ok of ["a", "a.b", "-x", "_y", "A1", "9", "...", "__proto__", "constructor", "x.y.z", "x".repeat(80)]) expect(checkName(ok)).toBeNull();
  for (const bad of ["", ".", "..", "a b", " a", "a ", " agent ", "\ta", "a/b", "a%2Fb", "a?b", "é", "x".repeat(81), "a\n", "a "]) expect(checkName(bad)).not.toBeNull();
});

test("a name with a blank around it is refused as typed, never trimmed and sent", async () => {
  const s = server(), root = await open(s), on = " · new agent on Studio";
  for (const name of [" agent", "agent ", " agent ", "\tagent"]) {
    byLabel(root, "Name" + on).value = name;
    byLabel(root, "Program path" + on).value = "/opt/bin/x";
    byLabel(root, "Family" + on).value = "openai";
    byLabel(root, "Description for Jev" + on).value = "x";
    await byLabel(root, "Add agent · Studio").click(); await settle();
    expect(root.textContent).toContain("A name is a short label");
  }
  expect(sent(s, "POST")).toEqual([]);
  expect(s.agents.some((a: any) => a.name.trim() === "agent")).toBe(false);
  // The same on an edit: a renamed agent with a blank is not sent either.
  byLabel(root, "Name · codex").value = " codex ";
  await byLabel(root, "Save agent · codex").click(); await settle();
  expect(sent(s, "PUT")).toEqual([]);
  expect(s.agents.map((a: any) => a.name)).toEqual(["claude-code", "codex"]);
});

test("a name of . or .. is refused before anything is sent", async () => {
  const s = server(), root = await open(s), on = " · new agent on Studio";
  for (const name of [".", ".."]) {
    byLabel(root, "Name" + on).value = name;
    byLabel(root, "Program path" + on).value = "/opt/bin/x";
    byLabel(root, "Family" + on).value = "openai";
    byLabel(root, "Description for Jev" + on).value = "x";
    await byLabel(root, "Add agent · Studio").click(); await settle();
    expect(root.textContent).toContain("not . or ..");
  }
  expect(sent(s, "POST")).toEqual([]);
});

// Every valid name: add, approve on the machine, edit, limit, check, delete,
// each by a request path that carries the name encoded.
test("every valid agent name can be edited, limited, checked and deleted", async () => {
  const names = ["a.b", "-x", "_y", "A1", "9", "...", "__proto__", "constructor", "toString", "x.y.z"];
  const s = server(), root = await open(s), on = " · new agent on Studio";
  for (const [i, name] of names.entries()) {
    const k = " · " + name, path = "/me/workers/w1/agents/" + encodeURIComponent(name);
    byLabel(root, "Name" + on).value = name;
    byLabel(root, "Program path" + on).value = "/opt/bin/" + i;
    byLabel(root, "Family" + on).value = "openai";
    byLabel(root, "Description for Jev" + on).value = "Agent " + i + ".";
    await byLabel(root, "Add agent · Studio").click(); await settle();
    expect(s.agents.map((a: any) => a.name)).toContain(name);
    // A limit that was never set reads as empty, not as what the object has.
    expect(byLabel(root, "Most runs at once" + k).value).toBe("");
    byLabel(root, "Most runs at once" + k).value = String(2 + i);
    await byLabel(root, "Save limits · Studio").click(); await settle();
    const patch = sent(s, "PATCH").at(-1)![2];
    expect(JSON.stringify(patch.concurrency.per_agent)).toContain(JSON.stringify(name) + ":" + (2 + i));
    expect(s.concurrency().per_agent[name] ?? null).toBe(2 + i);
    expect(byLabel(root, "Most runs at once" + k).value).toBe(String(2 + i));
    // Edit.
    byLabel(root, "Description for Jev" + k).value = "Edited " + i + ".";
    await byLabel(root, "Save agent" + k).click(); await settle();
    expect(sent(s, "PUT").at(-1)![1]).toBe(path);
    expect(s.agents.find((a: any) => a.name === name).description).toBe("Edited " + i + ".");
    // Check, once the machine has approved the command.
    s.approve(name); await settle();
    await byLabel(root, "Check connection" + k).click(); await settle();
    expect(sent(s, "POST").at(-1)![1]).toBe(path + "/checks");
    expect(root.textContent).toContain("Check pending");
    s.machineAnswers("c" + (i + 1), {answered: true, version: "1", efforts: [], models: []}); await settle();
    // The limit stays through the edit and the check.
    expect(byLabel(root, "Most runs at once" + k).value).toBe(String(2 + i));
  }
  for (const name of names) {
    await byLabel(root, "Delete agent · " + name).click();
    await buttonText(root, "Confirm delete").click(); await settle();
    expect(sent(s, "DELETE").at(-1)![1]).toContain("/me/workers/w1/agents/" + encodeURIComponent(name) + "?if_rev=");
    expect(s.agents.some((a: any) => a.name === name)).toBe(false);
    expect(Object.keys(s.concurrency().per_agent)).not.toContain(name);
  }
});

test("an edit of settings, models, efforts and threshold puts the whole agent", async () => {
  const s = server(), root = await open(s), k = " · claude-code";
  byLabel(root, "Description for Jev" + k).value = "Builds and plans.";
  byLabel(root, "Effort low" + k).checked = false;
  byLabel(root, "Skip under % of the weekly limit left" + k).value = "15";
  byLabel(root, "Input $ per 1M tokens · sonnet").value = "2.5";
  await byLabel(root, "Add a model by hand" + k).click();
  byLabel(root, "New model id" + k).value = "opus";
  byLabel(root, "Model description · new model").value = "Deep";
  byLabel(root, "Input $ per 1M tokens · new model").value = "15";
  byLabel(root, "Output $ per 1M tokens · new model").value = "75";
  await byLabel(root, "Save agent" + k).click(); await settle();
  const [, path, body] = sent(s, "PUT")[0];
  expect(path).toBe("/me/workers/w1/agents/claude-code");
  expect(body).toMatchObject({if_rev: 3, name: "claude-code", description: "Builds and plans.", efforts: ["medium", "high"],
    weekly_threshold: 0.15, fallback_model: "sonnet", command: {program: "/opt/bin/claude-agent-acp", args: []},
    models: [{id: "sonnet", enabled: true, description: "Fast", price: {input_usd: 2.5, output_usd: 15}},
      {id: "opus", enabled: true, description: "Deep", price: {input_usd: 15, output_usd: 75}}]});
  expect(root.textContent).toContain("Saved.");
  // The fallback must stay an enabled model.
  byLabel(root, "Model enabled · sonnet").checked = false;
  await byLabel(root, "Save agent" + k).click(); await settle();
  expect(sent(s, "PUT").length).toBe(1);
  expect(root.textContent).toContain("The fallback model must be an enabled model");
});

test("a gone model shows its mark, cannot be enabled, and keeps gone when saved", async () => {
  const s = server();
  s.agents[0].models.push({id: "claude-opus-5-5", enabled: true, gone: true});
  const root = await open(s), k = " · claude-code";
  expect(root.textContent).toMatch(/not offered by the agent \(gone\)/i);
  const tickBox = byLabel(root, "Model enabled · claude-opus-5-5");
  expect(tickBox.checked).toBe(false);
  expect(tickBox.disabled).toBe(true);
  byLabel(root, "Description for Jev" + k).value = "Builds and plans.";
  await byLabel(root, "Save agent" + k).click(); await settle();
  const body = sent(s, "PUT")[0][2];
  expect(body.models.find((m: any) => m.id === "claude-opus-5-5")).toMatchObject({enabled: false, gone: true});
  expect(body.models.find((m: any) => m.id === "sonnet").gone).toBeUndefined();
});

test("rename, reorder, limits and delete each name the revision they were decided on", async () => {
  const s = server(), root = await open(s);
  await byLabel(root, "Move down · claude-code").click(); await settle();
  expect(sent(s, "PATCH")[0][2]).toEqual({if_rev: 3, order: ["codex", "claude-code"]});
  expect(s.agents.map(a => a.name)).toEqual(["codex", "claude-code"]);
  byLabel(root, "Most runs at once on Studio").value = "6";
  byLabel(root, "Most runs at once · codex").value = "";
  byLabel(root, "Most runs at once · claude-code").value = "3";
  await byLabel(root, "Save limits · Studio").click(); await settle();
  expect(sent(s, "PATCH")[1][2]).toEqual({if_rev: 4, concurrency: {total: 6, per_agent: {"claude-code": 3}}});
  byLabel(root, "Name · codex").value = "codex-2";
  await byLabel(root, "Save agent · codex").click(); await settle();
  expect(sent(s, "PUT")[0][1]).toBe("/me/workers/w1/agents/codex");
  expect(s.agents.map(a => a.name)).toEqual(["codex-2", "claude-code"]);
  expect(root.textContent).not.toContain("was deleted in another page");
  expect(byLabel(root, "Save agent · codex-2")).toBeTruthy();
  await byLabel(root, "Delete agent · codex-2").click();
  await buttonText(root, "Confirm delete").click(); await settle();
  expect(sent(s, "DELETE")[0][1]).toBe("/me/workers/w1/agents/codex-2?if_rev=6");
  expect(s.agents.map(a => a.name)).toEqual(["claude-code"]);
  expect(root.textContent).not.toContain("codex-2");
});

test("check connection shows pending, then the answer, and adds the models it found", async () => {
  const s = server(), root = await open(s);
  await byLabel(root, "Check connection · claude-code").click(); await settle();
  expect(sent(s, "POST")[0]).toEqual(["POST", "/me/workers/w1/agents/claude-code/checks", {digest: "d".repeat(64)}]);
  expect(root.textContent).toContain("Check pending");
  expect(byLabel(root, "Checking · claude-code").disabled).toBe(true);
  s.machineAnswers("c1", {answered: true, version: "0.9.1", efforts: ["low", "high"], models: [{id: "sonnet"}, {id: "opus", name: "Opus"}, {id: "haiku"}]});
  await settle();
  expect(root.textContent).toContain("Answered · version 0.9.1 · 3 models · efforts: low, high");
  expect(root.textContent).toContain("opus · Opus");
  await byLabel(root, "Add found models · claude-code").click(); await settle();
  expect(sent(s, "POST")[1]).toEqual(["POST", "/me/workers/w1/agents/claude-code/models/apply", {if_rev: 3, check: "c1"}]);
  expect(s.agents[0].models.map((m: any) => m.id)).toEqual(["sonnet", "opus", "haiku"]);
  expect(root.textContent).toContain("Added 2 models, switched off until you enable them.");
  expect(byLabel(root, "Model enabled · opus").checked).toBe(false);
  // A check that did not answer says why.
  await byLabel(root, "Check connection · claude-code").click(); await settle();
  s.machineAnswers("c2", {answered: false, reason: "no_acp_answer"}, "The program started but did not answer over ACP.");
  await settle();
  expect(root.textContent).toContain("Not answered: The program started but did not answer over ACP.");
  // Approved on the machine, the other agent can be checked too.
  s.approve("codex"); await settle();
  expect(byLabel(root, "Check connection · codex").disabled).toBe(false);
  expect(root.textContent).not.toContain("hmu worker trust agent codex");
});

test("a project member sees the agents read only", async () => {
  const s = server({viewer: true}), root = await open(s);
  expect(root.textContent).toContain("Read only: only the machine's owner changes its agents.");
  expect(root.textContent).toContain("/opt/bin/codex-acp --quiet");
  expect(root.textContent).toContain("$3 in / $15 out per 1M tokens");
  expect(root.textContent).toContain("At most 4 runs at once on this machine; per agent: codex 2.");
  expect(all(root).filter(n => ["input", "textarea", "select"].includes(n.tagName))).toEqual([]);
  expect(all(root).filter(n => n.tagName === "button")).toEqual([]);
  expect(s.calls.every(c => c[0] === "GET")).toBe(true);
});

test("the API setting is saved from three fields, loaded back, refused when wrong, and removed when cleared", async () => {
  const s = server(), root = await open(s), k = " · claude-code";
  const save = async () => { await byLabel(root, "Save agent" + k).click(); await settle(); };
  // A card without the setting shows no API line.
  expect(root.textContent).not.toContain("API key ·");
  // Refused before anything is sent, with the server's words.
  byLabel(root, "Keychain service" + k).value = "work-anthropic";
  await save();
  expect(root.textContent).toContain("The Keychain service is a short label that starts with `hitmeup-`.");
  byLabel(root, "Keychain service" + k).value = "hitmeup-anthropic-1";
  byLabel(root, "Budget in USD" + k).value = "0";
  await save();
  expect(root.textContent).toContain("The budget is a number of dollars above 0 and at most 100000.");
  expect(sent(s, "PUT")).toEqual([]);
  byLabel(root, "Budget in USD" + k).value = "150";
  byLabel(root, "Expiry date" + k).value = "2027-03-31";
  await save();
  expect(sent(s, "PUT")[0][2].api_key).toEqual({keychain: "hitmeup-anthropic-1", budget_usd: 150, expires_at: Date.UTC(2027, 2, 31) / 1000});
  expect(root.textContent).toContain("API key · hitmeup-anthropic-1 · budget 150 USD");
  // Loading fills the form again.
  expect(byLabel(root, "Keychain service" + k).value).toBe("hitmeup-anthropic-1");
  expect(byLabel(root, "Budget in USD" + k).value).toBe("150");
  expect(byLabel(root, "Expiry date" + k).value).toBe("2027-03-31");
  // Only the budget empty: the default.
  byLabel(root, "Budget in USD" + k).value = "";
  await save();
  expect(sent(s, "PUT")[1][2].api_key.budget_usd).toBe(200);
  // Cleared fields remove the setting.
  for (const f of ["Keychain service", "Budget in USD", "Expiry date"]) byLabel(root, f + k).value = "";
  await save();
  expect("api_key" in sent(s, "PUT")[2][2]).toBe(false);
  expect(s.agents[0].api_key).toBeUndefined();
  expect(root.textContent).not.toContain("API key ·");
  // No field takes a key.
  expect(all(root).some(n => /\bkey\b|\btoken\b|secret|password|login/i.test(n.attributes["aria-label"] || ""))).toBe(false);
});

test("an unrelated edit keeps an API expiry that is not a midnight date", async () => {
  const s = server(), at = Date.UTC(2027, 2, 31, 13, 45, 7) / 1000;
  s.agents[0].api_key = {keychain: "hitmeup-anthropic-1", budget_usd: 150, expires_at: at};
  const root = await open(s), k = " · claude-code";
  byLabel(root, "Description for Jev" + k).value = "Builds, plans and reviews.";
  await byLabel(root, "Save agent" + k).click(); await settle();
  expect(sent(s, "PUT")[0][2].api_key).toEqual({keychain: "hitmeup-anthropic-1", budget_usd: 150, expires_at: at});
  // Changing the budget alone keeps the timestamp too.
  byLabel(root, "Budget in USD" + k).value = "175";
  await byLabel(root, "Save agent" + k).click(); await settle();
  expect(sent(s, "PUT")[1][2].api_key).toEqual({keychain: "hitmeup-anthropic-1", budget_usd: 175, expires_at: at});
});
