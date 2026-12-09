/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- A Request of an external issue got its code from the issue's title, and an
-- agent reads the code before a person approves the Request. The codes of the
-- issues taken before that changed (pending, and rejected for good) are made
-- from the Request's place in the log instead: 'iss' and its created_seq. A
-- code that another Request already has is left as it is (nothing fails). The
-- line that opens the Request's thread names the code: it is rewritten with it.
UPDATE messages
   SET body = 'Request iss' || r.created_seq || substr(messages.body, length('Request ' || r.code) + 1)
  FROM work_requests r
 WHERE r.thread_id = messages.id
   AND r.issue_repo IS NOT NULL AND r.approval IN ('pending','rejected')
   AND r.code <> 'iss' || r.created_seq
   AND NOT EXISTS (SELECT 1 FROM work_requests o WHERE o.code = 'iss' || r.created_seq)
   AND substr(messages.body, 1, length('Request ' || r.code) + 1) = 'Request ' || r.code || ':';
UPDATE work_requests
   SET code = 'iss' || created_seq
 WHERE issue_repo IS NOT NULL AND approval IN ('pending','rejected')
   AND code <> 'iss' || created_seq
   AND NOT EXISTS (SELECT 1 FROM work_requests o WHERE o.code = 'iss' || work_requests.created_seq);
