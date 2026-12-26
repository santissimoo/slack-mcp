import { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Route } from "./config";

// Local, read-only proof used only for onCompletion. A webhook acceptance is not a completed run.
const proof = `
WITH accepted AS MATERIALIZED (
  SELECT DISTINCT delivery_id, task_id, body
  FROM scheduled_task_webhook_deliveries
  WHERE task_id = $task AND outcome = 'accepted'
), events AS (
  SELECT delivery_id, task_id, body ->> 'eventKey' AS event_key, body ->> 'deliveryKey' AS delivery_key
  FROM accepted
  WHERE json_valid(body) AND body ->> 'provider' = $provider AND body ->> 'watchId' = $watch
    AND json_type(body, '$.requireAck') = 'true' AND body ->> 'key' = body ->> 'eventKey'
    AND length(body ->> 'deliveryKey') > 0
    AND delivery_id IN (SELECT delivery_id FROM accepted GROUP BY delivery_id HAVING count(*) = 1)
    AND NOT EXISTS (SELECT 1 FROM scheduled_task_webhook_deliveries d WHERE d.task_id = accepted.task_id
       AND d.delivery_id = accepted.delivery_id AND d.outcome = 'accepted' AND d.body_truncated <> 0)
), matched AS (
  SELECT e.event_key, e.delivery_key, r.status
  FROM events e
  LEFT JOIN orchestration_v2_projection_messages m
    ON m.message_id = 'scheduled-task-message:' || e.task_id || ':webhook:' || e.delivery_id
    AND m.thread_id = $thread AND m.role = 'user'
  LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = m.run_id AND r.thread_id = m.thread_id
  GROUP BY e.delivery_key HAVING count(*) = 1
)
SELECT DISTINCT event_key FROM matched WHERE status = 'completed'`;

export function completed(route: Route, watch: string) {
  const db = new Database(join(process.env.T3CODE_HOME ?? join(homedir(), ".t3"), "userdata/statev2.sqlite"), {
    readonly: true,
  });
  try {
    const rows = db
      .query<{ event_key: string }, Record<string, string>>(proof)
      .all({ $task: route.taskId, $provider: "slack", $watch: watch, $thread: route.threadId });
    return rows.map((row) => row.event_key);
  } finally {
    db.close();
  }
}
