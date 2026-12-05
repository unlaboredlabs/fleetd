-- A merge the train landed on a base other than the one it checked (a person's merge in its window, where the base
-- doesn't require branches up to date): the merged commit is a tree no CI ran on, so the watch takes every check red
-- there as the merge's, as it does in "Merge, then verify".
ALTER TABLE train_watches ADD COLUMN untested INTEGER NOT NULL DEFAULT 0;
