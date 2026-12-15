-- A hosted computer's size belongs to the task, not the bot.
ALTER TABLE project_settings DROP COLUMN computer;
