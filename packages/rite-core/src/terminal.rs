/**
 * Terminal Module
 *
 * Manages SSH terminal sessions with russh
 */
use anyhow::{Result, anyhow};
use russh::ChannelMsg;
use russh::client::{self};
use russh::keys::{PrivateKeyWithHashAlg, PublicKey, PublicKeyOrCertificate};
use sqlx::SqlitePool;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use tokio::sync::{Mutex, mpsc};
use uuid::Uuid;

use crate::connection::{AuthMethod, Connection, SecretString};
use crate::db::Database;
use crate::events::{KbdPrompt, SharedEvents, SharedInteractive};
use crate::known_hosts::{self, HostKeyVerificationResult};

/// Unique identifier for a terminal session
pub type SessionId = String;

/// Cap on the pre-claim initial-output buffer. If the frontend never claims a
/// session (its terminal pane never mounts), a chatty server could otherwise
/// grow it without bound; we keep only the most recent bytes so memory stays
/// bounded and, when the pane does attach, it shows the current state.
const MAX_INITIAL_BUFFER: usize = 1024 * 1024; // 1 MiB

/// Bound the connect + handshake (per hop) so an unreachable/filtered host fails
/// with a clear error instead of hanging on the OS TCP timeout (~2 min).
///
/// Twenty seconds suits a host on a network that answers. It does not suit every one: a
/// hop reached through a satellite link, or a jump host that authenticates against a slow
/// directory, needs longer, and a bastion fronting a dense subnet is better served by a
/// shorter one. So an instance may declare `ssh_connect_timeout` (ADR 0020) and the server
/// applies it here at start-up.
///
/// A process-wide value rather than a parameter: it is the same for every connection a
/// process opens, and threading it through would add a twelfth argument to functions that
/// already carry eleven — which is what [`HostKeyTrust`] exists to undo.
pub const DEFAULT_CONNECT_TIMEOUT_SECS: u64 = 20;
static CONNECT_TIMEOUT_SECS: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(DEFAULT_CONNECT_TIMEOUT_SECS);

/// Bound the connect + handshake, as configured.
pub fn connect_timeout() -> std::time::Duration {
    std::time::Duration::from_secs(CONNECT_TIMEOUT_SECS.load(std::sync::atomic::Ordering::Relaxed))
}

/// The bound to apply, or `None` for a value that must not be applied.
///
/// Zero would time every connection out instantly, and the configuration loader already
/// refuses it — checked again here because this is the function that writes the value, and
/// the one place where "the loader validated it" stops being visible.
fn usable_timeout(secs: u64) -> Option<u64> {
    (1..=300).contains(&secs).then_some(secs)
}

/// Apply a configured bound. A value outside the range leaves the previous one in place.
pub fn set_connect_timeout_secs(secs: u64) {
    if let Some(secs) = usable_timeout(secs) {
        CONNECT_TIMEOUT_SECS.store(secs, std::sync::atomic::Ordering::Relaxed);
    }
}

/// The host-key policy an instance declared, when it declared one (ADR 0020 addendum).
///
/// This crate reads `host_key_verification_mode` from the `settings` table for every
/// connection it opens, and the instance configuration deliberately does not write to that
/// table — removing a key from the file has to restore what the administrator had. So a
/// declared mode reached `/api/server/mode`, greyed the console field out, and never
/// reached this code: an instance whose table still held `accept` from an earlier click
/// kept accepting unknown hosts while every surface said `strict`.
///
/// The server pushes the resolved value here at start-up instead, and the verification
/// below prefers it over the table.
static DECLARED_HOST_KEY_MODE: std::sync::RwLock<Option<String>> = std::sync::RwLock::new(None);

/// Push a declared mode, or `None` for "nothing declared — the table answers".
///
/// A value this crate does not know is treated as nothing declared: the loader refuses a
/// typo at start-up, and falling back to the table is the behaviour that existed before
/// this function, where silently inventing a mode is not.
pub fn set_declared_host_key_mode(mode: Option<&str>) {
    if let Ok(mut slot) = DECLARED_HOST_KEY_MODE.write() {
        *slot = known_mode(mode);
    }
}

/// A mode this crate acts on, or `None`. Trimmed, because a value read from a mounted file
/// arrives with a newline, and compared by value rather than by type: a typo reaching here
/// has to read as nothing declared, not as a policy nobody can name.
fn known_mode(mode: Option<&str>) -> Option<String> {
    mode.map(str::trim)
        .filter(|m| matches!(*m, "strict" | "warn" | "accept"))
        .map(str::to_string)
}

fn declared_host_key_mode() -> Option<String> {
    DECLARED_HOST_KEY_MODE
        .read()
        .ok()
        .and_then(|slot| slot.clone())
}

/// What a connection verifies against, given what the `settings` table holds: the declared
/// mode when there is one, else the table, else strict.
///
/// Strict last on purpose. An unreadable table and an empty one both mean nobody said, and
/// the mode that refuses an unknown key is the only safe answer to that.
pub fn host_key_mode(stored: Option<String>) -> String {
    resolve_host_key_mode(declared_host_key_mode(), stored)
}

/// The resolution itself, with both inputs in the open so it can be asserted without
/// touching the process-wide value — which the host-key tests in this crate read.
fn resolve_host_key_mode(declared: Option<String>, stored: Option<String>) -> String {
    declared.or(stored).unwrap_or_else(|| "strict".to_string())
}

/// Commands that can be sent to a terminal session
pub enum SessionCommand {
    SendInput(Vec<u8>),
    Resize { cols: u32, rows: u32 },
    Close,
}

/// A public identity held by the SSH agent, for the connection form's picker.
/// Read-only and non-secret: public keys, fingerprints and comments only.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentIdentityInfo {
    /// The agent's comment for the key, or its fingerprint when blank.
    pub name: String,
    /// SHA256 fingerprint (the value used to pin an identity).
    pub fingerprint: String,
    /// Key algorithm, e.g. "ssh-ed25519" or "sk-ssh-ed25519@openssh.com".
    pub algo: String,
    /// A hardware-backed FIDO key (sk-*).
    pub hardware: bool,
}

/// List the public identities the local SSH agent holds (`SSH_AUTH_SOCK`).
/// Powers the connection form's identity picker; certificates are skipped.
pub async fn list_agent_identities() -> Result<Vec<AgentIdentityInfo>> {
    let mut agent = russh::keys::agent::client::AgentClient::connect_env()
        .await
        .map_err(|e| anyhow!("No SSH agent available (is SSH_AUTH_SOCK set?): {}", e))?;
    let ids = agent
        .request_identities()
        .await
        .map_err(|e| anyhow!("Failed to list SSH agent identities: {}", e))?;
    Ok(ids
        .into_iter()
        .filter_map(|id| match id {
            russh::keys::agent::AgentIdentity::PublicKey { key, comment } => {
                let fingerprint = key.fingerprint(russh::keys::HashAlg::Sha256).to_string();
                let algo = key.algorithm().to_string();
                let hardware = algo.starts_with("sk-");
                let name = if comment.trim().is_empty() {
                    fingerprint.clone()
                } else {
                    comment
                };
                Some(AgentIdentityInfo {
                    name,
                    fingerprint,
                    algo,
                    hardware,
                })
            }
            _ => None,
        })
        .collect())
}

/// Who is trusting a host key, and how much.
///
/// One value rather than two parameters, because they always travel together and the pair
/// is the whole host-key policy for a connection attempt. It replaces a bare
/// `trust: bool` that was threaded through five signatures of eight to
/// eleven arguments; adding the owner beside it would have made six.
#[derive(Debug, Clone)]
pub struct HostKeyTrust {
    /// Whose `known_hosts` this connection is checked against (ADR 0021, addendum).
    /// [`known_hosts::LOCAL_OWNER`] for a local vault, the member's id on a shared server.
    pub owner: String,
    /// Quick SSH: record whatever is offered without verifying it first (ADR 0021 §5).
    pub force_accept: bool,
}

impl HostKeyTrust {
    /// The trust a named owner has, verifying normally. `force_accept` is deliberately
    /// not a parameter: only Quick SSH and the ad-hoc paths set it, and they do so by
    /// calling [`Self::forcing`] themselves (ADR 0021 §5). A caller cannot ask for a
    /// saved connection to skip verification.
    pub fn of(owner: &str) -> Self {
        Self {
            owner: owner.to_string(),
            force_accept: false,
        }
    }

    /// The trust a local vault has: its one person, verifying normally.
    pub fn local() -> Self {
        Self {
            owner: known_hosts::LOCAL_OWNER.to_string(),
            force_accept: false,
        }
    }

    /// The same owner, but force-accepting — Quick SSH's explicit opt-out.
    pub fn forcing(mut self) -> Self {
        self.force_accept = true;
        self
    }
}

/// Another key was stored for the host between the check and the write (a concurrent
/// attempt): this one is refused, never written over it.
fn another_key_stored(host: &str, port: u16) -> russh::Error {
    tracing::error!("[terminal.rs] {host}:{port} has another key stored since the check");
    russh::Error::Disconnect
}

/// SSH Client Handler with host key verification
pub(crate) struct SshClientHandler {
    db: Arc<SqlitePool>,
    host: String,
    port: u16,
    events: SharedEvents,
    trust: HostKeyTrust,
}

impl client::Handler for SshClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        // russh 0.63 widened this to let a host present an OpenSSH certificate instead of
        // a bare key. Rite verifies a host by its key — trust on first use, recorded in
        // known_hosts — and holds no CA to validate a certificate against. Reading the key
        // out of a certificate and verifying that would quietly turn "I recognise this host"
        // into "I trust whoever signed for it", which is not the promise the user was shown
        // when they clicked Trust. So a certificate is refused until there is a CA-trust
        // decision to implement.
        //
        // In practice this arm is unreachable: a server only presents a certificate when the
        // client advertises `*-cert-v01@openssh.com`, which lives in `Preferred::
        // host_key_certificates` and is empty in `Config::default()` — what we build below.
        // The refusal is here so that widening the advertised algorithms some day fails
        // closed, with a log line saying why, instead of inheriting a trust decision nobody
        // made.
        let server_public_key = match server_key {
            PublicKeyOrCertificate::PublicKey { key, .. } => key,
            PublicKeyOrCertificate::Certificate(_) => {
                tracing::warn!(
                    "[terminal.rs] {}:{} offered an OpenSSH certificate; Rite verifies host keys only",
                    self.host,
                    self.port
                );
                return Ok(false);
            }
        };

        tracing::info!(
            "[terminal.rs] Verifying host key for {}:{}",
            self.host,
            self.port
        );

        // Quick SSH records an UNKNOWN host's key without asking (ADR 0021 §5), as accept
        // mode does. It used to skip verification outright and overwrite the stored key,
        // so a typed host answered by somebody else replaced the key a person had verified;
        // a key that differs from the stored one is refused here as everywhere else.
        let verification_mode = if self.trust.force_accept {
            tracing::info!("[terminal.rs] Quick SSH: an unknown key is recorded (TOFU)");
            "accept".to_string()
        } else {
            // What the table holds, which the declared mode outranks (ADR 0020 addendum).
            let stored = match sqlx::query_scalar::<_, String>(
                "SELECT value FROM settings WHERE key = 'host_key_verification_mode'",
            )
            .fetch_optional(&*self.db)
            .await
            {
                Ok(mode) => mode,
                Err(e) => {
                    tracing::error!(
                        "[terminal.rs] Failed to read host_key_verification_mode: {}",
                        e
                    );
                    None
                }
            };
            host_key_mode(stored)
        };

        tracing::info!(
            "[terminal.rs] Host key verification mode: {}",
            verification_mode
        );

        // Verify the host key using our known_hosts system
        match known_hosts::verify_host_key(
            &self.db,
            &self.trust.owner,
            &self.host,
            self.port,
            server_public_key,
        )
        .await
        {
            Ok(HostKeyVerificationResult::Accepted) => {
                tracing::info!("[terminal.rs] Host key accepted (known host)");
                Ok(true)
            }
            Ok(HostKeyVerificationResult::Unknown {
                host,
                port,
                key_type,
                fingerprint,
            }) => {
                tracing::warn!("[terminal.rs] Unknown host {}:{}", host, port);
                tracing::warn!(
                    "[terminal.rs] Key type: {}, Fingerprint: {}",
                    key_type,
                    fingerprint
                );

                match verification_mode.as_str() {
                    "strict" => {
                        // Strict mode: stash the offered key, emit the event, and
                        // REJECT. The user accepts it via the modal, which promotes
                        // the pending key to a known host; the next connect succeeds.
                        tracing::warn!(
                            "[terminal.rs] Strict mode: Rejecting connection and requesting user confirmation"
                        );

                        if let Err(e) = known_hosts::store_pending_host_key(
                            &self.db,
                            &self.trust.owner,
                            &host,
                            port,
                            server_public_key,
                        )
                        .await
                        {
                            tracing::error!(
                                "[terminal.rs] Failed to store pending host key: {}",
                                e
                            );
                        }

                        self.events
                            .host_key_unknown(&host, port, &key_type, &fingerprint);

                        Err(russh::Error::Disconnect)
                    }
                    "warn" => {
                        // Warn mode: Accept the key but notify the user
                        tracing::info!("[terminal.rs] Warn mode: Accepting key and notifying user");

                        match known_hosts::add_host_key(
                            &self.db,
                            &self.trust.owner,
                            &host,
                            port,
                            server_public_key,
                        )
                        .await
                        {
                            Ok(true) => {}
                            Ok(false) => return Err(another_key_stored(&host, port)),
                            Err(e) => {
                                tracing::error!("[terminal.rs] Failed to save host key: {}", e)
                            }
                        }

                        self.events
                            .host_key_added(&host, port, &key_type, &fingerprint);

                        Ok(true)
                    }
                    _ => {
                        // Accept mode (or default): Silent TOFU
                        tracing::info!(
                            "[terminal.rs] Accept mode: Silently accepting and saving key (TOFU)"
                        );

                        match known_hosts::add_host_key(
                            &self.db,
                            &self.trust.owner,
                            &host,
                            port,
                            server_public_key,
                        )
                        .await
                        {
                            Ok(true) => Ok(true),
                            Ok(false) => Err(another_key_stored(&host, port)),
                            Err(e) => {
                                tracing::error!("[terminal.rs] Failed to save host key: {}", e);
                                Ok(true)
                            }
                        }
                    }
                }
            }
            Ok(HostKeyVerificationResult::Changed {
                host,
                port,
                old_fingerprint,
                new_fingerprint,
                ..
            }) => {
                // Host key changed - potential MITM attack!
                // ALWAYS reject regardless of mode (security critical)
                tracing::error!("[terminal.rs] ⚠️  WARNING: HOST KEY HAS CHANGED! ⚠️");
                tracing::error!("[terminal.rs] Host: {}:{}", host, port);
                tracing::error!("[terminal.rs] Old fingerprint: {}", old_fingerprint);
                tracing::error!("[terminal.rs] New fingerprint: {}", new_fingerprint);
                tracing::error!("[terminal.rs] This could indicate a Man-in-the-Middle attack!");
                tracing::error!("[terminal.rs] Connection REJECTED for security");

                // Notify the UI of the changed key
                self.events
                    .host_key_changed(&host, port, &old_fingerprint, &new_fingerprint);

                Err(russh::Error::Disconnect)
            }
            Err(e) => {
                tracing::error!("[terminal.rs] Host key verification error: {}", e);
                // On error, reject the connection for security
                Err(russh::Error::Disconnect)
            }
        }
    }
}

/// Represents an active SSH terminal session
pub struct SshSession {
    pub id: SessionId,
    command_tx: mpsc::Sender<SessionCommand>,
    /// Buffer for the initial SSH output (MOTD, welcome message, first prompt).
    /// `Some(bytes)` = still buffering; `None` = streaming mode (frontend has claimed).
    initial_buffer: Arc<Mutex<Option<Vec<u8>>>>,
    /// Jump-host `Handle`s for a ProxyJump chain, held so the tunnels carrying this
    /// session stay up for its whole life; they drop with the session. Empty for a
    /// direct connection.
    _jump_handles: Vec<client::Handle<SshClientHandler>>,
}

/// Drive a server-issued keyboard-interactive exchange (2FA / OTP / PAM) to
/// completion. A masked prompt whose text mentions "password" is auto-answered
/// with `stored_password` — so the user is never asked for something Rite
/// already holds — and every other prompt (OTPs, live challenges) is collected
/// from `interactive`. Handles any number of prompts across any number of
/// rounds. Returns whether authentication succeeded.
async fn keyboard_interactive_auth(
    session: &mut client::Handle<SshClientHandler>,
    username: &str,
    stored_password: Option<&str>,
    interactive: Option<&SharedInteractive>,
) -> Result<bool> {
    use russh::client::KeyboardInteractiveAuthResponse as Kir;

    let mut response = session
        .authenticate_keyboard_interactive_start(username.to_string(), None)
        .await?;

    loop {
        match response {
            Kir::Success => return Ok(true),
            Kir::Failure { .. } => return Ok(false),
            Kir::InfoRequest {
                name,
                instructions,
                prompts,
            } => {
                // Auto-answer masked "password" prompts from what Rite holds;
                // leave everything else (OTPs, live challenges) for the UI.
                let mut answers: Vec<Option<String>> = prompts
                    .iter()
                    .map(|p| {
                        if !p.echo && p.prompt.to_lowercase().contains("password") {
                            stored_password.map(|pw| pw.to_string())
                        } else {
                            None
                        }
                    })
                    .collect();

                let need_ui: Vec<usize> = answers
                    .iter()
                    .enumerate()
                    .filter(|(_, a)| a.is_none())
                    .map(|(i, _)| i)
                    .collect();

                if !need_ui.is_empty() {
                    let ui_prompts: Vec<KbdPrompt> = need_ui
                        .iter()
                        .map(|&i| KbdPrompt {
                            prompt: prompts[i].prompt.clone(),
                            echo: prompts[i].echo,
                        })
                        .collect();
                    let provided = match interactive {
                        Some(provider) => match provider
                            .keyboard_interactive(&name, &instructions, &ui_prompts)
                            .await
                        {
                            Some(a) => a,
                            None => return Ok(false), // user cancelled
                        },
                        None => {
                            return Err(anyhow!(
                                "This server requires interactive input (keyboard-interactive) that this session can't collect"
                            ));
                        }
                    };
                    if provided.len() != need_ui.len() {
                        return Err(anyhow!(
                            "keyboard-interactive: expected {} answer(s), got {}",
                            need_ui.len(),
                            provided.len()
                        ));
                    }
                    for (slot, ans) in need_ui.into_iter().zip(provided) {
                        answers[slot] = Some(ans);
                    }
                }

                let final_answers: Vec<String> =
                    answers.into_iter().map(|a| a.unwrap_or_default()).collect();
                response = session
                    .authenticate_keyboard_interactive_respond(final_answers)
                    .await?;
            }
        }
    }
}

/// Authenticate a freshly-connected session with `auth_method`, running the
/// keyboard-interactive fallthrough (2FA / PAM / the method the server actually
/// wants) when the primary method doesn't fully authenticate. Errors on failure.
/// Used for the target *and* for every jump host in a ProxyJump chain — each hop
/// authenticates independently, end-to-end (a bastion never sees the target's
/// credentials, and the target never sees a bastion's).
async fn authenticate_session(
    session: &mut client::Handle<SshClientHandler>,
    username: &str,
    auth_method: &AuthMethod,
    interactive: Option<&SharedInteractive>,
) -> Result<()> {
    let auth_result = match auth_method {
        AuthMethod::Password { password } => {
            // `None` here is a client that did not supply the password it was asked for:
            // the record keeps none, so there is nothing to fall back on. Saying so beats
            // authenticating with an empty string, which a server may well accept.
            let Some(password) = password else {
                return Err(anyhow!(
                    "this machine keeps no password — one must be supplied for the session"
                ));
            };
            // russh takes its own `String` copy, which this crate cannot wipe; the record's
            // copy is a `SecretString` and is wiped when the method drops.
            session
                .authenticate_password(username, password.as_str())
                .await?
        }
        // Two sources, one key: a file this process can read (a desktop, where the key
        // stays on the person's disk) or the record itself (a browser, whose files the
        // server cannot reach — ADR 0024). Everything after decoding is identical, so it
        // is written once: the RSA hash rule is easy to get right in one branch and wrong
        // in the other.
        AuthMethod::PublicKey { .. } | AuthMethod::VaultKey { .. } => {
            let (pem, passphrase) = match auth_method {
                AuthMethod::VaultKey { key, passphrase } => (key.clone(), passphrase),
                // `key_path` is the path here; read it from this machine. The text is a
                // private key, so it is wiped on drop like the carried one.
                AuthMethod::PublicKey {
                    key_path,
                    passphrase,
                } => (
                    SecretString::new(String::from_utf8(tokio::fs::read(key_path).await?)?),
                    passphrase,
                ),
                _ => unreachable!("the outer arm matched one of the two"),
            };
            let key =
                russh::keys::decode_secret_key(&pem, passphrase.as_ref().map(|p| p.as_str()))?;
            // RSA keys must be signed with rsa-sha2-256/512: modern OpenSSH rejects
            // the legacy SHA-1 "ssh-rsa" signature. Non-RSA keys ignore the hash.
            let hash_alg = if matches!(key.algorithm(), russh::keys::Algorithm::Rsa { .. }) {
                session.best_supported_rsa_hash().await?.flatten()
            } else {
                None
            };
            session
                .authenticate_publickey(
                    username,
                    PrivateKeyWithHashAlg::new(Arc::new(key), hash_alg),
                )
                .await?
        }
        AuthMethod::Agent { identity, .. } => {
            let mut agent = russh::keys::agent::client::AgentClient::connect_env()
                .await
                .map_err(|e| {
                    anyhow!(
                        "No SSH agent available (is ssh-agent running and SSH_AUTH_SOCK set?): {}",
                        e
                    )
                })?;
            let identities = agent
                .request_identities()
                .await
                .map_err(|e| anyhow!("Failed to list SSH agent identities: {}", e))?;
            let candidates: Vec<PublicKey> = identities
                .into_iter()
                .filter_map(|id| match id {
                    russh::keys::agent::AgentIdentity::PublicKey { key, .. } => Some(key),
                    _ => None,
                })
                .filter(|k| match identity {
                    Some(fp) if !fp.is_empty() => {
                        k.fingerprint(russh::keys::HashAlg::Sha256).to_string() == *fp
                    }
                    _ => true,
                })
                .collect();
            if candidates.is_empty() {
                return Err(anyhow!(
                    "SSH agent has no usable identities (add one with `ssh-add`)"
                ));
            }
            // Try each candidate; stop on full success, or on a *partial* success
            // (accepted as one factor, server wants another) so the caller runs the
            // keyboard-interactive exchange (agent + 2FA).
            let mut result: Option<russh::client::AuthResult> = None;
            for key in candidates {
                let hash_alg = if matches!(key.algorithm(), russh::keys::Algorithm::Rsa { .. }) {
                    session.best_supported_rsa_hash().await?.flatten()
                } else {
                    None
                };
                match session
                    .authenticate_publickey_with(username, key, hash_alg, &mut agent)
                    .await
                {
                    Ok(r) => {
                        let stop = matches!(
                            &r,
                            russh::client::AuthResult::Success
                                | russh::client::AuthResult::Failure {
                                    partial_success: true,
                                    ..
                                }
                        );
                        result = Some(r);
                        if stop {
                            break;
                        }
                    }
                    Err(e) => tracing::warn!("[terminal.rs] agent key auth error: {}", e),
                }
            }
            match result {
                Some(r) => r,
                None => {
                    return Err(anyhow!(
                        "SSH agent authentication failed for all identities"
                    ));
                }
            }
        }
    };

    if !auth_result.success() {
        tracing::info!("[terminal.rs] Primary auth incomplete, trying keyboard-interactive");
        let stored_password = match auth_method {
            AuthMethod::Password { password } => password.as_ref().map(|p| p.as_str()),
            _ => None,
        };
        let authed =
            keyboard_interactive_auth(session, username, stored_password, interactive).await?;
        if !authed {
            return Err(anyhow!("Authentication failed"));
        }
    }
    Ok(())
}

/// Establish the tunnelled transport to `(target_host, target_port)` through an
/// ordered chain of jump hosts (outermost / TCP-facing first). The first hop is
/// reached over TCP; each subsequent hop rides a `direct-tcpip` channel opened on
/// the previous hop; finally a `direct-tcpip` channel to the target yields the
/// stream the target's SSH handshake runs over. Returns that stream plus the jump
/// `Handle`s — the caller keeps them alive for the tunnel's lifetime.
async fn open_jump_tunnel(
    jumps: &[(Connection, AuthMethod)],
    target_host: &str,
    target_port: u16,
    db_pool: Arc<SqlitePool>,
    events: SharedEvents,
    trust: HostKeyTrust,
) -> Result<(
    russh::ChannelStream<client::Msg>,
    Vec<client::Handle<SshClientHandler>>,
)> {
    let mut handles: Vec<client::Handle<SshClientHandler>> = Vec::new();
    for (i, (conn, auth)) in jumps.iter().enumerate() {
        let config = Arc::new(client::Config::default());
        // Each bastion's host key is verified like any host (its own known_hosts
        // entry); an unknown one prompts the user, same as the target.
        let handler = SshClientHandler {
            db: db_pool.clone(),
            host: conn.hostname.clone(),
            port: conn.port,
            events: events.clone(),
            trust: trust.clone(),
        };
        let mut handle = if i == 0 {
            let addr = format!("{}:{}", conn.hostname, conn.port);
            match tokio::time::timeout(connect_timeout(), client::connect(config, &addr, handler))
                .await
            {
                Ok(result) => result?,
                Err(_) => {
                    return Err(anyhow!(
                        "Connection to jump host {} timed out after {}s",
                        addr,
                        connect_timeout().as_secs()
                    ));
                }
            }
        } else {
            let prev = handles.last().expect("previous hop exists for i > 0");
            let channel = prev
                .channel_open_direct_tcpip(conn.hostname.clone(), conn.port as u32, "127.0.0.1", 0)
                .await
                .map_err(|e| {
                    anyhow!(
                        "Failed to open tunnel to jump host {}: {}",
                        conn.hostname,
                        e
                    )
                })?;
            client::connect_stream(config, channel.into_stream(), handler).await?
        };
        authenticate_session(&mut handle, &conn.username, auth, None)
            .await
            .map_err(|e| anyhow!("Jump host {} authentication failed: {}", conn.hostname, e))?;
        handles.push(handle);
    }

    let last = handles.last().expect("jump chain is non-empty");
    let channel = last
        .channel_open_direct_tcpip(target_host.to_string(), target_port as u32, "127.0.0.1", 0)
        .await
        .map_err(|e| {
            anyhow!(
                "Failed to open tunnel to {}:{}: {}",
                target_host,
                target_port,
                e
            )
        })?;
    Ok((channel.into_stream(), handles))
}

/// Establish an authenticated SSH `Handle` to the target — directly over TCP or
/// tunnelled through a jump-host chain — and authenticate it end-to-end. Returns
/// the target handle plus the retained jump handles (kept alive to hold the tunnel
/// open). Shared by interactive sessions (which then open a shell channel) and
/// port forwards (which open direct-tcpip channels).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn establish_authenticated_handle(
    connection: &Connection,
    auth_method: &AuthMethod,
    events: SharedEvents,
    db_pool: Arc<SqlitePool>,
    keep_alive_interval: Option<u64>,
    trust: HostKeyTrust,
    interactive: Option<&SharedInteractive>,
    jumps: &[(Connection, AuthMethod)],
) -> Result<(
    client::Handle<SshClientHandler>,
    Vec<client::Handle<SshClientHandler>>,
)> {
    // Native SSH keepalive (keepalive@openssh.com), not an app-level heartbeat.
    let mut config = client::Config::default();
    if let Some(secs) = keep_alive_interval {
        config.keepalive_interval = Some(std::time::Duration::from_secs(secs));
        config.keepalive_max = 3;
    }
    let config = Arc::new(config);
    // Host-key verification runs per hop in each handler.check_server_key().
    let handler = SshClientHandler {
        db: db_pool.clone(),
        host: connection.hostname.clone(),
        port: connection.port,
        events: events.clone(),
        trust: trust.clone(),
    };
    let mut jump_handles: Vec<client::Handle<SshClientHandler>> = Vec::new();
    let mut session = if jumps.is_empty() {
        let addr = format!("{}:{}", connection.hostname, connection.port);
        tracing::info!("[terminal.rs] Attempting TCP connection to {}...", addr);
        match tokio::time::timeout(connect_timeout(), client::connect(config, &addr, handler)).await
        {
            Ok(result) => result?,
            Err(_) => {
                return Err(anyhow!(
                    "Connection to {} timed out after {}s",
                    addr,
                    connect_timeout().as_secs()
                ));
            }
        }
    } else {
        tracing::info!(
            "[terminal.rs] Reaching {}:{} through {} jump host(s)",
            connection.hostname,
            connection.port,
            jumps.len()
        );
        let (stream, handles) = open_jump_tunnel(
            jumps,
            &connection.hostname,
            connection.port,
            db_pool.clone(),
            events.clone(),
            trust.clone(),
        )
        .await?;
        jump_handles = handles;
        client::connect_stream(config, stream, handler).await?
    };
    tracing::info!("[terminal.rs] Transport to target established");

    // Authenticate to the target end-to-end (through any tunnel — the target never
    // sees a jump host's credentials, nor a jump the target's).
    authenticate_session(&mut session, &connection.username, auth_method, interactive).await?;
    tracing::info!("[terminal.rs] Authentication successful");
    Ok((session, jump_handles))
}

/// Rebuild a `Connection` from its stored row plus the already-decrypted auth method.
fn connection_from_row(
    row: &crate::db::ConnectionRow,
    auth_method: AuthMethod,
) -> Result<Connection> {
    Ok(Connection {
        id: row.id.clone(),
        name: row.name.clone(),
        protocol: crate::connection::Protocol::from_str(&row.protocol)?,
        hostname: row.hostname.clone(),
        port: row.port as u16,
        username: row.username.clone(),
        auth_method,
        metadata: crate::connection::ConnectionMetadata {
            color: row.color.clone(),
            icon: row.icon.clone(),
            folder: row.folder.clone(),
            notes: row.notes.clone(),
        },
        ssh_keep_alive_override: row.ssh_keep_alive_override.clone(),
        ssh_keep_alive_interval: row.ssh_keep_alive_interval,
        preconnect: row.preconnect.clone(),
        jump: row.jump.clone(),
        forwards: Vec::new(),
        last_used_at: row.last_used_at,
        created_at: row.created_at,
        updated_at: row.updated_at,
    })
}

/// What an SSH channel runs once its PTY is allocated.
///
/// Until an agent needed otherwise, `connect` requested a PTY and then a shell,
/// unconditionally. An adapter's resume command is a program, and the two paths that
/// existed could not carry one: `run_remote_command` is exec with NO pty under a 15 s
/// cap — an agent CLI without a tty renders as a dumb pipe and several refuse to start
/// at all — and typing the command into a shell after a delay is what ADR 0022 §7.1
/// forbids by name, because a shell discards queued input while it sets the tty up, so
/// an early send is gone rather than late.
///
/// NOT THE SYMMETRY OF `LocalProgram::Argv`, and the difference is the protocol's, not a
/// choice here. SSH "exec" (RFC 4254 §6.5) carries a command STRING, and sshd hands it
/// to the account's login shell — there is no argv on this side and no way to ask for
/// one. So a path with a space in it is syntax to that shell, and quoting is the
/// adapter's job. Locally `Argv` reaches `execvp` untouched and quoting would be wrong;
/// here it is required. Two sides, two rules, written down because the first person to
/// assume they match will lose an afternoon to a project directory with a space in it.
pub enum RemoteProgram {
    /// The account's login shell. Every terminal pane.
    Shell,
    /// A command line, run by that login shell with a PTY attached, and the channel
    /// left open for as long as it lives.
    Exec(String),
}

impl SshSession {
    /// Create a new SSH session by connecting to a remote server
    #[allow(clippy::too_many_arguments)]
    pub async fn connect(
        connection: Connection,
        auth_method: AuthMethod,
        events: SharedEvents,
        db_pool: Arc<SqlitePool>,
        keep_alive_interval: Option<u64>, // Keep-alive interval in seconds (None = disabled)
        trust: HostKeyTrust,              // Whose known_hosts, and whether to force-accept
        interactive: Option<SharedInteractive>, // Collects keyboard-interactive answers (2FA/PAM)
        jumps: Vec<(Connection, AuthMethod)>, // Jump-host chain (outermost/TCP first); empty = direct
        program: RemoteProgram,               // A shell, or one command with a PTY (ADR 0022 §7.1)
    ) -> Result<Self> {
        let session_id = Uuid::new_v4().to_string();
        tracing::info!(
            "[terminal.rs] SshSession::connect - Session ID: {}",
            session_id
        );
        tracing::info!(
            "[terminal.rs] Connecting to {}:{} as {}",
            connection.hostname,
            connection.port,
            connection.username
        );

        // Establish the authenticated transport (direct or through a jump chain).
        // Jump handles are retained on the session so the tunnel stays up for its life.
        let (session, jump_handles) = establish_authenticated_handle(
            &connection,
            &auth_method,
            events.clone(),
            db_pool,
            keep_alive_interval,
            trust.clone(),
            interactive.as_ref(),
            &jumps,
        )
        .await?;

        // Open a channel with PTY
        tracing::info!("[terminal.rs] Opening channel...");
        let mut channel = session.channel_open_session().await?;
        tracing::info!("[terminal.rs] Channel opened");

        // Agent forwarding (opt-in, agent auth only): let the remote host reuse the
        // local agent to hop onward. Non-fatal — a server that refuses it shouldn't
        // block the session.
        if let AuthMethod::Agent { forward: true, .. } = &auth_method {
            tracing::info!("[terminal.rs] Requesting SSH agent forwarding");
            if let Err(e) = channel.agent_forward(true).await {
                tracing::warn!("[terminal.rs] Agent forwarding request failed: {}", e);
            }
        }

        // Request PTY
        tracing::info!("[terminal.rs] Requesting PTY (xterm-256color, 80x24)...");
        channel
            .request_pty(
                true,
                "xterm-256color",
                80,  // cols
                24,  // rows
                0,   // pix_width
                0,   // pix_height
                &[], // terminal modes
            )
            .await?;
        tracing::info!("[terminal.rs] PTY allocated");

        // Create command channel BEFORE spawning the listener
        // This ensures we can send commands immediately
        let (command_tx, mut command_rx) = mpsc::channel::<SessionCommand>(100);

        // Buffer for initial SSH output (MOTD, welcome message, first prompt).
        // Emitting events before the frontend has registered its listener causes those
        // events to be silently dropped. Instead we buffer all data until the frontend
        // calls claim_session_output(), which atomically drains the buffer and switches
        // to streaming mode. No timing hacks needed.
        let initial_buffer: Arc<Mutex<Option<Vec<u8>>>> = Arc::new(Mutex::new(Some(Vec::new())));
        let initial_buffer_clone = Arc::clone(&initial_buffer);

        // Spawn task to manage the SSH channel BEFORE requesting shell
        // This ensures the listener is active when MOTD arrives
        let session_id_clone = session_id.clone();
        tokio::spawn(async move {
            // The PTY was allocated above; this decides what runs under it. Both
            // requests are siblings on the same channel, and everything after this
            // point — the event loop, resize, close — does not care which was sent.
            let started = match &program {
                RemoteProgram::Shell => {
                    tracing::info!("[terminal.rs] Requesting shell...");
                    channel.request_shell(true).await
                }
                RemoteProgram::Exec(command) => {
                    tracing::info!("[terminal.rs] Requesting exec with a PTY");
                    channel.exec(true, command.as_bytes()).await
                }
            };
            if let Err(e) = started {
                tracing::error!("[terminal.rs] Failed to start the remote program: {}", e);
                events.terminal_error(
                    &session_id_clone,
                    &format!("Failed to start the remote program: {}", e),
                );
                return;
            }
            tracing::info!("[terminal.rs] Started, buffering initial output");

            // Event loop: russh drives keepalive internally (see Config above), so
            // here we only pump commands to the channel and channel output back.
            loop {
                tokio::select! {
                    // Handle commands from SessionManager
                    Some(cmd) = command_rx.recv() => {
                        match cmd {
                            SessionCommand::SendInput(data) => {
                                if let Err(e) = channel.data(&data[..]).await {
                                    // Never drop the user's keystrokes silently — surface it.
                                    tracing::error!("[terminal.rs] Failed to send input: {}", e);
                                    events.terminal_error(
                                        &session_id_clone,
                                        &format!("Failed to send input: {}", e),
                                    );
                                    events.connection_dead(&session_id_clone, "Input send failed");
                                    break;
                                }
                            }
                            SessionCommand::Resize { cols, rows } => {
                                if let Err(e) = channel.window_change(cols, rows, 0, 0).await {
                                    tracing::warn!("[terminal.rs] Failed to resize terminal: {}", e);
                                }
                            }
                            SessionCommand::Close => {
                                let _ = channel.eof().await;
                                let _ = session.disconnect(russh::Disconnect::ByApplication, "", "").await;
                                break;
                            }
                        }
                    }
                    // Read output from SSH channel
                    msg = channel.wait() => {
                        match msg {
                            Some(ChannelMsg::Data { ref data }) => {
                                let mut buf_guard = initial_buffer_clone.lock().await;
                                if let Some(ref mut buf) = *buf_guard {
                                    // Buffering mode: accumulate until frontend calls claim,
                                    // but keep only the most recent MAX_INITIAL_BUFFER bytes so
                                    // an unclaimed session can't grow the buffer without bound.
                                    buf.extend_from_slice(data);
                                    if buf.len() > MAX_INITIAL_BUFFER {
                                        let overflow = buf.len() - MAX_INITIAL_BUFFER;
                                        buf.drain(0..overflow);
                                    }
                                } else {
                                    // Streaming mode: frontend has already claimed the buffer.
                                    events.terminal_data(&session_id_clone, &data[..]);
                                }
                            }
                            Some(ChannelMsg::ExitStatus { exit_status }) => {
                                events.terminal_exit(&session_id_clone, exit_status);
                                break;
                            }
                            Some(ChannelMsg::Eof) => {
                                events.terminal_closed(&session_id_clone);
                                break;
                            }
                            None => {
                                // The channel/session ended without a clean EOF or exit
                                // status — the connection dropped (network loss, or russh's
                                // keepalive gave up). Tell the UI instead of dying silently.
                                events.connection_dead(&session_id_clone, "Connection lost");
                                events.terminal_closed(&session_id_clone);
                                break;
                            }
                            other => {
                                tracing::warn!("[terminal.rs] Unhandled channel message: {:?}", other);
                            }
                        }
                    }
                }
            }
        });

        Ok(Self {
            id: session_id,
            command_tx,
            initial_buffer,
            _jump_handles: jump_handles,
        })
    }

    /// Drain the initial output buffer and switch to streaming mode.
    /// Returns all bytes received before the frontend registered its listener.
    /// After this call, new SSH data is emitted as `terminal-data` events.
    pub async fn claim_initial_output(&self) -> Vec<u8> {
        let mut guard = self.initial_buffer.lock().await;
        guard.take().unwrap_or_default()
    }

    /// Send input to the SSH channel
    pub async fn send_input(&self, data: &[u8]) -> Result<()> {
        self.command_tx
            .send(SessionCommand::SendInput(data.to_vec()))
            .await
            .map_err(|_| anyhow!("Session closed"))?;
        Ok(())
    }

    /// Resize the terminal
    pub async fn resize(&self, cols: u32, rows: u32) -> Result<()> {
        self.command_tx
            .send(SessionCommand::Resize { cols, rows })
            .await
            .map_err(|_| anyhow!("Session closed"))?;
        Ok(())
    }

    /// Close the session
    pub async fn close(self) -> Result<()> {
        self.command_tx
            .send(SessionCommand::Close)
            .await
            .map_err(|_| anyhow!("Session already closed"))?;
        Ok(())
    }
}

/// Where a new local shell starts.
///
/// One enum rather than two optional arguments, because a session to inherit from and a
/// directory to start in are two answers to one question. As a pair of `Option`s the
/// precedence between them would have to be agreed by every caller, and "both at once"
/// would be a request whose meaning nobody had decided. Here it cannot be built.
pub enum LocalStart<'a> {
    /// Where a shell would normally start: the directory this process stands in.
    Wherever,
    /// The same directory as this session's shell, when it can be read. Splitting a pane
    /// should leave you where you were, which is what a terminal multiplexer does.
    Inherit(&'a SessionId),
    /// A directory the caller named, already resolved and checked by it — the caller is
    /// the side that knows whether naming one was allowed at all (see `create_local` in
    /// `rite-server`, which refuses it on a shared instance).
    In(std::path::PathBuf),
}

/// Unified session type that can be either SSH or Local
pub enum Session {
    Ssh(SshSession),
    Local(crate::local_terminal::LocalSession),
}

impl Session {
    /// Claim the initial output buffer (SSH and local terminals).
    pub async fn claim_initial_output(&self) -> Vec<u8> {
        match self {
            Session::Ssh(s) => s.claim_initial_output().await,
            Session::Local(s) => s.claim_initial_output(),
        }
    }

    /// Send input to the session
    pub async fn send_input(&self, data: &[u8]) -> Result<()> {
        match self {
            Session::Ssh(s) => s.send_input(data).await,
            Session::Local(s) => s.send_input(data).await,
        }
    }

    /// Resize the session
    pub async fn resize(&self, cols: u32, rows: u32) -> Result<()> {
        match self {
            Session::Ssh(s) => s.resize(cols, rows).await,
            Session::Local(s) => s.resize(cols, rows).await,
        }
    }

    /// Close the session
    pub async fn close(self) -> Result<()> {
        match self {
            Session::Ssh(s) => s.close().await,
            Session::Local(s) => s.close().await,
        }
    }
}

/// A running local port forward: a bound TCP listener whose accepted connections
/// are tunnelled over SSH (a direct-tcpip channel per connection) to
/// `remote_host:remote_port` as seen from the SSH host — through the connection's
/// jump chain too, if it has one.
struct PortForward {
    info: PortForwardInfo,
    /// The accept loop; aborted on stop.
    accept_task: tokio::task::JoinHandle<()>,
    /// The SSH session carrying the tunnel, and its jump handles. Held here so the
    /// tunnel stays up for the forward's life and closes when it's dropped.
    _session: Arc<client::Handle<SshClientHandler>>,
    _jump_handles: Vec<client::Handle<SshClientHandler>>,
}

/// Serializable description of a running port forward (for the frontend list).
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PortForwardInfo {
    pub id: String,
    pub connection_id: String,
    pub bind_host: String,
    pub local_port: u16,
    pub remote_host: String,
    pub remote_port: u16,
}

/// Captured output of a one-shot remote command (agentless dashboard detection:
/// `docker ps`, `systemctl list-units`, …). Ran over its own short-lived SSH exec
/// channel — never touches an interactive session.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteCommandOutput {
    pub stdout: String,
    pub stderr: String,
    /// The command's exit status, or `None` if the channel closed without one.
    pub exit_status: Option<u32>,
}

/// A one-shot remote command has this long to run before we give up (dashboard
/// probes are quick; a hang shouldn't wedge the UI).
const REMOTE_COMMAND_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// And a local one-shot has the same, for the same reason (`LocalSession::run_captured`).
/// Named here beside its twin so the two cannot drift apart unnoticed.
pub const LOCAL_COMMAND_TIMEOUT: std::time::Duration = REMOTE_COMMAND_TIMEOUT;

/// What a one-shot command reports when the host's key stopped it. Stable text: the
/// client recognises it to say the same thing in the reader's language.
pub const HOST_KEY_NOT_TRUSTED: &str =
    "host key not trusted yet — open a terminal on this machine to verify it";
pub const HOST_KEY_CHANGED: &str = "host key changed — refused as a possible man-in-the-middle";

/// Which host-key prompt a one-shot command held back.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum HeldPrompt {
    Unknown,
    Changed,
}

/// The events of a one-shot command, with its host-key prompts held back.
///
/// A one-shot is not something the person is watching connect: a dashboard card fires it
/// on open and again on a timer, a discovery fires one per machine. Raising the trust
/// dialog from there pops a modal nobody asked for, over whatever they were doing, once
/// per refresh. So the prompt is kept here and the command fails with a sentence that
/// says what to do — open a terminal, where the dialog belongs. The key itself is
/// verified exactly as anywhere else: strict refuses an unknown one, nothing accepts a
/// changed one.
struct HeldHostKeyPrompts {
    inner: SharedEvents,
    held: std::sync::Mutex<Option<HeldPrompt>>,
}

impl HeldHostKeyPrompts {
    fn hold(&self, prompt: HeldPrompt) {
        if let Ok(mut slot) = self.held.lock() {
            // A changed key anywhere in the chain is the one worth naming.
            if *slot != Some(HeldPrompt::Changed) {
                *slot = Some(prompt);
            }
        }
    }

    fn held(&self) -> Option<HeldPrompt> {
        self.held.lock().ok().and_then(|slot| *slot)
    }
}

impl crate::events::SessionEvents for HeldHostKeyPrompts {
    fn terminal_data(&self, session_id: &str, data: &[u8]) {
        self.inner.terminal_data(session_id, data);
    }
    fn terminal_exit(&self, session_id: &str, exit_status: u32) {
        self.inner.terminal_exit(session_id, exit_status);
    }
    fn terminal_closed(&self, session_id: &str) {
        self.inner.terminal_closed(session_id);
    }
    fn terminal_error(&self, session_id: &str, error: &str) {
        self.inner.terminal_error(session_id, error);
    }
    fn connection_dead(&self, session_id: &str, reason: &str) {
        self.inner.connection_dead(session_id, reason);
    }
    fn host_key_unknown(&self, _host: &str, _port: u16, _key_type: &str, _fingerprint: &str) {
        self.hold(HeldPrompt::Unknown);
    }
    // Warn mode accepted the key and says so; that is a notice, not a question.
    fn host_key_added(&self, host: &str, port: u16, key_type: &str, fingerprint: &str) {
        self.inner.host_key_added(host, port, key_type, fingerprint);
    }
    fn host_key_changed(&self, _host: &str, _port: u16, _old: &str, _new: &str) {
        self.hold(HeldPrompt::Changed);
    }
}

/// Establish an authenticated handle, run one command over an exec channel (no PTY),
/// and collect its output. The handle + any jump tunnel are dropped on return.
///
/// Host-key prompts are held back (see [`HeldHostKeyPrompts`]): a key that stops the
/// connection fails the command with [`HOST_KEY_NOT_TRUSTED`] or [`HOST_KEY_CHANGED`].
async fn exec_remote_command(
    connection: &Connection,
    auth_method: &AuthMethod,
    events: SharedEvents,
    db_pool: Arc<SqlitePool>,
    jumps: &[(Connection, AuthMethod)],
    trust: HostKeyTrust,
    command: &str,
) -> Result<RemoteCommandOutput> {
    let quiet = Arc::new(HeldHostKeyPrompts {
        inner: events,
        held: std::sync::Mutex::new(None),
    });
    let established = establish_authenticated_handle(
        connection,
        auth_method,
        quiet.clone(),
        db_pool,
        None, // no keepalive for a one-shot exec
        trust.clone(),
        None, // no keyboard-interactive on the exec path
        jumps,
    )
    .await;
    let (session, _jump_handles) = match (established, quiet.held()) {
        (Ok(handles), _) => handles,
        (Err(_), Some(HeldPrompt::Unknown)) => return Err(anyhow!(HOST_KEY_NOT_TRUSTED)),
        (Err(_), Some(HeldPrompt::Changed)) => return Err(anyhow!(HOST_KEY_CHANGED)),
        (Err(e), None) => return Err(e),
    };

    let mut channel = session.channel_open_session().await?;
    channel.exec(true, command).await?;

    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut exit_status = None;
    let collect = async {
        while let Some(msg) = channel.wait().await {
            match msg {
                ChannelMsg::Data { ref data } => stdout.extend_from_slice(data),
                ChannelMsg::ExtendedData { ref data, ext } => {
                    // ext == 1 is stderr; fold anything else into stdout.
                    if ext == 1 {
                        stderr.extend_from_slice(data);
                    } else {
                        stdout.extend_from_slice(data);
                    }
                }
                ChannelMsg::ExitStatus { exit_status: code } => exit_status = Some(code),
                // CLOSE ENDS THIS, AND `EOF` DOES NOT.
                //
                // `Eof` means "no more data on this channel"; the exit status is a
                // separate message and arrives before `Close`. Breaking on `Eof` was a
                // race whose outcome depended on whether the command had PRINTED
                // anything: with output the data and the status landed first, with none
                // the `Eof` came first and the status was never read — so a command that
                // succeeded reported `exit_status: None`, and a caller comparing against
                // 0 called it a failure. `rm -f` prints nothing, which is how a removal
                // that had actually happened came back as "Removal failed, exit null".
                ChannelMsg::Close => break,
                _ => {}
            }
        }
    };
    tokio::time::timeout(REMOTE_COMMAND_TIMEOUT, collect)
        .await
        .map_err(|_| {
            anyhow!(
                "Command timed out after {}s",
                REMOTE_COMMAND_TIMEOUT.as_secs()
            )
        })?;

    Ok(RemoteCommandOutput {
        stdout: String::from_utf8_lossy(&stdout).into_owned(),
        stderr: String::from_utf8_lossy(&stderr).into_owned(),
        exit_status,
    })
}

/// Manages all active terminal sessions
#[derive(Clone)]
pub struct SessionManager {
    sessions: Arc<Mutex<HashMap<SessionId, Session>>>,
    /// Running local port forwards, keyed by forward id.
    forwards: Arc<Mutex<HashMap<String, PortForward>>>,
    /// Open SFTP sessions (ADR 0034), by id. Shared: several requests use one at once.
    sftp: Arc<Mutex<HashMap<String, Arc<crate::sftp::SftpConnection>>>>,
    db: Database,
    auth: crate::auth::AuthManager,
}

impl SessionManager {
    pub fn new(db: Database, auth: crate::auth::AuthManager) -> Self {
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
            forwards: Arc::new(Mutex::new(HashMap::new())),
            sftp: Arc::new(Mutex::new(HashMap::new())),
            db,
            auth,
        }
    }

    /// Resolve a saved machine by id, from either local store.
    ///
    /// A vault keeps machines two ways during the ADR 0018 transition: the legacy
    /// `connections` table, and — the model going forward — encrypted items inside
    /// collections. Item ids are UUIDs, so an id alone is unambiguous and callers
    /// (connect, jump-chain resolution, one-shot exec, port forwards) need not know
    /// which store holds a machine. Decryption happens here, in Rust, with the
    /// master key; credentials never travel to the webview.
    async fn resolve_saved(&self, id: &str) -> Result<(Connection, AuthMethod)> {
        let master_key = self.auth.get_master_key().await?;

        if let Some(row) = self.db.get_connection(id).await? {
            let auth = Connection::decrypt_credentials(
                &row.encrypted_credentials,
                &row.nonce,
                &master_key,
            )?;
            let mut connection = connection_from_row(&row, auth.clone())?;
            connection.forwards =
                crate::connections_manager::parse_forwards(row.forwards.as_deref());
            return Ok((connection, auth));
        }

        let key = *master_key.as_bytes();
        if let Some((_, record)) =
            crate::local_collections::find_machine(self.db.pool(), &key, id).await?
        {
            let auth = record.auth_method.clone();
            return Ok((record.to_connection(id)?, auth));
        }

        Err(anyhow!("Connection not found"))
    }

    /// Create a new SSH session
    /// `session_secret` is a secret the caller was asked for because this machine keeps
    /// none (ADR 0024 §4). It fills the record's empty slot for this session and is never
    /// written back; `None` means the record holds what it needs, or holds nothing and the
    /// authentication will say so.
    /// `program` is what the channel runs: a shell for a terminal pane, or one command
    /// for an agent pane. It is not a convenience — see `RemoteProgram`.
    pub async fn create_session(
        &self,
        connection_id: String,
        events: SharedEvents,
        interactive: Option<SharedInteractive>,
        session_secret: Option<String>,
        owner: &str,
        program: RemoteProgram,
    ) -> Result<SessionId> {
        tracing::info!(
            "[terminal.rs] create_session called for connection_id: {}",
            connection_id
        );

        // Resolve the machine from whichever local store holds it (ADR 0018): the
        // legacy connections table, or an encrypted item inside a collection.
        let (connection, auth_method) = self.resolve_saved(&connection_id).await?;
        let auth_method = match session_secret {
            Some(secret) => auth_method.with_session_secret(secret),
            None => auth_method,
        };
        tracing::info!(
            "[terminal.rs] Connection loaded: {} ({}:{})",
            connection.name,
            connection.hostname,
            connection.port
        );

        // Determine keep-alive settings (per-connection only, no global fallback)
        tracing::debug!("[terminal.rs] Determining keep-alive settings...");
        let keep_alive_interval = match connection.ssh_keep_alive_override.as_deref() {
            Some("disabled") | None => {
                tracing::info!("[terminal.rs] Keep-alive disabled");
                None
            }
            Some("enabled") => {
                // Use connection-specific interval, default to 30 seconds
                let interval = connection.ssh_keep_alive_interval.unwrap_or(30) as u64;
                tracing::info!(
                    "[terminal.rs] Keep-alive enabled with interval: {} seconds",
                    interval
                );
                Some(interval)
            }
            Some(other) => {
                tracing::warn!(
                    "[terminal.rs] Unknown ssh_keep_alive_override value: '{}', disabling keep-alive",
                    other
                );
                None
            }
        };

        // Resolve the jump-host chain (ProxyJump): follow this connection's `jump`
        // reference, decrypting each bastion's credentials, until a direct one — so
        // the transport can tunnel through them. Cycle- and depth-guarded.
        let jumps = self.resolve_jump_chain(connection.jump.as_deref()).await?;

        // Create SSH session
        tracing::info!(
            "[terminal.rs] Creating SSH session for {}...",
            connection.name
        );
        let ssh_session = SshSession::connect(
            connection,
            auth_method,
            events,
            Arc::new(self.db.pool().clone()),
            keep_alive_interval,
            HostKeyTrust::of(owner),
            interactive,
            jumps,
            program,
        )
        .await?;
        let session_id = ssh_session.id.clone();
        tracing::info!("[terminal.rs] SSH session created with ID: {}", session_id);

        // Wrap in Session enum
        let session = Session::Ssh(ssh_session);

        // Update last_used_at timestamp in database
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;

        // Stamp "last used" in whichever store holds this machine. A legacy row has
        // the column; a collection item has a row beside it (migration 023), so the
        // encrypted blob is not rewritten just to record a connect. Never fatal —
        // a timestamp is not worth failing a working session over.
        let stamped = match self
            .db
            .update_connection_last_used(&connection_id, now)
            .await
        {
            Ok(true) => Ok(()),
            // No legacy row matched, so this is a collection machine.
            Ok(false) => {
                crate::local_collections::touch_machine(self.db.pool(), &connection_id, now).await
            }
            Err(e) => Err(e),
        };
        if let Err(e) = stamped {
            tracing::warn!(
                "[terminal.rs] Failed to update last_used_at for {}: {}",
                connection_id,
                e
            );
        }

        // Store session
        let mut sessions = self.sessions.lock().await;
        sessions.insert(session_id.clone(), session);
        tracing::info!("[terminal.rs] Session stored in SessionManager");

        Ok(session_id)
    }

    /// Where a local session's shell currently is, or `None`.
    ///
    /// `None` for an SSH session — its directory is on another machine and nothing local
    /// can answer for it — for a session that has gone, and on any platform that will not
    /// say (see `LocalSession::shell_cwd`). Every one of those is the same answer to the
    /// caller: open where you would have.
    /// Open an SFTP session on a saved machine (ADR 0034): the same resolution a terminal
    /// uses — vault record, session secret, jump chain, host-key owner. Returns the
    /// session id and the directory it starts in.
    pub async fn open_sftp(
        &self,
        connection_id: &str,
        events: SharedEvents,
        interactive: Option<SharedInteractive>,
        session_secret: Option<String>,
        owner: &str,
    ) -> Result<(String, String)> {
        let (connection, auth_method) = self.resolve_saved(connection_id).await?;
        let auth_method = match session_secret {
            Some(secret) => auth_method.with_session_secret(secret),
            None => auth_method,
        };
        let jumps = self.resolve_jump_chain(connection.jump.as_deref()).await?;
        self.open_sftp_with(connection, auth_method, events, interactive, jumps, owner)
            .await
    }

    /// Open an SFTP session on a connection resolved elsewhere — the remote-context path,
    /// where the record comes from the instance's vault rather than this database.
    pub async fn open_sftp_with(
        &self,
        connection: Connection,
        auth_method: AuthMethod,
        events: SharedEvents,
        interactive: Option<SharedInteractive>,
        jumps: Vec<(Connection, AuthMethod)>,
        owner: &str,
    ) -> Result<(String, String)> {
        let conn = crate::sftp::SftpConnection::connect(
            &connection,
            &auth_method,
            events,
            Arc::new(self.db.pool().clone()),
            HostKeyTrust::of(owner),
            interactive,
            &jumps,
        )
        .await?;
        let (id, home) = (conn.id.clone(), conn.home.clone());
        self.sftp.lock().await.insert(id.clone(), Arc::new(conn));
        Ok((id, home))
    }

    /// An open SFTP session, shared.
    pub async fn sftp(&self, id: &str) -> Option<Arc<crate::sftp::SftpConnection>> {
        self.sftp.lock().await.get(id).cloned()
    }

    pub async fn has_sftp(&self, id: &str) -> bool {
        self.sftp.lock().await.contains_key(id)
    }

    /// Close an SFTP session. The connection goes when the last request using it ends.
    pub async fn close_sftp(&self, id: &str) -> bool {
        let conn = self.sftp.lock().await.remove(id);
        match conn {
            Some(conn) => {
                conn.close().await;
                true
            }
            None => false,
        }
    }

    pub async fn local_cwd(&self, session_id: &SessionId) -> Option<std::path::PathBuf> {
        let sessions = self.sessions.lock().await;
        match sessions.get(session_id) {
            Some(Session::Local(local)) => {
                crate::local_terminal::LocalSession::shell_cwd(local.pid?)
            }
            _ => None,
        }
    }

    /// Create a new local terminal session
    ///
    /// Spawns a local shell (bash/zsh/fish) based on $SHELL env variable
    /// A local PTY running ONE PROGRAM rather than a shell (ADR 0022 §7.1).
    ///
    /// The same session, registered the same way, so it closes, resizes and streams like
    /// any other — only the thing on the far end of the tty differs. `start` is shared
    /// with `create_local_session` for the reason that one checks it: a project directory
    /// can be gone by the time someone resumes a conversation about it, and failing the
    /// spawn would lose the session instead of its starting point.
    pub async fn create_local_program(
        &self,
        events: SharedEvents,
        argv: Vec<String>,
        start: LocalStart<'_>,
    ) -> Result<SessionId> {
        let cwd = match start {
            LocalStart::Inherit(from) => self.local_cwd(from).await,
            LocalStart::In(dir) => Some(dir),
            LocalStart::Wherever => None,
        };
        let local_session =
            crate::local_terminal::LocalSession::run_program(events, argv, cwd).await?;
        let session_id = local_session.id.clone();
        self.sessions
            .lock()
            .await
            .insert(session_id.clone(), Session::Local(local_session));
        Ok(session_id)
    }

    pub async fn create_local_session(
        &self,
        events: SharedEvents,
        shell: Option<String>,
        start: LocalStart<'_>,
    ) -> Result<SessionId> {
        tracing::info!("[terminal.rs] create_local_session called");

        // A directory that cannot be read, or is not there any more, is not an error: the
        // shell starts where it would have. `spawn_built` makes the same choice for the
        // same reason — a pane is worth more than the directory it opened in.
        let cwd = match start {
            LocalStart::Inherit(from) => self.local_cwd(from).await,
            LocalStart::In(dir) => Some(dir),
            LocalStart::Wherever => None,
        };

        // Create local session
        let local_session = crate::local_terminal::LocalSession::spawn(events, shell, cwd).await?;
        let session_id = local_session.id.clone();
        tracing::info!(
            "[terminal.rs] Local session created with ID: {}",
            session_id
        );

        // Wrap in Session enum
        let session = Session::Local(local_session);

        // Store session
        let mut sessions = self.sessions.lock().await;
        sessions.insert(session_id.clone(), session);
        tracing::info!("[terminal.rs] Local session stored in SessionManager");

        Ok(session_id)
    }

    /// Resolve a jump-host chain into decrypted `(Connection, AuthMethod)` hops in
    /// establishment order (outermost / TCP-facing first). Follows each hop's own
    /// `jump` reference, so a bastion-behind-a-bastion is built automatically;
    /// guards against reference cycles and pathological depth.
    async fn resolve_jump_chain(
        &self,
        first_jump: Option<&str>,
    ) -> Result<Vec<(Connection, AuthMethod)>> {
        const MAX_HOPS: usize = 10;
        let mut hops: Vec<(Connection, AuthMethod)> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        let mut next = first_jump.map(|s| s.to_string());

        while let Some(id) = next {
            if !seen.insert(id.clone()) {
                return Err(anyhow!("Jump-host chain has a cycle at connection {}", id));
            }
            if hops.len() >= MAX_HOPS {
                return Err(anyhow!("Jump-host chain too deep (> {} hops)", MAX_HOPS));
            }
            // A hop is just another saved machine, so it resolves from whichever
            // store holds it — a bastion may be a collection item like any other.
            let (conn, auth) = self
                .resolve_saved(&id)
                .await
                .map_err(|_| anyhow!("Jump-host connection {} not found", id))?;
            next = conn.jump.clone();
            hops.push((conn, auth));
        }

        // `hops` is nearest-jump-first (target.jump, then ITS jump, …). The transport
        // establishes the outermost (TCP-facing) hop first, so reverse into that order.
        hops.reverse();
        Ok(hops)
    }

    /// Start a local port forward for a saved connection: bind `bind_host:local_port`
    /// and tunnel each accepted TCP connection over SSH to `remote_host:remote_port`
    /// (through the connection's jump chain, if any). Establishes a dedicated headless
    /// session — no PTY — so a forward works without a terminal open. Returns the info.
    #[allow(clippy::too_many_arguments)]
    pub async fn start_local_forward(
        &self,
        connection_id: &str,
        bind_host: &str,
        local_port: u16,
        remote_host: &str,
        remote_port: u16,
        events: SharedEvents,
        // See `create_session`.
        session_secret: Option<String>,
        owner: &str,
    ) -> Result<PortForwardInfo> {
        // Resolve + decrypt the machine and its jump chain, as for a terminal, from
        // whichever local store holds it.
        let (connection, auth_method) = self.resolve_saved(connection_id).await?;
        let auth_method = match session_secret {
            Some(secret) => auth_method.with_session_secret(secret),
            None => auth_method,
        };
        let jumps = self.resolve_jump_chain(connection.jump.as_deref()).await?;

        // A long-lived tunnel benefits from keepalive to notice a dead peer; default 30s.
        let keep_alive = match connection.ssh_keep_alive_override.as_deref() {
            Some("enabled") => Some(connection.ssh_keep_alive_interval.unwrap_or(30) as u64),
            _ => Some(30),
        };

        self.spawn_local_forward(
            connection_id,
            &connection,
            &auth_method,
            &jumps,
            keep_alive,
            HostKeyTrust::of(owner),
            bind_host,
            local_port,
            remote_host,
            remote_port,
            events,
        )
        .await
    }

    /// Start a local port forward for a target the caller already decrypted
    /// (accounts/collections client-execute — the server holds no record of it, so
    /// there is nothing to look up by id). `jumps` is the already-resolved chain in
    /// outermost-first order. The target is a saved machine, so its host key is
    /// verified; it used to be force-accepted like Quick SSH.
    #[allow(clippy::too_many_arguments)]
    pub async fn start_quick_local_forward(
        &self,
        connection: Connection,
        auth_method: AuthMethod,
        jumps: Vec<(Connection, AuthMethod)>,
        bind_host: &str,
        local_port: u16,
        remote_host: &str,
        remote_port: u16,
        events: SharedEvents,
        owner: &str,
    ) -> Result<PortForwardInfo> {
        let connection_id = connection.id.clone();
        let keep_alive = match connection.ssh_keep_alive_override.as_deref() {
            Some("enabled") => Some(connection.ssh_keep_alive_interval.unwrap_or(30) as u64),
            _ => Some(30),
        };
        self.spawn_local_forward(
            &connection_id,
            &connection,
            &auth_method,
            &jumps,
            keep_alive,
            HostKeyTrust::of(owner), // a saved machine → verify the host key
            bind_host,
            local_port,
            remote_host,
            remote_port,
            events,
        )
        .await
    }

    /// Bind the local port and pump accepted TCP connections over SSH. Shared by the
    /// vault path (`start_local_forward`) and the ad-hoc one (`start_quick_local_forward`),
    /// which differ only in how they obtain the connection, its auth and its jump chain.
    #[allow(clippy::too_many_arguments)]
    async fn spawn_local_forward(
        &self,
        connection_id: &str,
        connection: &Connection,
        auth_method: &AuthMethod,
        jumps: &[(Connection, AuthMethod)],
        keep_alive: Option<u64>,
        trust: HostKeyTrust,
        bind_host: &str,
        local_port: u16,
        remote_host: &str,
        remote_port: u16,
        events: SharedEvents,
    ) -> Result<PortForwardInfo> {
        // Headless authenticated session (no PTY). MVP forwards use non-interactive
        // auth (key/agent/password) — there's no 2FA UI bridge on this path yet.
        let (session, jump_handles) = establish_authenticated_handle(
            connection,
            auth_method,
            events.clone(),
            Arc::new(self.db.pool().clone()),
            keep_alive,
            trust.clone(),
            None,
            jumps,
        )
        .await?;
        let session = Arc::new(session);

        // Bind before reporting success, so a port clash is a clear immediate error.
        let listener = tokio::net::TcpListener::bind((bind_host, local_port))
            .await
            .map_err(|e| anyhow!("Could not bind {}:{}: {}", bind_host, local_port, e))?;
        // Resolve the actual port (in case local_port was 0 = "pick one").
        let local_port = listener
            .local_addr()
            .map(|a| a.port())
            .unwrap_or(local_port);

        let forward_id = Uuid::new_v4().to_string();
        let info = PortForwardInfo {
            id: forward_id.clone(),
            connection_id: connection_id.to_string(),
            bind_host: bind_host.to_string(),
            local_port,
            remote_host: remote_host.to_string(),
            remote_port,
        };

        // Accept loop: one direct-tcpip channel + byte pump per accepted connection.
        let task_session = session.clone();
        let remote_host_owned = remote_host.to_string();
        let accept_task = tokio::spawn(async move {
            loop {
                match listener.accept().await {
                    Ok((mut socket, _peer)) => {
                        let s = task_session.clone();
                        let rh = remote_host_owned.clone();
                        tokio::spawn(async move {
                            match s
                                .channel_open_direct_tcpip(
                                    rh.clone(),
                                    remote_port as u32,
                                    "127.0.0.1",
                                    0,
                                )
                                .await
                            {
                                Ok(channel) => {
                                    let mut stream = channel.into_stream();
                                    let _ = tokio::io::copy_bidirectional(&mut socket, &mut stream)
                                        .await;
                                }
                                Err(e) => tracing::warn!(
                                    "[terminal.rs] forward: channel to {}:{} failed: {}",
                                    rh,
                                    remote_port,
                                    e
                                ),
                            }
                        });
                    }
                    Err(e) => {
                        tracing::warn!("[terminal.rs] forward: accept error: {}", e);
                        break;
                    }
                }
            }
        });

        self.forwards.lock().await.insert(
            forward_id,
            PortForward {
                info: info.clone(),
                accept_task,
                _session: session,
                _jump_handles: jump_handles,
            },
        );
        tracing::info!(
            "[terminal.rs] Local forward {}:{} → {}:{} started",
            info.bind_host,
            info.local_port,
            info.remote_host,
            info.remote_port
        );
        Ok(info)
    }

    /// Stop a running port forward (aborts the accept loop; the tunnel session drops).
    pub async fn stop_forward(&self, forward_id: &str) -> Result<()> {
        if let Some(fwd) = self.forwards.lock().await.remove(forward_id) {
            fwd.accept_task.abort();
            tracing::info!("[terminal.rs] Forward {} stopped", forward_id);
        }
        Ok(())
    }

    /// List all running port forwards.
    pub async fn list_forwards(&self) -> Vec<PortForwardInfo> {
        self.forwards
            .lock()
            .await
            .values()
            .map(|f| f.info.clone())
            .collect()
    }

    /// Run a pre-connect hook: a one-shot local command executed (in a PTY) before
    /// the ssh session opens. The returned session streams the command's output and
    /// emits `terminal-exit` with its exit code — the caller opens ssh only on 0.
    pub async fn run_preconnect(&self, events: SharedEvents, command: String) -> Result<SessionId> {
        tracing::info!("[terminal.rs] run_preconnect called");

        let local_session =
            crate::local_terminal::LocalSession::run_command(events, command).await?;
        let session_id = local_session.id.clone();
        tracing::info!("[terminal.rs] Pre-connect session created: {}", session_id);

        let session = Session::Local(local_session);
        let mut sessions = self.sessions.lock().await;
        sessions.insert(session_id.clone(), session);

        Ok(session_id)
    }

    /// Run a one-shot command on a saved connection (vault path) and return its output.
    /// Agentless machine-dashboard detection (`docker ps`, `systemctl …`): decrypts the
    /// connection like `create_session`, follows its jump chain, execs over its own
    /// short-lived channel, and never registers an interactive session.
    /// `session_secret`: see `create_session`. The dashboard's cards reach SSH through
    /// here, so a machine that keeps no secret needs it on this path too — that is the
    /// path the passphrase prompt missed when it shipped.
    pub async fn run_remote_command(
        &self,
        connection_id: &str,
        events: SharedEvents,
        command: &str,
        session_secret: Option<String>,
        owner: &str,
    ) -> Result<RemoteCommandOutput> {
        let (connection, auth_method) = self.resolve_saved(connection_id).await?;
        let auth_method = match session_secret {
            Some(secret) => auth_method.with_session_secret(secret),
            None => auth_method,
        };
        let jumps = self.resolve_jump_chain(connection.jump.as_deref()).await?;
        exec_remote_command(
            &connection,
            &auth_method,
            events,
            Arc::new(self.db.pool().clone()),
            &jumps,
            HostKeyTrust::of(owner), // saved connection → verify the host key
            command,
        )
        .await
    }

    /// Run a one-shot command on a target the caller already decrypted (accounts,
    /// client-execute): a saved machine, whose host key is verified like any saved
    /// connection's. It used to be force-accepted like Quick SSH, so a dashboard on a
    /// server context trusted whatever key answered.
    pub async fn run_quick_remote_command(
        &self,
        connection: Connection,
        auth_method: AuthMethod,
        events: SharedEvents,
        command: &str,
        jumps: &[(Connection, AuthMethod)],
        owner: &str,
    ) -> Result<RemoteCommandOutput> {
        exec_remote_command(
            &connection,
            &auth_method,
            events,
            Arc::new(self.db.pool().clone()),
            jumps,
            HostKeyTrust::of(owner), // a saved machine → verify the host key
            command,
        )
        .await
    }

    /// Create an SSH session on a target the caller resolved (no unlock required,
    /// credentials not saved).
    ///
    /// Two callers with two policies, which is why `trust` is theirs to pass: Quick SSH
    /// proper — a host typed into the dialog — force-accepts (ADR 0021 §5); a saved
    /// machine decrypted by the client and handed over here is verified like any saved
    /// connection. Both arrived here force-accepting, so a saved machine opened from a
    /// server context trusted whatever key answered.
    #[allow(clippy::too_many_arguments)]
    pub async fn create_quick_ssh_session(
        &self,
        connection: Connection,
        auth_method: AuthMethod,
        events: SharedEvents,
        interactive: Option<SharedInteractive>,
        jumps: Vec<(Connection, AuthMethod)>,
        trust: HostKeyTrust,
        program: RemoteProgram,
    ) -> Result<SessionId> {
        tracing::info!(
            "[terminal.rs] create_quick_ssh_session called for {}",
            connection.name
        );

        // Determine keep-alive settings (use connection override or disable)
        let keep_alive_interval = match connection.ssh_keep_alive_override.as_deref() {
            Some("enabled") => {
                let interval = connection.ssh_keep_alive_interval.unwrap_or(30) as u64;
                tracing::info!(
                    "[terminal.rs] Keep-alive enabled with interval: {} seconds",
                    interval
                );
                Some(interval)
            }
            _ => {
                tracing::info!("[terminal.rs] Keep-alive disabled");
                None
            }
        };

        // Create SSH session (no database save, no master key needed)
        tracing::info!(
            "[terminal.rs] Creating quick SSH session for {}...",
            connection.name
        );
        let ssh_session = SshSession::connect(
            connection,
            auth_method,
            events,
            Arc::new(self.db.pool().clone()),
            keep_alive_interval,
            trust,
            interactive,
            // Quick SSH proper passes an empty chain; the accounts path passes the
            // hops it decrypted client-side, since the server holds no record of them.
            jumps,
            program,
        )
        .await?;
        let session_id = ssh_session.id.clone();
        tracing::info!(
            "[terminal.rs] Quick SSH session created with ID: {}",
            session_id
        );

        // Wrap in Session enum
        let session = Session::Ssh(ssh_session);

        // Store session (no database update for quick connects)
        let mut sessions = self.sessions.lock().await;
        sessions.insert(session_id.clone(), session);
        tracing::info!("[terminal.rs] Quick SSH session stored in SessionManager");

        Ok(session_id)
    }

    /// Claim the initial output buffer for a session.
    /// Returns all SSH data buffered before the frontend registered its listener,
    /// and switches the session to streaming mode (future data emitted as events).
    ///
    /// ONE SHOT. A second call returns empty, because the first took the buffer and
    /// everything after it goes to `terminal_data` events — so polling this waiting for
    /// output waits forever. It cost issue #380 a day; read the events instead.
    pub async fn claim_session_output(&self, session_id: &str) -> Vec<u8> {
        let sessions = self.sessions.lock().await;
        match sessions.get(session_id) {
            Some(session) => session.claim_initial_output().await,
            None => Vec::new(),
        }
    }

    /// Send input to a session
    pub async fn send_input(&self, session_id: &str, data: Vec<u8>) -> Result<()> {
        let sessions = self.sessions.lock().await;
        let session = sessions
            .get(session_id)
            .ok_or_else(|| anyhow!("Session not found"))?;

        session.send_input(&data).await?;
        Ok(())
    }

    /// Resize a terminal session
    pub async fn resize_terminal(&self, session_id: &str, cols: u32, rows: u32) -> Result<()> {
        let sessions = self.sessions.lock().await;
        let session = sessions
            .get(session_id)
            .ok_or_else(|| anyhow!("Session not found"))?;

        session.resize(cols, rows).await?;
        Ok(())
    }

    /// Close a session
    pub async fn close_session(&self, session_id: &str) -> Result<()> {
        let mut sessions = self.sessions.lock().await;
        let session = sessions
            .remove(session_id)
            .ok_or_else(|| anyhow!("Session not found"))?;

        session.close().await?;
        Ok(())
    }

    /// Get all active session IDs
    pub async fn list_sessions(&self) -> Vec<SessionId> {
        let sessions = self.sessions.lock().await;
        sessions.keys().cloned().collect()
    }

    /// Whether this manager owns `session_id` (used by the multiplexer to route a
    /// control request to the local client-execute session vs. proxying it).
    pub async fn has_session(&self, session_id: &str) -> bool {
        self.sessions.lock().await.contains_key(session_id)
    }
}

#[cfg(test)]
mod pushed_settings_tests {
    use super::*;

    #[test]
    fn the_shipped_bound_is_twenty_seconds() {
        // Pinned as a literal, not read back from the constant: the number is in
        // `docs/SERVER.md` and in the message an operator reads when a host times out.
        assert_eq!(DEFAULT_CONNECT_TIMEOUT_SECS, 20);
    }

    #[test]
    fn only_a_value_inside_the_range_is_usable() {
        assert_eq!(usable_timeout(20), Some(20));
        assert_eq!(usable_timeout(1), Some(1));
        assert_eq!(usable_timeout(300), Some(300));
        // Zero would fail every connection before it started; above five minutes gives
        // back the OS hang the bound exists to replace.
        assert_eq!(usable_timeout(0), None);
        assert_eq!(usable_timeout(301), None);
        assert_eq!(usable_timeout(u64::MAX), None);
    }

    #[test]
    fn a_declared_mode_outranks_the_table_and_an_unknown_one_does_not() {
        let d = |m: &str| Some(m.to_string());

        // Nothing declared: the table answers, and an empty table is strict.
        assert_eq!(resolve_host_key_mode(None, d("accept")), "accept");
        assert_eq!(resolve_host_key_mode(None, None), "strict");

        // Declared: it wins over the row, which is the whole point — a row left behind by
        // a console click must not keep accepting unknown hosts.
        assert_eq!(resolve_host_key_mode(d("strict"), d("accept")), "strict");
        assert_eq!(resolve_host_key_mode(d("accept"), d("strict")), "accept");

        // Asserted through the pure pair rather than the process-wide value: the host-key
        // tests below run in this same process and read it for every key they verify.
        assert_eq!(known_mode(Some("trust-me")), None, "a typo is not a mode");
        assert_eq!(known_mode(Some("")), None);
        assert_eq!(known_mode(None), None);
        assert_eq!(
            known_mode(Some(" accept\n")),
            d("accept"),
            "a mounted file's newline"
        );
        assert_eq!(known_mode(Some("warn")), d("warn"));
    }

    #[test]
    fn a_configured_bound_is_what_a_connection_then_uses() {
        // The global is restored before returning: these tests share a process with the
        // ones that open connections, and a 1-second bound left behind would read as a
        // flaky network.
        set_connect_timeout_secs(45);
        assert_eq!(connect_timeout(), std::time::Duration::from_secs(45));
        set_connect_timeout_secs(0);
        assert_eq!(
            connect_timeout(),
            std::time::Duration::from_secs(45),
            "a refused value must leave the previous one in place"
        );
        set_connect_timeout_secs(DEFAULT_CONNECT_TIMEOUT_SECS);
        assert_eq!(connect_timeout(), std::time::Duration::from_secs(20));
    }
}

#[cfg(test)]
mod host_key_tests {
    use super::*;
    use crate::db::Database;
    use russh::client::Handler;
    use tempfile::TempDir;

    /// A real OpenSSH host certificate, made with `ssh-keygen -s ca -I rite-test -h
    /// -n testhost.example`. Checked in rather than generated so the test needs no
    /// ssh-keygen and no clock: `-V -1d:+3650d` puts it inside its validity window
    /// for a decade, and nothing here inspects the window anyway.
    const HOST_CERT: &str = "ssh-ed25519-cert-v01@openssh.com AAAAIHNzaC1lZDI1NTE5LWNlcnQtdjAxQG9wZW5zc2guY29tAAAAIFsHoFoR5Ck+5PN31NmiA5/iOkFk3VDSY4cKNZBWwUd0AAAAII+uvT/n2Orf0CvUkKVq8VQf7+kdFWt7Un+pwuKk7TPWAAAAAAAAAAAAAAACAAAACXJpdGUtdGVzdAAAABQAAAAQdGVzdGhvc3QuZXhhbXBsZQAAAABqxrjWAAAAAH2UDVYAAAAAAAAAAAAAAAAAAAAzAAAAC3NzaC1lZDI1NTE5AAAAIHKx/do6U5YEqtcUfZ85AgCUyfvAD/CHTIkyQdK9B+jxAAAAUwAAAAtzc2gtZWQyNTUxOQAAAECULk8qG4KRzlEbxga9T5l1FpwX8CNaASEy9tlg5PYc6yhM8Wt5rcn1I9TrxDqpYGIfpA1hwwJoRRJ0xlijTGIC rite-test-host";

    /// The bare key signed by that certificate. If a future refactor ever "helpfully"
    /// unwrapped a certificate to the key inside, this is what would land in
    /// known_hosts — so the test watches for it by fingerprint.
    const KEY_INSIDE_CERT: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAII+uvT/n2Orf0CvUkKVq8VQf7+kdFWt7Un+pwuKk7TPW";

    struct SilentEvents;
    impl crate::events::SessionEvents for SilentEvents {
        fn terminal_data(&self, _: &str, _: &[u8]) {}
        fn terminal_exit(&self, _: &str, _: u32) {}
        fn terminal_closed(&self, _: &str) {}
        fn terminal_error(&self, _: &str, _: &str) {}
        fn connection_dead(&self, _: &str, _: &str) {}
        fn host_key_unknown(&self, _: &str, _: u16, _: &str, _: &str) {}
        fn host_key_added(&self, _: &str, _: u16, _: &str, _: &str) {}
        fn host_key_changed(&self, _: &str, _: u16, _: &str, _: &str) {}
    }

    async fn handler(force_accept: bool) -> (SshClientHandler, Database, TempDir) {
        let dir = TempDir::new().unwrap();
        let db = Database::new(&dir.path().join("test.db")).await.unwrap();
        let handler = SshClientHandler {
            db: Arc::new(db.pool().clone()),
            host: "testhost.example".to_string(),
            port: 22,
            events: Arc::new(SilentEvents),
            trust: if force_accept {
                HostKeyTrust::local().forcing()
            } else {
                HostKeyTrust::local()
            },
        };
        (handler, db, dir)
    }

    async fn known_host_count(db: &Database) -> i64 {
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM known_hosts")
            .fetch_one(db.pool())
            .await
            .unwrap()
    }

    /// Rows across *both* trust tables. Counting `known_hosts` alone is not enough: in
    /// strict mode an offered key is parked in `pending_host_keys` for the user to
    /// confirm, so a certificate that had been wrongly unwrapped would leave no trace in
    /// `known_hosts` and the assertion would pass for the wrong reason.
    async fn trust_row_count(db: &Database) -> i64 {
        let pending = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM pending_host_keys")
            .fetch_one(db.pool())
            .await
            .unwrap();
        known_host_count(db).await + pending
    }

    /// ADR 0021, decision 4: a host offering an OpenSSH certificate is refused, because
    /// Rite knows a host by its key and holds no authority to validate a signature
    /// against. russh 0.63 widened `check_server_key` to make this case expressible, and
    /// no ordinary connection reaches it — nothing advertises the certificate algorithms
    /// — so only a test keeps the branch honest across a library upgrade.
    #[tokio::test]
    async fn a_host_certificate_is_refused() {
        let (mut handler, _db, _dir) = handler(false).await;
        let cert = russh::keys::Certificate::from_openssh(HOST_CERT).expect("fixture parses");

        let verdict = handler
            .check_server_key(&PublicKeyOrCertificate::Certificate(cert))
            .await;

        // Ok(false) specifically: russh reads that as "I do not accept this key". An
        // Err here would mean the certificate had reached the known_hosts path and been
        // rejected as an unknown *key*, which is the confusion this branch exists to stop.
        assert!(
            matches!(verdict, Ok(false)),
            "a certificate must be refused outright, got {verdict:?}"
        );
    }

    /// The refusal has to leave no trust behind. Unwrapping a certificate to the key it
    /// carries would look like compatibility and would silently turn "I recognise this
    /// host" into "I trust whoever signed for it" — and the evidence would be a row in
    /// known_hosts, so that is what this asserts on.
    #[tokio::test]
    async fn a_refused_certificate_trusts_nothing() {
        let (mut handler, db, _dir) = handler(false).await;
        let cert = russh::keys::Certificate::from_openssh(HOST_CERT).unwrap();
        let inside = PublicKey::from_openssh(KEY_INSIDE_CERT).unwrap();

        let _ = handler
            .check_server_key(&PublicKeyOrCertificate::Certificate(cert))
            .await;

        assert_eq!(
            trust_row_count(&db).await,
            0,
            "refusing a certificate must record the key inside it nowhere — not as a known \
             host, and not as a pending one awaiting confirmation"
        );
        assert!(
            known_hosts::verify_host_key(
                handler.db.as_ref(),
                known_hosts::LOCAL_OWNER,
                "testhost.example",
                22,
                &inside,
            )
            .await
            .is_ok_and(|r| !matches!(r, HostKeyVerificationResult::Accepted)),
            "the key inside the certificate must not have become a known host"
        );
    }

    /// Quick SSH records an unknown key, never one over a key already verified: a typed
    /// host answered by another key is refused as a changed key, and the stored key stays.
    #[tokio::test]
    async fn quick_ssh_does_not_replace_a_verified_key() {
        let (mut handler, db, _dir) = handler(true).await;
        let verified = PublicKey::from_openssh(KEY_INSIDE_CERT).unwrap();
        let other =
            russh::keys::PrivateKey::random(&mut rand::rng(), russh::keys::Algorithm::Ed25519)
                .unwrap()
                .public_key()
                .clone();
        let offer = |key: &PublicKey| PublicKeyOrCertificate::PublicKey {
            key: key.clone(),
            hash_alg: None,
        };
        known_hosts::add_host_key(
            handler.db.as_ref(),
            known_hosts::LOCAL_OWNER,
            "testhost.example",
            22,
            &verified,
        )
        .await
        .unwrap();

        let verdict = handler.check_server_key(&offer(&other)).await;
        assert!(verdict.is_err(), "a changed key passed: {verdict:?}");
        let stored = known_hosts::list_host_keys(db.pool(), known_hosts::LOCAL_OWNER)
            .await
            .unwrap();
        assert_eq!(stored.len(), 1);
        assert_eq!(
            stored[0].fingerprint,
            known_hosts::calculate_fingerprint(&verified),
            "the verified key was replaced"
        );
        // The verified key itself still connects, and a host nobody trusts is recorded.
        assert!(matches!(
            handler.check_server_key(&offer(&verified)).await,
            Ok(true)
        ));
        handler.host = "fresh.example".into();
        assert!(matches!(
            handler.check_server_key(&offer(&other)).await,
            Ok(true)
        ));
    }

    /// Quick SSH force-accepts before verification runs (ADR 0021, decision 5), which is
    /// the one path that could plausibly have been written to swallow a certificate too.
    /// It must not: the refusal is checked first, so even the deliberately permissive
    /// mode records nothing.
    #[tokio::test]
    async fn quick_ssh_does_not_force_accept_a_certificate() {
        let (mut handler, db, _dir) = handler(true).await;
        let cert = russh::keys::Certificate::from_openssh(HOST_CERT).unwrap();

        let verdict = handler
            .check_server_key(&PublicKeyOrCertificate::Certificate(cert))
            .await;

        assert!(
            matches!(verdict, Ok(false)),
            "force-accept must not extend to certificates, got {verdict:?}"
        );
        assert_eq!(
            known_host_count(&db).await,
            0,
            "force-accept must not record a certificate's key either"
        );
    }
}
