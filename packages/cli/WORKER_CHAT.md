# Managed chat on macOS

A chat answer is made by an agent of the machine's catalog (see [WORKER.md](WORKER.md#agents)): Jev chooses the agent, model and effort with the message as the work, else the first suitable agent at its fallback model, and the agent runs over ACP in a fresh working directory and temporary directory, with the signed-in user's home and environment, so the agent uses its ordinary sign-in. Its prompt and its delivery stay as below. Before a catalog is set, or when its agent may not be launched here, the message waits or is left unanswered with the reason; the host recipe's own program never runs in the worker.

A local host recipe still names the chat role's seat, timeout, output limit and hourly run budget. The project supplies messages. Its messages cannot set the executable. The worker keeps its delivery and answer journals per device.

Use `hmu --as PROJECT/AGENT host --answers` to inspect kept answers. The ordinary retry, discard and rerun operations use the journal of the device that made the answer.
