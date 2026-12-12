# agentlimits#2: server stores and serves the agent limits report

Done:
- Migration `packages/store/src/schema/server/v010.sql`: table `worker_agent_limits` (worker_id, agent, limits JSON, reported_at, updated_at); `schema/index.ts` regenerated with `gen-schema.ts`.
- `packages/store/src/server/agent-limits.ts`: `putAgentLimits` (whole report in one transaction; a name outside the machine's catalog → `not_found`, nothing stored; an accepted report replaces the machine's earlier one) and `workerAgentLimits`.
- `agent-catalog.ts` `save` deletes the reports of agents that left the catalog (covers delete, rename).
- Server: `PUT /v1/agent-limits` (the proto `AGENT_LIMITS_PATH`) and the same handler at `PUT /v1/worker/agents/limits`, machine-authenticated, validated with `AgentLimitsReport`, body limit 512 KB, unknown agent → `address.not_found` (404), invalid → `request.invalid`. `GET /v1/me/agent-machines/{key}/agents` adds `limits` to each agent that has a report (owner and project members, same route).

Not done: no web or worker changes (other Tickets). No history on the server.

Reviewer notes: the ticket said "the proto route path under /v1/worker/agents" while the proto constant is `/v1/agent-limits`; I serve both. An accepted report replaces the previous one, so an agent absent from a newer report loses its old entry.

## Test files
packages/store/test/agent-limits.test.ts
packages/server/test/worker-agent-limits.test.ts
