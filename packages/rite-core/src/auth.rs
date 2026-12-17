//! Authentication module
//!
//! Handles master password setup, verification, and unlock rate limiting.

use crate::db::Database;
use anyhow::{Context, Result, anyhow};
use rite_crypto::{EncryptedData, Verifier, decrypt, encrypt, validate_password_strength};
use std::sync::Arc;
use tokio::sync::RwLock;
use tracing::{debug, info, warn};
use zeroize::Zeroizing;

// Re-export MasterKey for use in other modules
pub use rite_crypto::MasterKey;

/// Outcome of a master-password change (ADR 0014).
pub enum ChangeMasterOutcome {
    Success,
    /// The supplied current password didn't match.
    WrongPassword,
    /// The new password failed the strength check; carries a human message.
    TooWeak(String),
}

/// Authentication manager
#[derive(Clone)]
pub struct AuthManager {
    db: Database,
    /// Master key in memory (zeroized on drop)
    /// None when locked, Some when unlocked
    master_key: Arc<RwLock<Option<Arc<MasterKey>>>>,
}

impl AuthManager {
    pub fn new(db: Database) -> Self {
        Self {
            db,
            master_key: Arc::new(RwLock::new(None)),
        }
    }

    /// Check if this is the first run (no master password set)
    pub async fn is_first_run(&self) -> Result<bool> {
        self.db.is_first_run().await
    }

    /// Set up master password (first run only)
    pub async fn setup_master_password(&self, password: &str) -> Result<()> {
        // Verify this is first run
        if !self.is_first_run().await? {
            return Err(anyhow!("Master password already set"));
        }

        // Validate password strength
        let (is_valid, score, feedback) = validate_password_strength(password);
        if !is_valid {
            return Err(anyhow!(
                "Password too weak (score: {}/7): {}",
                score,
                feedback.join(", ")
            ));
        }

        info!("Setting up master password (strength score: {}/7)", score);

        // The key and what is stored to check the password are two halves of one Argon2id
        // output (see `rite_crypto::Verifier`): the stored half does not open the vault.
        let (master_key, verifier, salt) =
            MasterKey::create(password).context("Failed to derive master key")?;
        self.db
            .store_master_password(&verifier.encode(), &salt)
            .await
            .context("Failed to store master password")?;

        *self.master_key.write().await = Some(Arc::new(master_key));

        info!("Master password setup completed");
        Ok(())
    }

    /// Unlock the application with master password.
    ///
    /// A vault still in the 0.3.2 format, whose stored hash was its key, is re-keyed here
    /// (see [`Self::rekey`]): one transaction, so a failure leaves it as it was, openable
    /// by the same password, and the unlock still succeeds with the old key.
    pub async fn unlock(&self, password: &str) -> Result<UnlockResult> {
        // Check rate limiting
        if let Some(wait_time) = self.check_rate_limit().await? {
            return Ok(UnlockResult::RateLimited {
                wait_seconds: wait_time,
            });
        }

        let (stored, salt) = self
            .db
            .get_master_password()
            .await?
            .ok_or_else(|| anyhow!("No master password set"))?;
        let verifier = Verifier::parse(&stored)?;
        let opened = MasterKey::open(password, &verifier, &salt)?;

        // Record attempt
        self.db.record_unlock_attempt(opened.is_some()).await?;

        let Some(mut master_key) = opened else {
            warn!("Failed unlock attempt");
            return Ok(UnlockResult::InvalidPassword);
        };

        // Held across the re-key: nobody can take the key, and so write a row under the
        // old one, between the reads and the commit.
        let mut held = self.master_key.write().await;
        if verifier.is_legacy() {
            match self.rekey(&master_key, password).await {
                Ok(new_key) => {
                    master_key = new_key;
                    info!("Vault re-keyed: the stored hash no longer holds the key");
                }
                Err(e) => warn!("Vault re-key failed, kept in the old format: {e:#}"),
            }
        }
        *held = Some(Arc::new(master_key));
        drop(held);

        info!("Application unlocked successfully");

        // Clean old attempts
        let _ = self.db.clean_old_unlock_attempts().await;

        Ok(UnlockResult::Success)
    }

    /// Change the local-vault master password (ADR 0014). Verifies the current password, then
    /// re-keys the vault for the new one (see [`Self::rekey`]). On success the in-memory key is
    /// swapped to the new one.
    pub async fn change_master_password(
        &self,
        old: &str,
        new: &str,
    ) -> Result<ChangeMasterOutcome> {
        let (stored, old_salt) = self
            .db
            .get_master_password()
            .await?
            .ok_or_else(|| anyhow!("No master password set"))?;
        let verifier = Verifier::parse(&stored)?;
        let Some(old_key) = MasterKey::open(old, &verifier, &old_salt)? else {
            return Ok(ChangeMasterOutcome::WrongPassword);
        };
        let (is_valid, score, feedback) = validate_password_strength(new);
        if !is_valid {
            return Ok(ChangeMasterOutcome::TooWeak(format!(
                "score {score}/7: {}",
                feedback.join(", ")
            )));
        }
        let mut held = self.master_key.write().await;
        let new_key = self.rekey(&old_key, new).await?;
        *held = Some(Arc::new(new_key));
        Ok(ChangeMasterOutcome::Success)
    }

    /// Move everything sealed with `old_key` to a fresh key for `password`, in the current
    /// format: every connection's credentials, every local collection key and every vault
    /// document, with the new verifier and salt — all in ONE transaction (see
    /// `Database::rekey_vault`), so a failure can't leave a mixed-key vault. Serves a
    /// password change and the migration of a 0.3.2 vault, which is a change to the same
    /// password.
    async fn rekey(&self, old_key: &MasterKey, password: &str) -> Result<MasterKey> {
        let (new_key, verifier, new_salt) =
            MasterKey::create(password).context("derive new key")?;
        // Re-encrypt each connection's credential blob (decrypt with old, encrypt with new).
        let mut updates = Vec::new();
        for (id, blob, nonce) in self.db.all_connection_crypto().await? {
            let nonce_arr: [u8; 12] = nonce
                .as_slice()
                .try_into()
                .map_err(|_| anyhow!("invalid nonce for {id}"))?;
            let plain = Zeroizing::new(
                decrypt(
                    old_key,
                    &EncryptedData {
                        data: blob,
                        nonce: nonce_arr,
                        salt: None,
                    },
                )
                .context("decrypt with old key")?,
            );
            let enc = encrypt(&new_key, &plain).context("encrypt with new key")?;
            updates.push((id, enc.data, enc.nonce.to_vec()));
        }
        // Local collections are wrapped with the master key, so they must be
        // re-wrapped in the same breath (ADR 0018) — otherwise the password change
        // succeeds and the vault silently becomes unreadable.
        let collection_keys = crate::local_collections::rewrapped_keys(
            self.db.pool(),
            old_key.as_bytes(),
            new_key.as_bytes(),
        )
        .await
        .context("re-wrap collection keys")?;
        // And the documents sealed directly with the master key (ADR 0022 §6's middle
        // row): a conversation's name, the instance vocabulary. The sentence above
        // applies to them word for word.
        let documents = crate::vault_documents::resealed(
            self.db.pool(),
            old_key.as_bytes(),
            new_key.as_bytes(),
        )
        .await
        .context("re-seal vault documents")?;

        self.db
            .rekey_vault(
                &updates,
                &collection_keys,
                &documents,
                &verifier.encode(),
                &new_salt,
            )
            .await?;
        info!(
            "Vault re-keyed ({} connections, {} collections, {} documents)",
            updates.len(),
            collection_keys.len(),
            documents.len()
        );
        Ok(new_key)
    }

    /// Lock the application (zeroize master key)
    pub async fn lock(&self) -> Result<()> {
        info!("Locking application");
        *self.master_key.write().await = None;
        Ok(())
    }

    /// Check if the application is locked
    pub async fn is_locked(&self) -> bool {
        self.master_key.read().await.is_none()
    }

    /// Get master key (if unlocked)
    pub async fn get_master_key(&self) -> Result<Arc<MasterKey>> {
        self.master_key
            .read()
            .await
            .clone()
            .ok_or_else(|| anyhow!("Application is locked"))
    }

    /// Check rate limiting for unlock attempts
    /// Returns Some(wait_seconds) if rate limited, None if okay to proceed
    async fn check_rate_limit(&self) -> Result<Option<u64>> {
        const MAX_ATTEMPTS: usize = 5;
        const WINDOW_MINUTES: i64 = 1;
        const LOCKOUT_SECONDS: u64 = 30;

        let attempts = self.db.get_recent_unlock_attempts(WINDOW_MINUTES).await?;

        // Count failed attempts
        let failed_count = attempts.iter().filter(|a| !a.is_success()).count();

        if failed_count >= MAX_ATTEMPTS {
            // Check if we should still be locked out
            if let Some(last_attempt) = attempts.first() {
                let now = chrono::Utc::now().timestamp_millis();
                let elapsed_ms = (now - last_attempt.timestamp) as u64;
                let elapsed_secs = elapsed_ms / 1000;

                if elapsed_secs < LOCKOUT_SECONDS {
                    let remaining = LOCKOUT_SECONDS - elapsed_secs;
                    debug!("Rate limited: {} seconds remaining", remaining);
                    return Ok(Some(remaining));
                }
            }
        }

        Ok(None)
    }

    /// Reset the database (emergency recovery)
    /// WARNING: This will delete ALL data including connections!
    pub async fn reset_database(&self) -> Result<()> {
        warn!("EMERGENCY: Resetting database - all data will be lost!");

        // Lock the application first
        self.lock().await?;

        // Reset database
        self.db.reset().await?;

        info!("Database reset completed");
        Ok(())
    }

    /// Hold `key` as if unlocked: how a test fills a vault built in the 0.3.2 format.
    #[cfg(test)]
    async fn hold_key(&self, key: MasterKey) {
        *self.master_key.write().await = Some(Arc::new(key));
    }

    /// Get statistics about recent unlock attempts (used in tests)
    #[cfg(test)]
    pub async fn get_unlock_stats(&self) -> Result<UnlockStats> {
        let attempts = self.db.get_recent_unlock_attempts(60).await?; // Last hour

        let total = attempts.len();
        let successful = attempts.iter().filter(|a| a.is_success()).count();
        let failed = total - successful;

        Ok(UnlockStats {
            total_attempts_last_hour: total,
            successful_attempts: successful,
            failed_attempts: failed,
        })
    }
}

/// Result of an unlock attempt
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UnlockResult {
    Success,
    InvalidPassword,
    RateLimited { wait_seconds: u64 },
}

/// Statistics about unlock attempts (used in tests)
#[cfg(test)]
#[derive(Debug, Clone)]
pub struct UnlockStats {
    pub total_attempts_last_hour: usize,
    pub successful_attempts: usize,
    pub failed_attempts: usize,
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    async fn create_test_auth() -> (AuthManager, TempDir) {
        let (auth, _db, tmp) = create_test_auth_with_db().await;
        (auth, tmp)
    }

    /// Same, but keeps the Database handle for tests that also touch collections.
    async fn create_test_auth_with_db() -> (AuthManager, Database, TempDir) {
        let temp_dir = TempDir::new().unwrap();
        let db_path = temp_dir.path().join("test.db");
        let db = Database::new(&db_path).await.unwrap();
        let auth = AuthManager::new(db.clone());
        (auth, db, temp_dir)
    }

    #[tokio::test]
    async fn test_first_run() {
        let (auth, _temp) = create_test_auth().await;
        assert!(auth.is_first_run().await.unwrap());
    }

    /// A password change must carry the DOCUMENTS with it too, and this test exists
    /// because it did not. `vault_documents` rows — a name somebody put on a conversation,
    /// the instance vocabulary — are sealed directly with the master key, so the change
    /// succeeded and left them unreadable forever, in silence. The same failure the
    /// collection test below describes, one table over, found in a server log rather than
    /// by anybody looking.
    #[tokio::test]
    async fn change_master_password_reseals_documents() {
        let (auth, db, _tmp) = create_test_auth_with_db().await;
        auth.setup_master_password("Old-Str0ng!P@ss1")
            .await
            .unwrap();
        auth.unlock("Old-Str0ng!P@ss1").await.unwrap();

        let key = *auth.get_master_key().await.unwrap().as_bytes();
        // Two documents, because one would pass while a loop wrote only the first.
        crate::vault_documents::set(
            db.pool(),
            &key,
            crate::vault_documents::MARKS,
            "{\"marks\":[]}",
        )
        .await
        .unwrap();
        crate::vault_documents::set(db.pool(), &key, crate::vault_documents::LABELS, "[\"pci\"]")
            .await
            .unwrap();

        assert!(matches!(
            auth.change_master_password("Old-Str0ng!P@ss1", "New-Str0ng!P@ss2")
                .await
                .unwrap(),
            ChangeMasterOutcome::Success
        ));

        auth.lock().await.unwrap();
        auth.unlock("New-Str0ng!P@ss2").await.unwrap();
        let new_key = *auth.get_master_key().await.unwrap().as_bytes();
        assert_eq!(
            crate::vault_documents::get(db.pool(), &new_key, crate::vault_documents::MARKS)
                .await
                .unwrap()
                .as_deref(),
            Some("{\"marks\":[]}"),
            "a name on a conversation must survive a password change"
        );
        assert_eq!(
            crate::vault_documents::get(db.pool(), &new_key, crate::vault_documents::LABELS)
                .await
                .unwrap()
                .as_deref(),
            Some("[\"pci\"]"),
            "and so must the vocabulary"
        );

        // And the OLD key must no longer open them — otherwise they were copied rather
        // than re-sealed, and the old password would still read them.
        assert!(
            crate::vault_documents::get(db.pool(), &key, crate::vault_documents::MARKS)
                .await
                .is_err(),
            "the old key must not open a re-sealed document"
        );
    }

    /// A password change must carry local collections with it. Without re-wrapping
    /// their keys the ciphertext survives but nothing can unwrap it again — the
    /// vault looks intact and is permanently unreadable.
    #[tokio::test]
    async fn change_master_password_rewraps_collections() {
        let (auth, db, _tmp) = create_test_auth_with_db().await;
        auth.setup_master_password("Old-Str0ng!P@ss1")
            .await
            .unwrap();
        auth.unlock("Old-Str0ng!P@ss1").await.unwrap();

        let key = *auth.get_master_key().await.unwrap().as_bytes();
        let c = crate::local_collections::create(db.pool(), &key, "Home lab", None)
            .await
            .unwrap();

        assert!(matches!(
            auth.change_master_password("Old-Str0ng!P@ss1", "New-Str0ng!P@ss2")
                .await
                .unwrap(),
            ChangeMasterOutcome::Success
        ));

        // Re-derive from the NEW password and read the collection back.
        auth.lock().await.unwrap();
        auth.unlock("New-Str0ng!P@ss2").await.unwrap();
        let new_key = *auth.get_master_key().await.unwrap().as_bytes();
        let all = crate::local_collections::list(db.pool(), &new_key)
            .await
            .unwrap();
        assert_eq!(
            all.len(),
            1,
            "the collection must survive the password change"
        );
        assert_eq!(all[0].id, c.id);
        assert_eq!(all[0].name, "Home lab");
    }

    #[tokio::test]
    async fn change_master_password_rekeys_connections() {
        use crate::connection::{AuthMethod, CreateConnectionInput};
        use crate::connections_manager::ConnectionsManager;
        let temp = TempDir::new().unwrap();
        let db = Database::new(&temp.path().join("v.db")).await.unwrap();
        let auth = AuthManager::new(db.clone());
        auth.setup_master_password("Old-Str0ng!P@ss1")
            .await
            .unwrap();
        let conns = ConnectionsManager::new(db.clone(), auth.clone());
        conns
            .create_connection(CreateConnectionInput {
                name: "box".into(),
                protocol: "SSH".into(),
                hostname: "h".into(),
                port: 22,
                username: "u".into(),
                auth_method: AuthMethod::Password {
                    password: Some("s3cret-pw".to_string().into()),
                },
                color: None,
                icon: None,
                folder: None,
                notes: None,
                ssh_keep_alive_override: None,
                ssh_keep_alive_interval: None,
                preconnect: None,
                jump: None,
                forwards: None,
                needs_passphrase: false,
                needs_password: false,
            })
            .await
            .unwrap();

        // Wrong current password is rejected.
        assert!(matches!(
            auth.change_master_password("nope", "New-Str0ng!P@ss2")
                .await
                .unwrap(),
            ChangeMasterOutcome::WrongPassword
        ));
        // Change succeeds with the right current password.
        assert!(matches!(
            auth.change_master_password("Old-Str0ng!P@ss1", "New-Str0ng!P@ss2")
                .await
                .unwrap(),
            ChangeMasterOutcome::Success
        ));

        // The old password no longer unlocks; the new one does.
        auth.lock().await.unwrap();
        assert!(matches!(
            auth.unlock("Old-Str0ng!P@ss1").await.unwrap(),
            UnlockResult::InvalidPassword
        ));
        assert!(matches!(
            auth.unlock("New-Str0ng!P@ss2").await.unwrap(),
            UnlockResult::Success
        ));

        // The connection's credentials survived the re-key (decrypt under the new key).
        let all = conns.get_all_connections().await.unwrap();
        let one = conns.get_connection(&all[0].id).await.unwrap().unwrap();
        match one.auth_method {
            AuthMethod::Password { password } => {
                assert_eq!(password.as_deref().map(String::as_str), Some("s3cret-pw"))
            }
            _ => panic!("wrong auth method after re-key"),
        }
    }

    const PW: &str = "Old-Str0ng!P@ss1";

    /// Every form the key could take in the file: raw, hex, and the PHC base64 that 0.3.2
    /// wrote it in.
    fn key_forms(key: &[u8; 32]) -> Vec<Vec<u8>> {
        let hex: String = key.iter().map(|b| format!("{b:02x}")).collect();
        let phc = argon2::password_hash::Output::new(key).unwrap().to_string();
        vec![key.to_vec(), hex.into_bytes(), phc.into_bytes()]
    }

    /// Whether any form of `key` is anywhere in the vault's files: the database, its WAL,
    /// its shared memory. The whole bytes, not a column, so a copy kept elsewhere counts.
    fn key_on_disk(dir: &std::path::Path, key: &[u8; 32]) -> bool {
        let forms = key_forms(key);
        std::fs::read_dir(dir).unwrap().any(|entry| {
            let bytes = std::fs::read(entry.unwrap().path()).unwrap_or_default();
            forms
                .iter()
                .any(|f| bytes.windows(f.len()).any(|w| w == f.as_slice()))
        })
    }

    async fn stored_verifier(db: &Database) -> Verifier {
        Verifier::parse(&db.get_master_password().await.unwrap().unwrap().0).unwrap()
    }

    fn machine(password: &str) -> crate::connection::CreateConnectionInput {
        use crate::connection::{AuthMethod, CreateConnectionInput};
        CreateConnectionInput {
            name: "box".into(),
            protocol: "SSH".into(),
            hostname: "h".into(),
            port: 22,
            username: "u".into(),
            auth_method: AuthMethod::Password {
                password: Some(password.to_string().into()),
            },
            color: None,
            icon: None,
            folder: None,
            notes: None,
            ssh_keep_alive_override: None,
            ssh_keep_alive_interval: None,
            preconnect: None,
            jump: None,
            forwards: None,
            needs_passphrase: false,
            needs_password: false,
        }
    }

    /// A vault as 0.3.2 left it: the PHC string of `Argon2::default()` as the verifier, a
    /// key that is that string's hash, and a connection, a collection and a document
    /// sealed with it. Returns the old key's bytes.
    async fn legacy_vault(auth: &AuthManager, db: &Database) -> [u8; 32] {
        let salt = rite_crypto::generate_salt();
        let verifier = MasterKey::legacy_verifier(PW, &salt).unwrap();
        db.store_master_password(&verifier.encode(), &salt)
            .await
            .unwrap();
        let old = *MasterKey::derive_legacy(PW, &salt).unwrap().as_bytes();
        auth.hold_key(MasterKey::derive_legacy(PW, &salt).unwrap())
            .await;
        crate::connections_manager::ConnectionsManager::new(db.clone(), auth.clone())
            .create_connection(machine("s3cret-pw"))
            .await
            .unwrap();
        crate::local_collections::create(db.pool(), &old, "Home lab", None)
            .await
            .unwrap();
        crate::vault_documents::set(db.pool(), &old, crate::vault_documents::MARKS, "[\"m\"]")
            .await
            .unwrap();
        auth.lock().await.unwrap();
        // Into the main file, where a vault 0.3.2 used for a while keeps it, not only the WAL.
        sqlx::query("PRAGMA wal_checkpoint(TRUNCATE)")
            .execute(db.pool())
            .await
            .unwrap();
        old
    }

    /// Everything `legacy_vault` put in, read back with the key the vault holds now.
    async fn assert_data_intact(auth: &AuthManager, db: &Database) {
        use crate::connection::AuthMethod;
        let key = *auth.get_master_key().await.unwrap().as_bytes();
        let conns = crate::connections_manager::ConnectionsManager::new(db.clone(), auth.clone());
        let all = conns.get_all_connections().await.unwrap();
        assert_eq!(all.len(), 1);
        match conns
            .get_connection(&all[0].id)
            .await
            .unwrap()
            .unwrap()
            .auth_method
        {
            AuthMethod::Password { password } => {
                assert_eq!(password.as_deref().map(String::as_str), Some("s3cret-pw"))
            }
            _ => panic!("wrong auth method"),
        }
        let collections = crate::local_collections::list(db.pool(), &key)
            .await
            .unwrap();
        assert_eq!(collections.len(), 1);
        assert_eq!(collections[0].name, "Home lab");
        assert_eq!(
            crate::vault_documents::get(db.pool(), &key, crate::vault_documents::MARKS)
                .await
                .unwrap()
                .as_deref(),
            Some("[\"m\"]")
        );
    }

    /// The defect this format fixes: 0.3.2 stored its key in the file. A new vault, with
    /// a connection, a collection and a document in it, holds its key nowhere on disk.
    #[tokio::test]
    async fn a_new_vault_keeps_its_key_off_the_disk() {
        let (auth, db, tmp) = create_test_auth_with_db().await;
        auth.setup_master_password(PW).await.unwrap();
        let key = *auth.get_master_key().await.unwrap().as_bytes();
        crate::connections_manager::ConnectionsManager::new(db.clone(), auth.clone())
            .create_connection(machine("s3cret-pw"))
            .await
            .unwrap();
        crate::local_collections::create(db.pool(), &key, "Home lab", None)
            .await
            .unwrap();
        assert!(!stored_verifier(&db).await.is_legacy());
        assert!(!key_on_disk(tmp.path(), &key));
    }

    /// A 0.3.2 vault: refused on a wrong password and left alone, then opened, re-keyed in
    /// place, its data intact under the new key, its old key gone from the disk and
    /// opening nothing, and opened again by the same password.
    #[tokio::test]
    async fn a_032_vault_is_rekeyed_on_its_next_unlock() {
        let (auth, db, tmp) = create_test_auth_with_db().await;
        let old = legacy_vault(&auth, &db).await;
        // The scan can see a key: without this, the absence below proves nothing.
        assert!(
            key_on_disk(tmp.path(), &old),
            "0.3.2 kept its key in the file"
        );

        assert_eq!(
            auth.unlock("Wrong-Str0ng!P@ss1").await.unwrap(),
            UnlockResult::InvalidPassword
        );
        assert!(stored_verifier(&db).await.is_legacy());

        assert_eq!(auth.unlock(PW).await.unwrap(), UnlockResult::Success);
        let new = *auth.get_master_key().await.unwrap().as_bytes();
        assert_ne!(new, old);
        let Verifier::Split { cost, .. } = stored_verifier(&db).await else {
            panic!("the unlock re-keyed the vault");
        };
        assert_eq!(cost, rite_crypto::LOCAL_KDF);
        assert_data_intact(&auth, &db).await;
        assert!(
            crate::vault_documents::get(db.pool(), &old, crate::vault_documents::MARKS)
                .await
                .is_err(),
            "the old key opens nothing any more"
        );
        assert!(!key_on_disk(tmp.path(), &new));
        assert!(!key_on_disk(tmp.path(), &old), "the old key is scrubbed");

        auth.lock().await.unwrap();
        assert_eq!(
            auth.unlock("Wrong-Str0ng!P@ss1").await.unwrap(),
            UnlockResult::InvalidPassword
        );
        assert_eq!(auth.unlock(PW).await.unwrap(), UnlockResult::Success);
        assert_eq!(*auth.get_master_key().await.unwrap().as_bytes(), new);
        assert_data_intact(&auth, &db).await;
    }

    /// A re-key that fails inside its transaction — here at its very last statement, the
    /// new verifier, after every row was rewritten — leaves the 0.3.2 vault exactly as it
    /// was: the unlock still succeeds with the old key, the data reads, and the next
    /// unlock re-keys it.
    #[tokio::test]
    async fn an_interrupted_rekey_leaves_the_old_vault_working() {
        let (auth, db, _tmp) = create_test_auth_with_db().await;
        let old = legacy_vault(&auth, &db).await;
        let stored_before = db.get_master_password().await.unwrap().unwrap();
        for sql in [
            "CREATE TRIGGER crash_insert BEFORE INSERT ON master_password \
             BEGIN SELECT RAISE(ABORT, 'simulated crash'); END",
            "CREATE TRIGGER crash_update BEFORE UPDATE ON master_password \
             BEGIN SELECT RAISE(ABORT, 'simulated crash'); END",
        ] {
            sqlx::query(sql).execute(db.pool()).await.unwrap();
        }

        assert_eq!(auth.unlock(PW).await.unwrap(), UnlockResult::Success);
        assert_eq!(*auth.get_master_key().await.unwrap().as_bytes(), old);
        assert_eq!(
            db.get_master_password().await.unwrap().unwrap(),
            stored_before
        );
        assert_data_intact(&auth, &db).await;

        auth.lock().await.unwrap();
        assert_eq!(auth.unlock(PW).await.unwrap(), UnlockResult::Success);
        assert_eq!(*auth.get_master_key().await.unwrap().as_bytes(), old);
        assert_data_intact(&auth, &db).await;

        for sql in ["DROP TRIGGER crash_insert", "DROP TRIGGER crash_update"] {
            sqlx::query(sql).execute(db.pool()).await.unwrap();
        }
        auth.lock().await.unwrap();
        assert_eq!(auth.unlock(PW).await.unwrap(), UnlockResult::Success);
        assert_ne!(*auth.get_master_key().await.unwrap().as_bytes(), old);
        assert!(!stored_verifier(&db).await.is_legacy());
        assert_data_intact(&auth, &db).await;
    }

    /// A password change on a 0.3.2 vault lands in the new format too, and a change on the
    /// new format keeps it there with a fresh salt and key.
    #[tokio::test]
    async fn a_password_change_writes_the_new_format() {
        let (auth, db, tmp) = create_test_auth_with_db().await;
        let old = legacy_vault(&auth, &db).await;
        assert!(matches!(
            auth.change_master_password(PW, "New-Str0ng!P@ss2")
                .await
                .unwrap(),
            ChangeMasterOutcome::Success
        ));
        assert!(!stored_verifier(&db).await.is_legacy());
        let first = *auth.get_master_key().await.unwrap().as_bytes();
        assert!(!key_on_disk(tmp.path(), &old));

        let salt_before = db.get_master_password().await.unwrap().unwrap().1;
        assert!(matches!(
            auth.change_master_password("New-Str0ng!P@ss2", "Third-Str0ng!P@ss3")
                .await
                .unwrap(),
            ChangeMasterOutcome::Success
        ));
        let second = *auth.get_master_key().await.unwrap().as_bytes();
        assert_ne!(first, second);
        assert_ne!(
            db.get_master_password().await.unwrap().unwrap().1,
            salt_before
        );
        assert!(!key_on_disk(tmp.path(), &first));
        assert!(!key_on_disk(tmp.path(), &second));

        auth.lock().await.unwrap();
        assert_eq!(
            auth.unlock("New-Str0ng!P@ss2").await.unwrap(),
            UnlockResult::InvalidPassword
        );
        assert_eq!(
            auth.unlock("Third-Str0ng!P@ss3").await.unwrap(),
            UnlockResult::Success
        );
        assert_eq!(*auth.get_master_key().await.unwrap().as_bytes(), second);
        assert_data_intact(&auth, &db).await;
    }

    /// What Rite 0.3.2 does with a re-keyed vault, replayed with its own code: its unlock
    /// and its password change both start with `PasswordHash::new` on the stored value
    /// and turn a failure into an error, never into "wrong password" and never into a
    /// write. And a vault written by a newer format than this one is refused the same way.
    #[tokio::test]
    async fn an_older_or_newer_rite_is_refused_cleanly() {
        let (auth, db, _tmp) = create_test_auth_with_db().await;
        auth.setup_master_password(PW).await.unwrap();
        let (stored, _) = db.get_master_password().await.unwrap().unwrap();
        assert!(argon2::password_hash::PasswordHash::new(&stored).is_err());

        db.store_master_password("rite-kdf9$whatever", &[0; 16])
            .await
            .unwrap();
        auth.lock().await.unwrap();
        let err = auth.unlock(PW).await.unwrap_err().to_string();
        assert!(err.contains("newer Rite"), "{err}");
        assert!(auth.is_locked().await);
        assert!(
            auth.change_master_password(PW, "New-Str0ng!P@ss2")
                .await
                .is_err()
        );
        assert_eq!(
            db.get_master_password().await.unwrap().unwrap().0,
            "rite-kdf9$whatever"
        );
    }

    #[tokio::test]
    async fn test_setup_master_password() {
        let (auth, _temp) = create_test_auth().await;

        // Weak password should fail
        let result = auth.setup_master_password("weak").await;
        assert!(result.is_err());

        // Strong password should succeed
        let strong_password = "MyStr0ng!P@ssw0rd#2024";
        auth.setup_master_password(strong_password).await.unwrap();

        // Should no longer be first run
        assert!(!auth.is_first_run().await.unwrap());

        // Should be unlocked after setup
        assert!(!auth.is_locked().await);
    }

    #[tokio::test]
    async fn test_unlock_with_correct_password() {
        let (auth, _temp) = create_test_auth().await;

        let password = "MyStr0ng!P@ssw0rd#2024";
        auth.setup_master_password(password).await.unwrap();

        // Lock the app
        auth.lock().await.unwrap();
        assert!(auth.is_locked().await);

        // Unlock with correct password
        let result = auth.unlock(password).await.unwrap();
        assert_eq!(result, UnlockResult::Success);
        assert!(!auth.is_locked().await);
    }

    #[tokio::test]
    async fn test_unlock_with_wrong_password() {
        let (auth, _temp) = create_test_auth().await;

        let correct_password = "MyStr0ng!P@ssw0rd#2024";
        auth.setup_master_password(correct_password).await.unwrap();
        auth.lock().await.unwrap();

        // Try wrong password
        let result = auth.unlock("WrongPassword123!").await.unwrap();
        assert_eq!(result, UnlockResult::InvalidPassword);
        assert!(auth.is_locked().await);
    }

    #[tokio::test]
    async fn test_rate_limiting() {
        let (auth, _temp) = create_test_auth().await;

        let password = "MyStr0ng!P@ssw0rd#2024";
        auth.setup_master_password(password).await.unwrap();
        auth.lock().await.unwrap();

        // Make 5 failed attempts
        for _ in 0..5 {
            let result = auth.unlock("WrongPassword").await.unwrap();
            assert_eq!(result, UnlockResult::InvalidPassword);
        }

        // 6th attempt should be rate limited
        let result = auth.unlock("WrongPassword").await.unwrap();
        match result {
            UnlockResult::RateLimited { wait_seconds } => {
                assert!(wait_seconds > 0 && wait_seconds <= 30);
            }
            _ => panic!("Expected rate limiting"),
        }
    }

    #[tokio::test]
    async fn test_database_reset() {
        let (auth, _temp) = create_test_auth().await;

        let password = "MyStr0ng!P@ssw0rd#2024";
        auth.setup_master_password(password).await.unwrap();

        // Reset database
        auth.reset_database().await.unwrap();

        // Should be first run again
        assert!(auth.is_first_run().await.unwrap());
        assert!(auth.is_locked().await);
    }

    #[tokio::test]
    async fn test_unlock_stats() {
        let (auth, _temp) = create_test_auth().await;

        let password = "MyStr0ng!P@ssw0rd#2024";
        auth.setup_master_password(password).await.unwrap();
        auth.lock().await.unwrap();

        // Make some attempts
        auth.unlock("wrong").await.unwrap();
        auth.unlock("wrong2").await.unwrap();
        auth.unlock(password).await.unwrap();

        let stats = auth.get_unlock_stats().await.unwrap();
        assert_eq!(stats.total_attempts_last_hour, 3);
        assert_eq!(stats.successful_attempts, 1);
        assert_eq!(stats.failed_attempts, 2);
    }
}
