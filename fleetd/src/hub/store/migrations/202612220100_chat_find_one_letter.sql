-- The chats' search index (hub/chat/find.ts) gets a prefix index for one letter too. A search box searches from its
-- first letter, and a one-letter prefix with no index of its own read every word starting with it in every chat:
-- 12-37 ms on 115k messages, against ~2 ms with one. FTS5 can't change a table's prefixes, so the index is made again
-- with the same rows (rowid, text, tags), already filled: `chat_find_built` stays as it is. The rows wait in a temp
-- table while the old index goes first, so the new one reuses its pages and the file doesn't grow by a second index.
CREATE TEMP TABLE chat_find_rows AS SELECT rowid AS id, text, tags FROM chat_find;
DROP TABLE chat_find;
CREATE VIRTUAL TABLE chat_find USING fts5(text, tags, tokenize = 'unicode61 remove_diacritics 2', prefix = '1 2 3');
INSERT INTO chat_find (rowid, text, tags) SELECT id, text, tags FROM chat_find_rows;
DROP TABLE chat_find_rows;
