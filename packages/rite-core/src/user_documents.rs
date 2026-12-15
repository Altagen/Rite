//! Per-user sealed documents, by name (migration 029).
//!
//! The account's side of `vault_documents`. The client seals each document under the
//! user's key, so the server holds blobs it cannot read. One row per user and name: two
//! machines writing at once means the second write wins, as for `marks_store`.

use anyhow::Result;
use sqlx::SqlitePool;

/// The snippets library's name in this table.
pub const SNIPPETS: &str = "snippets";

/// Fetch one document's blob and when it was last written, if any.
pub async fn get(db: &SqlitePool, user_id: &str, name: &str) -> Result<Option<(String, i64)>> {
    let row: Option<(String, i64)> = sqlx::query_as(
        "SELECT blob, updated_at FROM user_documents WHERE user_id = ?1 AND name = ?2",
    )
    .bind(user_id)
    .bind(name)
    .fetch_optional(db)
    .await?;
    Ok(row)
}

/// Store (upsert) one document's blob.
pub async fn set(db: &SqlitePool, user_id: &str, name: &str, blob: &str) -> Result<()> {
    sqlx::query(
        "INSERT INTO user_documents (user_id, name, blob, updated_at) \
         VALUES (?1, ?2, ?3, unixepoch()) \
         ON CONFLICT(user_id, name) DO UPDATE SET blob = excluded.blob, updated_at = excluded.updated_at",
    )
    .bind(user_id)
    .bind(name)
    .bind(blob)
    .execute(db)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server_auth::{KdfParams, Role, VaultKey, create_user};
    use rite_crypto::generate_salt;

    async fn user(pool: &SqlitePool, name: &str) -> String {
        let vault = VaultKey {
            master_salt: vec![0u8; 16],
            protected_user_key: "v1.aa.bb".into(),
            public_key: "00".repeat(32),
            protected_private_key: "v1.cc.dd".into(),
        };
        create_user(
            pool,
            name,
            &generate_salt(),
            KdfParams::recommended(),
            "hash",
            Role::User,
            &vault,
            false,
        )
        .await
        .unwrap()
        .id
    }

    /// One row per user AND name: a second name does not overwrite the first, a second
    /// user does not see the first's, and a rewrite replaces rather than appends.
    #[tokio::test]
    async fn documents_are_per_user_and_per_name() {
        let tmp = tempfile::TempDir::new().unwrap();
        let db = crate::db::Database::new(&tmp.path().join("t.db"))
            .await
            .unwrap();
        let pool = db.pool();
        let bob = user(pool, "bob").await;
        let eve = user(pool, "eve").await;

        assert_eq!(get(pool, &bob, SNIPPETS).await.unwrap(), None);
        set(pool, &bob, SNIPPETS, "v1.a.b").await.unwrap();
        set(pool, &bob, "other", "v1.c.d").await.unwrap();
        assert_eq!(
            get(pool, &bob, SNIPPETS).await.unwrap().unwrap().0,
            "v1.a.b"
        );
        assert_eq!(get(pool, &bob, "other").await.unwrap().unwrap().0, "v1.c.d");
        assert_eq!(get(pool, &eve, SNIPPETS).await.unwrap(), None);

        set(pool, &bob, SNIPPETS, "v1.e.f").await.unwrap();
        assert_eq!(
            get(pool, &bob, SNIPPETS).await.unwrap().unwrap().0,
            "v1.e.f"
        );
        let rows: (i64,) = sqlx::query_as("SELECT COUNT(*) FROM user_documents")
            .fetch_one(pool)
            .await
            .unwrap();
        assert_eq!(rows.0, 2);
    }
}
