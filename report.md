# agentlimits#1 report

Added `packages/proto/src/agent-limits.ts` (project header, 150 lines) and exported it from `packages/proto/src/index.ts`.

- Exports: `AgentLimitsReport` (+ `AgentLimitsReportShape`), `AgentLimitsShape`, `Subscription`, `KeyBudget`, `Runs24h`, `Held`, their types, `AGENT_LIMITS_PATH = "/v1/agent-limits"`, and the limit constants.
- Report is `{at, agents}`; `agents` and `by_project` are `jsonMap`s (own keys, `__proto__` safe). Agents: at most 32, names by `agentName`. Projects: at most 256, names 1-64 characters.
- Subscription: `forecast_left` signed (min -100000, max 100). Optional `forecast_kind` (burns_out | runs_out_early); `forecast_hours` is required with runs_out_early and refused otherwise. No category is valid.
- key_budget: money 0..1e9; `off_reason` is required exactly when `state` is `off`.
- Percents are 0..100; counts are non-negative integers.

Not done: server route, worker, web (other Tickets). The path `/v1/agent-limits` is my choice: machine identity comes from the worker's session. The server Ticket may change the constant.

Checks: `bun test packages/proto/test/agent-limits.test.ts` (11 pass), `bunx tsc -b` (0 errors), `biome check --write` on the three files.

## Test files
packages/proto/test/agent-limits.test.ts
