-- A bot's delete answers at once and finishes on its machines in the background (projects/remove.ts), so its mark keeps
-- what was asked: whether its worktrees and its folder go, and who deleted it, for a delete a restart cut off to pick
-- up again with the same ask. JSON; NULL on a mark from before, which picks up with its worktrees removed and its
-- folder kept.
ALTER TABLE project_erases ADD COLUMN ask TEXT;
