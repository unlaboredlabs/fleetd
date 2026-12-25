-- What the inviter's app calls this workspace, so an opened invite can say where it leads before anyone joins. Null on
-- an invite from the command line or an older app.
ALTER TABLE pair_codes ADD COLUMN workspace TEXT;
