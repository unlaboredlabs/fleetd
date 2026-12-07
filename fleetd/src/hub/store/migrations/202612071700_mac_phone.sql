-- A Mac's real iPhone (Settings › Workspace › Machines › the Mac, `machine_roles_set phone`): whether agents may borrow
-- the iPhone plugged into it, off until an admin turns it on. And which hosted screens are a lend of it (`mac phone
-- start`), which the Phone tab shows rather than Screens.
ALTER TABLE machine_roles ADD COLUMN phone INTEGER NOT NULL DEFAULT 0;
ALTER TABLE session_places ADD COLUMN phone INTEGER NOT NULL DEFAULT 0;
