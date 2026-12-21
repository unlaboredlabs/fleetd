CREATE INDEX time_spans_by_kind ON time_spans (kind, machine_id, id) WHERE kind >= 20;
CREATE INDEX time_spans_by_machine ON time_spans (machine_id, id);
