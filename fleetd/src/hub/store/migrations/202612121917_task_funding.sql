-- Requesters of a pending start on shared work, never a cached permission or an account.
ALTER TABLE tasks ADD COLUMN funding_requesters TEXT;
