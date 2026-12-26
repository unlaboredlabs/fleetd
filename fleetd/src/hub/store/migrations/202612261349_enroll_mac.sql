-- What a join code was made for: one an owner or admin made for the agents' Mac (Add machine › A Mac for agents, or
-- machine_join with `mac`) says so, and a machine joins as the agents' Mac only with such a code (link/server.ts).
ALTER TABLE enroll_tokens ADD COLUMN mac INTEGER NOT NULL DEFAULT 0;
