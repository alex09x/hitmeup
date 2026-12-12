/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The machine routes under `/v1` (hitmeup-server worker_machine.rs routes
// and the routers it merges).

import { AGENT_LIMITS_PATH } from "@hitmeup/proto";
import type { Context } from "hono";
import type { AppState } from "../state.ts";
import * as checks from "./agent-checks.ts";
import * as agents from "./agents.ts";
import * as ci from "./ci.ts";
import * as ciFlaky from "./ci-flaky.ts";
import { ciRepos } from "./ci-repos.ts";
import * as deploys from "./deploys.ts";
import * as groupReleases from "./group-releases.ts";
import * as groupReviews from "./group-reviews.ts";
import * as groupers from "./groupers.ts";
import * as intakes from "./intakes.ts";
import * as issues from "./issues.ts";
import * as machine from "./machine-agents.ts";
import * as machines from "./machines.ts";
import { ciLog, mainCheckRepos } from "./main-check.ts";
import * as teams from "./teams.ts";

type Handler = (c: Context, st: AppState) => Response | Promise<Response>;
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** Register the machine routes with `on`. */
export function workerRoutes(on: (method: Method, path: string, h: Handler) => void): void {
  on("POST", "/me/workers", machines.enroll);
  on("GET", "/me/workers", machines.list);
  on("DELETE", "/me/workers/:id", machines.revoke);
  on("POST", "/workers/:id/challenge", machines.challenge);
  on("POST", "/workers/:id/session", machines.session);
  on("PUT", "/worker/report", machines.report);
  on("GET", "/projects/:p/worker-team", teams.show);
  on("PUT", "/projects/:p/worker-team", teams.set);
  on("GET", "/worker/grants", teams.grants);
  on("GET", "/worker/events", teams.events);
  on("GET", "/worker/issue-repos", issues.repos);
  on("POST", "/worker/projects/:p/repos/:name/issues", issues.intake);
  on("POST", "/worker/projects/:p/repos/:name/issues/batch", issues.batch);
  on("GET", "/worker/ci-repos", ciRepos);
  on("POST", "/worker/projects/:p/repos/:name/ci/base", ci.base);
  on("POST", "/worker/projects/:p/repos/:name/ci/flaky", ciFlaky.flaky);
  on("GET", "/worker/main-check-repos", mainCheckRepos);
  on("GET", "/projects/:p/repos/:name/ci/log", ciLog);
  on("GET", "/worker/group-jobs", groupers.jobs);
  on("POST", "/worker/projects/:p/batches/:b/groups", groupers.decide);
  on("POST", "/worker/projects/:p/batches/:b/groups/fallback", groupers.fallback);
  on("GET", "/worker/group-review-jobs", groupReviews.jobs);
  on("POST", "/worker/projects/:p/groups/:code/review", groupReviews.verdict);
  on("GET", "/worker/group-release-jobs", groupReleases.jobs);
  on("POST", "/worker/projects/:p/groups/:code/release/start", groupReleases.start);
  on("POST", "/worker/projects/:p/groups/:code/release", groupReleases.report);
  on("POST", "/worker/projects/:p/trains/:code/release/start", groupReleases.trainStart);
  on("POST", "/worker/projects/:p/trains/:code/release", groupReleases.trainReportRoute);
  on("POST", "/worker/projects/:p/release-tag", groupReleases.tagReport);
  on("GET", "/worker/deploy-jobs", deploys.jobs);
  on("POST", "/worker/projects/:p/deploys/:id/claim", deploys.claim);
  on("POST", "/worker/projects/:p/deploys/:id/report", deploys.report);
  on("GET", "/projects/:p/deploys", deploys.journal);
  const a = "/me/workers/:id/agents";
  on("GET", a, agents.show);
  on("POST", a, agents.create);
  on("PATCH", a, agents.patch);
  on("PUT", `${a}/:name`, agents.update);
  on("DELETE", `${a}/:name`, agents.remove);
  on("POST", `${a}/:name/checks`, checks.create);
  on("GET", `${a}/:name/checks/:check`, checks.one);
  on("POST", `${a}/:name/models/apply`, checks.apply);
  on("GET", "/worker/agents", machine.show);
  on("PUT", AGENT_LIMITS_PATH.slice("/v1".length), machine.putLimits);
  on("PUT", "/worker/agents/limits", machine.putLimits);
  on("POST", "/worker/agents/import", machine.importCatalog);
  on("POST", "/worker/agents/:name/approve", machine.approve);
  on("POST", "/worker/agents/:name/off", machine.off);
  on("POST", "/worker/agents/:name/found", checks.found);
  on("POST", "/worker/agent-checks/take", checks.take);
  on("PUT", "/worker/agent-checks/:id", checks.finish);
  on("POST", "/me/workers/:id/intakes", intakes.create);
  on("GET", "/me/workers/:id/intakes/:intake", intakes.one);
  on("POST", "/worker/intakes/take", intakes.take);
  on("PUT", "/worker/intakes/:id", intakes.finish);
  on("POST", "/worker/intakes/:id/release", intakes.release);
  on("GET", "/me/agent-machines", machine.machines);
  on("GET", "/me/agent-machines/:key/agents", machine.agents);
}
