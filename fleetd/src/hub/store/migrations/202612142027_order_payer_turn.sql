-- An order with no brief yet that a turn of its own payer's owes the lead (leads/lead_wakes.ts `wakeOwed`): 'owed' once
-- another payer's turn left it out; while its payer has no account to run it on, the waiting line's text the chat was
-- told. NULL once a turn of its payer's carried it, and for every other order. Every wake reads it from here, so a
-- restart or a missed hook loses no order.
ALTER TABLE workstreams ADD COLUMN payer_turn TEXT;
-- The orders a queued wake carried (a JSON array of ids), kept with its input: dropped undelivered, each is owed again
-- (leads/lead_wakes.ts `givenBack`), whatever another write did to its marker meanwhile.
ALTER TABLE lead_run_inputs ADD COLUMN owes TEXT;
