-- An image's width and height in pixels, upright as its EXIF says, read from its header when it is stored
-- (intake/attachments.ts), so a chat message's attachment and a lead's image block carry them and the apps keep the
-- picture's box before its preview has come. NULL for anything else, a file stored before this, or a header that
-- won't read: the apps then size the box once the preview is in.
ALTER TABLE attachments ADD COLUMN width INTEGER;
ALTER TABLE attachments ADD COLUMN height INTEGER;
