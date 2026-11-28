
CREATE TABLE a2a_contexts (
  peer_id TEXT NOT NULL REFERENCES a2a_peers(peer_id),
  agent_id TEXT NOT NULL REFERENCES principals(id),
  context_id TEXT NOT NULL,
  thread_root TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (peer_id, agent_id, context_id)
) STRICT;
CREATE TABLE a2a_tasks (
  id TEXT PRIMARY KEY,
  peer_id TEXT NOT NULL REFERENCES a2a_peers(peer_id),
  agent_id TEXT NOT NULL REFERENCES principals(id),
  context_id TEXT NOT NULL,
  request_message_id TEXT NOT NULL REFERENCES messages(id),
  state TEXT NOT NULL CHECK (state IN ('submitted','working','completed','failed','canceled','rejected')),
  final_message_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (peer_id, agent_id, context_id) REFERENCES a2a_contexts(peer_id, agent_id, context_id)
) STRICT;
CREATE TABLE a2a_task_messages (
  task_id TEXT NOT NULL REFERENCES a2a_tasks(id),
  message_id TEXT NOT NULL REFERENCES messages(id),
  a2a_message_id TEXT NOT NULL,
  PRIMARY KEY (task_id, message_id)
) STRICT;
