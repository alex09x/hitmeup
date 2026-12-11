/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { expect, test } from "bun:test";
import { closeProject, openProject, setClock, setting } from "../src/project/index.ts";
import { projectPause, setProjectPause } from "../src/project/pause.ts";
import { insertPrincipal } from "../src/project/principals.ts";
import { projectBelow } from "./migrate-support.ts";
import { person } from "./replica-support.ts";
import { thrown } from "./support.ts";

test("an upgraded project starts active and keeps its first pause across connections", () => {
  const path = projectBelow(120, (c) =>
    c.run("INSERT INTO meta(key,value) VALUES ('display_name','Fern Workshop')"),
  );
  const db = openProject(path);
  try {
    expect(projectPause(db)).toBeNull();
    insertPrincipal(db, { ...person("IRA"), role: "owner" });
    insertPrincipal(db, { ...person("MINA"), role: "admin" });
    insertPrincipal(db, person("NELL"));
    setClock(db, () => 101);
    expect(setProjectPause(db, "IRA", true)).toEqual({ paused_at: 101, paused_by: "IRA" });
  } finally {
    closeProject(db);
  }

  const reopened = openProject(path);
  try {
    setClock(reopened, () => 202);
    expect(projectPause(reopened)).toEqual({ paused_at: 101, paused_by: "IRA" });
    expect(setProjectPause(reopened, "MINA", true)).toEqual({ paused_at: 101, paused_by: "IRA" });
    expect(thrown(() => setProjectPause(reopened, "NELL", false)).kind).toBe("forbidden");
    expect(setProjectPause(reopened, "MINA", false)).toBeNull();
    expect(setProjectPause(reopened, "IRA", false)).toBeNull();
    expect(projectPause(reopened)).toBeNull();
    expect(setting(reopened, "display_name")).toBe("Fern Workshop");
    expect(setProjectPause(reopened, "MINA", true)).toEqual({ paused_at: 202, paused_by: "MINA" });
  } finally {
    closeProject(reopened);
  }
});
