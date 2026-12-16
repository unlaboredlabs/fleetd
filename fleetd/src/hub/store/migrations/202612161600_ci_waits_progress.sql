-- A CI wait's progress as the hub last read it from GitHub: "<done>/<total>" checks on its PR's head while they run
-- (NULL before the first read, or for a run or merge wait), so the apps say how far its checks have got.
ALTER TABLE ci_waits ADD COLUMN progress TEXT;
