-- A share link's server as fleetd starts it (hub/share_links, node/share/serve.ts): the shell command an agent's
-- share_port named and the folder it runs in. With one, fleetd starts the server itself and a person's Restart on the
-- "Preview stopped" card starts it again; without one (a person's link, or an agent that named none) there is none.
ALTER TABLE share_links ADD COLUMN command TEXT;
ALTER TABLE share_links ADD COLUMN cwd TEXT;
