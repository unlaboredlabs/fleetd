-- The newest-first lists the apps read on every agent, order and change event (agents_list, orders_board, order_get,
-- requests_list, hub_info): a bot's Changes, the open requests, the open orders. Each list's query now names only the
-- filters it was given (hub/train/records.ts, hub/approvals/store.ts, hub/orders/workstreams.ts), and these indexes
-- answer them newest first; without them each walked the whole table from its newest row, keeping the few that
-- matched: every Change of every bot to find one bot's 200, every request ever asked to find the open ones.
CREATE INDEX changes_by_project ON changes (machine_id, project_id, n);
CREATE INDEX requests_by_state ON requests (state, n);
CREATE INDEX workstreams_by_state ON workstreams (state, n);
