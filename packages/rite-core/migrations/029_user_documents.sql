-- Per-user sealed documents, by name.
--
-- The account's side of `vault_documents`: one row per user and name, sealed client-side
-- under the user's key, so the server stores what it cannot read. Named rather than one
-- table per document, so the next personal document needs no migration of its own.
-- `user_marks` and `user_layouts` predate it and stay where they are.
--
-- The first name is `snippets`: a person's command library follows them, not a device.
-- Last write wins, no merge, the bargain the two tables above already make.

CREATE TABLE IF NOT EXISTS user_documents (
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    blob TEXT NOT NULL,            -- v1.iv.ct : AES-256-GCM(userKey, document)
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, name),
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);
