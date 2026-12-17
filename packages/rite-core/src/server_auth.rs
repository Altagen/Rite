//! Server-mode accounts, authentication and sessions (ADR 0010).
//!
//! Only used when rite-server runs in server mode. The server **never sees the
//! password**: the client derives an auth hash from `Argon2id(password, salt,
//! params)` and sends only that; the server stores an Argon2id *verifier of the
//! auth hash*. Sessions are opaque bearer tokens; only their SHA-256 is stored.

use anyhow::{Result, anyhow};
use argon2::Argon2;
use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use rite_crypto::generate_salt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::SqlitePool;
use uuid::Uuid;

/// Session lifetime.
const SESSION_TTL_SECS: i64 = 60 * 60 * 24 * 7; // 7 days

/// Account role. `Manager` is org management (teams + users + collections via the normal
/// surfaces) without instance administration; it stays OUT of the admin escrow group (ADR 0011),
/// so it never oversees/escrows collection keys.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Admin,
    Manager,
    User,
}

impl Role {
    pub fn as_str(self) -> &'static str {
        match self {
            Role::Admin => "admin",
            Role::Manager => "manager",
            Role::User => "user",
        }
    }
    pub fn parse(s: &str) -> Role {
        match s {
            "admin" => Role::Admin,
            "manager" => Role::Manager,
            _ => Role::User,
        }
    }
}

/// The current role of an account, or `None` if it doesn't exist.
pub async fn get_role(db: &SqlitePool, id: &str) -> Result<Option<Role>> {
    let row: Option<(String,)> = sqlx::query_as("SELECT role FROM users WHERE id = ?")
        .bind(id)
        .fetch_optional(db)
        .await?;
    Ok(row.map(|(r,)| Role::parse(&r)))
}

/// Change an existing account's role. Used by admins to promote/demote between `user` and
/// `manager` (admin assignment keeps its own create-time crypto path). Returns whether a row changed.
pub async fn set_role(db: &SqlitePool, id: &str, role: Role) -> Result<bool> {
    let n = sqlx::query("UPDATE users SET role = ?, updated_at = ? WHERE id = ?")
        .bind(role.as_str())
        .bind(now())
        .bind(id)
        .execute(db)
        .await?
        .rows_affected();
    Ok(n > 0)
}

/// A server account (never carries the verifier or vault key).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct User {
    pub id: String,
    pub username: String,
    pub role: Role,
    pub status: String,
    pub created_at: i64,
    /// True while the account still uses an admin-set password (first login / after reset):
    /// the client must force a password change (re-keying the vault) before proceeding.
    pub must_change_password: bool,
}

/// Argon2id parameters the client uses to derive its auth hash.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KdfParams {
    pub mem: u32,  // memory in KiB
    pub iter: u32, // iterations
    pub par: u32,  // parallelism
}

impl KdfParams {
    /// OWASP-recommended Argon2id baseline.
    pub fn recommended() -> Self {
        KdfParams {
            mem: 19_456,
            iter: 2,
            par: 1,
        }
    }

    /// Are these strong enough to STORE? (ADR 0029)
    ///
    /// `prelogin` hands these back to whoever logs in next, and that client derives with
    /// them — so a row holding `mem: 8, iter: 1` is an instruction to every future client
    /// to compute a hash that is cheap to brute-force back to the password. The floor on
    /// the client is the mitigation that matters, because a parameter the server chose
    /// cannot be policed by the server; this one stops the weak row existing at all, so a
    /// client without the floor is not handed one.
    ///
    /// The baseline itself, not something below it: every client this project ships
    /// registers with exactly these.
    pub fn strong_enough(&self) -> bool {
        let floor = Self::recommended();
        self.mem >= floor.mem && self.iter >= floor.iter && self.par >= floor.par
    }
}

/// What `prelogin` returns so the client can derive its auth hash.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreloginInfo {
    pub salt: String, // hex-encoded
    pub params: KdfParams,
}

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

fn to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn from_hex(s: &str) -> Result<Vec<u8>> {
    if s.len() % 2 != 0 {
        return Err(anyhow!("odd-length hex"));
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).map_err(|e| anyhow!("bad hex: {e}")))
        .collect()
}

/// Argon2id verifier (PHC string) of the client-supplied auth hash.
fn hash_auth(auth_hash: &str) -> Result<String> {
    let salt = generate_salt();
    let salt_string = SaltString::encode_b64(&salt).map_err(|e| anyhow!("salt: {e}"))?;
    Ok(Argon2::default()
        .hash_password(auth_hash.as_bytes(), &salt_string)
        .map_err(|e| anyhow!("hash: {e}"))?
        .to_string())
}

/// At most this many Argon2 computations at once, process-wide: one per CPU. Each costs
/// ~19 MiB and tens of milliseconds, and a login is a request anyone can send, so the
/// bound is what keeps a burst of them from taking the machine's memory and every core.
fn argon_permits() -> &'static tokio::sync::Semaphore {
    static PERMITS: std::sync::OnceLock<tokio::sync::Semaphore> = std::sync::OnceLock::new();
    PERMITS.get_or_init(|| {
        tokio::sync::Semaphore::new(
            std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(2),
        )
    })
}

/// Run one Argon2 computation off the async workers, behind [`argon_permits`]. Inline, a
/// verify held a tokio worker for its whole duration, so a handful of concurrent logins
/// stalled every other request on the server.
async fn argon<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Result<T> {
    argon_under(argon_permits(), work).await
}

/// [`argon`], against the permits given rather than the process-wide ones.
async fn argon_under<T: Send + 'static>(
    permits: &tokio::sync::Semaphore,
    work: impl FnOnce() -> T + Send + 'static,
) -> Result<T> {
    let _permit = permits
        .acquire()
        .await
        .map_err(|e| anyhow!("argon2 permits: {e}"))?;
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|e| anyhow!("argon2 task: {e}"))
}

/// [`hash_auth`], off the async workers.
async fn hash_auth_blocking(auth_hash: &str) -> Result<String> {
    let auth_hash = auth_hash.to_string();
    argon(move || hash_auth(&auth_hash)).await?
}

/// [`verify_auth`], off the async workers.
async fn verify_auth_blocking(auth_hash: &str, verifier: &str) -> Result<bool> {
    let (auth_hash, verifier) = (auth_hash.to_string(), verifier.to_string());
    argon(move || verify_auth(&auth_hash, &verifier)).await
}

fn verify_auth(auth_hash: &str, verifier: &str) -> bool {
    match PasswordHash::new(verifier) {
        Ok(parsed) => Argon2::default()
            .verify_password(auth_hash.as_bytes(), &parsed)
            .is_ok(),
        Err(_) => false,
    }
}

fn token_hash(token: &str) -> String {
    to_hex(&Sha256::digest(token.as_bytes()))
}

/// True once at least one account exists (used to gate bootstrap).
pub async fn has_any_user(db: &SqlitePool) -> Result<bool> {
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users")
        .fetch_one(db)
        .await?;
    Ok(count > 0)
}

/// Create an account. `salt` is the client KDF salt; `auth_hash` is the client's
/// derived hash (never the password).
/// The per-user vault key material generated client-side at signup (ADR 0011):
/// the Argon2id salt for the master key + the wrapped user key (`v1.iv.ct`). The
/// server stores both opaquely and can never unwrap the user key.
#[derive(Debug, Clone)]
pub struct VaultKey {
    pub master_salt: Vec<u8>,
    pub protected_user_key: String,
    /// X25519 public key (hex) + private key wrapped by `userKey` (ADR 0013).
    pub public_key: String,
    pub protected_private_key: String,
}

#[allow(clippy::too_many_arguments)] // provisioning needs salt+params+hash+vault material + role/flag
pub async fn create_user(
    db: &SqlitePool,
    username: &str,
    salt: &[u8],
    params: KdfParams,
    auth_hash: &str,
    role: Role,
    vault: &VaultKey,
    must_change: bool,
) -> Result<User> {
    if !params.strong_enough() {
        anyhow::bail!("key derivation parameters below this server's floor");
    }
    let id = Uuid::new_v4().to_string();
    let verifier = hash_auth_blocking(auth_hash).await?;
    let ts = now();
    sqlx::query(
        "INSERT INTO users (id, username, kdf_salt, kdf_mem, kdf_iter, kdf_par, auth_verifier, role, status, created_at, updated_at, kdf_master_salt, protected_user_key, public_key, protected_private_key, must_change_password)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(username)
    .bind(salt)
    .bind(params.mem as i64)
    .bind(params.iter as i64)
    .bind(params.par as i64)
    .bind(&verifier)
    .bind(role.as_str())
    .bind(ts)
    .bind(ts)
    .bind(&vault.master_salt)
    .bind(&vault.protected_user_key)
    .bind(&vault.public_key)
    .bind(&vault.protected_private_key)
    .bind(must_change as i64)
    .execute(db)
    .await?;

    Ok(User {
        id,
        username: username.to_string(),
        role,
        status: "active".to_string(),
        created_at: ts,
        must_change_password: must_change,
    })
}

/// Replace a user's credentials + vault: new auth salt/params/verifier and a freshly-generated
/// vault (new keypair). `must_change` = false for the user's own "set your password" flow
/// (clears the flag); true for an admin reset (the user must still set their own after). The
/// server never sees the password — only the derived material.
pub async fn set_credentials(
    db: &SqlitePool,
    user_id: &str,
    salt: &[u8],
    params: KdfParams,
    auth_hash: &str,
    vault: &VaultKey,
    must_change: bool,
) -> Result<bool> {
    // Same floor as creation: a password change rewrites the row `prelogin` reads from, so
    // it is a second way to plant weak parameters for every future login (ADR 0029).
    if !params.strong_enough() {
        anyhow::bail!("key derivation parameters below this server's floor");
    }
    let verifier = hash_auth_blocking(auth_hash).await?;
    let n = sqlx::query(
        "UPDATE users SET kdf_salt = ?, kdf_mem = ?, kdf_iter = ?, kdf_par = ?, auth_verifier = ?,
                kdf_master_salt = ?, protected_user_key = ?, public_key = ?, protected_private_key = ?,
                must_change_password = ?, updated_at = ? WHERE id = ?",
    )
    .bind(salt)
    .bind(params.mem as i64)
    .bind(params.iter as i64)
    .bind(params.par as i64)
    .bind(&verifier)
    .bind(&vault.master_salt)
    .bind(&vault.protected_user_key)
    .bind(&vault.public_key)
    .bind(&vault.protected_private_key)
    .bind(must_change as i64)
    .bind(now())
    .bind(user_id)
    .execute(db)
    .await?
    .rows_affected();
    Ok(n > 0)
}

/// Derive the client-equivalent Argon2id auth hash (hex) from a plaintext
/// password. This MUST match the browser's `hash-wasm` derivation (same
/// algorithm + params + salt) so that a later browser login verifies against the
/// stored verifier. Used only by the env-based admin bootstrap — the interactive
/// first-run stays zero-knowledge (the server never sees the password there).
pub fn derive_auth_hash(password: &str, salt: &[u8], params: KdfParams) -> Result<String> {
    let p = argon2::Params::new(params.mem, params.iter, params.par, Some(32))
        .map_err(|e| anyhow!("argon2 params: {e}"))?;
    let argon = Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, p);
    let mut out = [0u8; 32];
    argon
        .hash_password_into(password.as_bytes(), salt, &mut out)
        .map_err(|e| anyhow!("argon2 derive: {e}"))?;
    Ok(to_hex(&out))
}

/// Create the first admin from a plaintext password (server-side derivation).
/// For the non-interactive env bootstrap of a headless deploy.
pub async fn bootstrap_admin(db: &SqlitePool, username: &str, password: &str) -> Result<()> {
    let salt = generate_salt();
    let params = KdfParams::recommended();
    let auth_hash = {
        let (password, salt) = (password.to_string(), salt);
        argon(move || derive_auth_hash(&password, &salt, params)).await??
    };
    // The env bootstrap already has the plaintext password, so it can set up the
    // per-user vault key server-side (a random user key wrapped by the master key
    // derived from the password + a distinct salt), mirroring the client flow.
    let master_salt = generate_salt();
    let master_key = {
        let password = password.to_string();
        argon(move || rite_crypto::vault::derive_master_key(&password, &master_salt)).await??
    };
    let user_key = rite_crypto::vault::generate_user_key();
    let protected_user_key = rite_crypto::vault::wrap_user_key(&master_key, &user_key)?;
    // Per-user keypair (ADR 0013): private key wrapped by the user key.
    let (public_key, private_key) = rite_crypto::sealbox::generate_keypair();
    let protected_private_key = rite_crypto::vault::encrypt_string(&user_key, &private_key)?;
    let vault = VaultKey {
        master_salt: master_salt.to_vec(),
        protected_user_key,
        public_key: to_hex(&public_key),
        protected_private_key,
    };
    create_user(
        db,
        username,
        &salt,
        params,
        &auth_hash,
        Role::Admin,
        &vault,
        false,
    )
    .await?;
    Ok(())
}

/// The per-user vault material returned at login/me so the client can unwrap its
/// user key. Both fields may be absent for a user provisioned without a vault.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserVault {
    pub kdf_master_salt: String, // hex
    pub protected_user_key: String,
    /// X25519 keypair (ADR 0013): public key (hex) + private key wrapped by userKey.
    pub public_key: String,
    pub protected_private_key: String,
}

/// Fetch a user's vault key material (if set).
#[allow(clippy::type_complexity)] // the sqlx row is a one-off select tuple, mapped immediately below
pub async fn get_user_vault(db: &SqlitePool, user_id: &str) -> Result<Option<UserVault>> {
    let row: Option<(Option<Vec<u8>>, Option<String>, Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT kdf_master_salt, protected_user_key, public_key, protected_private_key FROM users WHERE id = ?",
    )
    .bind(user_id)
    .fetch_optional(db)
    .await?;
    Ok(match row {
        Some((
            Some(salt),
            Some(protected_user_key),
            Some(public_key),
            Some(protected_private_key),
        )) => Some(UserVault {
            kdf_master_salt: to_hex(&salt),
            protected_user_key,
            public_key,
            protected_private_key,
        }),
        _ => None,
    })
}

/// KDF salt + params for a username. Unknown users get stable benign defaults
/// (derived from the username) so responses don't reveal whether an account
/// exists.
pub async fn prelogin(db: &SqlitePool, username: &str) -> Result<PreloginInfo> {
    let row: Option<(Vec<u8>, i64, i64, i64)> =
        sqlx::query_as("SELECT kdf_salt, kdf_mem, kdf_iter, kdf_par FROM users WHERE username = ?")
            .bind(username)
            .fetch_optional(db)
            .await?;

    Ok(match row {
        Some((salt, mem, iter, par)) => PreloginInfo {
            salt: to_hex(&salt),
            params: KdfParams {
                mem: mem as u32,
                iter: iter as u32,
                par: par as u32,
            },
        },
        None => PreloginInfo {
            // Deterministic decoy salt from the username — stable across calls,
            // indistinguishable from a real one.
            salt: to_hex(&Sha256::digest(username.as_bytes())[..16]),
            params: KdfParams::recommended(),
        },
    })
}

/// A fixed verifier used to equalise login timing for unknown users (so response
/// time can't reveal whether an account exists). Computed once.
async fn timing_equaliser() -> &'static str {
    static DUMMY: tokio::sync::OnceCell<String> = tokio::sync::OnceCell::const_new();
    DUMMY
        .get_or_init(|| async {
            hash_auth_blocking("rite-timing-equaliser")
                .await
                .unwrap_or_default()
        })
        .await
}

/// Verify a login. Returns the user on success (active accounts only). Runs one
/// Argon2 verify on every path (including unknown/disabled users) so it does not
/// leak account existence via timing.
pub async fn verify_login(
    db: &SqlitePool,
    username: &str,
    auth_hash: &str,
) -> Result<Option<User>> {
    let row: Option<(String, String, String, String, i64, i64)> = sqlx::query_as(
        "SELECT id, auth_verifier, role, status, created_at, must_change_password FROM users WHERE username = ?",
    )
    .bind(username)
    .fetch_optional(db)
    .await?;

    let Some((id, verifier, role, status, created_at, must_change)) = row else {
        // Unknown user: still spend a verify against a dummy, then fail.
        verify_auth_blocking(auth_hash, timing_equaliser().await).await?;
        return Ok(None);
    };

    // Always run verify (no short-circuit) so disabled users cost the same.
    let ok = verify_auth_blocking(auth_hash, &verifier).await?;
    if status != "active" || !ok {
        return Ok(None);
    }
    Ok(Some(User {
        id,
        username: username.to_string(),
        role: Role::parse(&role),
        status,
        created_at,
        must_change_password: must_change != 0,
    }))
}

/// Open a session for a user; returns the opaque bearer token (only its hash is
/// stored).
pub async fn create_session(db: &SqlitePool, user_id: &str) -> Result<String> {
    let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let ts = now();
    sqlx::query(
        "INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?)",
    )
    .bind(token_hash(&token))
    .bind(user_id)
    .bind(ts)
    .bind(ts + SESSION_TTL_SECS)
    .bind(ts)
    .execute(db)
    .await?;
    Ok(token)
}

/// Resolve a session token to its user, if valid and unexpired. Bumps last_seen.
pub async fn validate_session(db: &SqlitePool, token: &str) -> Result<Option<User>> {
    let hash = token_hash(token);
    let row: Option<(String, i64)> =
        sqlx::query_as("SELECT user_id, expires_at FROM sessions WHERE token_hash = ?")
            .bind(&hash)
            .fetch_optional(db)
            .await?;

    let Some((user_id, expires_at)) = row else {
        return Ok(None);
    };
    if now() >= expires_at {
        // Expired: drop it.
        let _ = sqlx::query("DELETE FROM sessions WHERE token_hash = ?")
            .bind(&hash)
            .execute(db)
            .await;
        return Ok(None);
    }

    let user: Option<(String, String, String, String, i64, i64)> = sqlx::query_as(
        "SELECT id, username, role, status, created_at, must_change_password FROM users WHERE id = ?",
    )
    .bind(&user_id)
    .fetch_optional(db)
    .await?;
    let Some((id, username, role, status, created_at, must_change)) = user else {
        return Ok(None);
    };
    if status != "active" {
        return Ok(None);
    }

    let _ = sqlx::query("UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?")
        .bind(now())
        .bind(&hash)
        .execute(db)
        .await;

    Ok(Some(User {
        id,
        username,
        role: Role::parse(&role),
        status,
        created_at,
        must_change_password: must_change != 0,
    }))
}

/// Revoke a session (logout).
pub async fn revoke_session(db: &SqlitePool, token: &str) -> Result<()> {
    sqlx::query("DELETE FROM sessions WHERE token_hash = ?")
        .bind(token_hash(token))
        .execute(db)
        .await?;
    Ok(())
}

/// All accounts (admin surface, phase 3).
pub async fn list_users(db: &SqlitePool) -> Result<Vec<User>> {
    let rows: Vec<(String, String, String, String, i64, i64)> = sqlx::query_as(
        "SELECT id, username, role, status, created_at, must_change_password FROM users ORDER BY created_at",
    )
    .fetch_all(db)
    .await?;
    Ok(rows
        .into_iter()
        .map(
            |(id, username, role, status, created_at, must_change)| User {
                id,
                username,
                role: Role::parse(&role),
                status,
                created_at,
                must_change_password: must_change != 0,
            },
        )
        .collect())
}

/// A directory entry: id + username + X25519 public key. Feeds the collection
/// member picker (ADR 0016) — members are org-visible so an owner can seal the
/// collection key to any chosen member's public key. Member-readable (not admin-only).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryEntry {
    pub id: String,
    pub username: String,
    pub public_key: Option<String>,
}

/// The org user directory (id, username, public key) for the member picker.
pub async fn list_directory(db: &SqlitePool) -> Result<Vec<DirectoryEntry>> {
    let rows: Vec<(String, String, Option<String>)> =
        sqlx::query_as("SELECT id, username, public_key FROM users ORDER BY username")
            .fetch_all(db)
            .await?;
    Ok(rows
        .into_iter()
        .map(|(id, username, public_key)| DirectoryEntry {
            id,
            username,
            public_key,
        })
        .collect())
}

/// Enable/disable an account. Disabling also drops its live sessions. Returns
/// `true` if a user was affected.
pub async fn set_user_status(db: &SqlitePool, user_id: &str, status: &str) -> Result<bool> {
    let affected = sqlx::query("UPDATE users SET status = ?, updated_at = ? WHERE id = ?")
        .bind(status)
        .bind(now())
        .bind(user_id)
        .execute(db)
        .await?
        .rows_affected();
    if status != "active" {
        sqlx::query("DELETE FROM sessions WHERE user_id = ?")
            .bind(user_id)
            .execute(db)
            .await?;
    }
    Ok(affected > 0)
}

/// Delete an account (its sessions cascade). Returns `true` if it existed.
pub async fn delete_user(db: &SqlitePool, user_id: &str) -> Result<bool> {
    let affected = sqlx::query("DELETE FROM users WHERE id = ?")
        .bind(user_id)
        .execute(db)
        .await?
        .rows_affected();
    Ok(affected > 0)
}

/// Revoke every session of `user_id`, except the one whose token is `keep` (the caller's
/// own, on a self-service password change). Returns how many were revoked.
pub async fn revoke_user_sessions(
    db: &SqlitePool,
    user_id: &str,
    keep: Option<&str>,
) -> Result<u64> {
    let keep = keep.map(token_hash).unwrap_or_default();
    Ok(
        sqlx::query("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?")
            .bind(user_id)
            .bind(keep)
            .execute(db)
            .await?
            .rows_affected(),
    )
}

pub fn parse_hex_salt(s: &str) -> Result<Vec<u8>> {
    from_hex(s)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// ADR 0029. `prelogin` hands these back to whoever logs in next, and that client
    /// derives with them — so a row holding weak parameters is an instruction to every
    /// future client to compute a hash that is cheap to brute-force. The client's own
    /// floor is the mitigation that matters; this one stops the weak row existing.
    #[test]
    fn kdf_parameters_below_the_baseline_are_not_strong_enough() {
        let baseline = KdfParams::recommended();
        assert!(
            baseline.strong_enough(),
            "the shipped baseline must pass its own floor"
        );

        // Each parameter on its own, because an `||` where an `&&` belongs would let two
        // of the three through.
        for weaker in [
            KdfParams {
                mem: baseline.mem - 1,
                ..baseline
            },
            KdfParams { mem: 8, ..baseline },
            KdfParams {
                iter: 1,
                ..baseline
            },
            KdfParams { par: 0, ..baseline },
            KdfParams {
                mem: 8,
                iter: 1,
                par: 0,
            },
        ] {
            assert!(
                !weaker.strong_enough(),
                "{weaker:?} is below the baseline and must be refused"
            );
        }

        // More than the baseline is a server asking for better, which is allowed.
        assert!(
            KdfParams {
                mem: baseline.mem * 2,
                ..baseline
            }
            .strong_enough()
        );
        assert!(
            KdfParams {
                iter: 4,
                ..baseline
            }
            .strong_enough()
        );
    }

    /// Cross-impl proof: the Rust Argon2id derivation (used by the env admin
    /// bootstrap) must equal the browser's hash-wasm derivation byte-for-byte, or
    /// a server-created account could never log in from the browser. The expected
    /// hex is produced by `e2e/argon-check.mjs` (hash-wasm) for the same fixed
    /// inputs — re-run it if the KDF params ever change.
    #[test]
    fn derive_auth_hash_matches_hash_wasm() {
        let salt: Vec<u8> = (0u8..16).collect();
        let params = KdfParams {
            mem: 19456,
            iter: 2,
            par: 1,
        };
        let got = derive_auth_hash("rite-crossimpl", &salt, params).unwrap();
        assert_eq!(
            got,
            "a2e680d85e0e6e2a1b1195522590802c68d8f4f8ecc4ca123031617f687e10e7"
        );
    }

    fn dummy_vault() -> VaultKey {
        VaultKey {
            master_salt: vec![0u8; 16],
            protected_user_key: "v1.aa.bb".into(),
            public_key: "00".repeat(32),
            protected_private_key: "v1.cc.dd".into(),
        }
    }

    // The manager role persists, reads back, and can be flipped user⇄manager (admin promote/demote).
    #[tokio::test]
    async fn manager_role_persists_and_flips() {
        let tmp = tempfile::TempDir::new().unwrap();
        let db = crate::db::Database::new(&tmp.path().join("t.db"))
            .await
            .unwrap();
        let pool = db.pool();
        let params = KdfParams::recommended();

        let u = create_user(
            pool,
            "boss",
            &generate_salt(),
            params,
            "hash",
            Role::Manager,
            &dummy_vault(),
            true,
        )
        .await
        .unwrap();
        assert_eq!(u.role, Role::Manager, "created as manager");
        assert_eq!(get_role(pool, &u.id).await.unwrap(), Some(Role::Manager));

        assert!(
            set_role(pool, &u.id, Role::User).await.unwrap(),
            "demote to user"
        );
        assert_eq!(get_role(pool, &u.id).await.unwrap(), Some(Role::User));
        assert!(
            set_role(pool, &u.id, Role::Manager).await.unwrap(),
            "promote to manager"
        );
        assert_eq!(get_role(pool, &u.id).await.unwrap(), Some(Role::Manager));

        // Unknown id ⇒ no change / no role.
        assert!(!set_role(pool, "nope", Role::User).await.unwrap());
        assert_eq!(get_role(pool, "nope").await.unwrap(), None);
    }

    #[test]
    fn role_string_roundtrip() {
        for r in [Role::Admin, Role::Manager, Role::User] {
            assert_eq!(Role::parse(r.as_str()), r);
        }
        assert_eq!(Role::parse("weird"), Role::User); // unknown falls back
    }

    /// A verify runs off the async workers: on a single-threaded runtime, a ticker keeps
    /// ticking while one is under way. Inline, the verify held the only worker and the
    /// ticker stood still until it was done.
    #[tokio::test(flavor = "current_thread")]
    async fn an_argon2_verify_leaves_the_async_workers_free() {
        let verifier = hash_auth("an-auth-hash").unwrap();
        let ticks = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
        let counter = ticks.clone();
        let ticker = tokio::spawn(async move {
            loop {
                tokio::task::yield_now().await;
                counter.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            }
        });
        tokio::task::yield_now().await;
        let before = ticks.load(std::sync::atomic::Ordering::Relaxed);
        assert!(
            verify_auth_blocking("an-auth-hash", &verifier)
                .await
                .unwrap()
        );
        let during = ticks.load(std::sync::atomic::Ordering::Relaxed) - before;
        ticker.abort();
        assert!(
            during > 10,
            "the runtime was blocked during the verify ({during} ticks)"
        );
    }

    /// No more Argon2 computations at once than the permits allow: with every permit
    /// taken, the work waits; given one back, it runs. A private semaphore, so the tests
    /// hashing in parallel cannot lend this one a permit.
    #[tokio::test]
    async fn argon2_work_waits_for_a_permit() {
        let permits = tokio::sync::Semaphore::new(1);
        let held = permits.acquire().await.unwrap();
        let waiting = tokio::time::timeout(
            std::time::Duration::from_millis(300),
            argon_under(&permits, || ()),
        )
        .await;
        assert!(waiting.is_err(), "work ran with no permit free");
        drop(held);
        argon_under(&permits, || ()).await.unwrap();
        assert!(argon_permits().available_permits() >= 1);
    }
}
