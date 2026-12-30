-- How long each session followed over the link had been quiet as it closed (ms, by thread), and which link that was, so
-- the machine's next link counts on from there. NULL: none closed so yet.
ALTER TABLE machine_links ADD COLUMN quiet jsonb;
