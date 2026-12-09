-- Each phone's own notification switches (Settings › Notifications on the phone): the ones turned off, as JSON
-- ({"needsMe":false}); NULL is every one on. The push loop skips a push whose switch is off for that phone.
ALTER TABLE push_devices ADD COLUMN notify TEXT;
