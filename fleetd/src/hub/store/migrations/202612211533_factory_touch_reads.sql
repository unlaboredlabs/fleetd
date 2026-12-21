-- Factory's fleet-wide chart reads these already packed touches in time and insertion order.
CREATE INDEX metric_touch_chart ON metric_touches (
  at_ms, id, json_array(kind, at_ms, credit_ms, end_ms, machine_id, project_id, repo, pr_number, key_id, outside)
);
