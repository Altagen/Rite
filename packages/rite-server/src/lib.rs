//! rite-server — Axum HTTP/WebSocket server exposing rite-core.
//!
//! The same server runs in two places (ADR 0004): embedded in the desktop
//! client over a Unix socket (local, offline) and standalone over TCP+TLS (a
//! shared team server). Phase 2: server state on rite-core, an HTTP API for the
//! command surface, and a `/ws` WebSocket that streams session events. The
//! embedded frontend and the UDS binding come next.

use std::collections::HashMap;
use std::sync::Arc;

use anyhow::Result;
use axum::extract::ws::{Message, WebSocketUpgrade};
use axum::extract::{Path, Query, Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post, put};
use axum::{Extension, Json, Router};
use base64::Engine as _;
use rite_core::auth::{AuthManager, ChangeMasterOutcome, UnlockResult};
use rite_core::connection::{
    AuthMethod, Connection, ConnectionMetadata, CreateConnectionInput, Protocol,
    UpdateConnectionInput,
};
use rite_core::connections_manager::ConnectionsManager;
use rite_core::db::Database;
use rite_core::terminal::{HostKeyTrust, LocalStart, SessionManager};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::broadcast;

mod assets;
mod client_addr;
pub mod config;
mod probe;
#[cfg(test)]
mod security_tests;
mod sftp_api;
mod tls_pin;
pub use tls_pin::provider as crypto_provider;
mod transfers;
mod vault_conn;
mod ws_events;
use ws_events::{KbdRegistry, WsInteractiveAuth, WsSessionEvents};

/// Shared server state: the rite-core managers plus a broadcast of session
/// events to connected WebSocket clients.
#[derive(Clone)]
pub struct ServerState {
    pub db: Database,
    pub auth: Arc<AuthManager>,
    pub connections: Arc<ConnectionsManager>,
    pub sessions: Arc<SessionManager>,
    pub events_tx: broadcast::Sender<String>,
    /// In-flight keyboard-interactive challenges (2FA/PAM) awaiting a client
    /// answer, keyed by a random challenge id (owner-checked on respond).
    kbd_challenges: KbdRegistry,
    /// When set (local desktop shell), API/WS requests require this bearer token
    /// and a loopback Host — the ADR 0009 local-transport guard. `None` in
    /// dev/container mode.
    pub token: Option<Arc<String>>,
    /// Server mode (ADR 0010): API/WS require a valid session (login-issued
    /// bearer token) instead of the loopback launch token. Mutually exclusive
    /// with `token` in practice (local shell vs shared server).
    pub accounts: bool,
    /// This computer's disk is served (ADR 0034): the files of the machine the server runs
    /// on. Only the desktop shell turns it on, for its own in-process server — a server on
    /// its own, a container above all, never shows its disk, with or without accounts.
    pub local_disk: bool,
    /// Settings the operator declared as code (ADR 0020). Empty in every deployment that
    /// has not asked for it, which is why the resolver below falls through to the database.
    pub config: Arc<config::InstanceConfig>,
    /// Which served surfaces this deployment exposes (rite-admin-console-split
    /// runtime gating). Both default on; a deployment can serve the client
    /// workspace, the admin console, both, or neither. The API `/api/admin/*`
    /// guard stays the hard boundary — these gate the UI surface only.
    pub serve_admin: bool,
    pub serve_webui: bool,
    /// This server's own TLS leaf-cert SHA-256 fingerprint (hex), shown in the admin
    /// console so operators can publish it for out-of-band pinning (ADR 0012 TOFU).
    /// Set only when rite-server terminates TLS itself; `None` behind a reverse proxy.
    pub host_key: Option<Arc<String>>,
    /// Per-account login rate limiter (brute-force protection, server mode).
    login_limiter: Arc<LoginLimiter>,
    /// Self-service signup rate limiter (anti-abuse on /api/server/register).
    register_limiter: Arc<RegisterLimiter>,
    /// `trusted_proxies`, parsed once from the configuration rather than per request.
    trusted_proxies: Arc<client_addr::TrustedProxies>,
    /// True when rite-server terminates TLS itself (adds HSTS). Behind a reverse
    /// proxy this stays false and the proxy owns HSTS.
    pub tls: bool,
    /// Active context for the native client's multiplexer (ADR 0012): the local
    /// vault, or one remote server. RAM only — resets to Local each launch. The
    /// roster (saved servers) persists in the local vault settings.
    context: Arc<std::sync::Mutex<ActiveContext>>,
    /// The active remote's session token (ADR 0012 §4): held here, **never** sent
    /// to the webview. RAM only.
    remote_token: Arc<std::sync::Mutex<Option<String>>>,
    /// HTTP client for proxying to the active remote (uses the pinned verifier).
    http_client: reqwest::Client,
    /// The active remote's pinned cert fingerprint (SHA-256 hex), if any. Shared
    /// with the rustls verifier behind `http_client`/`tls_config` (ADR 0012 §4).
    cert_pin: Arc<std::sync::Mutex<Option<String>>>,
    /// rustls config carrying the pinned verifier, reused for the WS proxy.
    tls_config: Arc<rustls::ClientConfig>,
    /// The active remote's unwrapped vault key (ADR 0011), held by this trusted
    /// local server across webview reloads; zeroized on lock/logout/idle.
    vault: Arc<std::sync::Mutex<VaultKeyHolder>>,
    /// Terminal session → owning user id (server/accounts mode only). Seals a
    /// session to its creator: only the owner may drive it or receive its events.
    /// Empty in local/desktop mode (single implicit user — no scoping needed).
    session_owners: Arc<std::sync::Mutex<HashMap<String, String>>>,
    /// Per-user last active-probe timestamp (ADR 0017). A short cooldown between
    /// probe *requests* keeps the governed endpoint from being turned into a
    /// scanner; keyed by user id (or `"local"` off accounts mode).
    probe_throttle: Arc<std::sync::Mutex<HashMap<String, std::time::Instant>>>,
    /// Port forward → who opened it, and the collection its machine came from (accounts
    /// mode only). Read by `may_manage_forward`, which decides who lists and stops it.
    forward_owners: Arc<std::sync::Mutex<HashMap<String, ForwardOwner>>>,
    /// Accounts whose sessions were just revoked, so their live `/ws` sockets close too
    /// (`revoke_live`). A socket is bound to a token the database no longer holds, and
    /// nothing else would ever re-check it.
    revocations: broadcast::Sender<Revocation>,
}

/// One account's sessions revoked, except the one whose token is `keep`.
#[derive(Clone, Debug)]
struct Revocation {
    user_id: String,
    keep: Option<String>,
}

/// The bearer token a request was authenticated with (accounts mode), so `/ws` knows which
/// session it rides on.
#[derive(Clone)]
struct SessionToken(String);

/// Who opened a forward, and from which collection's machine when it proved one.
#[derive(Clone, Debug)]
struct ForwardOwner {
    user_id: String,
    collection_id: Option<String>,
}

/// A saved remote server in the roster (ADR 0012). No token here — the remote
/// session lives in RAM only (see the proxy phase).
#[derive(Clone, serde::Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteServer {
    pub id: String,
    pub url: String,
    pub label: String,
    /// Pinned cert fingerprint (SHA-256 hex) for a self-signed remote (TOFU,
    /// ADR 0012 §4). `None` = validate via webpki roots (a real cert).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cert_fingerprint: Option<String>,
    /// Optional device-local icon (ADR 0014): an emoji or a `data:` image URI.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
}

/// The one active context (ADR 0006 single active context).
#[derive(Clone)]
enum ActiveContext {
    Local,
    Remote(RemoteServer),
}

/// The unwrapped per-user vault key (ADR 0011 phase 3), held by the trusted local
/// server so it survives webview reloads. Zeroized on explicit lock, on logout,
/// and after `timeout` of inactivity (server-side enforcement — the whole point
/// of "lock": the key must actually leave RAM, not just the UI).
struct VaultKeyHolder {
    key: Option<zeroize::Zeroizing<[u8; 32]>>,
    last_active: std::time::Instant,
    timeout: Option<std::time::Duration>,
}

impl VaultKeyHolder {
    fn new() -> Self {
        Self {
            key: None,
            last_active: std::time::Instant::now(),
            timeout: None,
        }
    }

    fn unlock(&mut self, key: [u8; 32], timeout: Option<std::time::Duration>) {
        self.key = Some(zeroize::Zeroizing::new(key));
        self.timeout = timeout;
        self.last_active = std::time::Instant::now();
    }

    /// Zeroize the key if idle past the timeout; report whether still unlocked.
    fn check_expiry(&mut self) -> bool {
        if let Some(t) = self.timeout
            && self.key.is_some()
            && self.last_active.elapsed() > t
        {
            self.key = None; // Zeroizing drops → memory zeroized
        }
        self.key.is_some()
    }

    fn lock(&mut self) {
        self.key = None;
    }

    /// Fetch the key for use, refreshing the idle timer. `None` if locked/expired.
    fn get(&mut self) -> Option<[u8; 32]> {
        if !self.check_expiry() {
            return None;
        }
        self.last_active = std::time::Instant::now();
        self.key.as_ref().map(|k| **k)
    }
}

/// In-memory per-username login throttle: after `MAX_FAILURES` failures within
/// `WINDOW`, the account is locked for `LOCKOUT`. Resets on server restart
/// (acceptable — an attacker who can restart the server has bigger leverage).
///
/// The key is a username off an unauthenticated request, so two things are not
/// optional. It is REJECTED unless it could name an account at all — the same 1-64
/// characters registration enforces — and expired entries are swept on write, with a
/// hard cap behind that. Without either, anyone could grow this map until the process
/// died, one failed login at a time, and nothing would ever remove what they added.
///
/// What it does NOT do is throttle by address: one password tried against a thousand
/// usernames meets a fresh counter each time. The address it would need exists now
/// (`client_addr`, `trusted_proxies`), but keyed on it with nothing declared, every client
/// behind an undeclared proxy shares the proxy's address, and one sprayer would lock the
/// whole instance out. That default is a decision of its own, so this stays a roadmap item.
#[derive(Default)]
struct LoginLimiter {
    inner: std::sync::Mutex<HashMap<String, Attempt>>,
}

struct Attempt {
    failures: u32,
    window_start: std::time::Instant,
    locked_until: Option<std::time::Instant>,
    /// When this entry was last written. Eviction order, and it has to be "last seen"
    /// rather than "window start": an account actually under attack is touched over and
    /// over, so it must look RECENT, while each made-up name in a flood is touched once.
    last_seen: std::time::Instant,
}

impl LoginLimiter {
    const MAX_FAILURES: u32 = 5;
    const WINDOW: std::time::Duration = std::time::Duration::from_secs(60);
    const LOCKOUT: std::time::Duration = std::time::Duration::from_secs(60);
    /// Above this many tracked usernames, a write sweeps to make room. A real instance
    /// holds a handful of entries; this is only ever reached by someone trying names
    /// rather than passwords — which is password spraying, and which this limiter does
    /// NOT stop: it keys on the name, so a thousand names collect one failure each and
    /// nothing reaches MAX_FAILURES. Counting by address is the missing half (ADR 0026);
    /// the trusted-proxy setting it needed exists, and what it does on an instance that
    /// declares no proxy is still open — see the comment on the struct.
    const MAX_TRACKED: usize = 10_000;

    /// Whether this string could name an account, which is the only reason to remember
    /// it. Same bound as registration (`1-64`), so a name no account can have is not
    /// worth a map entry.
    fn trackable(username: &str) -> bool {
        !username.is_empty() && username.chars().count() <= 64
    }

    /// Seconds to wait if currently locked, else `None`.
    fn locked_for(&self, username: &str) -> Option<u64> {
        let map = self.inner.lock().unwrap();
        let until = map.get(username)?.locked_until?;
        until
            .checked_duration_since(std::time::Instant::now())
            .map(|d| d.as_secs() + 1)
    }

    fn record_failure(&self, username: &str) {
        if !Self::trackable(username) {
            return;
        }
        let now = std::time::Instant::now();
        let mut map = self.inner.lock().unwrap();
        // Make room, in two steps, and never by refusing to track a new name — that was
        // the first version of this and it was worse than no cap at all: flooding the map
        // with made-up names would then stop any real account from ever reaching its
        // lockout, which is disabling the defence rather than tripping it. A unit test
        // below holds that line.
        //
        // So: sweep what can no longer refuse anyone (window run out, no lockout left),
        // and if that was not enough, evict the least recently seen entry that is not
        // currently locked. A locked entry is the one doing work, so it is kept; an
        // account under attack is written to repeatedly, so it stays recent and survives
        // a flood of names touched once each.
        if map.len() >= Self::MAX_TRACKED && !map.contains_key(username) {
            map.retain(|_, a| {
                a.locked_until.is_some_and(|u| u > now)
                    || now.duration_since(a.window_start) <= Self::WINDOW
            });
            while map.len() >= Self::MAX_TRACKED {
                let victim = map
                    .iter()
                    .filter(|(_, a)| !a.locked_until.is_some_and(|u| u > now))
                    .min_by_key(|(_, a)| a.last_seen)
                    .map(|(k, _)| k.clone());
                match victim {
                    Some(k) => {
                        map.remove(&k);
                    }
                    // Every entry is actively locked out. That is MAX_TRACKED accounts
                    // under lockout at once, which is not a map-size problem any more.
                    None => return,
                }
            }
        }
        let a = map.entry(username.to_string()).or_insert(Attempt {
            failures: 0,
            window_start: now,
            locked_until: None,
            last_seen: now,
        });
        a.last_seen = now;
        if now.duration_since(a.window_start) > Self::WINDOW {
            a.failures = 0;
            a.window_start = now;
            a.locked_until = None;
        }
        a.failures += 1;
        if a.failures >= Self::MAX_FAILURES {
            a.locked_until = Some(now + Self::LOCKOUT);
        }
    }

    fn record_success(&self, username: &str) {
        self.inner.lock().unwrap().remove(username);
    }
}

/// In-memory fixed-window rate limit for self-service signup (`/api/server/register`): at most
/// `MAX` attempts per `WINDOW` per client address. The address is the socket peer, or — only
/// when that peer is a declared `trusted_proxies` entry — the client hop it forwarded
/// (`client_addr`, ADR 0026). It used to be the first `X-Forwarded-For` hop, unconditionally,
/// which a request writes itself: a fresh forged address per attempt never reached the cap.
/// Caps ALL attempts (incl. failed/dup, and invitation redemption, which is the same route),
/// so it also blunts account-enumeration probing. Resets on restart, like the login limiter.
#[derive(Default)]
struct RegisterLimiter {
    inner: std::sync::Mutex<HashMap<String, (u32, std::time::Instant)>>,
}

impl RegisterLimiter {
    const MAX: u32 = 10;
    const WINDOW: std::time::Duration = std::time::Duration::from_secs(600);
    /// Above this many tracked client keys, a new one makes room (`check_and_record`).
    const MAX_TRACKED: usize = 10_000;

    /// Records one attempt for `key`. Returns `Some(retry_after_secs)` if the key is already at the
    /// limit for the current window (the caller should 429), else `None`.
    fn check_and_record(&self, key: &str) -> Option<u64> {
        let now = std::time::Instant::now();
        let mut map = self.inner.lock().unwrap();
        // A new key makes room first, like `LoginLimiter`: the keys are addresses off
        // unauthenticated requests, so without this the map grows for as long as someone
        // keeps sending from new ones. Expired windows go first; if that is not enough,
        // the oldest window does, which is the one closest to expiring anyway.
        if !map.contains_key(key) && map.len() >= Self::MAX_TRACKED {
            map.retain(|_, (_, start)| now.duration_since(*start) <= Self::WINDOW);
            while map.len() >= Self::MAX_TRACKED {
                let Some(oldest) = map
                    .iter()
                    .min_by_key(|(_, (_, start))| *start)
                    .map(|(k, _)| k.clone())
                else {
                    break;
                };
                map.remove(&oldest);
            }
        }
        let e = map.entry(key.to_string()).or_insert((0, now));
        if now.duration_since(e.1) > Self::WINDOW {
            *e = (0, now);
        }
        if e.0 >= Self::MAX {
            let retry = Self::WINDOW
                .checked_sub(now.duration_since(e.1))
                .map(|d| d.as_secs() + 1)
                .unwrap_or(1);
            return Some(retry);
        }
        e.0 += 1;
        None
    }
}

/// The socket peer of a request, when it arrived over one. Present for every connection the
/// listeners accept (`serve*` attach it); absent for an in-process call such as a unit test.
fn peer_ip(extensions: &axum::http::Extensions) -> Option<std::net::IpAddr> {
    extensions
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .map(|c| c.0.ip())
}

/// A boolean env flag: returns `default` when unset, else off for `0/false/off/no`
/// (case-insensitive) and on for anything else. Used by the serve-surface flags.
fn env_flag(name: &str, default: bool) -> bool {
    match std::env::var(name) {
        Ok(v) => !matches!(
            v.trim().to_ascii_lowercase().as_str(),
            "0" | "false" | "off" | "no"
        ),
        Err(_) => default,
    }
}

impl ServerState {
    /// Open the vault at `db_path` and build the rite-core managers.
    pub async fn new(db_path: &std::path::Path) -> Result<Self> {
        let db = Database::new(db_path).await?;
        let auth = Arc::new(AuthManager::new(db.clone()));
        let connections = Arc::new(ConnectionsManager::new(db.clone(), auth.as_ref().clone()));
        let sessions = Arc::new(SessionManager::new(db.clone(), auth.as_ref().clone()));
        let (events_tx, _) = broadcast::channel(1024);
        let cert_pin = Arc::new(std::sync::Mutex::new(None));
        let tls_config = Arc::new(tls_pin::client_config(tls_pin::PinnedVerifier::new(
            cert_pin.clone(),
        )));
        let http_client = reqwest::Client::builder()
            .use_preconfigured_tls((*tls_config).clone())
            .build()
            .map_err(|e| anyhow::anyhow!("build http client: {e}"))?;
        let loaded = config::InstanceConfig::load()?;
        Self::apply_core_settings(&loaded);
        let trusted_proxies = Arc::new(Self::trusted_proxies_of(&loaded));
        Ok(Self {
            db,
            auth,
            connections,
            sessions,
            events_tx,
            token: None,
            accounts: false,
            local_disk: false,
            config: Arc::new(loaded),
            serve_admin: env_flag("RITE_SERVE_ADMIN", true),
            serve_webui: env_flag("RITE_SERVE_WEBUI", true),
            host_key: None,
            login_limiter: Arc::new(LoginLimiter::default()),
            register_limiter: Arc::new(RegisterLimiter::default()),
            trusted_proxies,
            tls: false,
            context: Arc::new(std::sync::Mutex::new(ActiveContext::Local)),
            remote_token: Arc::new(std::sync::Mutex::new(None)),
            http_client,
            cert_pin,
            tls_config,
            vault: Arc::new(std::sync::Mutex::new(VaultKeyHolder::new())),
            session_owners: Arc::new(std::sync::Mutex::new(HashMap::new())),
            probe_throttle: Arc::new(std::sync::Mutex::new(HashMap::new())),
            forward_owners: Arc::new(std::sync::Mutex::new(HashMap::new())),
            revocations: broadcast::channel(64).0,
            kbd_challenges: KbdRegistry::default(),
        })
    }

    /// Replace the loaded configuration. For tests and for callers that build their own.
    pub fn with_config(mut self, config: config::InstanceConfig) -> Self {
        Self::apply_core_settings(&config);
        self.config = Arc::new(config);
        self.trusted_proxies = Arc::new(Self::trusted_proxies_of(&self.config));
        self
    }

    /// The declared proxies, from a configuration the loader has already validated.
    fn trusted_proxies_of(config: &config::InstanceConfig) -> client_addr::TrustedProxies {
        client_addr::TrustedProxies::from_config(config.get("trusted_proxies"))
    }

    /// Settings `rite-core` reads without a request to hang them off.
    ///
    /// A connection's timeout is not asked for by anyone: it bounds a connect that is
    /// already under way, inside the crate that opens it. So the configured value is
    /// pushed down once, at start-up, rather than resolved per request like the settings
    /// below. There is no database fallback — this key is file and environment only, since
    /// no console field writes it.
    fn apply_core_settings(config: &config::InstanceConfig) {
        // Absent means the shipped bound, not "leave whatever was pushed last". The server
        // pushes once at start-up, so the two readings agree there — but a value that
        // outlived the configuration that set it is a stale setting, which is the whole
        // failure mode this ADR is about.
        rite_core::terminal::set_connect_timeout_secs(
            config
                .get("ssh_connect_timeout")
                .and_then(Value::as_u64)
                .unwrap_or(rite_core::terminal::DEFAULT_CONNECT_TIMEOUT_SECS),
        );
        // The host-key mode was declarable before this and did nothing: `rite-core` reads
        // that row from the table itself, and the configuration shadows the table instead
        // of writing to it. Reported as managed, shown locked in the console, and not
        // applied — on the one setting where that gap accepts an unknown host.
        rite_core::terminal::set_declared_host_key_mode(
            config
                .get("host_key_verification_mode")
                .and_then(Value::as_str),
        );
    }

    /// Read a boolean setting through ADR 0020's precedence: the configuration, then the
    /// database, then the shipped default.
    ///
    /// The database stores these as "1" / "0", and each key has always had its own default
    /// — `session_persistence` is on unless switched off, `allow_quick_ssh` is off unless
    /// switched on — so the caller passes the one that belongs to it.
    async fn setting_bool(&self, key: &str, default: bool) -> Result<bool, AppError> {
        if let Some(value) = self.config.get(key).and_then(Value::as_bool) {
            return Ok(value);
        }
        Ok(match self.db.get_setting(key).await?.as_deref() {
            Some("1") => true,
            Some("0") => false,
            _ => default,
        })
    }

    /// Read a text setting through the same precedence.
    async fn setting_text(&self, key: &str, default: &str) -> Result<String, AppError> {
        if let Some(value) = self.config.get(key).and_then(Value::as_str) {
            return Ok(value.to_string());
        }
        Ok(self
            .db
            .get_setting(key)
            .await?
            .unwrap_or_else(|| default.to_string()))
    }

    /// Read a policy through the same precedence. A configured policy is already complete
    /// and already validated — the loader merged it over the shipped defaults at start-up.
    async fn setting_policy(&self, key: &str) -> Result<Value, AppError> {
        if let Some(value) = self.config.get(key) {
            return Ok(value.clone());
        }
        let stored = self
            .db
            .get_setting(key)
            .await?
            .and_then(|s| serde_json::from_str::<Value>(&s).ok());
        Ok(stored.unwrap_or_else(|| config::policy_default(key)))
    }

    /// Enable the local-transport guard: API/WS then require this bearer token
    /// (loopback Host enforced too). Set by the desktop shell.
    pub fn with_token(mut self, token: impl Into<String>) -> Self {
        self.token = Some(Arc::new(token.into()));
        self
    }

    /// Serve this computer's disk: the desktop shell's own server, and nothing else.
    pub fn with_local_disk(mut self) -> Self {
        self.local_disk = true;
        self
    }

    /// Enable server mode (accounts + sessions, ADR 0010).
    pub fn with_accounts(mut self) -> Self {
        // Every program a shared instance starts inherits a working shell's environment
        // and none of the server's (`local_terminal::inherited_var_kept`).
        rite_core::local_terminal::set_shared_instance(true);
        self.accounts = true;
        self
    }

    /// Mark that rite-server terminates TLS itself (so it emits HSTS).
    pub fn with_tls(mut self) -> Self {
        self.tls = true;
        self
    }

    /// Record this server's own TLS leaf fingerprint (hex) for the admin console.
    pub fn with_host_key(mut self, fingerprint: String) -> Self {
        self.host_key = Some(Arc::new(fingerprint));
        self
    }

    /// A `SessionEvents` sink that broadcasts session output to WebSocket clients.
    fn events_sink(&self) -> Arc<WsSessionEvents> {
        Arc::new(WsSessionEvents::new(self.events_tx.clone()))
    }

    /// The events of a connection `user` opened. On an instance with accounts its
    /// host-key prompts carry the member's id, so only that member's sockets show them
    /// (`event_visible_to`): the dialog names a host and a fingerprint, and answering it
    /// is the member's own act (ADR 0021 addendum). Elsewhere there is one person and
    /// nothing to scope.
    fn events_for(&self, user: Option<&User>) -> Arc<WsSessionEvents> {
        let owner = if self.accounts {
            user.map(|u| u.id.clone())
        } else {
            None
        };
        Arc::new(WsSessionEvents::new(self.events_tx.clone()).with_owner(owner))
    }

    /// A keyboard-interactive prompt provider bound to the connecting user: it
    /// broadcasts challenges over the WS and awaits the answer they POST back.
    fn interactive_provider(
        &self,
        user: Option<&User>,
    ) -> Option<rite_core::events::SharedInteractive> {
        let owner = user
            .map(|u| u.id.clone())
            .unwrap_or_else(|| "local".to_string());
        // On an instance with accounts the challenge names its member, so only that
        // member's sockets show it (`event_visible_to`), as a host-key prompt does.
        let announce = self.accounts && user.is_some();
        Some(Arc::new(WsInteractiveAuth::new(
            self.events_tx.clone(),
            self.kbd_challenges.clone(),
            owner,
            announce,
        )))
    }

    /// The proxy HTTP client (pinned-TLS), for the vault-connection transform.
    pub(crate) fn http_client(&self) -> &reqwest::Client {
        &self.http_client
    }

    /// The active remote's session token, if any.
    pub(crate) fn remote_token(&self) -> Option<String> {
        self.remote_token.lock().unwrap().clone()
    }

    /// The active remote server, if the context is remote.
    fn remote_context(&self) -> Option<RemoteServer> {
        match &*self.context.lock().unwrap() {
            ActiveContext::Remote(s) => Some(s.clone()),
            ActiveContext::Local => None,
        }
    }

    /// The held vault key if currently unlocked (refreshes the idle timer).
    fn vault_key(&self) -> Option<[u8; 32]> {
        self.vault.lock().unwrap().get()
    }

    /// Record the owner of a freshly-created terminal session (accounts mode only;
    /// `user` is `None` in local/desktop mode, where sessions aren't scoped).
    fn record_session_owner(&self, session_id: &str, user: Option<&User>) {
        if let Some(u) = user {
            self.session_owners
                .lock()
                .unwrap()
                .insert(session_id.to_string(), u.id.clone());
        }
    }

    /// Record who opened a forward, and the collection it was proved to come from
    /// (accounts mode only, like `record_session_owner`).
    fn record_forward(&self, id: &str, user: Option<&User>, collection_id: Option<String>) {
        if let Some(u) = user {
            self.forward_owners.lock().unwrap().insert(
                id.to_string(),
                ForwardOwner {
                    user_id: u.id.clone(),
                    collection_id,
                },
            );
        }
    }

    /// Revoke an account's sessions in the database and everything live they opened:
    /// its `/ws` sockets, its terminals, SFTP sessions and forwards. `keep` is the caller's
    /// own token on a self-service password change, whose socket and work stay.
    ///
    /// Terminals, SFTP sessions and forwards are the account's, not a session's, so they go
    /// only when everything goes (`keep` is `None`): a disabled, deleted or reset account.
    async fn revoke_live(&self, user_id: &str, keep: Option<&str>) -> Result<(), AppError> {
        server_auth::revoke_user_sessions(self.db.pool(), user_id, keep).await?;
        let _ = self.revocations.send(Revocation {
            user_id: user_id.to_string(),
            keep: keep.map(str::to_string),
        });
        if keep.is_some() {
            return Ok(());
        }
        let terminals: Vec<String> = self
            .session_owners
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, owner)| owner.as_str() == user_id)
            .map(|(id, _)| id.clone())
            .collect();
        // The owner map holds SFTP sessions too (`sftp_api`), which `close_session` does
        // not know: an id it refuses is closed as one.
        for id in terminals {
            if self.sessions.close_session(&id).await.is_err() {
                self.sessions.close_sftp(&id).await;
            }
            self.forget_session(&id);
        }
        let forwards: Vec<String> = self
            .forward_owners
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, owner)| owner.user_id == user_id)
            .map(|(id, _)| id.clone())
            .collect();
        for id in forwards {
            let _ = self.sessions.stop_forward(&id).await;
            self.forward_owners.lock().unwrap().remove(&id);
        }
        Ok(())
    }

    /// Drop a closed session's ownership record.
    fn forget_session(&self, session_id: &str) {
        self.session_owners.lock().unwrap().remove(session_id);
    }

    /// May `user` drive/receive `session_id`? Local mode (no accounts): always yes
    /// (single implicit user). Accounts mode: only the recorded owner.
    fn owns_session(&self, session_id: &str, user: Option<&User>) -> bool {
        if !self.accounts {
            return true;
        }
        match user {
            Some(u) => self.session_owners.lock().unwrap().get(session_id) == Some(&u.id),
            None => false,
        }
    }
}

/// The authenticated user behind an optional `Extension` (present in accounts mode).
fn as_user(ext: &Option<Extension<Arc<User>>>) -> Option<&User> {
    ext.as_ref().map(|e| e.0.as_ref())
}

/// Whose `known_hosts` a request is checked against (ADR 0021, addendum).
///
/// A local vault is one person and has no account to name them, so it uses the literal
/// `LOCAL_OWNER`; a shared server uses the member's id. Before this, both used the same
/// rows: `host-key/accept` is not an admin route, so any member could promote a pending
/// key and every other member then reached that host without being asked once.
///
/// Member ids are uuids, so none of them can collide with the literal — held by a test,
/// because the whole separation rests on it.
fn host_key_owner(user: Option<&User>) -> String {
    user.map(|u| u.id.clone())
        .unwrap_or_else(|| rite_core::known_hosts::LOCAL_OWNER.to_string())
}

/// `/api/connections` now serves only a remote context (the ADR 0012 multiplexer).
/// A local vault keeps its machines in collections and uses `/api/local/*`
/// instead (ADR 0018), so reaching this branch means a caller is on the retired
/// path — say so plainly rather than half-working against a store nothing writes.
fn local_only() -> Response {
    (
        StatusCode::GONE,
        "local vaults use /api/local/collections (ADR 0018)",
    )
        .into_response()
}

/// A 403 response for a session the caller does not own.
fn not_your_session() -> Response {
    (StatusCode::FORBIDDEN, "not your session").into_response()
}

/// Whether a broadcast event should reach a given user's WebSocket (accounts mode
/// scoping). Session-scoped events (those carrying a `sessionId`) go only to the
/// owner, and so do host-key prompts, which carry the member as `ownerId`. An event with
/// neither still broadcasts — see the multi-user follow-up in product-model.md.
fn event_visible_to(
    accounts: bool,
    owners: &std::sync::Mutex<HashMap<String, String>>,
    user_id: Option<&str>,
    event_json: &str,
) -> bool {
    if !accounts {
        return true;
    }
    let Ok(value) = serde_json::from_str::<Value>(event_json) else {
        return true;
    };
    let payload = value.get("payload");
    // A host-key prompt names the member whose connection raised it.
    if let Some(owner) = payload
        .and_then(|p| p.get("ownerId"))
        .and_then(|o| o.as_str())
    {
        return Some(owner) == user_id;
    }
    match payload
        .and_then(|p| p.get("sessionId"))
        .and_then(|s| s.as_str())
    {
        Some(session_id) => owners.lock().unwrap().get(session_id).map(String::as_str) == user_id,
        None => true, // a non-session event with no owner — follow-up
    }
}

/// Build the HTTP/WebSocket router. The desktop shell and the standalone server
/// share it.
pub fn build_router(state: ServerState) -> Router {
    let router = Router::new()
        .route("/api/health", get(health))
        .route("/api/capabilities", get(capabilities))
        .route("/api/server/mode", get(server_mode))
        .route("/api/server/prelogin", post(server_prelogin))
        .route("/api/server/login", post(server_login))
        .route("/api/server/logout", post(server_logout))
        .route("/api/server/bootstrap", post(server_bootstrap))
        .route("/api/server/register", post(server_register))
        .route("/api/server/me", get(server_me))
        .route("/api/server/change-password", post(change_password))
        .route(
            "/api/admin/users",
            get(admin_list_users).post(admin_create_user),
        )
        .route("/api/admin/users/{id}", delete(admin_delete_user))
        .route("/api/admin/users/{id}/status", patch(admin_set_status))
        .route("/api/admin/users/{id}/role", patch(admin_set_role))
        .route("/api/admin/users/{id}/reset", post(admin_reset_user))
        .route("/api/admin/instance", patch(set_instance_name))
        .route(
            "/api/admin/session-persistence",
            patch(set_session_persistence),
        )
        .route("/api/admin/default-shell", patch(set_default_shell))
        .route("/api/admin/shell-choice", patch(set_shell_choice))
        .route("/api/admin/instance-shell", patch(set_instance_shell))
        .route(
            "/api/admin/instance-preconnect",
            patch(set_instance_preconnect),
        )
        .route("/api/admin/host-key-mode", patch(set_host_key_mode))
        .route("/api/admin/secret-storage", patch(set_secret_storage))
        .route("/api/admin/secret-reveal", patch(set_secret_reveal))
        .route("/api/admin/quick-ssh", patch(set_quick_ssh))
        .route("/api/admin/registration", patch(set_open_registration))
        .route("/api/admin/invitations", patch(set_allow_invitations))
        .route(
            "/api/admin/confirm-role-change",
            patch(set_confirm_role_change),
        )
        .route(
            "/api/admin/enrollment-tokens",
            get(admin_list_tokens).post(admin_create_token),
        )
        .route(
            "/api/admin/enrollment-tokens/{id}",
            delete(admin_revoke_token),
        )
        .route("/api/admin/collection-policy", patch(set_collection_policy))
        .route("/api/admin/healthcheck", patch(set_healthcheck))
        .route("/api/admin/dashboard-policy", patch(set_dashboard_policy))
        .route("/api/admin/agent-policy", patch(set_agent_policy))
        .route("/api/admin/layouts-policy", patch(set_layouts_policy))
        .route("/api/healthcheck/probe", post(healthcheck_probe))
        // Teams / RBAC (product-model.md). Org-admin manages teams (/api/admin/*,
        // guard-gated to admin); team management is per-team authorized in-handler.
        .route(
            "/api/admin/teams",
            get(admin_list_teams).post(admin_create_team),
        )
        .route("/api/admin/teams/{id}", delete(admin_delete_team))
        // Collections governance (admin): list all, force-delete, inspect + remove
        // members. No key needed (names stay encrypted); adding a member needs the
        // collection key, so it stays a member action.
        .route("/api/admin/collections", get(admin_list_collections))
        .route(
            "/api/admin/collections/{id}",
            delete(admin_delete_collection),
        )
        .route(
            "/api/admin/collections/{id}/members",
            get(admin_collection_members).patch(admin_add_collection_member),
        )
        .route(
            "/api/admin/collections/{id}/members/{userId}",
            delete(admin_remove_collection_member),
        )
        // Admin-group escrow (ADR 0016 split-key): the group X25519 keypair (versioned
        // by epoch) whose private key is sealed to each admin, so admins can read
        // collection names + govern rosters without ever holding item keys.
        .route(
            "/api/admin/group-key",
            get(admin_group_key_ep).post(set_admin_group_ep),
        )
        .route(
            "/api/admin/group-grant",
            get(admin_group_grant_ep).post(add_admin_group_grant_ep),
        )
        .route("/api/admin/admins", get(admin_list_admins_ep))
        .route(
            "/api/admin/collections/{id}/escrow",
            patch(admin_set_escrow_ep),
        )
        .route("/api/teams", get(my_teams))
        .route(
            "/api/teams/{id}/members",
            get(team_members).post(add_team_member),
        )
        .route(
            "/api/teams/{id}/members/{userId}",
            delete(remove_team_member),
        )
        // Collections (ADR 0016): the sharing primitive. Members hold the sealed
        // collection key; roles (owner/editor/viewer) gate manage vs write. The
        // server stores only opaque blobs (names + items encrypted).
        .route("/api/directory", get(directory_ep))
        // The Admin-group PUBLIC key (member-readable — it is public): a creator seals
        // a new collection's metaKey to it so admins can later read the name.
        .route("/api/collections/group-key", get(collections_group_key_ep))
        .route(
            "/api/collections",
            get(my_collections).post(create_collection_ep),
        )
        .route(
            "/api/collections/{id}",
            patch(update_collection_ep).delete(delete_collection_ep),
        )
        .route(
            "/api/collections/{id}/members",
            get(collection_members_ep).post(add_collection_member_ep),
        )
        .route(
            "/api/collections/{id}/members/{userId}",
            patch(set_collection_role_ep).delete(remove_collection_member_ep),
        )
        .route(
            "/api/collections/{id}/items",
            get(collection_items_ep).post(create_collection_item_ep),
        )
        .route(
            "/api/collections/{id}/items/{itemId}",
            put(update_collection_item_ep).delete(delete_collection_item_ep),
        )
        // The collection Board (ADR 0016): one members-only blob of cards. Read comes
        // inline with `mine()`; this write endpoint sets/clears it (editor+).
        .route("/api/collections/{id}/board", put(set_collection_board_ep))
        // Offer-to-team discovery (ADR 0016): owner offers a collection to a team; members
        // of that team see the plaintext label and can request access.
        .route("/api/collections/offered", get(offered_collections_ep))
        .route(
            "/api/collections/{id}/offer",
            put(set_collection_offer_ep).delete(clear_collection_offer_ep),
        )
        // Access requests: a discovering member requests; an owner/editor grants (re-seal,
        // via the member endpoint) or dismisses. The inbox lists what the caller can grant.
        .route("/api/collections/requests", get(incoming_requests_ep))
        .route(
            "/api/collections/{id}/request",
            post(request_access_ep).delete(resolve_access_request_ep),
        )
        .route("/api/context", get(get_context))
        .route("/api/context/servers", post(add_server))
        .route(
            "/api/context/servers/{id}",
            delete(remove_server).patch(update_server),
        )
        .route("/api/context/servers/{id}/pin", post(pin_server))
        .route("/api/context/servers/{id}/icon", post(set_server_icon))
        .route("/api/context/probe", post(probe_remote))
        .route("/api/context/active", post(set_active_context))
        // Local-only vault-key control plane (ADR 0011): the webview posts the
        // unwrapped user key here after login; the local server holds it.
        .route("/api/context/vault/unlock", post(vault_unlock))
        .route("/api/context/vault/status", get(vault_status))
        .route("/api/context/vault/lock", post(vault_lock))
        .route("/api/auth/first-run", get(first_run))
        .route("/api/auth/locked", get(locked))
        .route("/api/auth/unlock", post(unlock))
        .route("/api/auth/setup", post(setup))
        .route("/api/auth/lock", post(lock))
        .route("/api/auth/reset", post(reset))
        .route(
            "/api/auth/change-master-password",
            post(change_master_password_local),
        )
        .route("/api/auth/validate-password", post(validate_password))
        .route("/api/settings", get(settings))
        .route("/api/settings/{key}", get(get_setting).put(set_setting))
        // Layouts (docs/LAYOUTS.md): what opens when you sit down.
        .route("/api/layouts", get(get_layouts).put(put_layouts))
        .route("/api/marks", get(get_marks).put(put_marks))
        .route("/api/snippets", get(get_snippets).put(put_snippets))
        // Local-vault collections (ADR 0018): collections, their machines and their
        // boards, all decrypted in rite-core with the master key. Plaintext over
        // loopback to the local webview, which never receives credentials — the
        // server-side `/api/collections/*` routes are the zero-knowledge ones,
        // where the client holds the keys and these blobs stay opaque.
        .route(
            "/api/local/collections",
            get(local_list_collections).post(local_create_collection),
        )
        .route(
            "/api/local/collections/{id}",
            put(local_update_collection).delete(local_delete_collection),
        )
        .route(
            "/api/local/collections/{id}/machines",
            get(local_list_machines).post(local_create_machine),
        )
        .route(
            "/api/local/collections/{id}/machines/{item}",
            put(local_update_machine).delete(local_delete_machine),
        )
        .route(
            "/api/local/collections/{id}/machines/{item}/secret",
            get(local_reveal_machine_secret),
        )
        .route(
            "/api/local/collections/{id}/board",
            get(local_get_board).put(local_set_board),
        )
        .route(
            "/api/connections",
            get(get_connections).post(create_connection),
        )
        .route(
            "/api/connections/{id}",
            put(update_connection).delete(delete_connection),
        )
        // Per-user zero-knowledge connection store (ADR 0011): opaque ciphertext
        // blobs, scoped to the authenticated user; the server never reads them.
        .route(
            "/api/vault/connections",
            get(vault_list_connections).post(vault_create_connection),
        )
        .route(
            "/api/vault/connections/{id}",
            put(vault_update_connection).delete(vault_delete_connection),
        )
        .route("/api/user/library", get(get_library).put(set_library))
        .route(
            "/api/user/layouts",
            get(get_user_layouts).put(set_user_layouts),
        )
        .route("/api/user/marks", get(get_user_marks).put(set_user_marks))
        .route(
            "/api/user/snippets",
            get(get_user_snippets).put(set_user_snippets),
        )
        .route("/api/ssh-config/default-path", get(default_ssh_config_path))
        .route("/api/ssh-config/parse", post(parse_ssh_config))
        .route("/api/ssh/host-key/accept", post(accept_host_key))
        .route("/api/ssh/host-key/reject", post(reject_host_key))
        .route(
            "/api/ssh/host-keys",
            get(list_host_keys).delete(forget_host_key),
        )
        .route("/api/ssh/agent-identities", get(agent_identities))
        .route(
            "/api/ssh/kbd-interactive/respond",
            post(kbd_interactive_respond),
        )
        .route("/api/shells", post(installed_shells))
        .route("/api/terminal", get(list_sessions))
        .route("/api/terminal/ssh", post(connect_ssh))
        .route("/api/terminal/quick-ssh", post(quick_ssh))
        .route("/api/terminal/exec", post(machine_exec))
        .route("/api/terminal/exec-quick", post(machine_exec_quick))
        // Agent discovery (ADR 0022 §4). The same transport as the two above and its own
        // gate, because allowing `docker ps` is not the same decision as allowing a home
        // directory to be enumerated.
        .route("/api/agents/probe", post(agent_probe))
        .route("/api/agents/probe-quick", post(agent_probe_quick))
        .route("/api/agents/probe-local", post(agent_probe_local))
        // The other half of the manager: a conversation REMOVED rather than listed. Same
        // transport, same gate, a name of its own — a route called `probe` that runs `rm`
        // is a lie to whoever reads a log or this router.
        .route("/api/agents/manage", post(agent_manage))
        .route("/api/agents/manage-quick", post(agent_manage_quick))
        .route("/api/agents/manage-local", post(agent_manage_local))
        // The instance vocabulary (ADR 0016's label scopes). READ by anyone who got this
        // far, because every member needs the words; WRITTEN under `/api/admin`, which is
        // where the role check lives — and which passes on a local vault, because there
        // the caller past the loopback token IS the owner (ADR 0009, ADR 0018).
        .route("/api/labels", get(get_labels))
        .route("/api/admin/labels", put(set_labels))
        .route("/api/terminal/local", post(create_local))
        // SFTP and the client's own files (ADR 0034).
        .route("/api/sftp/open", post(sftp_api::open))
        .route("/api/sftp/open-quick", post(sftp_api::open_quick))
        .route("/api/sftp/{id}", delete(sftp_api::close))
        .route("/api/sftp/{id}/list", get(sftp_api::list))
        .route("/api/sftp/{id}/download", get(sftp_api::download))
        .route(
            "/api/sftp/{id}/download-ticket",
            post(sftp_api::download_ticket),
        )
        .route("/api/sftp/{id}/fetch", get(sftp_api::fetch))
        .route("/api/sftp/{id}/upload", put(sftp_api::upload))
        .route("/api/sftp/{id}/mkdir", post(sftp_api::mkdir))
        .route("/api/sftp/{id}/rename", post(sftp_api::rename))
        .route("/api/sftp/{id}/chmod", post(sftp_api::chmod))
        .route("/api/sftp/{id}/touch", post(sftp_api::touch))
        .route("/api/sftp/{id}/delete", post(sftp_api::remove))
        .route("/api/files/local/list", get(sftp_api::local_list))
        .route("/api/files/local/mkdir", post(sftp_api::local_mkdir))
        .route("/api/files/local/rename", post(sftp_api::local_rename))
        .route("/api/files/local/chmod", post(sftp_api::local_chmod))
        .route("/api/files/local/touch", post(sftp_api::local_touch))
        .route("/api/files/local/delete", post(sftp_api::local_remove))
        .route(
            "/api/transfers",
            post(transfers::start).get(transfers::list),
        )
        .route("/api/transfers/{id}", delete(transfers::cancel))
        .route("/api/terminal/preconnect", post(run_preconnect))
        .route("/api/forwards", get(list_forwards).post(start_forward))
        .route("/api/forwards/quick", post(start_quick_forward))
        .route("/api/forwards/{id}", delete(stop_forward))
        .route("/api/terminal/{id}/input", post(send_input))
        .route("/api/terminal/{id}/claim", post(claim))
        .route("/api/terminal/{id}/resize", post(resize))
        .route("/api/terminal/{id}", delete(close))
        .route("/ws", get(ws_handler));

    // RITE_WEB_DIR (dev harness) serves the frontend from disk so it can be
    // rebuilt without recompiling the server; default is the compile-time embed.
    let router = match std::env::var("RITE_WEB_DIR") {
        Ok(dir) if !dir.is_empty() => {
            let base = std::path::PathBuf::from(dir);
            router.fallback(move |uri| assets::dir_handler(base.clone(), uri))
        }
        _ => router.fallback(assets::static_handler),
    };

    router
        .layer(middleware::from_fn_with_state(state.clone(), guard))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            security_headers,
        ))
        .with_state(state)
}

/// Defence-in-depth response headers on every response. Adds HSTS only when
/// rite-server terminates TLS itself (behind a proxy, the proxy owns HSTS).
async fn security_headers(State(state): State<ServerState>, req: Request, next: Next) -> Response {
    let mut res = next.run(req).await;
    let h = res.headers_mut();
    h.insert(
        "X-Content-Type-Options",
        HeaderValue::from_static("nosniff"),
    );
    h.insert("X-Frame-Options", HeaderValue::from_static("DENY"));
    h.insert("Referrer-Policy", HeaderValue::from_static("no-referrer"));
    // Strict CSP — the frontend is fully self-contained (ADR 0012 §5 hardening). The
    // desktop window (`token` set) gets the same policy: the wry shell's init script is a
    // user script, which a page's CSP does not govern, and its socket is named outright
    // since WebKitGTK has not always matched a `ws:` URL against 'self'.
    h.insert(
        "Content-Security-Policy",
        content_security_policy(state.token.is_some(), bench_evaluates()),
    );
    if state.tls {
        h.insert(
            "Strict-Transport-Security",
            HeaderValue::from_static("max-age=31536000; includeSubDomains"),
        );
    }
    res
}

/// `RITE_E2E_ALLOW_EVAL=1`: the desktop bench (`e2e/desktop-bench`) drives the real window
/// by evaluating expressions in the page, which only `'unsafe-eval'` permits. Read once;
/// set by nothing but the bench.
fn bench_evaluates() -> bool {
    static ON: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ON.get_or_init(|| std::env::var("RITE_E2E_ALLOW_EVAL").is_ok_and(|v| v == "1"))
}

/// The page's Content-Security-Policy, for a browser or for the desktop window, the latter
/// with `'unsafe-eval'` under the desktop bench alone.
fn content_security_policy(desktop: bool, bench: bool) -> HeaderValue {
    HeaderValue::from_static(if desktop && bench {
        "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval'; \
         style-src 'self' 'unsafe-inline'; img-src 'self' data:; \
         font-src 'self' data:; connect-src 'self' ws://127.0.0.1:*; object-src 'none'; \
         base-uri 'self'; frame-ancestors 'none'; form-action 'self'"
    } else if desktop {
        "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; \
         style-src 'self' 'unsafe-inline'; img-src 'self' data:; \
         font-src 'self' data:; connect-src 'self' ws://127.0.0.1:*; object-src 'none'; \
         base-uri 'self'; frame-ancestors 'none'; form-action 'self'"
    } else {
        "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; \
         style-src 'self' 'unsafe-inline'; img-src 'self' data:; \
         font-src 'self' data:; connect-src 'self'; object-src 'none'; \
         base-uri 'self'; frame-ancestors 'none'"
    })
}

/// Bind `addr`, report the bound port (useful when `addr` uses port 0), then
/// serve forever. The desktop shell uses this to learn the random local port for
/// its webview.
pub async fn serve(state: ServerState, addr: &str, on_bound: impl FnOnce(u16)) -> Result<()> {
    serve_with_shutdown(state, addr, on_bound, std::future::pending::<()>()).await
}

/// Like [`serve`], but stops gracefully once `shutdown` resolves. The desktop shell
/// (ADR 0014 in-place context switch) fires this to tear a window's server down so
/// the dropped [`ServerState`] zeroizes the vault key — i.e. the previous vault locks.
pub async fn serve_with_shutdown(
    state: ServerState,
    addr: &str,
    on_bound: impl FnOnce(u16),
    shutdown: impl std::future::Future<Output = ()> + Send + 'static,
) -> Result<()> {
    let listener = tokio::net::TcpListener::bind(addr).await?;
    on_bound(listener.local_addr()?.port());
    // The peer address rides along for the one place that keys on it (`client_addr`).
    axum::serve(
        listener,
        build_router(state).into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown)
    .await?;
    Ok(())
}

/// Serve over TLS (rustls) with PEM cert/key files. For the standalone server;
/// the loopback desktop client never needs TLS. Sets HSTS via `with_tls`.
pub async fn serve_tls(
    state: ServerState,
    addr: &str,
    cert: &std::path::Path,
    key: &std::path::Path,
) -> Result<()> {
    let config = axum_server::tls_rustls::RustlsConfig::from_pem_file(cert, key).await?;
    let socket: std::net::SocketAddr = addr.parse()?;
    // Compute our own leaf fingerprint so the admin console can publish it for pinning.
    let mut state = state.with_tls();
    if let Some(fp) = leaf_fingerprint_from_pem(cert) {
        state = state.with_host_key(fp);
    }
    axum_server::bind_rustls(socket, config)
        .serve(build_router(state).into_make_service_with_connect_info::<std::net::SocketAddr>())
        .await?;
    Ok(())
}

/// The SHA-256 fingerprint (hex) of the first certificate in a PEM file, matching the
/// TOFU pin format (ADR 0012). Returns `None` if the file can't be read or parsed.
fn leaf_fingerprint_from_pem(path: &std::path::Path) -> Option<String> {
    use base64::Engine;
    let pem = std::fs::read_to_string(path).ok()?;
    let begin = "-----BEGIN CERTIFICATE-----";
    let end = "-----END CERTIFICATE-----";
    let start = pem.find(begin)? + begin.len();
    let stop = pem[start..].find(end)? + start;
    let b64: String = pem[start..stop]
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    let der = base64::engine::general_purpose::STANDARD.decode(b64).ok()?;
    Some(tls_pin::cert_fingerprint(
        &rustls_pki_types::CertificateDer::from(der),
    ))
}

/// ADR 0009 local-transport guard. When a token is configured (local desktop
/// shell), API and WebSocket requests must come from a loopback Host and carry
/// the bearer token (query param `token` for `/ws`, since browsers can't set
/// WebSocket headers). Static assets and dev/container mode (no token) pass
/// through. Defends the loopback port against DNS rebinding and other local
/// processes.
async fn guard(State(state): State<ServerState>, mut req: Request, next: Next) -> Response {
    let path = req.uri().path().to_string();
    let is_api = path.starts_with("/api") || path == "/ws";

    // Local desktop shell (ADR 0009): loopback Host + launch token.
    if is_api && let Some(token) = state.token.as_deref() {
        if !host_is_loopback(&req) {
            return (StatusCode::FORBIDDEN, "non-loopback host rejected").into_response();
        }
        if extract_token(&req).as_deref() != Some(token) {
            return (StatusCode::UNAUTHORIZED, "missing or invalid token").into_response();
        }
    }

    // No authentication at all (a dev server, `main` refuses to bind it anywhere but
    // loopback): the Host still has to name loopback, or a DNS-rebound page on any site
    // the user visits could drive this API from their browser.
    if is_api && !state.accounts && state.token.is_none() && !host_is_loopback(&req) {
        return (StatusCode::FORBIDDEN, "non-loopback host rejected").into_response();
    }

    // Reject cross-site WebSocket upgrades in server mode (ADR 0012 §5 hardening;
    // the bearer token already gates it — this is defence in depth).
    if path == "/ws" && state.accounts && !ws_origin_same(&req) {
        return (StatusCode::FORBIDDEN, "cross-origin websocket rejected").into_response();
    }

    // The multiplexer's control plane is refused on a deployed instance (#394). Here
    // rather than in each handler: seven routes write it, and a condition repeated seven
    // times is a condition forgotten once. BEFORE the session check, because the answer
    // does not depend on who is asking — and `/api/server/mode` is public, so a refusal
    // tells an anonymous caller nothing it could not already read.
    if is_api && state.accounts && writes_the_multiplexer_control_plane(&path, req.method()) {
        return (
            StatusCode::FORBIDDEN,
            "a deployed instance holds no remote context",
        )
            .into_response();
    }

    // `/api/auth/*` is a LOCAL vault's master-password control plane: set it up, unlock,
    // lock, change it — and `reset`, which wipes the database. On a shared server none of
    // it belongs to anyone: `reset` wiped every account, after which `/api/server/bootstrap`
    // made whoever asked next the administrator. Refused for everybody, before the session
    // check, because the answer does not depend on who asks.
    if is_api && state.accounts && is_local_vault_auth(&path) {
        return (
            StatusCode::GONE,
            "this is a shared server; /api/auth/* is a local vault's own control plane",
        )
            .into_response();
    }

    // Shared server (ADR 0010): a valid session is required, except for the
    // public auth endpoints (prelogin/login/bootstrap/logout/mode) and health.
    if is_api && state.accounts && !is_public_server_path(&path) && !is_ticket_fetch(&path) {
        let user = match extract_token(&req) {
            Some(token) => {
                match rite_core::server_auth::validate_session(state.db.pool(), &token).await {
                    Ok(Some(user)) => user,
                    Ok(None) => {
                        return (StatusCode::UNAUTHORIZED, "invalid or expired session")
                            .into_response();
                    }
                    Err(e) => return AppError(e).into_response(),
                }
            }
            None => return (StatusCode::UNAUTHORIZED, "authentication required").into_response(),
        };
        // Admin endpoints require the admin role — except org management (teams, users, enrollment
        // tokens), which a `manager` may also reach. Everything else under /api/admin (instance
        // config, collection oversight/escrow, group keys) stays admin-only.
        if path.starts_with("/api/admin") {
            // Compared segment by segment, not by bare prefix: `starts_with` on
            // "/api/admin/users" also matches "/api/admin/users-export", so a route added
            // later with a name that merely BEGINS like one of these would have been handed
            // to managers without anyone deciding that. The admin case fails closed and
            // needs no list; this one opens a door, so it names its three doors exactly.
            let org = ["teams", "users", "enrollment-tokens"].iter().any(|seg| {
                path.strip_prefix("/api/admin/")
                    .is_some_and(|rest| rest == *seg || rest.starts_with(&format!("{seg}/")))
            });
            let allowed = user.role == Role::Admin || (org && user.role == Role::Manager);
            if !allowed {
                return (StatusCode::FORBIDDEN, "insufficient role").into_response();
            }
        }
        // A local vault is one person's own machine (ADR 0018), and a shared server is not
        // that. These routes were reachable by any session here and failed only because
        // `master_key` had nothing to give — a 500 held up by the deployment rather than by
        // the code, on a family of routes that now includes reading a stored secret. Say no
        // instead, so the answer is a property of the server and not of its vault's state.
        if path.starts_with("/api/local") {
            return (
                StatusCode::GONE,
                "this is a shared server; /api/local/* is a local vault's own store",
            )
                .into_response();
        }
        req.extensions_mut().insert(Arc::new(user));
        if let Some(token) = extract_token(&req) {
            req.extensions_mut().insert(SessionToken(token));
        }
    }

    // Multiplexer (ADR 0012): when a remote context is active, proxy /api/* to it
    // (except the local /api/context/* control plane and /api/health for the
    // harness). `/api/connections` is handled locally instead — the vault-conn
    // transform (ADR 0011) decrypts the remote's ciphertext blobs there. /ws is
    // proxied separately in ws_handler.
    if is_api
        && path != "/ws"
        && path != "/api/health"
        && !path.starts_with("/api/context")
        && !path.starts_with("/api/connections")
    {
        let active = { state.context.lock().unwrap().clone() };
        if let ActiveContext::Remote(server) = active
            && !served_locally(&state, &path).await
        {
            return proxy_to_remote(&state, &server, req).await;
        }
    }

    next.run(req).await
}

/// Whether a request WRITES the multiplexer's control plane, which only a client with a
/// machine of its own may do (#394).
///
/// `/api/context/*` carried no role check and no accounts check, so on a deployed instance
/// any authenticated member could add a remote server to the roster and make it the active
/// context — for the whole server, not for themselves. With `ActiveContext::Remote` set
/// there, every member's `/api/*` is proxied to a host one member chose under the single
/// stored `remote_token`, and `ws_handler` takes the `merge_ws` branch before the
/// `event_visible_to` scoping, so local events fan out unscoped.
///
/// Refused outright rather than gated on the admin role, because the reason is not
/// seniority: a deployed instance has no machine of its own to multiplex from. ADR 0012
/// built this for the desktop's in-process server, where the only principal is the person
/// at the keyboard, and ADR 0031 settled that the multiplexer belongs to a client that
/// owns a machine. An administrator pointing a shared instance at a remote would be the
/// same unscoped fan-out, decided by one person for everyone.
///
/// READS STAY OPEN. The web UI asks which context is active and is answered `local`, which
/// is the truth and tells it nothing it did not already know. `syncLocalVault` in the
/// frontend already handles the control plane being absent — it only hands the key over
/// when the active context is NOT local, and catches a refusal with *"not a
/// multiplexer"* — so nothing an official client does reaches this on a deployed instance.
///
/// The vault key handoff is refused with the rest, for the same reason read the other way:
/// ADR 0011 has the unwrapped key going to the TRUSTED LOCAL server. A deployed instance
/// accepting it would hold a member's key and break zero-knowledge for that member, and
/// nothing on a deployed instance ever offers it one.
/// The prefix is compared loosely, unlike `/api/admin` a few lines up, and for the
/// opposite reason: a loose match there hands a door to managers, a loose match here
/// refuses one. Fail-closed is the safe direction for a refusal, so a route named like this
/// one and meant to be reachable has to be excluded deliberately.
fn writes_the_multiplexer_control_plane(path: &str, method: &Method) -> bool {
    path.starts_with("/api/context") && method != Method::GET
}

/// The local vault's master-password routes (`/api/auth` and below). Segment-matched, so a
/// route that merely begins like it is not swept in by accident.
fn is_local_vault_auth(path: &str) -> bool {
    path == "/api/auth" || path.starts_with("/api/auth/")
}

/// In a remote context, decide whether a `/api/terminal/*` request is handled by
/// the LOCAL server (client-execute) rather than proxied (ADR 0011 §4):
/// - `ssh` / `quick-ssh` creates open SSH locally from the client's network;
/// - `local` opens a shell on THIS machine (ADR 0031);
/// - a control request (`/{id}/…`) is local iff we own that session;
/// - the session list is proxied: it is the instance's roster, not ours.
///
/// `local` used to be proxied, so pressing Terminal on the desktop in a server context
/// opened a shell inside the instance. It read as deliberate because it was — but the rule
/// keys on the CONTEXT and never on what the client is, and a browser is the only client
/// with no machine of its own. The desktop inherited a reading that was only ever true for
/// the web UI.
///
/// What settles it is which capability contains the other: from a local terminal the
/// instance's host is reachable by adding it as a machine and connecting over SSH, which
/// already runs from the client. From the instance's shell, the user's own machine is
/// unreachable by any route. A browser user is untouched — a deployed server never holds a
/// remote context, so this function only ever runs in the desktop's in-process server.
async fn served_locally(state: &ServerState, path: &str) -> bool {
    // Which shells exist is a question about THIS filesystem, and after ADR 0031 the shell
    // runs here — so asking the instance would list another computer's programs. It was
    // proxied, which is why a desktop client in a server context saw the instance's shells
    // (or none) and could not choose its own.
    if path == "/api/shells" {
        return true;
    }
    // This table is THIS machine's and THIS vault's: auto-lock, clipboard clearing, SSH
    // keep-alive, the host-key mode, the default shell. None of it is an instance's to
    // supply to a client that runs its own processes.
    //
    // Proxied, it let a remote name the program the desktop executes locally. The chain
    // was real, not theoretical: a remote reports `accounts: false` in `/api/server/mode`
    // (the shape of any rite-server started without RITE_ACCOUNTS), so the client stops
    // reading device storage and fetches this table — from the remote; it hands back a
    // `default_shell`; and since ADR 0031 made `/api/terminal/local` local, this server
    // spawns that path, as this user, on this machine. `host_key_verification_mode` rode
    // the same route, so a remote could also have answered "accept" and turned off the
    // TOFU refusal for the client's own SSH connections.
    //
    // The instance's own policy is unaffected: an administrator writes these through
    // `/api/admin/*` (see ADMIN_ROUTE_SETTINGS), which is where the console reads and
    // writes them, and a browser talks to its instance directly with no proxy in the path.
    if path == "/api/settings" || path.starts_with("/api/settings/") {
        return true;
    }
    // The local vault's master password is THIS machine's. Proxied, an unlock or a reset
    // meant for the desktop's own vault went to the instance — which refuses the whole
    // family now, but a remote that predates that would have acted on it.
    if is_local_vault_auth(path) {
        return true;
    }
    // The layouts file, the marks and the snippets of `/api/{layouts,marks,snippets}` are
    // this machine's: its file, its vault. An account keeps its own at `/api/user/*`,
    // which stays proxied. Proxied, a remote answering `accounts: false` in its mode
    // supplied the "file" the client then opened at start-up, each pane's command run in a
    // terminal on this machine.
    if path == "/api/layouts" || path == "/api/marks" || path == "/api/snippets" {
        return true;
    }
    // This machine's SSH config and SSH agent are read where they are: a shared server
    // refuses both, and proxied, the desktop would have asked the instance about its own.
    if path.starts_with("/api/ssh-config/") || path == "/api/ssh/agent-identities" {
        return true;
    }
    // Agent discovery is client-execute too (ADR 0011 §4): a desktop client probes from
    // its own network position, with its own vault, so this never reaches the instance.
    // Which is also why `agent_policy.clients` is policy the client obeys rather than
    // something this server could enforce.
    if path == "/api/agents/probe"
        || path == "/api/agents/probe-quick"
        || path == "/api/agents/probe-local"
        || path == "/api/agents/manage"
        || path == "/api/agents/manage-quick"
        || path == "/api/agents/manage-local"
    {
        return true;
    }
    // Host-key trust is the client's when the client connects (ADR 0021 addendum, ADR 0011
    // §4): a saved machine opened in a remote context verifies against THIS machine's
    // known hosts, so the dialog's answer, the list and the forgetting all have to land
    // here. Proxied, Trust promoted nothing — the pending key was on this side — and
    // Settings listed the instance's hosts, which no connection from here consults.
    if path == "/api/ssh/host-key/accept"
        || path == "/api/ssh/host-key/reject"
        || path == "/api/ssh/host-keys"
    {
        return true;
    }
    // A keyboard-interactive answer (2FA, PAM) goes where the challenge waits, and a
    // connection opened from here waits here. Proxied, the code went to the instance, which
    // held no such challenge, and the connect here timed out after two minutes.
    if path == "/api/ssh/kbd-interactive/respond" {
        return true;
    }
    // SFTP opens where SSH opens (ADR 0034 §3): from the client, with the client's vault.
    // A session this server holds is driven here; one it does not hold is not its own.
    if let Some(rest) = path.strip_prefix("/api/sftp") {
        return match rest {
            "/open" | "/open-quick" => true,
            _ => {
                let id = rest.trim_start_matches('/').split('/').next().unwrap_or("");
                !id.is_empty() && state.sessions.has_sftp(id).await
            }
        };
    }
    // The client's own disk, and copies that touch it or relay between machines, are the
    // client's (ADR 0034 §2, §5): never the instance's.
    if path.starts_with("/api/files/")
        || path == "/api/transfers"
        || path.starts_with("/api/transfers/")
    {
        return true;
    }
    let Some(rest) = path.strip_prefix("/api/terminal") else {
        return false;
    };
    match rest {
        // `preconnect` is the client's hook (ADR 0031): it prepares a connection that
        // leaves from here, so it runs here.
        "/ssh" | "/quick-ssh" | "/exec" | "/exec-quick" | "/local" | "/preconnect" => true,
        "" | "/" => false,
        _ => {
            let id = rest.trim_start_matches('/').split('/').next().unwrap_or("");
            !id.is_empty() && state.sessions.has_session(id).await
        }
    }
}

/// Reverse-proxy one request to the active remote (ADR 0012). Injects the stored
/// remote session token; captures it from a login/bootstrap response and rewrites
/// it to a placeholder so the real token never reaches the webview.
async fn proxy_to_remote(state: &ServerState, server: &RemoteServer, req: Request) -> Response {
    let path = req.uri().path().to_string();
    let query = req
        .uri()
        .query()
        .map(|q| format!("?{q}"))
        .unwrap_or_default();
    let target = format!("{}{}{}", server.url, path, query);
    let method = req.method().clone();
    let content_type = req.headers().get(header::CONTENT_TYPE).cloned();

    let body = match axum::body::to_bytes(req.into_body(), 16 * 1024 * 1024).await {
        Ok(b) => b,
        Err(_) => return (StatusCode::BAD_REQUEST, "request body too large").into_response(),
    };

    // login/bootstrap/register all return a fresh session token to capture for the mux.
    let is_login = path == "/api/server/login"
        || path == "/api/server/bootstrap"
        || path == "/api/server/register";

    let mut rb = state
        .http_client
        .request(method, &target)
        .body(body.to_vec());
    if let Some(ct) = content_type {
        rb = rb.header(header::CONTENT_TYPE, ct);
    }
    // Authenticate to the remote with its session token (never for login itself).
    if !is_login && let Some(tok) = state.remote_token.lock().unwrap().clone() {
        rb = rb.header(header::AUTHORIZATION, format!("Bearer {tok}"));
    }

    let resp = match rb.send().await {
        Ok(r) => r,
        Err(e) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "error": format!("remote unreachable: {e}") })),
            )
                .into_response();
        }
    };

    let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let resp_ct = resp.headers().get(header::CONTENT_TYPE).cloned();
    let bytes = resp.bytes().await.unwrap_or_default();

    // Capture the remote token on a successful login/bootstrap; hide the real one.
    let out = if is_login && status.is_success() {
        match serde_json::from_slice::<Value>(&bytes) {
            Ok(mut v) => {
                if let Some(tok) = v.get("token").and_then(|t| t.as_str()) {
                    *state.remote_token.lock().unwrap() = Some(tok.to_string());
                }
                if let Some(obj) = v.as_object_mut() {
                    obj.insert("token".into(), json!("proxied"));
                }
                serde_json::to_vec(&v).unwrap_or_else(|_| bytes.to_vec())
            }
            Err(_) => bytes.to_vec(),
        }
    } else {
        bytes.to_vec()
    };

    if path == "/api/server/logout" {
        *state.remote_token.lock().unwrap() = None;
    }

    let mut response = Response::new(axum::body::Body::from(out));
    *response.status_mut() = status;
    if let Some(ct) = resp_ct {
        response.headers_mut().insert(header::CONTENT_TYPE, ct);
    }
    response
}

/// Endpoints reachable without a session in server mode.
fn is_public_server_path(path: &str) -> bool {
    matches!(
        path,
        "/api/health"
            | "/api/capabilities"
            | "/api/server/mode"
            | "/api/server/prelogin"
            | "/api/server/login"
            | "/api/server/bootstrap"
            | "/api/server/register"
            | "/api/server/logout"
    )
}

/// `/api/sftp/{id}/fetch`, exactly: a download whose ticket is its credential (a plain link
/// cannot carry the bearer token). Matched by segments, so nothing that merely begins
/// like it is let through.
fn is_ticket_fetch(path: &str) -> bool {
    let mut parts = path.trim_start_matches("/api/sftp/").split('/');
    path.starts_with("/api/sftp/")
        && parts.next().is_some_and(|id| !id.is_empty())
        && parts.next() == Some("fetch")
        && parts.next().is_none()
}

/// Pull the bearer token from the Authorization header, or the `token` query
/// param for `/ws` (browsers can't set WebSocket headers).
fn extract_token(req: &Request) -> Option<String> {
    if req.uri().path() == "/ws" {
        req.uri()
            .query()
            .into_iter()
            .flat_map(|q| q.split('&'))
            .find_map(|kv| kv.strip_prefix("token="))
            .map(|t| t.to_string())
    } else {
        req.headers()
            .get(header::AUTHORIZATION)
            .and_then(|h| h.to_str().ok())
            .and_then(|h| h.strip_prefix("Bearer "))
            .map(|t| t.to_string())
    }
}

/// True if a WebSocket upgrade is same-origin (or has no Origin — a non-browser
/// client, gated by the token). Compares the Origin's host[:port] to Host.
fn ws_origin_same(req: &Request) -> bool {
    let origin = req
        .headers()
        .get(header::ORIGIN)
        .and_then(|h| h.to_str().ok());
    let host = req
        .headers()
        .get(header::HOST)
        .and_then(|h| h.to_str().ok());
    match (origin, host) {
        (Some(o), Some(h)) => o.rsplit("://").next() == Some(h),
        (None, _) => true,
        _ => false,
    }
}

/// True if the request's Host header names a loopback address.
fn host_is_loopback(req: &Request) -> bool {
    let host = req
        .headers()
        .get(header::HOST)
        .and_then(|h| h.to_str().ok())
        .unwrap_or("");
    // An IPv6 literal is bracketed, with or without a port: `[::1]`, `[::1]:1421`.
    if let Some(rest) = host.strip_prefix('[') {
        return rest.split_once(']').is_some_and(|(ip, _)| ip == "::1");
    }
    // strip a trailing :port (IPv4 / hostname)
    let hostname = host.rsplit_once(':').map_or(host, |(h, _)| h);
    hostname == "localhost"
        || hostname
            .parse::<std::net::Ipv4Addr>()
            .is_ok_and(|ip| ip.is_loopback())
}

// --- read endpoints ---------------------------------------------------------

async fn health() -> Json<Value> {
    Json(json!({ "status": "ok", "service": "rite-server" }))
}

/// Bump ONLY on a breaking API change. New endpoints are additive and do NOT
/// bump this — clients feature-detect (a missing endpoint 404s). See ADR 0008.
const API_VERSION: u32 = 1;
/// Oldest client semver this server still supports.
const MIN_CLIENT: &str = "0.1.2";
/// The release that set `MIN_CLIENT` to its value. When it is the running release, the
/// admin console says the minimum moved. `e2e/api-compat-check.mjs` reads it off the table
/// in docs/API-COMPATIBILITY.md, so the two cannot disagree.
const MIN_CLIENT_SINCE: &str = "0.2.0";

/// Version/capability handshake for loose client/server coupling (ADR 0008).
/// A client compares this against what it needs and prompts to update whichever
/// side is behind, instead of demanding an exact version match.
async fn capabilities() -> Json<Value> {
    Json(json!({
        "version": env!("CARGO_PKG_VERSION"),
        // What this build is, for a bug report and for the Settings ▸ System section.
        // `unknown` is honest: a build made outside a checkout and given no build argument
        // does not know its commit, and guessing would be worse than saying so.
        "commit": env!("RITE_COMMIT"),
        "builtAt": built_at(),
        "apiVersion": API_VERSION,
        "minClient": MIN_CLIENT,
        "minClientSince": MIN_CLIENT_SINCE,
    }))
}

/// When this binary was produced, as `YYYY-MM-DD HH:MM:SS` UTC.
///
/// Read from the FILE, not stamped at compile time. A build script runs only when one of
/// its inputs changes, so a compile-time stamp survives the rebuild it is supposed to
/// describe — a new frontend copied into `web/` relinks the binary and leaves the date
/// where it was. The executable's own timestamp cannot drift from the executable.
///
/// `RITE_BUILT_AT` still wins when a release pins one: a reproducible build wants a fixed
/// value, and a packaged file's time is the packager's, not the build's.
fn built_at() -> &'static str {
    // Computed once: `/api/capabilities` is unauthenticated and answers the version
    // handshake, so it should not stat the executable per request — and the value cannot
    // change while this process runs.
    static BUILT_AT: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    BUILT_AT.get_or_init(|| {
        let pinned = env!("RITE_BUILT_AT");
        if !pinned.is_empty() {
            return pinned.to_string();
        }
        std::env::current_exe()
            .and_then(std::fs::metadata)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| utc_stamp(d.as_secs() as i64))
            .unwrap_or_else(|| "unknown".to_string())
    })
}

/// `YYYY-MM-DD HH:MM:SS` from an epoch second, so neither this nor the build needs a date
/// crate. Civil-from-days is Howard Hinnant's algorithm, on an era starting 0000-03-01.
fn utc_stamp(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    let (hh, mm, ss) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    format!("{y:04}-{m:02}-{d:02} {hh:02}:{mm:02}:{ss:02}")
}

async fn first_run(State(state): State<ServerState>) -> Result<Json<bool>, AppError> {
    Ok(Json(state.auth.is_first_run().await?))
}

async fn locked(State(state): State<ServerState>) -> Json<bool> {
    Json(state.auth.is_locked().await)
}

async fn settings(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
) -> Result<Response, AppError> {
    // Same owner as the per-key route: on a shared server this is the instance's
    // configuration, not a person's preferences (`settings_route_refusal`).
    if let Some(refusal) = settings_route_refusal(&state, &user) {
        return Ok(refusal);
    }
    Ok(Json(state.db.get_all_settings().await?).into_response())
}

async fn list_sessions(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
) -> Json<Vec<String>> {
    let mut ids = state.sessions.list_sessions().await;
    // In accounts mode, only return the caller's own sessions.
    if state.accounts {
        let user = as_user(&user);
        ids.retain(|id| state.owns_session(id, user));
    }
    Json(ids)
}

// --- auth -------------------------------------------------------------------

#[derive(Deserialize)]
struct PasswordReq {
    password: String,
}

async fn unlock(
    State(state): State<ServerState>,
    Json(req): Json<PasswordReq>,
) -> Result<Json<Value>, AppError> {
    let payload = match state.auth.unlock(&req.password).await? {
        UnlockResult::Success => json!({ "type": "success" }),
        UnlockResult::InvalidPassword => json!({ "type": "invalidPassword" }),
        UnlockResult::RateLimited { wait_seconds } => {
            json!({ "type": "rateLimited", "waitSeconds": wait_seconds })
        }
    };
    Ok(Json(payload))
}

async fn setup(
    State(state): State<ServerState>,
    Json(req): Json<PasswordReq>,
) -> Result<StatusCode, AppError> {
    state.auth.setup_master_password(&req.password).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn lock(State(state): State<ServerState>) -> Result<StatusCode, AppError> {
    state.auth.lock().await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn reset(State(state): State<ServerState>) -> Result<StatusCode, AppError> {
    state.auth.reset_database().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct ChangeMasterReq {
    old: String,
    new: String,
}

/// Change the local-vault master password (ADR 0014). Re-keys all connections atomically; a wrong
/// current password → 401, a too-weak new one → 400.
async fn change_master_password_local(
    State(state): State<ServerState>,
    Json(req): Json<ChangeMasterReq>,
) -> Result<Response, AppError> {
    match state
        .auth
        .change_master_password(&req.old, &req.new)
        .await?
    {
        ChangeMasterOutcome::Success => Ok(StatusCode::NO_CONTENT.into_response()),
        ChangeMasterOutcome::WrongPassword => {
            Ok((StatusCode::UNAUTHORIZED, "current password is incorrect").into_response())
        }
        ChangeMasterOutcome::TooWeak(msg) => Ok((StatusCode::BAD_REQUEST, msg).into_response()),
    }
}

async fn validate_password(Json(req): Json<PasswordReq>) -> Json<Value> {
    let (is_valid, score, feedback) = rite_crypto::validate_password_strength(&req.password);
    Json(json!({ "is_valid": is_valid, "score": score, "feedback": feedback }))
}

// --- server accounts (ADR 0010) ---------------------------------------------

use rite_core::server_auth::{self, KdfParams, PreloginInfo, Role, User};

/// Tell the client whether this is a shared server and if it still needs its
/// first admin (bootstrap).
async fn server_mode(State(state): State<ServerState>) -> Result<Json<Value>, AppError> {
    let needs_bootstrap = state.accounts && !server_auth::has_any_user(state.db.pool()).await?;
    // A global, admin-set instance name (e.g. the company/team) so users can tell
    // which server they're on. Public so the login screen can show it too.
    let instance_name = state
        .config
        .get("instance_name")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or(state.db.get_setting("instance_name").await?);
    // Whether the client may keep the (RAM-derived) vault key in sessionStorage so a
    // page reload doesn't force re-login. Still zero-knowledge (the key never leaves
    // the browser); admins who enforce stricter security can turn it off. Default on.
    let session_persistence = state.setting_bool("session_persistence", true).await?;
    // Server-governed client capabilities (ADR: mock "Client capabilities"). The shell used
    // for terminals opened on this server (web users don't pick their own); and whether ad-hoc
    // Quick SSH is allowed (off by default — connections should live in collections).
    let default_shell = state.setting_text("default_shell", "bash").await?;
    // What this instance can run, and whether a member may deviate from the default within
    // it. Off by default: on a shared server the terminals are the administrator's business
    // until they say otherwise, so an instance that upgrades and says nothing is unchanged.
    let shells = offered_shells().to_vec();
    let allow_shell_choice = state.setting_bool("allow_shell_choice", false).await?;
    // Whether a member may open a shell ON this instance, and whether a pre-connect hook
    // may run on it. Both off by default: either one is a command run as the server's own
    // user. A desktop client ignores both for its own machine (ADR 0031).
    let allow_instance_shell = state.setting_bool("allow_instance_shell", false).await?;
    let allow_instance_preconnect = state
        .setting_bool("allow_instance_preconnect", false)
        .await?;
    // ADR 0024 §4. One switch over every secret a record can keep — an SSH password, a key
    // passphrase, a carried key — because it governed only the passphrase before, and
    // forbidding a stored passphrase while allowing a stored password is the appearance of
    // hardening rather than hardening: the target that takes one usually takes the other.
    //
    // Permissive by default, so an instance that upgrades and says nothing is unchanged.
    // The member's own default is the careful one: both "remember" boxes start unchecked,
    // and a machine that keeps nothing is asked at connect time instead.
    //
    // It binds the client and not the data, and that is not a gap to close later. The
    // record is sealed before it reaches an instance (ADR 0011) — `/api/vault/connections`
    // stores opaque blobs — so no server-side check can tell one holding a password from
    // one that does not. The same is true of `allow_secret_reveal` below.
    let allow_secret_storage = state.setting_bool("allow_secret_storage", true).await?;
    let allow_secret_reveal = state.setting_bool("allow_secret_reveal", true).await?;
    // How this server verifies host keys for the connections it opens — a policy, not a
    // preference, since every terminal here runs on it. The client shows it read-only
    // rather than offering a dropdown it is not allowed to use.
    let host_key_verification = state
        .setting_text("host_key_verification_mode", "strict")
        .await?;
    let allow_quick_ssh = state.setting_bool("allow_quick_ssh", false).await?;
    // Self-service registration (ADR 0015 phase 1). Off by default — an invite-only instance
    // leaves it off; turning it on lets the sign-in screen offer "Create an account".
    let open_registration = state.setting_bool("open_registration", false).await?;
    // Master switch for the invitation-token path (mint + redeem). Default ON, and independent of
    // open_registration: tokens are the invite-only path, needed precisely when open reg is off.
    let allow_invitations = state.setting_bool("allow_invitations", true).await?;
    // A UX safety policy, server-persisted so every client honours it: when on, the client asks
    // to confirm each account role change before applying it. Default off.
    let confirm_role_change = state.setting_bool("confirm_role_change", false).await?;
    let healthcheck = healthcheck_policy(&state).await?;
    Ok(Json(json!({
        "accounts": state.accounts,
        "needsBootstrap": needs_bootstrap,
        "instanceName": instance_name,
        "sessionPersistence": session_persistence,
        "serveAdmin": state.serve_admin,
        "serveWebui": state.serve_webui,
        "defaultShell": default_shell,
        "shells": shells,
        "allowShellChoice": allow_shell_choice,
        "allowInstanceShell": allow_instance_shell,
        "allowInstancePreconnect": allow_instance_preconnect,
        "allowSecretStorage": allow_secret_storage,
        "allowSecretReveal": allow_secret_reveal,
        "hostKeyVerification": host_key_verification,
        "allowQuickSsh": allow_quick_ssh,
        "openRegistration": open_registration,
        "allowInvitations": allow_invitations,
        "confirmRoleChange": confirm_role_change,
        "healthcheck": healthcheck,
        "collectionPolicy": collection_policy(&state).await?,
        "dashboardPolicy": dashboard_policy(&state).await?,
        "agentPolicy": agent_policy(&state).await?,
        "layoutsPolicy": layouts_policy(&state).await?,
        "hostKey": state.host_key.as_deref(),
        // ADR 0020: the keys this instance holds as code. The console renders these
        // locked, with their origin, instead of offering a control that cannot work.
        "managed": state.config.managed_origins(),
    })))
}

/// The machine health-check policy (ADR 0017), stored as one JSON setting with sane defaults:
/// passive "last seen" on; active probing off; TCP-connect the only method; no user restriction;
/// a 60s min interval. The client obeys it (passive is always free; active is governed).
async fn healthcheck_policy(state: &ServerState) -> Result<Value, AppError> {
    state.setting_policy("healthcheck_policy").await
}

/// The machine-dashboard policy (ADR 0019), stored as one JSON setting. Governs only the
/// cards that execute something on a host — containers and services. Overview reads what
/// Rite already holds and is never gated; the Board touches no host at all.
///
/// Defaults on/on: this is what ships today, and disabling a working feature on upgrade
/// would be a worse surprise than the traffic it saves. `webui` is enforcement (the server
/// runs the exec, so refusing it stops the request); `clients` is policy the official
/// client honours — an attached client execs from its own network and the server never
/// sees it. Said plainly here because the admin copy has to say it too.
async fn dashboard_policy(state: &ServerState) -> Result<Value, AppError> {
    state.setting_policy("dashboard_policy").await
}

/// Where layouts may be used (ADR 0027): `webui` for a browser, `clients` for a desktop
/// window signed into this instance. Both false is the feature off.
///
/// Policy, not enforcement: the blob is sealed client-side, so the server cannot tell a
/// layouts `PUT` from any other and has nothing to refuse. The route stays open and the
/// surface honours the answer.
async fn layouts_policy(state: &ServerState) -> Result<Value, AppError> {
    state.setting_policy("layouts_policy").await
}

/// May a browser against this server run the dashboard's probing cards right now
/// (ADR 0019 §6)? This is the half that is *enforcement* rather than policy: a browser
/// cannot open SSH, so the exec it asks for happens here or not at all — which means the
/// refusal has to live here too. The client-side gate stops the request being made; this
/// stops it being served, and only the second one is a promise we can keep.
///
/// Answers `true` outside accounts mode without reading anything: a desktop client reaches
/// its OWN local server for these (client-execute, ADR 0011 §4), and a local server is a
/// single user's vault with nobody to govern it.
async fn dashboard_probes_allowed(state: &ServerState) -> Result<bool, AppError> {
    if !state.accounts {
        return Ok(true);
    }
    Ok(dashboard_policy(state)
        .await?
        .get("webui")
        .and_then(Value::as_bool)
        .unwrap_or(true))
}

/// Agent-manager policy (ADR 0022 §3): may discovery and reading what is in effect run,
/// in a browser and in an attached client. Two booleans, no `minInterval` — discovery is
/// explicit, so there is no periodic traffic to floor.
async fn agent_policy(state: &ServerState) -> Result<Value, AppError> {
    state.setting_policy("agent_policy").await
}

/// May a browser against this server run agent discovery right now? Same shape, and the
/// same reason for living here, as `dashboard_probes_allowed`.
async fn agent_discovery_allowed(state: &ServerState) -> Result<bool, AppError> {
    if !state.accounts {
        return Ok(true);
    }
    Ok(agent_policy(state)
        .await?
        .get("webui")
        .and_then(Value::as_bool)
        .unwrap_or(true))
}

/// Collection governance policy (mock admin → Collections). Stored as one JSON setting with
/// permissive defaults: anyone may create collections, share with anyone in the directory, no
/// member cap, and new members default to viewer. Admins bypass these limits.
async fn collection_policy(state: &ServerState) -> Result<Value, AppError> {
    state.setting_policy("collection_policy").await
}

#[derive(Deserialize)]
struct InstanceNameReq {
    name: String,
}

/// Set the global instance name (org-admin only; guard-gated by `/api/admin`).
/// Refuse a change the operator declared as code (ADR 0020 §4).
///
/// 409 rather than a silent accept, and the origin in the body rather than a bare status:
/// an administrator who flips a switch, sees it work, and finds it reverted after the next
/// restart has been lied to. The console renders the field locked for the same reason, but
/// the API has to hold the line on its own — a locked field is a courtesy, this is the rule.
fn managed_refusal(state: &ServerState, key: &str) -> Option<Response> {
    state.config.origin(key).map(|origin| {
        (
            StatusCode::CONFLICT,
            format!(
                "`{key}` is set by this instance's configuration ({origin}) and cannot be \
                 changed from the console. Edit the configuration and restart the server."
            ),
        )
            .into_response()
    })
}

/// Tell every connected client that `/api/server/mode` changed.
///
/// ADR 0017's live distribution was wired to two policies — health-check and dashboard —
/// and nothing else, although fourteen handlers write a setting that `server_mode` reports.
/// So renaming the instance left every open client showing the old name on its context
/// pastille until the person signed out and back in, and the same was true of open
/// registration, Quick SSH, the default shell and the host-key mode: the admin flipped a
/// switch, watched nothing happen, and had no way to tell that from a switch that does not
/// work.
///
/// Payload-less and session-less, so it reaches every socket (see `event_visible_to`). The
/// client re-pulls the mode; this carries no state of its own, which is why it is safe to
/// send on any change.
fn nudge_mode_changed(state: &ServerState) {
    let _ = state
        .events_tx
        .send(json!({ "event": "policy-updated", "payload": {} }).to_string());
}

async fn set_instance_name(
    State(state): State<ServerState>,
    Json(req): Json<InstanceNameReq>,
) -> Result<Response, AppError> {
    if let Some(refusal) = managed_refusal(&state, "instance_name") {
        return Ok(refusal);
    }
    state
        .db
        .set_setting("instance_name", req.name.trim())
        .await?;
    nudge_mode_changed(&state);
    Ok(StatusCode::NO_CONTENT.into_response())
}

#[derive(Deserialize)]
struct EnabledReq {
    enabled: bool,
}

/// Toggle client vault-key session persistence (org-admin only).
async fn set_session_persistence(
    State(state): State<ServerState>,
    Json(req): Json<EnabledReq>,
) -> Result<Response, AppError> {
    if let Some(refusal) = managed_refusal(&state, "session_persistence") {
        return Ok(refusal);
    }
    state
        .db
        .set_setting("session_persistence", if req.enabled { "1" } else { "0" })
        .await?;
    nudge_mode_changed(&state);
    Ok(StatusCode::NO_CONTENT.into_response())
}

#[derive(Deserialize)]
struct ModeReq {
    mode: String,
}

#[derive(Deserialize)]
struct ShellReq {
    shell: String,
}

/// Set the server's default shell for terminals (org-admin only). Restricted to a small set
/// of common shells so a bad value can't be injected.
async fn set_default_shell(
    State(state): State<ServerState>,
    Json(req): Json<ShellReq>,
) -> Result<Response, AppError> {
    if let Some(refusal) = managed_refusal(&state, "default_shell") {
        return Ok(refusal);
    }
    let shell = req.shell.trim();
    // Against what the machine HAS, not against the four Rite knows about: setting the
    // instance to a shell the container lacks pointed every terminal on it at a program
    // that is not there.
    let offered = offered_shells();
    if !offered.iter().any(|name| name == shell) {
        return Ok((
            StatusCode::BAD_REQUEST,
            format!("this server runs {}", offered.join(", ")),
        )
            .into_response());
    }
    state.db.set_setting("default_shell", shell).await?;
    nudge_mode_changed(&state);
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// Let members pick their own shell among the ones this instance offers (org-admin only).
/// Off by default: the default shell is then the only shell, which is how a server behaved
/// before this existed. The choice is always a name from `offered_shells`, resolved server
/// side, so delegating it hands over no path.
async fn set_shell_choice(
    State(state): State<ServerState>,
    Json(req): Json<EnabledReq>,
) -> Result<Response, AppError> {
    if let Some(refusal) = managed_refusal(&state, "allow_shell_choice") {
        return Ok(refusal);
    }
    state
        .db
        .set_setting("allow_shell_choice", if req.enabled { "1" } else { "0" })
        .await?;
    nudge_mode_changed(&state);
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// Let accounts open a shell ON the instance (org-admin only). Off by default (ADR 0031): a
/// shell there runs as the server's own user, on the machine that holds every member's
/// sealed data, so it is the administrator's decision to make knowingly.
async fn set_instance_shell(
    State(state): State<ServerState>,
    Json(req): Json<EnabledReq>,
) -> Result<Response, AppError> {
    set_switch(&state, "allow_instance_shell", req.enabled).await
}

/// Let a saved machine's pre-connect hook run ON the instance (org-admin only). Off by
/// default, for the same reason as the instance shell: the hook is a command line, run as
/// the server's own user.
async fn set_instance_preconnect(
    State(state): State<ServerState>,
    Json(req): Json<EnabledReq>,
) -> Result<Response, AppError> {
    set_switch(&state, "allow_instance_preconnect", req.enabled).await
}

/// Write one boolean instance setting through the console route, unless it is declared.
async fn set_switch(state: &ServerState, key: &str, enabled: bool) -> Result<Response, AppError> {
    if let Some(refusal) = managed_refusal(state, key) {
        return Ok(refusal);
    }
    state
        .db
        .set_setting(key, if enabled { "1" } else { "0" })
        .await?;
    nudge_mode_changed(state);
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// How this server verifies host keys, for every connection it opens (org-admin only).
///
/// It had no validated route and no console row, although the web UI reports it read-only
/// and `rite-core` reads it for every connection: the only way to set it on a server was
/// the generic settings route, which is also how a regular account used to be able to turn
/// verification off for everyone. A security policy the console cannot show is a policy
/// nobody audits.
async fn set_host_key_mode(
    State(state): State<ServerState>,
    Json(req): Json<ModeReq>,
) -> Result<Response, AppError> {
    if let Some(refusal) = managed_refusal(&state, "host_key_verification_mode") {
        return Ok(refusal);
    }
    let mode = req.mode.trim();
    if !HOST_KEY_MODES.contains(&mode) {
        return Ok((
            StatusCode::BAD_REQUEST,
            format!("expected one of {}", HOST_KEY_MODES.join(", ")),
        )
            .into_response());
    }
    state
        .db
        .set_setting("host_key_verification_mode", mode)
        .await?;
    nudge_mode_changed(&state);
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// Whether a member may keep a key passphrase in their vault (org-admin only, ADR 0024 §4).
/// Off: the passphrase is asked at each connection and never written.
async fn set_secret_storage(
    State(state): State<ServerState>,
    Json(req): Json<EnabledReq>,
) -> Result<Response, AppError> {
    if let Some(refusal) = managed_refusal(&state, "allow_secret_storage") {
        return Ok(refusal);
    }
    state
        .db
        .set_setting("allow_secret_storage", if req.enabled { "1" } else { "0" })
        .await?;
    nudge_mode_changed(&state);
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// Whether a stored secret may be read back (org-admin only, ADR 0024 §4-5).
///
/// On a shared server this binds the UI and not the data: a client decrypts the record it
/// connects with, so a member holds their own plaintext and a viewer holds a shared item's.
/// It stops the accidents — a secret on screen during a screen share, a casual copy — and
/// the boundary that does hold is membership. On a local vault it is a real refusal,
/// because there the key lives in rite-core and the caller is another process.
async fn set_secret_reveal(
    State(state): State<ServerState>,
    Json(req): Json<EnabledReq>,
) -> Result<Response, AppError> {
    if let Some(refusal) = managed_refusal(&state, "allow_secret_reveal") {
        return Ok(refusal);
    }
    state
        .db
        .set_setting("allow_secret_reveal", if req.enabled { "1" } else { "0" })
        .await?;
    nudge_mode_changed(&state);
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// Allow or forbid ad-hoc Quick SSH from the toolbar (org-admin only). Off by default —
/// connections on a server should live in collections (saved, shared, auditable).
async fn set_quick_ssh(
    State(state): State<ServerState>,
    Json(req): Json<EnabledReq>,
) -> Result<Response, AppError> {
    if let Some(refusal) = managed_refusal(&state, "allow_quick_ssh") {
        return Ok(refusal);
    }
    state
        .db
        .set_setting("allow_quick_ssh", if req.enabled { "1" } else { "0" })
        .await?;
    nudge_mode_changed(&state);
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// Turn self-service registration on/off (org-admin only; guard-gated by `/api/admin`, and
/// NOT `/api/admin/{users,teams}` so a manager can't flip it). Off by default (ADR 0015).
async fn set_open_registration(
    State(state): State<ServerState>,
    Json(req): Json<EnabledReq>,
) -> Result<Response, AppError> {
    if let Some(refusal) = managed_refusal(&state, "open_registration") {
        return Ok(refusal);
    }
    state
        .db
        .set_setting("open_registration", if req.enabled { "1" } else { "0" })
        .await?;
    nudge_mode_changed(&state);
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// Master switch for the invitation-token path (mint + redeem), org-admin only. Default ON;
/// turning it off closes invitations instance-wide without touching open_registration.
async fn set_allow_invitations(
    State(state): State<ServerState>,
    Json(req): Json<EnabledReq>,
) -> Result<Response, AppError> {
    if let Some(refusal) = managed_refusal(&state, "allow_invitations") {
        return Ok(refusal);
    }
    state
        .db
        .set_setting("allow_invitations", if req.enabled { "1" } else { "0" })
        .await?;
    nudge_mode_changed(&state);
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// Whether the invitation-token path is open (default ON). Read where tokens are minted and
/// redeemed so the master switch is enforced server-side, not just hidden in the UI.
async fn invitations_allowed(state: &ServerState) -> Result<bool, AppError> {
    state.setting_bool("allow_invitations", true).await
}

/// Turn the client's "confirm every role change" safety prompt on/off (org-admin only). A UX
/// policy persisted server-side so all clients agree; no server enforcement. Default off.
async fn set_confirm_role_change(
    State(state): State<ServerState>,
    Json(req): Json<EnabledReq>,
) -> Result<Response, AppError> {
    if let Some(refusal) = managed_refusal(&state, "confirm_role_change") {
        return Ok(refusal);
    }
    state
        .db
        .set_setting("confirm_role_change", if req.enabled { "1" } else { "0" })
        .await?;
    nudge_mode_changed(&state);
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// Set the collection governance policy (org-admin only; guard-gated by `/api/admin`). Stored as
/// one JSON blob and surfaced in server_mode; enforced on create/add-member. Lightly validated.
async fn set_collection_policy(
    State(state): State<ServerState>,
    Json(policy): Json<Value>,
) -> Result<Response, AppError> {
    if let Some(refusal) = managed_refusal(&state, "collection_policy") {
        return Ok(refusal);
    }
    if let Err(why) = config::validate("collection_policy", &policy) {
        return Ok((StatusCode::BAD_REQUEST, format!("{why:#}")).into_response());
    }
    state
        .db
        .set_setting("collection_policy", &policy.to_string())
        .await?;
    nudge_mode_changed(&state);
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// Set the machine health-check policy (org-admin only). The whole policy is stored as one
/// JSON blob and surfaced in server_mode; the client obeys it (ADR 0017). Validated lightly:
/// the active mode must be a known value and methods a known subset.
async fn set_healthcheck(
    State(state): State<ServerState>,
    Json(policy): Json<Value>,
) -> Result<Response, AppError> {
    if let Some(refusal) = managed_refusal(&state, "healthcheck_policy") {
        return Ok(refusal);
    }
    // One definition of valid, shared with the configuration loader (ADR 0020): two
    // copies drift, and the copy that drifts is the one nobody is looking at.
    if let Err(why) = config::validate("healthcheck_policy", &policy) {
        return Ok((StatusCode::BAD_REQUEST, format!("{why:#}")).into_response());
    }
    state
        .db
        .set_setting("healthcheck_policy", &policy.to_string())
        .await?;
    nudge_mode_changed(&state);
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// Admin: set the dashboard policy (ADR 0019). Validated rather than stored as given —
/// a malformed blob here silently disables a feature for a whole organisation, and the
/// admin would have no way to tell that from "it is off because I turned it off".
async fn set_dashboard_policy(
    State(state): State<ServerState>,
    Json(policy): Json<Value>,
) -> Result<Response, AppError> {
    if let Some(refusal) = managed_refusal(&state, "dashboard_policy") {
        return Ok(refusal);
    }
    if let Err(why) = config::validate("dashboard_policy", &policy) {
        return Ok((StatusCode::BAD_REQUEST, format!("{why:#}")).into_response());
    }
    state
        .db
        .set_setting("dashboard_policy", &policy.to_string())
        .await?;
    nudge_mode_changed(&state);
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// Admin: set the agent-manager policy (ADR 0022 §3).
async fn set_agent_policy(
    State(state): State<ServerState>,
    Json(policy): Json<Value>,
) -> Result<Response, AppError> {
    if let Some(refusal) = managed_refusal(&state, "agent_policy") {
        return Ok(refusal);
    }
    if let Err(why) = config::validate("agent_policy", &policy) {
        return Ok((StatusCode::BAD_REQUEST, format!("{why:#}")).into_response());
    }
    state
        .db
        .set_setting("agent_policy", &policy.to_string())
        .await?;
    nudge_mode_changed(&state);
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// Admin: set the layouts policy (ADR 0027).
async fn set_layouts_policy(
    State(state): State<ServerState>,
    Json(policy): Json<Value>,
) -> Result<Response, AppError> {
    if let Some(refusal) = managed_refusal(&state, "layouts_policy") {
        return Ok(refusal);
    }
    if let Err(why) = config::validate("layouts_policy", &policy) {
        return Ok((StatusCode::BAD_REQUEST, format!("{why:#}")).into_response());
    }
    state
        .db
        .set_setting("layouts_policy", &policy.to_string())
        .await?;
    nudge_mode_changed(&state);
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// Anti-flood knobs for on-demand probing (ADR 0017): one request per user per
/// cooldown, a hard cap on batch size, and a per-target connection timeout.
const PROBE_COOLDOWN: std::time::Duration = std::time::Duration::from_secs(3);
const PROBE_MAX_TARGETS: usize = 64;
const PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

#[derive(Deserialize)]
struct ProbeTarget {
    id: String,
    host: String,
    port: u16,
    #[serde(default)]
    method: Option<String>,
}

#[derive(Deserialize)]
struct HealthProbeReq {
    targets: Vec<ProbeTarget>,
}

/// On-demand active health-check (ADR 0017 active phase). Governed by the server's
/// health-check policy: rejected when active probing is off, when the caller isn't in
/// a non-empty restrict-users allowlist, and rate-limited per user. The client hands
/// over host:port (decrypted from its own blob — the server stays zero-knowledge about
/// *which* machines these are) and gets back an up/down verdict per target.
async fn healthcheck_probe(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Json(req): Json<HealthProbeReq>,
) -> Result<Response, AppError> {
    let policy = healthcheck_policy(&state).await?;
    let active = policy
        .get("active")
        .and_then(|v| v.as_str())
        .unwrap_or("off");
    if active == "off" {
        return Ok((
            StatusCode::FORBIDDEN,
            "active probing is disabled by the server",
        )
            .into_response());
    }
    // restrict-users: a non-empty list is an allowlist of usernames permitted to probe.
    if let Some(list) = policy.get("restrictUsers").and_then(|v| v.as_array()) {
        if !list.is_empty() {
            let uname = as_user(&user).map(|u| u.username.as_str());
            let ok = uname.is_some_and(|u| list.iter().any(|v| v.as_str() == Some(u)));
            if !ok {
                return Ok((
                    StatusCode::FORBIDDEN,
                    "not permitted to probe on this server",
                )
                    .into_response());
            }
        }
    }
    if req.targets.len() > PROBE_MAX_TARGETS {
        return Ok((StatusCode::BAD_REQUEST, "too many targets in one request").into_response());
    }
    // Anti-flood: one probe request per user per cooldown window.
    let key = as_user(&user)
        .map(|u| u.id.clone())
        .unwrap_or_else(|| "local".to_string());
    {
        let mut throttle = state.probe_throttle.lock().unwrap();
        let now = std::time::Instant::now();
        if throttle
            .get(&key)
            .is_some_and(|prev| now.duration_since(*prev) < PROBE_COOLDOWN)
        {
            return Ok((
                StatusCode::TOO_MANY_REQUESTS,
                "probing too fast — slow down",
            )
                .into_response());
        }
        throttle.insert(key, now);
    }
    // Which methods this policy permits (default tcp-connect). A target may ask for a
    // specific method; anything outside the allowlist comes back "unsupported".
    let allowed: Vec<String> = policy
        .get("methods")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|m| m.as_str().map(String::from))
                .collect()
        })
        .filter(|v: &Vec<String>| !v.is_empty())
        .unwrap_or_else(|| vec!["tcp-connect".to_string()]);
    let default_method = allowed[0].clone();

    // Probe every target concurrently — a batch of 64 done sequentially would be far
    // too slow (up to targets × timeout).
    let mut set = tokio::task::JoinSet::new();
    for t in req.targets {
        let allowed = allowed.clone();
        let default_method = default_method.clone();
        set.spawn(async move {
            let requested = t.method.unwrap_or(default_method);
            let method = allowed
                .contains(&requested)
                .then(|| probe::ProbeMethod::parse(&requested))
                .flatten();
            match method {
                Some(method) => {
                    let r = probe::probe(&t.host, t.port, method, PROBE_TIMEOUT).await;
                    json!({ "id": t.id, "status": r.status.as_str(), "latencyMs": r.latency_ms })
                }
                None => json!({ "id": t.id, "status": "unsupported", "latencyMs": null }),
            }
        });
    }
    let mut results = Vec::new();
    while let Some(joined) = set.join_next().await {
        if let Ok(v) = joined {
            results.push(v);
        }
    }
    Ok(Json(json!({ "results": results })).into_response())
}

#[derive(Deserialize)]
struct PreloginReq {
    username: String,
}

async fn server_prelogin(
    State(state): State<ServerState>,
    Json(req): Json<PreloginReq>,
) -> Result<Json<PreloginInfo>, AppError> {
    Ok(Json(
        server_auth::prelogin(state.db.pool(), &req.username).await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LoginReq {
    username: String,
    auth_hash: String,
}

async fn server_login(
    State(state): State<ServerState>,
    Json(req): Json<LoginReq>,
) -> Result<Response, AppError> {
    if let Some(wait) = state.login_limiter.locked_for(&req.username) {
        return Ok((
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({ "error": "too many attempts — try again later", "retryAfter": wait })),
        )
            .into_response());
    }
    match server_auth::verify_login(state.db.pool(), &req.username, &req.auth_hash).await? {
        Some(user) => {
            state.login_limiter.record_success(&req.username);
            let token = server_auth::create_session(state.db.pool(), &user.id).await?;
            let vault = server_auth::get_user_vault(state.db.pool(), &user.id).await?;
            Ok(Json(json!({ "token": token, "user": user, "vault": vault })).into_response())
        }
        None => {
            state.login_limiter.record_failure(&req.username);
            Ok((
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "invalid credentials" })),
            )
                .into_response())
        }
    }
}

async fn server_logout(State(state): State<ServerState>, headers: HeaderMap) -> StatusCode {
    if let Some(token) = headers
        .get(header::AUTHORIZATION)
        .and_then(|h| h.to_str().ok())
        .and_then(|h| h.strip_prefix("Bearer "))
    {
        let _ = server_auth::revoke_session(state.db.pool(), token).await;
    }
    StatusCode::NO_CONTENT
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BootstrapReq {
    username: String,
    salt: String, // hex
    params: KdfParams,
    auth_hash: String,
    // Per-user vault key material generated client-side (ADR 0011 / 0013).
    master_salt: String, // hex
    protected_user_key: String,
    public_key: String, // hex (X25519)
    protected_private_key: String,
}

async fn server_bootstrap(
    State(state): State<ServerState>,
    Json(req): Json<BootstrapReq>,
) -> Result<Response, AppError> {
    if !state.accounts {
        return Ok((StatusCode::BAD_REQUEST, "not a server").into_response());
    }
    if server_auth::has_any_user(state.db.pool()).await? {
        return Ok((
            StatusCode::CONFLICT,
            Json(json!({ "error": "server already initialized" })),
        )
            .into_response());
    }
    let salt = server_auth::parse_hex_salt(&req.salt)?;
    let vault = server_auth::VaultKey {
        master_salt: server_auth::parse_hex_salt(&req.master_salt)?,
        protected_user_key: req.protected_user_key,
        public_key: req.public_key,
        protected_private_key: req.protected_private_key,
    };
    let user = server_auth::create_user(
        state.db.pool(),
        &req.username,
        &salt,
        req.params,
        &req.auth_hash,
        Role::Admin,
        &vault,
        false, // bootstrap admin sets their own password → no forced change
    )
    .await?;
    let token = server_auth::create_session(state.db.pool(), &user.id).await?;
    let vault_out = server_auth::get_user_vault(state.db.pool(), &user.id).await?;
    Ok(Json(json!({ "token": token, "user": user, "vault": vault_out })).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegisterReq {
    username: String,
    salt: String, // hex
    params: KdfParams,
    auth_hash: String,
    master_salt: String, // hex
    protected_user_key: String,
    public_key: String, // hex (X25519)
    protected_private_key: String,
    /// An optional invitation token (ADR 0015 phase 3): when present it is redeemed (recipe
    /// applied, single-use) and bypasses the open_registration gate.
    #[serde(default)]
    token: Option<String>,
}

/// Self-service registration + invitation-token redemption (ADR 0015 phases 1 & 3). Public. The
/// client always generates its own keys, so the account needs no forced password change — the admin
/// never sees the keys. Two paths: with a valid `token`, the encoded role + team recipe is applied
/// (single-use, and it works even when open registration is off); without one, plain signup that
/// requires the opt-in `open_registration` setting and lands role `user`, no team. Returns a session.
async fn server_register(
    State(state): State<ServerState>,
    headers: HeaderMap,
    extensions: axum::http::Extensions,
    Json(req): Json<RegisterReq>,
) -> Result<Response, AppError> {
    if !state.accounts {
        return Ok((StatusCode::BAD_REQUEST, "not a server").into_response());
    }
    // Anti-abuse: cap self-service signups per client address — the peer, or the hop a declared
    // proxy forwarded (ADR 0026). Counts every attempt (incl. failed/duplicate) so it also blunts
    // enumeration probing.
    let client = state
        .trusted_proxies
        .client_key(peer_ip(&extensions), &headers);
    if let Some(retry) = state.register_limiter.check_and_record(&client) {
        return Ok((
            StatusCode::TOO_MANY_REQUESTS,
            [(header::RETRY_AFTER, retry.to_string())],
            Json(json!({ "error": "too many sign-up attempts — try again later" })),
        )
            .into_response());
    }
    let username = req.username.trim();
    if username.is_empty() || username.chars().count() > 64 {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "username must be 1–64 characters" })),
        )
            .into_response());
    }
    let salt = server_auth::parse_hex_salt(&req.salt)?;
    let vault = server_auth::VaultKey {
        master_salt: server_auth::parse_hex_salt(&req.master_salt)?,
        protected_user_key: req.protected_user_key,
        public_key: req.public_key,
        protected_private_key: req.protected_private_key,
    };
    let session = |state: ServerState, user: server_auth::User| async move {
        let token = server_auth::create_session(state.db.pool(), &user.id).await?;
        let vault_out = server_auth::get_user_vault(state.db.pool(), &user.id).await?;
        Ok::<_, AppError>(
            (
                StatusCode::CREATED,
                Json(json!({ "token": token, "user": user, "vault": vault_out })),
            )
                .into_response(),
        )
    };

    // --- Path A: redeem an invitation token (recipe applied, single-use, bypasses the gate). ---
    if let Some(tok) = req
        .token
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
    {
        // The master switch closes redemption too — a disabled instance honours no token, even
        // one minted earlier (the client hides the field; this is the real boundary).
        if !invitations_allowed(&state).await? {
            return Ok((
                StatusCode::FORBIDDEN,
                Json(json!({ "error": "invitations are disabled on this instance" })),
            )
                .into_response());
        }
        let Some(recipe) = rite_core::enrollment::claim(state.db.pool(), tok).await? else {
            return Ok((
                StatusCode::FORBIDDEN,
                Json(json!({ "error": "invalid or expired invitation token" })),
            )
                .into_response());
        };
        return match server_auth::create_user(
            state.db.pool(),
            username,
            &salt,
            req.params,
            &req.auth_hash,
            recipe.role,
            &vault,
            false,
        )
        .await
        {
            Ok(user) => {
                // Apply the recipe's team grants. Best-effort: a team deleted since the token was
                // minted is simply skipped rather than failing the whole redemption.
                for (team_id, team_role) in &recipe.teams {
                    let _ = rite_core::teams::set_member(
                        state.db.pool(),
                        team_id,
                        &user.id,
                        *team_role,
                    )
                    .await;
                }
                session(state, user).await
            }
            Err(_) => {
                // Signup failed (duplicate username): reopen the single-use token so it can be retried.
                let _ = rite_core::enrollment::release(state.db.pool(), &recipe.id).await;
                Ok((
                    StatusCode::CONFLICT,
                    Json(json!({ "error": "username already exists" })),
                )
                    .into_response())
            }
        };
    }

    // --- Path B: plain self-service — requires the opt-in setting, lands role `user`. ---
    if !state.setting_bool("open_registration", false).await? {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "open registration is disabled" })),
        )
            .into_response());
    }
    match server_auth::create_user(
        state.db.pool(),
        username,
        &salt,
        req.params,
        &req.auth_hash,
        Role::User,
        &vault,
        false,
    )
    .await
    {
        Ok(user) => session(state, user).await,
        Err(_) => Ok((
            StatusCode::CONFLICT,
            Json(json!({ "error": "username already exists" })),
        )
            .into_response()),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TeamGrantReq {
    team_id: String,
    #[serde(default)]
    team_role: Option<String>, // "admin" | "member" (default member)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateTokenReq {
    role: Role,
    #[serde(default)]
    teams: Vec<TeamGrantReq>,
    #[serde(default)]
    expires_in_secs: Option<i64>, // None = never
}

/// Mint an enrollment token (ADR 0015 phase 3). Admin or manager (guard-gated to org). A manager
/// may mint only user-role tokens (no privilege escalation, like `admin_create_user`); an admin may
/// mint user or manager — never admin (that keeps its escrow-crypto create path). The plaintext is
/// returned ONCE; only its hash is stored.
async fn admin_create_token(
    State(state): State<ServerState>,
    Extension(caller): Extension<Arc<User>>,
    Json(req): Json<CreateTokenReq>,
) -> Result<Response, AppError> {
    if !invitations_allowed(&state).await? {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "invitations are disabled on this instance" })),
        )
            .into_response());
    }
    if req.role == Role::Admin {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "admin tokens are not allowed" })),
        )
            .into_response());
    }
    if caller.role == Role::Manager && req.role != Role::User {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "managers can only mint user tokens" })),
        )
            .into_response());
    }
    // A past/zero expiry would mint a dead token — reject it (a client date-picker in the past).
    if matches!(req.expires_in_secs, Some(s) if s <= 0) {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "expiry must be in the future" })),
        )
            .into_response());
    }
    // A recipe may only grant membership to teams the minter can administer (org-admins pass all),
    // mirroring add_team_member — otherwise a token would bypass per-team authorization.
    for t in &req.teams {
        if !rite_core::teams::team_exists(state.db.pool(), &t.team_id).await? {
            return Ok((
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "unknown team" })),
            )
                .into_response());
        }
        if !can_admin_team(&state, &caller, &t.team_id).await? {
            return Ok((
                StatusCode::FORBIDDEN,
                Json(
                    json!({ "error": "membership can only be granted to a team the caller administers" }),
                ),
            )
                .into_response());
        }
    }
    let teams = req
        .teams
        .into_iter()
        .map(|t| {
            let role = t
                .team_role
                .as_deref()
                .map(rite_core::teams::TeamRole::parse)
                .unwrap_or(rite_core::teams::TeamRole::Member);
            (t.team_id, role)
        })
        .collect();
    let (token, info) = rite_core::enrollment::create(
        state.db.pool(),
        rite_core::enrollment::NewToken {
            role: req.role,
            teams,
            expires_in_secs: req.expires_in_secs,
        },
        &caller.id,
    )
    .await?;
    Ok((
        StatusCode::CREATED,
        Json(json!({ "token": token, "info": info })),
    )
        .into_response())
}

async fn admin_list_tokens(
    State(state): State<ServerState>,
    Extension(caller): Extension<Arc<User>>,
) -> Result<Json<Vec<rite_core::enrollment::TokenInfo>>, AppError> {
    let mut tokens = rite_core::enrollment::list(state.db.pool()).await?;
    // Owner rule: a manager manages only what's below them — user-role invitations. Admins see all.
    if caller.role != Role::Admin {
        tokens.retain(|t| t.role == Role::User);
    }
    Ok(Json(tokens))
}

async fn admin_revoke_token(
    State(state): State<ServerState>,
    Extension(caller): Extension<Arc<User>>,
    Path(id): Path<String>,
) -> Result<Response, AppError> {
    match rite_core::enrollment::role_of(state.db.pool(), &id).await? {
        None => return Ok(StatusCode::NOT_FOUND.into_response()),
        // A manager can only revoke tokens it could itself mint (user-role).
        Some(role) if caller.role != Role::Admin && role != Role::User => {
            return Ok((
                StatusCode::FORBIDDEN,
                Json(json!({ "error": "this token is not the caller's to manage" })),
            )
                .into_response());
        }
        _ => {}
    }
    Ok(
        if rite_core::enrollment::revoke(state.db.pool(), &id).await? {
            StatusCode::NO_CONTENT.into_response()
        } else {
            StatusCode::NOT_FOUND.into_response()
        },
    )
}

/// The current authenticated user (guard inserted it) + its vault key material,
/// so a client that reloaded can re-unwrap its user key without a fresh login.
async fn server_me(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
) -> Result<Json<Value>, AppError> {
    let vault = server_auth::get_user_vault(state.db.pool(), &user.id).await?;
    Ok(Json(json!({ "user": (*user).clone(), "vault": vault })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChangePasswordReq {
    salt: String, // hex
    params: server_auth::KdfParams,
    auth_hash: String,
    master_salt: String, // hex
    protected_user_key: String,
    public_key: String, // hex (X25519)
    protected_private_key: String,
}

/// Replace the caller's own password + vault with client-derived material (the "set your
/// own password" flow — used at first login and after an admin reset). The client generates
/// a brand-new keypair, so the server (and the admin who set the initial password) can no
/// longer derive the vault key; the must-change flag is cleared. The server never sees the
/// password. The current session stays valid.
async fn change_password(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
    token: Option<Extension<SessionToken>>,
    Json(req): Json<ChangePasswordReq>,
) -> Result<Response, AppError> {
    let salt = server_auth::parse_hex_salt(&req.salt)?;
    let vault = server_auth::VaultKey {
        master_salt: server_auth::parse_hex_salt(&req.master_salt)?,
        protected_user_key: req.protected_user_key,
        public_key: req.public_key,
        protected_private_key: req.protected_private_key,
    };
    Ok(
        if server_auth::set_credentials(
            state.db.pool(),
            &user.id,
            &salt,
            req.params,
            &req.auth_hash,
            &vault,
            false,
        )
        .await?
        {
            // A new password ends every OTHER session: one that knew the old password, or
            // stole a token, does not outlive the change. The caller's own carries on.
            let keep = token.map(|Extension(SessionToken(t))| t);
            match keep {
                Some(keep) => state.revoke_live(&user.id, Some(&keep)).await?,
                None => state.revoke_live(&user.id, None).await?,
            }
            StatusCode::NO_CONTENT.into_response()
        } else {
            StatusCode::NOT_FOUND.into_response()
        },
    )
}

// --- per-user library tree (ADR 0016 view hierarchy) ------------------------
// An opaque, client-encrypted blob (folders + collection placement). The server
// stores/returns it verbatim and never reads it (zero-knowledge).

async fn get_library(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
) -> Result<Json<Value>, AppError> {
    let blob = rite_core::library_store::get(state.db.pool(), &user.id).await?;
    Ok(Json(json!({ "blob": blob })))
}

/// The account's layouts, as a sealed blob (ADR 0027).
///
/// A second route rather than a shape for `/api/layouts`: that one returns `text`, and in
/// accounts mode the server cannot, because it cannot decrypt. `updated_at` rides along so
/// the editor can show when the other machine last wrote.
async fn get_user_layouts(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
) -> Result<Json<Value>, AppError> {
    let row = rite_core::layouts_store::get(state.db.pool(), &user.id).await?;
    let (blob, updated_at) = match row {
        Some((blob, at)) => (Some(blob), Some(at)),
        None => (None, None),
    };
    Ok(Json(json!({ "blob": blob, "updatedAt": updated_at })))
}

async fn set_user_layouts(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
    Json(req): Json<VaultBlobReq>,
) -> Result<StatusCode, AppError> {
    rite_core::layouts_store::set(state.db.pool(), &user.id, &req.blob).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn set_library(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
    Json(req): Json<VaultBlobReq>,
) -> Result<StatusCode, AppError> {
    rite_core::library_store::set(state.db.pool(), &user.id, &req.blob).await?;
    Ok(StatusCode::NO_CONTENT)
}

// --- admin (role-gated by the guard: /api/admin/* requires role=admin) ------

async fn admin_list_users(State(state): State<ServerState>) -> Result<Json<Vec<User>>, AppError> {
    Ok(Json(server_auth::list_users(state.db.pool()).await?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateUserReq {
    username: String,
    salt: String, // hex
    params: KdfParams,
    auth_hash: String,
    role: Role,
    // The admin sets the initial password, so its browser generates the new
    // user's vault key material too (ADR 0011 / 0013). The user changes it later.
    master_salt: String, // hex
    protected_user_key: String,
    public_key: String, // hex (X25519)
    protected_private_key: String,
}

fn role_rank(r: Role) -> u8 {
    match r {
        Role::Admin => 2,
        Role::Manager => 1,
        Role::User => 0,
    }
}

/// RBAC hierarchy (owner rule): may `caller` manage — change role, disable, reset, or delete — an
/// account whose current role is `target`? A caller only ever acts on ranks **below** their own,
/// never at or above it: a manager touches regular users only (never other managers or admins).
/// Admins are the top tier with no higher authority, so they self-govern (incl. peers) — that's what
/// makes offboarding another admin possible, via the escrow-rotating disable/delete paths.
fn can_manage(caller: Role, target: Role) -> bool {
    match caller {
        Role::Admin => true,
        Role::Manager => role_rank(target) < role_rank(Role::Manager),
        Role::User => false,
    }
}

async fn admin_create_user(
    State(state): State<ServerState>,
    Extension(caller): Extension<Arc<User>>,
    Json(req): Json<CreateUserReq>,
) -> Result<Response, AppError> {
    // A manager may invite regular users, but never create admins/managers (no privilege escalation);
    // admins may create any role.
    if caller.role == Role::Manager && req.role != Role::User {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "managers can only create regular users" })),
        )
            .into_response());
    }
    let salt = server_auth::parse_hex_salt(&req.salt)?;
    let vault = server_auth::VaultKey {
        master_salt: server_auth::parse_hex_salt(&req.master_salt)?,
        protected_user_key: req.protected_user_key.clone(),
        public_key: req.public_key.clone(),
        protected_private_key: req.protected_private_key.clone(),
    };
    match server_auth::create_user(
        state.db.pool(),
        &req.username,
        &salt,
        req.params,
        &req.auth_hash,
        req.role,
        &vault,
        true, // admin-provisioned → force a password change on first login (re-keys the vault)
    )
    .await
    {
        Ok(user) => Ok((StatusCode::CREATED, Json(user)).into_response()),
        // Almost always a duplicate username (UNIQUE constraint).
        Err(_) => Ok((
            StatusCode::CONFLICT,
            Json(json!({ "error": "username already exists" })),
        )
            .into_response()),
    }
}

#[derive(Deserialize)]
struct StatusReq {
    status: String,
}

async fn admin_set_status(
    State(state): State<ServerState>,
    Extension(current): Extension<Arc<User>>,
    Path(id): Path<String>,
    Json(req): Json<StatusReq>,
) -> Result<Response, AppError> {
    if id == current.id {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "an account cannot change its own status" })),
        )
            .into_response());
    }
    if req.status != "active" && req.status != "disabled" {
        return Ok((StatusCode::BAD_REQUEST, "invalid status").into_response());
    }
    let Some(target_role) = server_auth::get_role(state.db.pool(), &id).await? else {
        return Ok((StatusCode::NOT_FOUND, "unknown user").into_response());
    };
    if !can_manage(current.role, target_role) {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "an account at or above the caller's level cannot be managed" })),
        )
            .into_response());
    }
    let ok = server_auth::set_user_status(state.db.pool(), &id, &req.status).await?;
    if ok && req.status != "active" {
        state.revoke_live(&id, None).await?;
    }
    Ok(if ok {
        StatusCode::NO_CONTENT.into_response()
    } else {
        StatusCode::NOT_FOUND.into_response()
    })
}

#[derive(Deserialize)]
struct RoleReq {
    role: Role,
}

/// Change a user's server role. Admin-only (the /api/admin guard enforces it). Restricted to
/// `user` ⇄ `manager`: assigning `admin`, or changing an existing admin's role, keeps its own
/// escrow-group crypto path (out of scope). You can't change your own role.
async fn admin_set_role(
    State(state): State<ServerState>,
    Extension(current): Extension<Arc<User>>,
    Path(id): Path<String>,
    Json(req): Json<RoleReq>,
) -> Result<Response, AppError> {
    if id == current.id {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "an account cannot change its own role" })),
        )
            .into_response());
    }
    let Some(target_role) = server_auth::get_role(state.db.pool(), &id).await? else {
        return Ok((StatusCode::NOT_FOUND, "unknown user").into_response());
    };
    // Owner rule: only manage ranks below yours (a manager can't touch peers/admins).
    if !can_manage(current.role, target_role) {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "an account at or above the caller's level cannot be managed" })),
        )
            .into_response());
    }
    // An existing admin's role isn't flipped here — that must go through the escrow-rotating
    // disable/delete paths, not a bare role change.
    if target_role == Role::Admin {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(
                json!({ "error": "an admin's role cannot be changed here — disable or delete the account instead" }),
            ),
        )
            .into_response());
    }
    // Assignment ceiling: admins may assign any role (incl. promoting to admin); a manager may only
    // assign a role strictly below manager (i.e. user) — never create a peer or a superior.
    let assign_ok = current.role == Role::Admin || role_rank(req.role) < role_rank(current.role);
    if !assign_ok {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "a role at or above the caller's own cannot be assigned" })),
        )
            .into_response());
    }
    let ok = server_auth::set_role(state.db.pool(), &id, req.role).await?;
    Ok(if ok {
        StatusCode::NO_CONTENT.into_response()
    } else {
        StatusCode::NOT_FOUND.into_response()
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResetUserReq {
    salt: String, // hex
    params: server_auth::KdfParams,
    auth_hash: String,
    master_salt: String, // hex
    protected_user_key: String,
    public_key: String, // hex (X25519)
    protected_private_key: String,
}

/// Admin-authorised account reset (ADR 0010 addendum): the admin re-provisions a temp vault
/// (they relay the temp password out-of-band) + must-change so the user sets their own next
/// login; the user's sharing crypto is WIPED (they re-request access). Identity + team
/// memberships are KEPT. The admin can't reset themselves.
async fn admin_reset_user(
    State(state): State<ServerState>,
    Extension(current): Extension<Arc<User>>,
    Path(id): Path<String>,
    Json(req): Json<ResetUserReq>,
) -> Result<Response, AppError> {
    if id == current.id {
        return Ok((StatusCode::BAD_REQUEST, "you can't reset your own account").into_response());
    }
    let Some(target_role) = server_auth::get_role(state.db.pool(), &id).await? else {
        return Ok((StatusCode::NOT_FOUND, "unknown user").into_response());
    };
    if !can_manage(current.role, target_role) {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "an account at or above the caller's level cannot be managed" })),
        )
            .into_response());
    }
    let salt = server_auth::parse_hex_salt(&req.salt)?;
    let vault = server_auth::VaultKey {
        master_salt: server_auth::parse_hex_salt(&req.master_salt)?,
        protected_user_key: req.protected_user_key,
        public_key: req.public_key,
        protected_private_key: req.protected_private_key,
    };
    // must_change = true: the temp password is admin-known, so the user re-keys on next login.
    if !server_auth::set_credentials(
        state.db.pool(),
        &id,
        &salt,
        req.params,
        &req.auth_hash,
        &vault,
        true,
    )
    .await?
    {
        return Ok((StatusCode::NOT_FOUND, "unknown user").into_response());
    }
    coll::wipe_user_sharing(state.db.pool(), &id).await?;
    // The account's credentials are the admin's temporary ones now: nothing signed in
    // under the old ones stays, live or stored.
    state.revoke_live(&id, None).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn admin_delete_user(
    State(state): State<ServerState>,
    Extension(current): Extension<Arc<User>>,
    Path(id): Path<String>,
) -> Result<Response, AppError> {
    if id == current.id {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "an account cannot delete itself" })),
        )
            .into_response());
    }
    let Some(target_role) = server_auth::get_role(state.db.pool(), &id).await? else {
        return Ok((StatusCode::NOT_FOUND, "unknown user").into_response());
    };
    if !can_manage(current.role, target_role) {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "an account at or above the caller's level cannot be managed" })),
        )
            .into_response());
    }
    let ok = server_auth::delete_user(state.db.pool(), &id).await?;
    if ok {
        state.revoke_live(&id, None).await?;
    }
    Ok(if ok {
        StatusCode::NO_CONTENT.into_response()
    } else {
        StatusCode::NOT_FOUND.into_response()
    })
}

// --- teams / RBAC (product-model.md) ----------------------------------------
// Org-admin (users.role == Admin) manages all teams and any membership. A
// team-admin (team_members.role == Admin) manages its own team's membership. A
// member can view its team. These are the authz primitives the future `scope`
// (user|team) resource authorization will build on.

fn is_org_admin(user: &User) -> bool {
    user.role == Role::Admin
}

/// May `user` administer team `team_id` (manage members)? Org-admin or team-admin.
async fn can_admin_team(state: &ServerState, user: &User, team_id: &str) -> Result<bool, AppError> {
    if is_org_admin(user) {
        return Ok(true);
    }
    Ok(
        rite_core::teams::team_role(state.db.pool(), team_id, &user.id).await?
            == Some(rite_core::teams::TeamRole::Admin),
    )
}

/// May `user` view team `team_id`? Org-admin or any member.
async fn can_view_team(state: &ServerState, user: &User, team_id: &str) -> Result<bool, AppError> {
    if is_org_admin(user) {
        return Ok(true);
    }
    Ok(
        rite_core::teams::team_role(state.db.pool(), team_id, &user.id)
            .await?
            .is_some(),
    )
}

/// `?q=` filters by name, `?limit=`/`?offset=` cut the page. Absent, it is the first 25 —
/// not the whole table, which is what this used to return on every open of the console.
#[derive(Deserialize)]
struct TeamsQuery {
    q: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

async fn admin_list_teams(
    State(state): State<ServerState>,
    Query(params): Query<TeamsQuery>,
) -> Result<Json<rite_core::teams::TeamPage>, AppError> {
    Ok(Json(
        rite_core::teams::list_teams_page(
            state.db.pool(),
            params.q.as_deref(),
            params.limit.unwrap_or(25),
            params.offset.unwrap_or(0),
        )
        .await?,
    ))
}

#[derive(Deserialize)]
struct CreateTeamReq {
    name: String,
}

async fn admin_create_team(
    State(state): State<ServerState>,
    Json(req): Json<CreateTeamReq>,
) -> Result<Response, AppError> {
    let name = req.name.trim();
    if name.is_empty() {
        return Ok((StatusCode::BAD_REQUEST, "team name required").into_response());
    }
    match rite_core::teams::create_team(state.db.pool(), name).await {
        Ok(team) => Ok((StatusCode::CREATED, Json(team)).into_response()),
        Err(_) => Ok((
            StatusCode::CONFLICT,
            Json(json!({ "error": "team name already exists" })),
        )
            .into_response()),
    }
}

async fn admin_delete_team(
    State(state): State<ServerState>,
    Path(id): Path<String>,
) -> Result<StatusCode, AppError> {
    Ok(
        if rite_core::teams::delete_team(state.db.pool(), &id).await? {
            StatusCode::NO_CONTENT
        } else {
            StatusCode::NOT_FOUND
        },
    )
}

// --- collections governance (admin; guard-gated to admin role) ---------------

/// Every collection with member + item counts (no key needed; names stay encrypted).
async fn admin_list_collections(
    State(state): State<ServerState>,
) -> Result<Json<Vec<coll::CollectionSummary>>, AppError> {
    Ok(Json(coll::list_all_collections(state.db.pool()).await?))
}

/// The members of any collection (admin can inspect membership without the key).
async fn admin_collection_members(
    State(state): State<ServerState>,
    Path(id): Path<String>,
) -> Result<Json<Vec<coll::CollectionMember>>, AppError> {
    Ok(Json(coll::list_members(state.db.pool(), &id).await?))
}

/// Revoke a member's access (deletes their sealed key row — no key needed).
async fn admin_remove_collection_member(
    State(state): State<ServerState>,
    Path((id, target)): Path<(String, String)>,
) -> Result<StatusCode, AppError> {
    Ok(
        if coll::remove_member(state.db.pool(), &id, &target).await? {
            StatusCode::NO_CONTENT
        } else {
            StatusCode::NOT_FOUND
        },
    )
}

/// Force-delete a collection for everyone (governance/cleanup).
async fn admin_delete_collection(
    State(state): State<ServerState>,
    Path(id): Path<String>,
) -> Result<StatusCode, AppError> {
    Ok(if coll::delete_collection(state.db.pool(), &id).await? {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::NOT_FOUND
    })
}

// --- Admin-group escrow endpoints (ADR 0016 split-key) ----------------------

/// The current Admin-group public key (member-readable — it is public). A collection
/// creator seals its metaKey to this so admins can later read the name. Null if no
/// admin has bootstrapped the group yet (the name simply stays admin-invisible).
async fn collections_group_key_ep(
    State(state): State<ServerState>,
) -> Result<Json<Option<coll::AdminGroupKey>>, AppError> {
    Ok(Json(coll::current_admin_group(state.db.pool()).await?))
}

/// Same, on the admin surface (used during rotation to read the prior epoch pubkey).
async fn admin_group_key_ep(
    State(state): State<ServerState>,
) -> Result<Json<Option<coll::AdminGroupKey>>, AppError> {
    Ok(Json(coll::current_admin_group(state.db.pool()).await?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AdminGroupGrantReq {
    user_id: String,
    protected_private_key: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetAdminGroupReq {
    epoch: i64,
    public_key: String,
    grants: Vec<AdminGroupGrantReq>,
}

/// Bootstrap or rotate the Admin group: a client-admin generated a fresh keypair,
/// sealed the private key to each admin, and (on rotation) re-sealed every collection
/// escrow. The server just records the new epoch + grants — it never sees a key.
async fn set_admin_group_ep(
    State(state): State<ServerState>,
    Json(req): Json<SetAdminGroupReq>,
) -> Result<StatusCode, AppError> {
    let grants: Vec<(String, String)> = req
        .grants
        .into_iter()
        .map(|g| (g.user_id, g.protected_private_key))
        .collect();
    coll::set_admin_group(state.db.pool(), req.epoch, &req.public_key, &grants).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// This admin's sealed group private key for the current epoch (404 if they hold no
/// grant yet — e.g. promoted after the last rotation, awaiting a re-grant).
async fn admin_group_grant_ep(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
) -> Result<Response, AppError> {
    Ok(
        match coll::admin_group_grant(state.db.pool(), &user.id).await? {
            Some(g) => Json(g).into_response(),
            None => StatusCode::NOT_FOUND.into_response(),
        },
    )
}

/// Grant a (newly-added/promoted) admin the CURRENT group private key sealed to them —
/// the O(1) "add an admin" path: no rotation, no per-collection work. The acting admin
/// did the sealing; the server just records the grant for the current epoch.
async fn add_admin_group_grant_ep(
    State(state): State<ServerState>,
    Json(req): Json<AdminGroupGrantReq>,
) -> Result<Response, AppError> {
    let Some(group) = coll::current_admin_group(state.db.pool()).await? else {
        return Ok((StatusCode::CONFLICT, "no admin group yet").into_response());
    };
    coll::add_admin_group_grant(
        state.db.pool(),
        group.epoch,
        &req.user_id,
        &req.protected_private_key,
    )
    .await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// The admins (with published public keys) a group grant can be sealed to.
async fn admin_list_admins_ep(
    State(state): State<ServerState>,
) -> Result<Json<Vec<coll::AdminKey>>, AppError> {
    Ok(Json(coll::list_admins_with_keys(state.db.pool()).await?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetEscrowReq {
    meta_key_group_enc: String,
    group_epoch: i64,
}

/// Re-seal a collection's metaKey escrow to a (new) group epoch — the per-collection
/// step of a rotation, driven by a client-admin who re-sealed with the prior key.
async fn admin_set_escrow_ep(
    State(state): State<ServerState>,
    Path(id): Path<String>,
    Json(req): Json<SetEscrowReq>,
) -> Result<StatusCode, AppError> {
    Ok(
        if coll::set_collection_group_escrow(
            state.db.pool(),
            &id,
            &req.meta_key_group_enc,
            req.group_epoch,
        )
        .await?
        {
            StatusCode::NO_CONTENT
        } else {
            StatusCode::NOT_FOUND
        },
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AdminAddMemberReq {
    user_id: String,
    protected_meta_key: String,
}

/// Admin roster meta-add: grant a user name/roster access to a collection by sealing
/// only its metaKey (the admin holds it via the group escrow). The itemsKey stays
/// unset — machine access requires a real member to seal it. Added as a viewer.
async fn admin_add_collection_member(
    State(state): State<ServerState>,
    Path(id): Path<String>,
    Json(req): Json<AdminAddMemberReq>,
) -> Result<Response, AppError> {
    match coll::add_member_meta_only(
        state.db.pool(),
        &id,
        &req.user_id,
        coll::CollectionRole::Viewer,
        &req.protected_meta_key,
    )
    .await
    {
        Ok(()) => Ok(StatusCode::NO_CONTENT.into_response()),
        Err(_) => Ok((StatusCode::BAD_REQUEST, "unknown user").into_response()),
    }
}

/// Teams the caller belongs to (any authenticated user).
async fn my_teams(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
) -> Result<Json<Vec<rite_core::teams::UserTeam>>, AppError> {
    Ok(Json(
        rite_core::teams::list_teams_for_user(state.db.pool(), &user.id).await?,
    ))
}

async fn team_members(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
    Path(id): Path<String>,
) -> Result<Response, AppError> {
    if !can_view_team(&state, &user, &id).await? {
        return Ok((StatusCode::FORBIDDEN, "not a member of this team").into_response());
    }
    Ok(Json(rite_core::teams::list_members(state.db.pool(), &id).await?).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetMemberReq {
    user_id: String,
    role: rite_core::teams::TeamRole,
}

async fn add_team_member(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
    Path(id): Path<String>,
    Json(req): Json<SetMemberReq>,
) -> Result<Response, AppError> {
    if !can_admin_team(&state, &user, &id).await? {
        return Ok((StatusCode::FORBIDDEN, "not a team admin").into_response());
    }
    if !rite_core::teams::team_exists(state.db.pool(), &id).await? {
        return Ok((StatusCode::NOT_FOUND, "unknown team").into_response());
    }
    // The FK to users enforces that the target account exists.
    match rite_core::teams::set_member(state.db.pool(), &id, &req.user_id, req.role).await {
        Ok(()) => Ok(StatusCode::NO_CONTENT.into_response()),
        Err(_) => Ok((StatusCode::BAD_REQUEST, "unknown user").into_response()),
    }
}

async fn remove_team_member(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
    Path((id, user_id)): Path<(String, String)>,
) -> Result<Response, AppError> {
    let db = state.db.pool();
    // A team-admin removes anyone; a member may self-leave (remove only themselves).
    let self_leave = user_id == user.id;
    if !can_admin_team(&state, &user, &id).await? && !self_leave {
        return Ok((StatusCode::FORBIDDEN, "not a team admin").into_response());
    }
    // Keep the team managed: the last Manager can't leave/be removed (promote someone first).
    let leaver_role = rite_core::teams::team_role(db, &id, &user_id).await?;
    if leaver_role == Some(rite_core::teams::TeamRole::Admin)
        && rite_core::teams::count_admins(db, &id).await? <= 1
    {
        return Ok((
            StatusCode::CONFLICT,
            "the team needs at least one manager — promote someone first",
        )
            .into_response());
    }
    Ok(
        if rite_core::teams::remove_member(db, &id, &user_id).await? {
            StatusCode::NO_CONTENT.into_response()
        } else {
            StatusCode::NOT_FOUND.into_response()
        },
    )
}

// --- collections (ADR 0016) --------------------------------------------------
// The sharing primitive. Membership = holding the sealed collection key + a role
// (owner/editor/viewer): owner manages membership/roles/delete, owner+editor write
// items, any member reads. The server never parses the encrypted name or blobs.

use rite_core::collection_store as coll;

/// The caller's role in a collection, or `None` if they are not a member.
async fn coll_role(
    state: &ServerState,
    user: &User,
    id: &str,
) -> Result<Option<coll::CollectionRole>, AppError> {
    Ok(coll::collection_role(state.db.pool(), id, &user.id).await?)
}

/// The org user directory (id, username, public key) for the member picker.
async fn directory_ep(
    State(state): State<ServerState>,
) -> Result<Json<Vec<server_auth::DirectoryEntry>>, AppError> {
    Ok(Json(server_auth::list_directory(state.db.pool()).await?))
}

async fn my_collections(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
) -> Result<Json<Vec<coll::UserCollection>>, AppError> {
    Ok(Json(
        coll::list_collections_for_user(state.db.pool(), &user.id).await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateCollectionReq {
    name_enc: String,
    // Split-key model (ADR 0016): metaKey (name/colour) + itemsKey (machines), each
    // sealed to the creator.
    protected_meta_key: String,
    protected_items_key: String,
    // Optional Admin-group escrow: metaKey sealed to the group public key so admins
    // can read the name. Absent when no admin group exists yet (name stays private).
    meta_key_group_enc: Option<String>,
    group_epoch: Option<i64>,
}

async fn create_collection_ep(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
    Json(req): Json<CreateCollectionReq>,
) -> Result<Response, AppError> {
    // Governance: an admin may forbid non-admins from provisioning collections.
    let policy = collection_policy(&state).await?;
    let allow_create = policy
        .get("allowCreate")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    if !allow_create && user.role != Role::Admin {
        return Ok((
            StatusCode::FORBIDDEN,
            "collection creation is restricted to admins",
        )
            .into_response());
    }
    let id = coll::create_collection(
        state.db.pool(),
        &req.name_enc,
        &user.id,
        &req.protected_meta_key,
        &req.protected_items_key,
    )
    .await?;
    if let (Some(enc), Some(epoch)) = (req.meta_key_group_enc.as_ref(), req.group_epoch) {
        coll::set_collection_group_escrow(state.db.pool(), &id, enc, epoch).await?;
    }
    Ok((StatusCode::CREATED, Json(json!({ "id": id }))).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateCollectionReq {
    name_enc: String,
}

async fn update_collection_ep(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
    Path(id): Path<String>,
    Json(req): Json<UpdateCollectionReq>,
) -> Result<Response, AppError> {
    match coll_role(&state, &user, &id).await? {
        Some(r) if r.can_write() => {}
        _ => return Ok((StatusCode::FORBIDDEN, "need write access").into_response()),
    }
    Ok(
        if coll::set_name_enc(state.db.pool(), &id, &req.name_enc).await? {
            StatusCode::NO_CONTENT.into_response()
        } else {
            StatusCode::NOT_FOUND.into_response()
        },
    )
}

/// Set (or clear) a collection's Board blob. `boardEnc: null` clears it. The blob is
/// itemsKey-encrypted client-side; the server stores it opaquely. Editor+ only.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetBoardReq {
    board_enc: Option<String>,
}

async fn set_collection_board_ep(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
    Path(id): Path<String>,
    Json(req): Json<SetBoardReq>,
) -> Result<Response, AppError> {
    match coll_role(&state, &user, &id).await? {
        Some(r) if r.can_write() => {}
        _ => return Ok((StatusCode::FORBIDDEN, "need write access").into_response()),
    }
    Ok(
        if coll::set_board_enc(state.db.pool(), &id, req.board_enc.as_deref()).await? {
            StatusCode::NO_CONTENT.into_response()
        } else {
            StatusCode::NOT_FOUND.into_response()
        },
    )
}

async fn delete_collection_ep(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
    Path(id): Path<String>,
) -> Result<Response, AppError> {
    match coll_role(&state, &user, &id).await? {
        Some(r) if r.can_manage() => {}
        _ => return Ok((StatusCode::FORBIDDEN, "only an owner can delete").into_response()),
    }
    Ok(if coll::delete_collection(state.db.pool(), &id).await? {
        StatusCode::NO_CONTENT.into_response()
    } else {
        StatusCode::NOT_FOUND.into_response()
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetOfferReq {
    team_id: String,
    discovery_label: String,
}

/// Offer this collection to a team for discovery (owner only): an org link + a plaintext
/// label. The real name and machines stay encrypted; the label is RBAC-gated to the team.
async fn set_collection_offer_ep(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
    Path(id): Path<String>,
    Json(req): Json<SetOfferReq>,
) -> Result<Response, AppError> {
    match coll_role(&state, &user, &id).await? {
        Some(r) if r.can_manage() => {}
        _ => {
            return Ok((
                StatusCode::FORBIDDEN,
                "only an owner can offer a collection",
            )
                .into_response());
        }
    }
    if !rite_core::teams::team_exists(state.db.pool(), &req.team_id).await? {
        return Ok((StatusCode::BAD_REQUEST, "unknown team").into_response());
    }
    let label = req.discovery_label.trim();
    if label.is_empty() {
        return Ok((StatusCode::BAD_REQUEST, "a discovery label is required").into_response());
    }
    Ok(
        if coll::set_collection_offer(state.db.pool(), &id, Some(&req.team_id), Some(label)).await?
        {
            StatusCode::NO_CONTENT.into_response()
        } else {
            StatusCode::NOT_FOUND.into_response()
        },
    )
}

/// Stop offering this collection for discovery (owner only).
async fn clear_collection_offer_ep(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
    Path(id): Path<String>,
) -> Result<Response, AppError> {
    match coll_role(&state, &user, &id).await? {
        Some(r) if r.can_manage() => {}
        _ => {
            return Ok(
                (StatusCode::FORBIDDEN, "only an owner can change the offer").into_response(),
            );
        }
    }
    Ok(
        if coll::set_collection_offer(state.db.pool(), &id, None, None).await? {
            StatusCode::NO_CONTENT.into_response()
        } else {
            StatusCode::NOT_FOUND.into_response()
        },
    )
}

/// Collections offered to the teams the caller belongs to (discovery). Team-member RBAC is
/// enforced in the query; only the plaintext labels are returned.
async fn offered_collections_ep(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
) -> Result<Json<Vec<coll::OfferedCollection>>, AppError> {
    Ok(Json(
        coll::list_offered_to_user(state.db.pool(), &user.id).await?,
    ))
}

/// Request access to a collection offered to one of the caller's teams. RBAC: the collection
/// must be discoverable by the caller (offered to a team they belong to); already-members and
/// non-discoverers are rejected. Idempotent.
async fn request_access_ep(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
    Path(id): Path<String>,
) -> Result<Response, AppError> {
    if coll_role(&state, &user, &id).await?.is_some() {
        return Ok((StatusCode::CONFLICT, "you already have access").into_response());
    }
    let can_discover = coll::list_offered_to_user(state.db.pool(), &user.id)
        .await?
        .iter()
        .any(|o| o.id == id);
    if !can_discover {
        return Ok((StatusCode::FORBIDDEN, "not discoverable by you").into_response());
    }
    coll::add_access_request(state.db.pool(), &id, &user.id).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResolveRequestReq {
    user_id: String,
}

/// Dismiss a pending access request (owner/editor). Granting is a re-seal via the member
/// endpoint, which the client follows with this to clear the request.
async fn resolve_access_request_ep(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
    Path(id): Path<String>,
    Json(req): Json<ResolveRequestReq>,
) -> Result<Response, AppError> {
    match coll_role(&state, &user, &id).await? {
        Some(r) if r.can_write() => {}
        _ => return Ok((StatusCode::FORBIDDEN, "only a key-holder can resolve").into_response()),
    }
    Ok(
        if coll::remove_access_request(state.db.pool(), &id, &req.user_id).await? {
            StatusCode::NO_CONTENT.into_response()
        } else {
            StatusCode::NOT_FOUND.into_response()
        },
    )
}

/// Access requests the caller can grant (they own/edit the collection). The inbox.
async fn incoming_requests_ep(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
) -> Result<Json<Vec<coll::IncomingRequest>>, AppError> {
    Ok(Json(
        coll::list_incoming_requests(state.db.pool(), &user.id).await?,
    ))
}

async fn collection_members_ep(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
    Path(id): Path<String>,
) -> Result<Response, AppError> {
    if coll_role(&state, &user, &id).await?.is_none() {
        return Ok((StatusCode::FORBIDDEN, "not a member").into_response());
    }
    Ok(Json(coll::list_members(state.db.pool(), &id).await?).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AddCollectionMemberReq {
    user_id: String,
    role: coll::CollectionRole,
    // metaKey + itemsKey sealed to the new member.
    protected_meta_key: String,
    protected_items_key: String,
}

async fn add_collection_member_ep(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
    Path(id): Path<String>,
    Json(req): Json<AddCollectionMemberReq>,
) -> Result<Response, AppError> {
    match coll_role(&state, &user, &id).await? {
        Some(r) if r.can_manage() => {}
        _ => return Ok((StatusCode::FORBIDDEN, "only an owner can add members").into_response()),
    }
    // Governance (org-admins bypass both limits).
    if user.role != Role::Admin {
        let policy = collection_policy(&state).await?;
        // Member cap (0 = unlimited).
        let max = policy
            .get("maxMembers")
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        if max > 0 {
            let count = coll::list_members(state.db.pool(), &id).await?.len() as i64;
            if count >= max {
                return Ok(
                    (StatusCode::CONFLICT, "collection is at its member limit").into_response()
                );
            }
        }
        // No sharing outside teams: the target must share a team with the person adding them.
        let allow_outside = policy
            .get("allowSharingOutsideTeams")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        if !allow_outside
            && !rite_core::teams::users_share_team(state.db.pool(), &user.id, &req.user_id).await?
        {
            return Ok((
                StatusCode::FORBIDDEN,
                "you can only add members you share a team with",
            )
                .into_response());
        }
    }
    match coll::add_member(
        state.db.pool(),
        &id,
        &req.user_id,
        req.role,
        &req.protected_meta_key,
        &req.protected_items_key,
    )
    .await
    {
        Ok(()) => Ok(StatusCode::NO_CONTENT.into_response()),
        Err(_) => Ok((StatusCode::BAD_REQUEST, "unknown user").into_response()),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetRoleReq {
    role: coll::CollectionRole,
}

async fn set_collection_role_ep(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
    Path((id, target)): Path<(String, String)>,
    Json(req): Json<SetRoleReq>,
) -> Result<Response, AppError> {
    match coll_role(&state, &user, &id).await? {
        Some(r) if r.can_manage() => {}
        _ => return Ok((StatusCode::FORBIDDEN, "only an owner can change roles").into_response()),
    }
    // Keep at least one owner: refuse to demote the last owner.
    if req.role != coll::CollectionRole::Owner
        && coll::collection_role(state.db.pool(), &id, &target).await?
            == Some(coll::CollectionRole::Owner)
        && coll::count_owners(state.db.pool(), &id).await? <= 1
    {
        return Ok((
            StatusCode::CONFLICT,
            "a collection needs at least one owner",
        )
            .into_response());
    }
    Ok(
        if coll::set_role(state.db.pool(), &id, &target, req.role).await? {
            StatusCode::NO_CONTENT.into_response()
        } else {
            (StatusCode::NOT_FOUND, "not a member").into_response()
        },
    )
}

async fn remove_collection_member_ep(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
    Path((id, target)): Path<(String, String)>,
) -> Result<Response, AppError> {
    let self_leave = target == user.id;
    match coll_role(&state, &user, &id).await? {
        Some(r) if r.can_manage() || self_leave => {}
        Some(_) => {
            return Ok((StatusCode::FORBIDDEN, "only an owner can remove members").into_response());
        }
        None => return Ok((StatusCode::FORBIDDEN, "not a member").into_response()),
    }
    // Keep at least one owner (also blocks the last owner from leaving).
    if coll::collection_role(state.db.pool(), &id, &target).await?
        == Some(coll::CollectionRole::Owner)
        && coll::count_owners(state.db.pool(), &id).await? <= 1
    {
        return Ok((
            StatusCode::CONFLICT,
            "a collection needs at least one owner",
        )
            .into_response());
    }
    Ok(
        if coll::remove_member(state.db.pool(), &id, &target).await? {
            StatusCode::NO_CONTENT.into_response()
        } else {
            StatusCode::NOT_FOUND.into_response()
        },
    )
}

async fn collection_items_ep(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
    Path(id): Path<String>,
) -> Result<Response, AppError> {
    if coll_role(&state, &user, &id).await?.is_none() {
        return Ok((StatusCode::FORBIDDEN, "not a member").into_response());
    }
    Ok(Json(coll::list_items(state.db.pool(), &id).await?).into_response())
}

async fn create_collection_item_ep(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
    Path(id): Path<String>,
    Json(req): Json<VaultBlobReq>,
) -> Result<Response, AppError> {
    match coll_role(&state, &user, &id).await? {
        Some(r) if r.can_write() => {}
        _ => return Ok((StatusCode::FORBIDDEN, "need write access").into_response()),
    }
    let item = coll::create_item(state.db.pool(), &id, &req.blob).await?;
    Ok((StatusCode::CREATED, Json(item)).into_response())
}

async fn update_collection_item_ep(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
    Path((id, item_id)): Path<(String, String)>,
    Json(req): Json<VaultBlobReq>,
) -> Result<Response, AppError> {
    match coll_role(&state, &user, &id).await? {
        Some(r) if r.can_write() => {}
        _ => return Ok((StatusCode::FORBIDDEN, "need write access").into_response()),
    }
    Ok(
        if coll::update_item(state.db.pool(), &id, &item_id, &req.blob).await? {
            StatusCode::NO_CONTENT.into_response()
        } else {
            (StatusCode::NOT_FOUND, "unknown item").into_response()
        },
    )
}

async fn delete_collection_item_ep(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
    Path((id, item_id)): Path<(String, String)>,
) -> Result<Response, AppError> {
    match coll_role(&state, &user, &id).await? {
        Some(r) if r.can_write() => {}
        _ => return Ok((StatusCode::FORBIDDEN, "need write access").into_response()),
    }
    Ok(
        if coll::delete_item(state.db.pool(), &id, &item_id).await? {
            StatusCode::NO_CONTENT.into_response()
        } else {
            (StatusCode::NOT_FOUND, "unknown item").into_response()
        },
    )
}

// --- settings (per-key) -----------------------------------------------------

/// Instance settings that belong to a validated `/api/admin/*` route.
///
/// Those routes check the value and honour the configuration lock (ADR 0020); this one
/// takes a string. `default_shell` is the clearest case — four names are allowed there,
/// and any path at all would be allowed here — but each of these is a policy the whole
/// instance obeys, so none of them is this route's to write.
const ADMIN_ROUTE_SETTINGS: &[&str] = &[
    "agent_policy",
    "allow_instance_preconnect",
    "allow_instance_shell",
    "allow_invitations",
    "allow_quick_ssh",
    "allow_secret_reveal",
    "allow_secret_storage",
    "allow_shell_choice",
    "collection_policy",
    "confirm_role_change",
    "dashboard_policy",
    "default_shell",
    "healthcheck",
    "host_key_verification_mode",
    "instance_name",
    "layouts_policy",
    "open_registration",
    "session_persistence",
];

/// Who may read and write this table through the generic route.
///
/// In a local vault it is the person's own machine and their own settings file: anyone
/// who got past the loopback token is that person (ADR 0009). On a shared server the
/// same table is the INSTANCE's — `rite-core` reads `host_key_verification_mode` from it
/// for every connection it opens, for everyone — and the role check only ever covered
/// `/api/admin`, so any account could write any key here: a regular user could turn
/// host-key verification off for the whole instance, or hand the server a `default_shell`
/// the admin route would have refused. Device preferences (auto-lock, clipboard) are the
/// client's own and no longer travel here at all (`settingsStore.ts`).
fn settings_route_refusal(
    state: &ServerState,
    user: &Option<Extension<Arc<User>>>,
) -> Option<Response> {
    if !state.accounts {
        return None;
    }
    match as_user(user).map(|u| u.role) {
        Some(Role::Admin) => None,
        _ => Some(
            (
                StatusCode::FORBIDDEN,
                "on a shared server these are instance settings: an administrator changes                  them in the console (/api/admin/*), and this client keeps its own                  preferences for itself",
            )
                .into_response(),
        ),
    }
}

async fn get_setting(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Path(key): Path<String>,
) -> Result<Response, AppError> {
    if let Some(refusal) = settings_route_refusal(&state, &user) {
        return Ok(refusal);
    }
    Ok(Json(state.db.get_setting(&key).await?).into_response())
}

#[derive(Deserialize)]
struct ValueReq {
    value: String,
}

async fn set_setting(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Path(key): Path<String>,
    Json(req): Json<ValueReq>,
) -> Result<Response, AppError> {
    if let Some(refusal) = settings_route_refusal(&state, &user) {
        return Ok(refusal);
    }
    if state.accounts {
        if ADMIN_ROUTE_SETTINGS.contains(&key.as_str()) {
            return Ok((
                StatusCode::CONFLICT,
                format!(
                    "`{key}` is an instance policy with its own validated route under /api/admin"
                ),
            )
                .into_response());
        }
        if let Some(refusal) = managed_refusal(&state, &key) {
            return Ok(refusal);
        }
    }
    state.db.set_setting(&key, &req.value).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// Where this computer keeps its workspace file. `None` when the platform has no
/// config directory, which is also how a deployment with no filesystem behaves.
///
/// `RITE_LAYOUTS_FILE` overrides the location so the file can live in a dotfiles
/// repository or beside a project. `dirs::config_dir()` reads `XDG_CONFIG_HOME`
/// before `$HOME/.config`, which is what a test harness has to pin to stay out of
/// the real one.
fn layouts_path() -> Option<std::path::PathBuf> {
    layouts_path_from(std::env::var_os("RITE_LAYOUTS_FILE"))
}

/// The resolution, with the variable's value passed in.
///
/// Split out so a test never has to set it. `RITE_LAYOUTS_FILE` is process-global, and the
/// test that exercised it set and restored it around one call while the test beside it
/// called `layouts_path()` twice — so roughly one run in three, the two calls straddled the
/// mutation and the suite failed on a path that was correct both times.
fn layouts_path_from(custom: Option<std::ffi::OsString>) -> Option<std::path::PathBuf> {
    if let Some(custom) = custom {
        if !custom.is_empty() {
            return Some(std::path::PathBuf::from(custom));
        }
    }
    dirs::config_dir().map(|d| d.join("rite").join("layouts.toml"))
}

/// Is there a workspace file to offer at all? (ADR 0023)
///
/// A single-operator instance gets a file it can also edit by hand; a shared server gets
/// nothing *here*. What this refuses is a settings ROW — plaintext in a table with no
/// owner column, so one account's machine names would be both readable by the server and
/// overwritable by a colleague. Layouts on an account are neither refused nor here: ADR
/// 0027 keeps them as a blob sealed under the user's own key at `/api/user/layouts`, the
/// way `/api/user/library` already does. So this answers None in accounts mode and the
/// client reads that route instead — two supports, two honest contracts.
fn layouts_file(accounts: bool) -> Option<std::path::PathBuf> {
    if accounts { None } else { layouts_path() }
}

/// Where this context keeps the marks document, which is decided by WHERE THE KEY IS.
///
/// TWO SUPPORTS, AND NO THIRD (ADR 0022 §6, amended in 0.2.9):
///
///   - a server account seals it client-side under the reader's own key, at
///     `/api/user/marks`. This route has nothing to offer there.
///   - A LOCAL VAULT IS A VAULT. The master key exists and this process is holding it, so
///     the document is sealed with it and kept in the vault's own database.
///   - and with no vault at all there is NO SUPPORT. Not a file in the clear, which is
///     what this was for one unreleased cycle: a labelled conversation names a project and
///     a customer, and the one place Rite wrote a person's own annotations unsealed was
///     this file. The binary executes; the vault remembers. An agent can still be found,
///     read and resumed with no vault — it cannot be enriched, because there is nowhere
///     honest to put the enrichment.
enum MarksSupport {
    Account,
    Vault([u8; 32]),
    /// No vault here, so nothing may be written and nothing is read.
    None,
}

async fn marks_support(state: &ServerState) -> MarksSupport {
    if state.accounts {
        return MarksSupport::Account;
    }
    // `get_master_key` answers only while the vault is unlocked, which is exactly the
    // question being asked — so its error is the "no vault" branch and not a failure.
    if let Ok(key) = state.auth.get_master_key().await {
        return MarksSupport::Vault(*key.as_bytes());
    }
    MarksSupport::None
}

async fn get_marks(State(state): State<ServerState>) -> Result<Json<Value>, AppError> {
    get_vault_document(&state, rite_core::vault_documents::MARKS).await
}

async fn put_marks(
    State(state): State<ServerState>,
    Json(req): Json<ValueReq>,
) -> Result<StatusCode, AppError> {
    put_vault_document(&state, rite_core::vault_documents::MARKS, &req.value).await
}

/// The snippets library: the same supports as the marks, for the same reason. A command a
/// person saved can name a host, a path or a token, so it is kept in a vault or nowhere.
async fn get_snippets(State(state): State<ServerState>) -> Result<Json<Value>, AppError> {
    get_vault_document(&state, rite_core::vault_documents::SNIPPETS).await
}

async fn put_snippets(
    State(state): State<ServerState>,
    Json(req): Json<ValueReq>,
) -> Result<StatusCode, AppError> {
    put_vault_document(&state, rite_core::vault_documents::SNIPPETS, &req.value).await
}

/// Read one of a person's documents from the local vault. See [`marks_support`].
async fn get_vault_document(state: &ServerState, name: &str) -> Result<Json<Value>, AppError> {
    match marks_support(state).await {
        MarksSupport::Account => Ok(Json(json!({ "text": null, "path": null }))),
        MarksSupport::Vault(key) => {
            let text = rite_core::vault_documents::get(state.db.pool(), &key, name).await?;
            // Nothing written yet is the normal state of a fresh vault; `null` is reserved
            // for "there is no support here", which the client reads as a refusal.
            Ok(Json(
                json!({ "text": text.unwrap_or_default(), "path": null }),
            ))
        }
        // `null`, which the client reads as "there is no support here" — the same answer
        // an account gets, for the same reason: this route is not where those marks live.
        MarksSupport::None => Ok(Json(json!({ "text": null, "path": null }))),
    }
}

/// Write one of a person's documents to the local vault. See [`marks_support`].
async fn put_vault_document(
    state: &ServerState,
    name: &str,
    value: &str,
) -> Result<StatusCode, AppError> {
    match marks_support(state).await {
        // A shared instance has no file to write and must not put this in a table it can
        // read: there the document rides as a sealed blob under `/api/user/`.
        MarksSupport::Account => Ok(StatusCode::NOT_FOUND),
        MarksSupport::Vault(key) => {
            rite_core::vault_documents::set(state.db.pool(), &key, name, value).await?;
            Ok(StatusCode::NO_CONTENT)
        }
        // Nothing to seal with, so nothing is written. The screen does not offer the
        // gesture at all; this is the answer to whoever calls the route anyway.
        MarksSupport::None => Ok(StatusCode::NOT_FOUND),
    }
}

/// How many words the instance vocabulary may declare.
///
/// Duplicated from `INSTANCE_LABELS_MAX` in `store/labelsFormat.ts` — across two languages
/// there is nothing to import — and `e2e/label-caps-check.mjs` asserts the two agree, so
/// neither side can move it alone. The same arrangement `NEW_TAB_CWD_HOME` has.
const INSTANCE_LABELS_MAX: usize = 200;

/// How long one word may be. See `LABEL_MAX` in `store/labelsFormat.ts`.
const LABEL_MAX: usize = 24;

/// How long a description may be. See `DESCRIPTION_MAX` in `store/labelsFormat.ts`.
const DESCRIPTION_MAX: usize = 120;

/// Where the instance vocabulary lives, which is decided by WHO READS IT.
///
/// THREE CASES, AND ONE REFUSAL:
///
///   - `Instance` — a server. Every member reads the list, so it is a plaintext row: a
///     word everyone may read and use has nothing to hide from this process, and sealing
///     it under a key they all hold would buy a key rotation path and no secrecy. What IS
///     secret is which machine wears a word, and that stays in the collection's item.
///   - `Vault` — a local vault, which is an instance of Rite with collections under it.
///     The only reader is the owner, so it is sealed under the master key.
///   - `Locked` — a vault EXISTS and is closed. Not a support but an answer: writing
///     elsewhere would split one person's vocabulary across two places depending on
///     whether they had unlocked. Refused, with a sentence that says which.
///   - `None` — no vault has ever been created here. There is nowhere to put a word and
///     nothing to put one ON: no collections, no machines, and a conversation cannot be
///     enriched without a vault either (ADR 0022 §6, amended in 0.2.9). The screen does
///     not draw the section at all, which is why this is told apart from `Locked`.
///
/// It was a FILE for one unreleased cycle, on the argument that a conversation could be
/// labelled with no vault open. That argument died with the file the marks used: the
/// binary executes, the vault remembers.
enum LabelsSupport {
    Instance,
    Vault([u8; 32]),
    Locked,
    None,
}

async fn labels_support(state: &ServerState) -> LabelsSupport {
    if state.accounts {
        return LabelsSupport::Instance;
    }
    if let Ok(key) = state.auth.get_master_key().await {
        return LabelsSupport::Vault(*key.as_bytes());
    }
    // A vault that exists and is shut is not a vault that is absent. Told apart here
    // because the answers differ: one is a file, the other is "unlock first".
    match state.auth.is_first_run().await {
        Ok(true) => LabelsSupport::None,
        _ => LabelsSupport::Locked,
    }
}

/// Text as it is kept: squeezed to a line, trimmed, capped. See `cleanLabel`.
fn squeeze(raw: &str, cap: usize) -> String {
    raw.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(cap)
        .collect()
}

/// One word, capped at `LABEL_MAX`.
fn clean_label(raw: &str) -> String {
    squeeze(raw, LABEL_MAX)
}

use rite_core::local_collections::{VocabEntry, VocabWord};

/// A colour somebody chose for a word, when it is one.
///
/// SHAPE ONLY, and not membership of the palette. The nine swatches are the client's
/// (`theme/swatches.ts`), and copying them here would be a tenth hand-written list of the
/// same hexes — the thing `e2e/swatch-palette-check.mjs` exists to stop. A colour is not a
/// boundary either: the worst a strange one does is look wrong to the person who typed it.
fn accepted_color(raw: Option<String>) -> Option<String> {
    let value = raw?;
    let hex = value.strip_prefix('#')?;
    (hex.len() == 6 && hex.chars().all(|c| c.is_ascii_hexdigit())).then_some(value)
}

/// The vocabulary as it is stored: cleaned, de-duplicated case-insensitively, capped.
///
/// VALIDATED HERE AS WELL AS IN THE CLIENT, because the client is not the boundary: this
/// route takes a list from whoever reached it, and an uncapped one would put a megabyte in
/// a row every member reads on every open. The FIRST spelling is kept, like the client's.
///
/// A word with no colour goes back out as a BARE STRING, which is what keeps the shape
/// additive: a list nobody has coloured is written exactly as it was before colours
/// existed, and the browser writes the same two shapes (`formatVocab`).
fn accepted_vocabulary(raw: Vec<VocabEntry>) -> Vec<VocabEntry> {
    let mut out: Vec<VocabEntry> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    for value in raw {
        let (text, color, description) = match value {
            VocabEntry::Word(w) => (w, None, None),
            VocabEntry::Full(f) => (f.label, f.color, f.description),
        };
        let label = clean_label(&text);
        if label.is_empty() || !seen.insert(label.to_lowercase()) {
            continue;
        }
        let color = accepted_color(color);
        let description = description
            .map(|d| squeeze(&d, DESCRIPTION_MAX))
            .filter(|d| !d.is_empty());
        // A word with neither goes back out BARE, which is what keeps the shape additive:
        // a list nobody has coloured or described is written exactly as it was before
        // either existed, and the browser writes the same two shapes (`formatVocab`).
        out.push(if color.is_none() && description.is_none() {
            VocabEntry::Word(label)
        } else {
            VocabEntry::Full(VocabWord {
                label,
                color,
                description,
            })
        });
        if out.len() == INSTANCE_LABELS_MAX {
            break;
        }
    }
    out
}

#[derive(Deserialize)]
struct LabelsReq {
    labels: Vec<VocabEntry>,
}

impl LabelsSupport {
    /// Which support answered, for a screen that has to say whether a write will land.
    ///
    /// SAID RATHER THAN GUESSED, because `locked` and `nothing declared yet` both read as
    /// an empty list, and a Save button over the first one can only fail. That exact
    /// mistake shipped once: the section was drawn in a window with no master password and
    /// answered 409 to every press.
    fn name(&self) -> &'static str {
        match self {
            Self::Instance => "instance",
            Self::Vault(_) => "vault",
            Self::Locked => "locked",
            Self::None => "none",
        }
    }
}

async fn get_labels(State(state): State<ServerState>) -> Result<Json<Value>, AppError> {
    let support = labels_support(&state).await;
    let name = support.name();
    let labels = match support {
        LabelsSupport::Instance => rite_core::vault_documents::instance::get(state.db.pool())
            .await?
            .and_then(|raw| serde_json::from_str::<Vec<VocabEntry>>(&raw).ok())
            .unwrap_or_default(),
        LabelsSupport::Vault(key) => {
            let text = rite_core::vault_documents::get(
                state.db.pool(),
                &key,
                rite_core::vault_documents::LABELS,
            )
            .await?;
            text.and_then(|t| serde_json::from_str::<Vec<VocabEntry>>(&t).ok())
                .unwrap_or_default()
        }
        // Nothing to read rather than an error, in both: behind a vault that is shut, or
        // behind no vault at all. The support's name is what lets the screen tell those
        // apart — one says "open it", the other is not drawn.
        LabelsSupport::Locked | LabelsSupport::None => Vec::new(),
    };
    Ok(Json(json!({ "labels": labels, "support": name })))
}

async fn set_labels(
    State(state): State<ServerState>,
    Json(req): Json<LabelsReq>,
) -> Result<Response, AppError> {
    let labels = accepted_vocabulary(req.labels);
    // `anyhow`, because `AppError` converts from that and not from serde's own error.
    let text = serde_json::to_string(&labels).map_err(anyhow::Error::from)?;
    match labels_support(&state).await {
        LabelsSupport::Instance => {
            rite_core::vault_documents::instance::set(state.db.pool(), &text).await?
        }
        LabelsSupport::Vault(key) => {
            rite_core::vault_documents::set(
                state.db.pool(),
                &key,
                rite_core::vault_documents::LABELS,
                &text,
            )
            .await?
        }
        LabelsSupport::Locked => {
            return Ok((
                StatusCode::CONFLICT,
                "this vault is locked: open it and the list is kept sealed with its key",
            )
                .into_response());
        }
        LabelsSupport::None => {
            return Ok((
                StatusCode::NOT_FOUND,
                "a vault holds this list: there is none here to keep it in",
            )
                .into_response());
        }
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// The account's copy, sealed. See `get_user_layouts` — the same arrangement, because a
/// mark holds a machine name and a first message, which this server may not read.
async fn get_user_marks(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
) -> Result<Json<Value>, AppError> {
    let row = rite_core::marks_store::get(state.db.pool(), &user.id).await?;
    let (blob, updated_at) = match row {
        Some((blob, at)) => (Some(blob), Some(at)),
        None => (None, None),
    };
    Ok(Json(json!({ "blob": blob, "updatedAt": updated_at })))
}

async fn set_user_marks(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
    Json(req): Json<VaultBlobReq>,
) -> Result<StatusCode, AppError> {
    rite_core::marks_store::set(state.db.pool(), &user.id, &req.blob).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// The account's snippets library, sealed under the user's key like the marks.
async fn get_user_snippets(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
) -> Result<Json<Value>, AppError> {
    let row = rite_core::user_documents::get(
        state.db.pool(),
        &user.id,
        rite_core::user_documents::SNIPPETS,
    )
    .await?;
    let (blob, updated_at) = match row {
        Some((blob, at)) => (Some(blob), Some(at)),
        None => (None, None),
    };
    Ok(Json(json!({ "blob": blob, "updatedAt": updated_at })))
}

async fn set_user_snippets(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
    Json(req): Json<VaultBlobReq>,
) -> Result<StatusCode, AppError> {
    rite_core::user_documents::set(
        state.db.pool(),
        &user.id,
        rite_core::user_documents::SNIPPETS,
        &req.blob,
    )
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// What a new installation sees instead of an empty box: the shape of the file, as
/// documented. Nothing is written to disk until the user saves, so Reload on an
/// untouched installation shows this again rather than an empty file.
const LAYOUTS_TEMPLATE: &str = r##"# Your workspace: the commands the split menu offers, and what opens in the morning.
# Every key is documented in docs/LAYOUTS.md.

# [[preset]]
# name = "Logs"
# command = "journalctl -fu app"

# [[layout]]
# name = "Morning"
# startup = true
#
#   [[layout.pane]]
#   command = ""                   # the first pane is the whole tab
#
#   [[layout.pane]]
#   machine = "web-01"             # a machine from your library, by name
#   preset = "Logs"                # or command = "..." — one or the other
#   split = "right"                # right, down, left, up — of the previous pane
#   size = "40%"                   # this pane's share of what it cuts
"##;

#[derive(Serialize)]
struct LayoutsFile {
    /// The file's text, or `None` where there is no file — which is how a shell is
    /// told the feature does not exist here, rather than being handed a substitute.
    text: Option<String>,
    /// Where the text came from, so it can be edited by hand too.
    path: Option<String>,
}

async fn get_layouts(State(state): State<ServerState>) -> Result<Json<LayoutsFile>, AppError> {
    if let Some(path) = layouts_file(state.accounts) {
        let text = match tokio::fs::read_to_string(&path).await {
            Ok(t) => t,
            // A missing file is the normal state of a fresh install, not a failure.
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => LAYOUTS_TEMPLATE.to_string(),
            Err(e) => return Err(anyhow::anyhow!("reading {}: {e}", path.display()).into()),
        };
        return Ok(Json(LayoutsFile {
            text: Some(text),
            path: Some(path.display().to_string()),
        }));
    }
    Ok(Json(LayoutsFile {
        text: None,
        path: None,
    }))
}

async fn put_layouts(
    State(state): State<ServerState>,
    Json(req): Json<ValueReq>,
) -> Result<StatusCode, AppError> {
    if let Some(path) = layouts_file(state.accounts) {
        if let Some(dir) = path.parent() {
            tokio::fs::create_dir_all(dir)
                .await
                .map_err(|e| anyhow::anyhow!("creating {}: {e}", dir.display()))?;
        }
        tokio::fs::write(&path, &req.value)
            .await
            .map_err(|e| anyhow::anyhow!("writing {}: {e}", path.display()))?;
        return Ok(StatusCode::NO_CONTENT);
    }
    // No file, and nowhere else to put it: there is nothing to save, and saying so is
    // better than accepting bytes that would go into a shared table.
    Ok(StatusCode::NOT_FOUND)
}

#[cfg(test)]
mod layouts_tests {
    use super::*;

    /// The two modes, pinned (ADR 0023). A single-operator instance hands out a path
    /// so the file can also be edited by hand; a shared server offers no file — and no
    /// substitute, which is the half that made the first attempt wrong.
    #[test]
    fn a_server_has_no_file_to_offer() {
        assert_eq!(layouts_file(true), None);
        assert_eq!(layouts_file(false), layouts_path());
    }

    /// `RITE_LAYOUTS_FILE` wins, so the file can live in a dotfiles repository or beside
    /// a project.
    ///
    /// Asserted through the value, not through the process environment. The earlier
    /// version set the variable and put it back, and `a_server_has_no_file_to_offer` reads
    /// the same variable twice: one run in three, its two reads landed either side of the
    /// mutation and the suite failed on a resolution that was right both times.
    #[test]
    fn an_explicit_path_wins() {
        let named = |p: &str| layouts_path_from(Some(std::ffi::OsString::from(p)));
        assert_eq!(
            named("/tmp/rite-workspace-elsewhere.toml"),
            Some(std::path::PathBuf::from(
                "/tmp/rite-workspace-elsewhere.toml"
            ))
        );
        // Set-but-empty is how a shell exports a variable it means to leave alone, and it
        // must not resolve to the current directory or to an empty path.
        assert_eq!(named(""), layouts_path_from(None));
        assert_eq!(
            layouts_path_from(None),
            dirs::config_dir().map(|d| d.join("rite").join("layouts.toml")),
            "and with nothing named, the documented XDG path"
        );
    }

    /// The template is a comment block: valid TOML that declares no layout, so a
    /// fresh install parses to zero layouts instead of to an error.
    #[test]
    fn the_template_parses_to_nothing() {
        let t: toml::Table = LAYOUTS_TEMPLATE.parse().expect("the template must be TOML");
        assert!(t.is_empty(), "the template must declare no layout: {t:?}");
    }
}

// --- connections ------------------------------------------------------------

/// 423 Locked — a remote context is active but its vault key is not held.
fn vault_locked() -> Response {
    (
        StatusCode::LOCKED,
        Json(json!({ "error": "vault locked", "locked": true })),
    )
        .into_response()
}

async fn get_connections(State(state): State<ServerState>) -> Result<Response, AppError> {
    // Remote context (ADR 0011): serve the user's decrypted vault connections.
    if let Some(server) = state.remote_context() {
        let Some(key) = state.vault_key() else {
            return Ok(vault_locked());
        };
        return Ok(Json(vault_conn::list(&state, &server, &key).await?).into_response());
    }
    Ok(local_only())
}

async fn create_connection(
    State(state): State<ServerState>,
    Json(input): Json<CreateConnectionInput>,
) -> Result<Response, AppError> {
    if let Some(server) = state.remote_context() {
        let Some(key) = state.vault_key() else {
            return Ok(vault_locked());
        };
        return Ok(Json(vault_conn::create(&state, &server, &key, &input).await?).into_response());
    }
    Ok(local_only())
}

async fn update_connection(
    State(state): State<ServerState>,
    Path(id): Path<String>,
    Json(input): Json<UpdateConnectionInput>,
) -> Result<Response, AppError> {
    if let Some(server) = state.remote_context() {
        let Some(key) = state.vault_key() else {
            return Ok(vault_locked());
        };
        // The vault stores a whole encrypted connection; decrypt it (with its
        // secrets), apply the update, re-encrypt, and store.
        let existing = vault_conn::list_raw(&state, &server, &key)
            .await?
            .into_iter()
            .find(|(cid, ..)| *cid == id);
        let Some((_, input_existing, created_at, _)) = existing else {
            return Ok((StatusCode::NOT_FOUND, "unknown connection").into_response());
        };
        let merged = vault_conn::merge_update(input_existing, input);
        vault_conn::update(&state, &server, &key, &id, &merged).await?;
        return Ok(Json(vault_conn::info_for(id, &merged, created_at)).into_response());
    }
    Ok(local_only())
}

async fn delete_connection(
    State(state): State<ServerState>,
    Path(id): Path<String>,
) -> Result<Response, AppError> {
    if let Some(server) = state.remote_context() {
        if state.vault_key().is_none() {
            return Ok(vault_locked());
        }
        vault_conn::delete(&state, &server, &id).await?;
        return Ok(StatusCode::NO_CONTENT.into_response());
    }
    Ok(local_only())
}

// --- per-user vault connections (ADR 0011) ----------------------------------
// Opaque ciphertext blobs scoped to the authenticated user. The guard requires
// a session in accounts mode and inserts the `User`; the server never reads the
// blob. Only reachable in accounts mode (a user must be present).

async fn vault_list_connections(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
) -> Result<Json<Value>, AppError> {
    let items = rite_core::vault_store::list(state.db.pool(), &user.id).await?;
    Ok(Json(json!(items)))
}

#[derive(Deserialize)]
struct VaultBlobReq {
    blob: String,
}

async fn vault_create_connection(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
    Json(req): Json<VaultBlobReq>,
) -> Result<Response, AppError> {
    let item = rite_core::vault_store::create(state.db.pool(), &user.id, &req.blob).await?;
    Ok((StatusCode::CREATED, Json(json!(item))).into_response())
}

async fn vault_update_connection(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
    Path(id): Path<String>,
    Json(req): Json<VaultBlobReq>,
) -> Result<StatusCode, AppError> {
    let ok = rite_core::vault_store::update(state.db.pool(), &user.id, &id, &req.blob).await?;
    Ok(if ok {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::NOT_FOUND
    })
}

async fn vault_delete_connection(
    State(state): State<ServerState>,
    Extension(user): Extension<Arc<User>>,
    Path(id): Path<String>,
) -> Result<StatusCode, AppError> {
    let ok = rite_core::vault_store::delete(state.db.pool(), &user.id, &id).await?;
    Ok(if ok {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::NOT_FOUND
    })
}

// --- ssh config -------------------------------------------------------------

async fn default_ssh_config_path() -> Json<String> {
    Json(rite_core::ssh_config::get_default_ssh_config_path())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ParseSshConfigReq {
    config_path: String,
}

async fn parse_ssh_config(
    State(state): State<ServerState>,
    Json(req): Json<ParseSshConfigReq>,
) -> Result<Response, AppError> {
    // The path is the caller's and the file is THIS machine's: on a shared server that was
    // any member reading the server's files (or learning which exist) by naming them.
    if state.accounts {
        return Ok(not_this_machine("an SSH config"));
    }
    let entries = tokio::task::spawn_blocking(move || {
        rite_core::ssh_config::parse_ssh_config(&req.config_path)
    })
    .await
    .map_err(|e| anyhow::anyhow!("ssh config read: {e}"))??;
    Ok(Json(entries).into_response())
}

/// List the public identities held by the local SSH agent (for the connection
/// form's identity picker). Local-only, read-only; agent auth is native-gated in
/// the UI, so this reflects the machine running the client.
async fn agent_identities(State(state): State<ServerState>) -> Result<Response, AppError> {
    // On a shared server the agent is the server's own (`SSH_AUTH_SOCK`), not a member's.
    if state.accounts {
        return Ok(not_this_machine("an SSH agent"));
    }
    Ok(Json(rite_core::terminal::list_agent_identities().await?).into_response())
}

/// A shared server's refusal of a route that reads the machine the server runs on, which
/// is no member's machine.
fn not_this_machine(what: &str) -> Response {
    (
        StatusCode::GONE,
        format!("this is a shared server; {what} is read on a member's own machine, with a desktop client"),
    )
        .into_response()
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct KbdRespondReq {
    challenge_id: String,
    /// One answer per prompt, or `null` if the user cancelled the challenge.
    responses: Option<Vec<String>>,
}

/// Deliver the client's answers to an in-flight keyboard-interactive challenge
/// (2FA/PAM). Only the user who triggered the connect (the challenge owner) may
/// answer; an unknown/expired id is a harmless no-op.
async fn kbd_interactive_respond(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Json(req): Json<KbdRespondReq>,
) -> Result<Response, AppError> {
    let owner = as_user(&user)
        .map(|u| u.id.clone())
        .unwrap_or_else(|| "local".to_string());
    let pending = {
        let mut reg = state.kbd_challenges.lock().unwrap();
        match reg.get(&req.challenge_id) {
            Some(p) if p.owner != owner => {
                return Err(anyhow::anyhow!("not your challenge").into());
            }
            Some(_) => reg.remove(&req.challenge_id),
            // Issued here and ended (answered, cancelled, timed out): refused here. Sent
            // on, a code typed late reached the instance, which had never asked for it.
            None if reg.ended_here(&req.challenge_id) => {
                return Ok((
                    StatusCode::GONE,
                    Json(json!({ "error": "this challenge has expired" })),
                )
                    .into_response());
            }
            None => None,
        }
    };
    if let Some(p) = pending {
        let _ = p.tx.send(req.responses);
        return Ok(Json(json!({ "ok": true })).into_response());
    }
    // Nothing waits here under that id. In a remote context the merged /ws also carries the
    // instance's own challenges, so the answer goes on to the instance, which ignores an
    // id it does not hold — the same fallback as a host-key answer.
    if let Some(res) = answer_to_remote(&state, "/api/ssh/kbd-interactive/respond", &req).await {
        return Ok(res);
    }
    Ok(Json(json!({ "ok": true })).into_response())
}

// --- context multiplexer (ADR 0012, native client roster) -------------------

async fn load_roster(state: &ServerState) -> Vec<RemoteServer> {
    state
        .db
        .get_setting("remote_servers")
        .await
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

async fn save_roster(state: &ServerState, roster: &[RemoteServer]) -> Result<(), AppError> {
    let json = serde_json::to_string(roster).unwrap_or_else(|_| "[]".to_string());
    state.db.set_setting("remote_servers", &json).await?;
    Ok(())
}

fn active_json(ctx: &ActiveContext) -> Value {
    match ctx {
        ActiveContext::Local => json!("local"),
        ActiveContext::Remote(s) => json!({ "id": s.id, "url": s.url, "label": s.label }),
    }
}

/// Why a remote address is refused, worded for the one thing to change.
const REMOTE_URL_NO_SCHEME: &str =
    "this address has no scheme — start it with https://, as in https://rite.example.com";
const REMOTE_URL_NOT_HTTPS: &str =
    "this address needs https:// — plain http:// is accepted only for 127.0.0.1 and localhost";

/// A remote URL must be https, or http on this machine's loopback for local dev.
///
/// The loopback exception is decided on the PARSED host and compared exactly. It was a
/// prefix match on the text after `http://`, so `http://localhost.example.com` and
/// `http://127.0.0.1.example.com` — hosts anyone can register — passed as loopback and
/// carried a session token over plain http.
///
/// A missing scheme gets its own refusal: `rite.example.com` was answered "needs
/// https://", which reads as a complaint about http when nothing was typed at all.
fn check_remote_url(url: &str) -> Result<(), &'static str> {
    if !url.contains("://") {
        return Err(REMOTE_URL_NO_SCHEME);
    }
    let Ok(parsed) = reqwest::Url::parse(url) else {
        return Err(REMOTE_URL_NOT_HTTPS);
    };
    let has_host = parsed.host_str().is_some_and(|h| !h.is_empty());
    match parsed.scheme() {
        "https" if has_host => Ok(()),
        "http" if is_loopback_host(parsed.host_str()) => Ok(()),
        _ => Err(REMOTE_URL_NOT_HTTPS),
    }
}

/// `localhost`, `127.0.0.0/8` or `::1`, and nothing that merely begins like one. The host
/// is what the URL parser produced: IPv4 already in dotted form, IPv6 in brackets.
fn is_loopback_host(host: Option<&str>) -> bool {
    let Some(host) = host else {
        return false;
    };
    let bare = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host);
    bare.eq_ignore_ascii_case("localhost")
        || bare
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

/// The refusal for an address [`check_remote_url`] turned down.
fn remote_url_refusal(reason: &str) -> Response {
    (StatusCode::BAD_REQUEST, Json(json!({ "error": reason }))).into_response()
}

/// Canonical form stored in the roster: trim, drop a trailing slash, and lowercase the
/// scheme + authority (host[:port] is case-insensitive). Any path is preserved but is not
/// lowercased. Storing the canonical form keeps the roster tidy and case-stable.
fn normalize_remote_url(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    match trimmed.split_once("://") {
        Some((scheme, rest)) => {
            let (authority, path) = match rest.split_once('/') {
                Some((a, p)) => (a, Some(p)),
                None => (rest, None),
            };
            let base = format!(
                "{}://{}",
                scheme.to_ascii_lowercase(),
                authority.to_ascii_lowercase()
            );
            match path {
                Some(p) => format!("{base}/{p}"),
                None => base,
            }
        }
        None => trimmed.to_ascii_lowercase(),
    }
}

/// The origin key used to dedupe the roster: scheme + authority only, lowercased (path
/// dropped) — identical to the desktop shell's `ContextKey::server`. Two spellings of one
/// endpoint (case, trailing slash, path) therefore collapse to a single roster entry, so
/// the roster can never disagree with the shell's one-window-per-context registry.
fn remote_origin(url: &str) -> String {
    let trimmed = url.trim();
    match trimmed.split_once("://") {
        Some((scheme, rest)) => {
            let authority = rest.split_once('/').map(|(a, _)| a).unwrap_or(rest);
            format!(
                "{}://{}",
                scheme.to_ascii_lowercase(),
                authority.to_ascii_lowercase()
            )
        }
        None => trimmed.trim_end_matches('/').to_ascii_lowercase(),
    }
}

async fn get_context(State(state): State<ServerState>) -> Result<Json<Value>, AppError> {
    let roster = load_roster(&state).await;
    let active = active_json(&state.context.lock().unwrap());
    Ok(Json(json!({ "active": active, "roster": roster })))
}

#[derive(Deserialize)]
struct AddServerReq {
    url: String,
    label: Option<String>,
}

async fn add_server(
    State(state): State<ServerState>,
    Json(req): Json<AddServerReq>,
) -> Result<Response, AppError> {
    let url = normalize_remote_url(&req.url);
    if let Err(reason) = check_remote_url(&url) {
        return Ok(remote_url_refusal(reason));
    }
    let origin = remote_origin(&url);
    let mut roster = load_roster(&state).await;
    if roster.iter().any(|s| remote_origin(&s.url) == origin) {
        return Ok((
            StatusCode::CONFLICT,
            Json(json!({ "error": "server already in the roster" })),
        )
            .into_response());
    }
    let entry = RemoteServer {
        id: uuid::Uuid::new_v4().to_string(),
        label: req
            .label
            .filter(|l| !l.trim().is_empty())
            .unwrap_or_else(|| url.clone()),
        url,
        cert_fingerprint: None,
        icon: None,
    };
    roster.push(entry.clone());
    save_roster(&state, &roster).await?;
    Ok((StatusCode::CREATED, Json(entry)).into_response())
}

#[derive(Deserialize)]
struct SetIconReq {
    /// An emoji or `data:` image URI; absent/null clears it.
    icon: Option<String>,
}

/// Set (or clear) a roster server's device-local icon (ADR 0014).
async fn set_server_icon(
    State(state): State<ServerState>,
    Path(id): Path<String>,
    Json(req): Json<SetIconReq>,
) -> Result<Response, AppError> {
    let mut roster = load_roster(&state).await;
    let Some(entry) = roster.iter_mut().find(|s| s.id == id) else {
        return Ok((StatusCode::NOT_FOUND, "unknown server").into_response());
    };
    entry.icon = req.icon.filter(|s| !s.is_empty());
    save_roster(&state, &roster).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn remove_server(
    State(state): State<ServerState>,
    Path(id): Path<String>,
) -> Result<StatusCode, AppError> {
    let mut roster = load_roster(&state).await;
    let before = roster.len();
    roster.retain(|s| s.id != id);
    save_roster(&state, &roster).await?;
    // If the removed server was active, revoke its session and fall back to Local.
    let is_active =
        matches!(&*state.context.lock().unwrap(), ActiveContext::Remote(s) if s.id == id);
    if is_active {
        clear_remote_session(&state).await;
        *state.cert_pin.lock().unwrap() = None;
        *state.context.lock().unwrap() = ActiveContext::Local;
    }
    Ok(if roster.len() < before {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::NOT_FOUND
    })
}

#[derive(Deserialize)]
struct UpdateServerReq {
    url: String,
    label: Option<String>,
}

/// Edit a roster server's URL/label (ADR 0012). A changed URL is a different endpoint, so its
/// pinned cert is cleared — it must be re-pinned (TOFU) on next connect.
async fn update_server(
    State(state): State<ServerState>,
    Path(id): Path<String>,
    Json(req): Json<UpdateServerReq>,
) -> Result<Response, AppError> {
    let url = normalize_remote_url(&req.url);
    if let Err(reason) = check_remote_url(&url) {
        return Ok(remote_url_refusal(reason));
    }
    let origin = remote_origin(&url);
    let mut roster = load_roster(&state).await;
    if roster
        .iter()
        .any(|s| remote_origin(&s.url) == origin && s.id != id)
    {
        return Ok((
            StatusCode::CONFLICT,
            Json(json!({ "error": "server already in the roster" })),
        )
            .into_response());
    }
    let Some(entry) = roster.iter_mut().find(|s| s.id == id) else {
        return Ok((StatusCode::NOT_FOUND, "unknown server").into_response());
    };
    if entry.url != url {
        entry.cert_fingerprint = None; // new endpoint → re-pin on next connect
    }
    entry.url = url.clone();
    entry.label = req
        .label
        .filter(|l| !l.trim().is_empty())
        .unwrap_or_else(|| url.clone());
    let updated = entry.clone();
    save_roster(&state, &roster).await?;
    Ok(Json(updated).into_response())
}

#[derive(Deserialize)]
struct SetActiveReq {
    /// "local" or a roster server id.
    server: String,
}

async fn set_active_context(
    State(state): State<ServerState>,
    Json(req): Json<SetActiveReq>,
) -> Result<Response, AppError> {
    // Revoke the current remote session before switching (ADR 0012 §5).
    clear_remote_session(&state).await;

    if req.server == "local" {
        *state.cert_pin.lock().unwrap() = None;
        *state.context.lock().unwrap() = ActiveContext::Local;
        return Ok(StatusCode::NO_CONTENT.into_response());
    }
    match load_roster(&state)
        .await
        .into_iter()
        .find(|s| s.id == req.server)
    {
        Some(s) => {
            // The address was checked when it was saved — by the rule of that release. A
            // roster entry from 0.3.2 can hold `http://localhost.example.com`, which the
            // prefix match of the day let through, and activating it would carry the
            // session token over plain http to whoever answers that name.
            if let Err(reason) = check_remote_url(&s.url) {
                *state.context.lock().unwrap() = ActiveContext::Local;
                return Ok(remote_url_refusal(reason));
            }
            // Point the pinned verifier at this remote's fingerprint (if any)
            // before any proxy connection is made (ADR 0012 §4).
            *state.cert_pin.lock().unwrap() = s.cert_fingerprint.clone();
            *state.context.lock().unwrap() = ActiveContext::Remote(s);
            Ok(StatusCode::NO_CONTENT.into_response())
        }
        None => Ok((StatusCode::NOT_FOUND, "unknown server").into_response()),
    }
}

#[derive(Deserialize)]
struct ProbeReq {
    url: String,
}

/// Probe a remote's TLS cert without trusting it (ADR 0012 §4, TOFU). Returns
/// the leaf SHA-256 fingerprint and whether webpki roots would accept it, so the
/// UI can show the fingerprint for out-of-band confirmation before pinning.
async fn probe_remote(
    State(_state): State<ServerState>,
    Json(req): Json<ProbeReq>,
) -> Result<Response, AppError> {
    let url = normalize_remote_url(&req.url);
    if let Err(reason) = check_remote_url(&url) {
        return Ok(remote_url_refusal(reason));
    }
    // A loopback http remote has no cert to probe — trust it as-is.
    if url.starts_with("http://") {
        return Ok(Json(json!({ "trusted": true, "fingerprint": null })).into_response());
    }
    let captured = Arc::new(std::sync::Mutex::new(None));
    let config = tls_pin::client_config(tls_pin::CaptureVerifier::new(captured.clone()));
    let client = reqwest::Client::builder()
        .use_preconfigured_tls(config)
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|e| AppError(anyhow::anyhow!("build probe client: {e}")))?;
    // Best-effort request: the TLS handshake captures the cert regardless of the
    // HTTP outcome (the endpoint may 401/404 — we only care about the certificate).
    let _ = client.get(format!("{url}/api/health")).send().await;
    match captured.lock().unwrap().clone() {
        Some((fingerprint, trusted)) => {
            Ok(Json(json!({ "trusted": trusted, "fingerprint": fingerprint })).into_response())
        }
        None => Ok((
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": "could not reach remote (TLS handshake failed)" })),
        )
            .into_response()),
    }
}

#[derive(Deserialize)]
struct PinReq {
    fingerprint: String,
}

/// Pin a self-signed remote's cert fingerprint in the roster (ADR 0012 §4). The
/// user has confirmed the fingerprint out-of-band; store it so later connects
/// must match. If the server is the active context, update the live pin too.
async fn pin_server(
    State(state): State<ServerState>,
    Path(id): Path<String>,
    Json(req): Json<PinReq>,
) -> Result<Response, AppError> {
    let fp = req.fingerprint.trim().to_ascii_lowercase();
    if fp.len() != 64 || !fp.chars().all(|c| c.is_ascii_hexdigit()) {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "fingerprint must be 64 hex chars (SHA-256)" })),
        )
            .into_response());
    }
    let mut roster = load_roster(&state).await;
    let Some(entry) = roster.iter_mut().find(|s| s.id == id) else {
        return Ok((StatusCode::NOT_FOUND, "unknown server").into_response());
    };
    entry.cert_fingerprint = Some(fp.clone());
    save_roster(&state, &roster).await?;
    let is_active =
        matches!(&*state.context.lock().unwrap(), ActiveContext::Remote(s) if s.id == id);
    if is_active {
        *state.cert_pin.lock().unwrap() = Some(fp);
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VaultUnlockReq {
    user_key: String, // hex (32 bytes)
    /// Idle auto-lock in seconds; 0/absent = no idle lock (explicit lock still works).
    auto_lock_secs: Option<u64>,
}

/// The webview posts the unwrapped user key here after login (ADR 0011). Held by
/// the local server (RAM) so it survives reloads; enforced idle-locked server-side.
async fn vault_unlock(
    State(state): State<ServerState>,
    Json(req): Json<VaultUnlockReq>,
) -> Result<Response, AppError> {
    let bytes = server_auth::parse_hex_salt(&req.user_key)?;
    let key: [u8; 32] = bytes
        .as_slice()
        .try_into()
        .map_err(|_| AppError(anyhow::anyhow!("user key must be 32 bytes")))?;
    let timeout = req
        .auto_lock_secs
        .filter(|s| *s > 0)
        .map(std::time::Duration::from_secs);
    state.vault.lock().unwrap().unlock(key, timeout);
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// Whether the local vault key is currently held (checks the idle timeout).
async fn vault_status(State(state): State<ServerState>) -> Json<Value> {
    let unlocked = state.vault.lock().unwrap().check_expiry();
    Json(json!({ "unlocked": unlocked }))
}

/// Explicitly zeroize the held vault key (lock).
async fn vault_lock(State(state): State<ServerState>) -> StatusCode {
    state.vault.lock().unwrap().lock();
    StatusCode::NO_CONTENT
}

/// If a remote context is active, best-effort revoke its session on the remote,
/// then drop the local token (ADR 0012 §5 — no orphan sessions).
async fn clear_remote_session(state: &ServerState) {
    // The held vault key belongs to the context we're leaving — zeroize it.
    state.vault.lock().unwrap().lock();
    let url = match &*state.context.lock().unwrap() {
        ActiveContext::Remote(s) => Some(s.url.clone()),
        ActiveContext::Local => None,
    };
    let token = state.remote_token.lock().unwrap().take();
    if let (Some(url), Some(tok)) = (url, token) {
        let _ = state
            .http_client
            .post(format!("{url}/api/server/logout"))
            .header(header::AUTHORIZATION, format!("Bearer {tok}"))
            .send()
            .await;
    }
}

// --- ssh host keys ----------------------------------------------------------

#[derive(Deserialize, Serialize)]
struct HostKeyReq {
    host: String,
    port: u16,
    /// The fingerprint the dialog showed. Trust promotes that key or nothing; an answer
    /// without one (a 0.3.2 client) is refused rather than trusting whatever is on hold.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    fingerprint: Option<String>,
}

/// The same answer — to a host-key prompt or a keyboard-interactive challenge — sent on to
/// the active remote.
///
/// In a remote context nearly every connection leaves from this client and parks its
/// pending key or challenge HERE (client-execute, ADR 0011 §4), which is why these routes
/// are served locally — proxied, a Trust click promoted nothing on the instance and the
/// retry hit the same prompt. The exception is a port forward, which a remote context still
/// runs on the instance: its pending key is there, so an answer with nothing pending here
/// goes on.
async fn answer_to_remote<T: Serialize>(
    state: &ServerState,
    path: &str,
    req: &T,
) -> Option<Response> {
    let server = state.remote_context()?;
    let body = serde_json::to_vec(req).ok()?;
    let forwarded = Request::builder()
        .method(Method::POST)
        .uri(path)
        .header(header::CONTENT_TYPE, "application/json")
        .body(axum::body::Body::from(body))
        .ok()?;
    Some(proxy_to_remote(state, &server, forwarded).await)
}

async fn accept_host_key(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Json(req): Json<HostKeyReq>,
) -> Result<Response, AppError> {
    // The caller's own pending key, never anyone else's. This route was reachable by any
    // member and wrote the one shared row, which is how one person's acceptance became
    // everybody's (ADR 0021, addendum).
    let owner = host_key_owner(as_user(&user));
    let Some(fingerprint) = req.fingerprint.as_deref().filter(|f| !f.is_empty()) else {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "trust names the fingerprint it was shown" })),
        )
            .into_response());
    };
    use rite_core::known_hosts::PendingAnswer;
    match rite_core::known_hosts::accept_pending_host_key(
        state.db.pool(),
        &owner,
        &req.host,
        req.port,
        fingerprint,
    )
    .await?
    {
        PendingAnswer::Accepted => {}
        PendingAnswer::Moved {
            key_type,
            fingerprint,
        } => {
            return Ok((
                StatusCode::CONFLICT,
                Json(json!({
                    "error": "the key changed since it was shown",
                    "keyType": key_type,
                    "fingerprint": fingerprint,
                })),
            )
                .into_response());
        }
        PendingAnswer::Nothing => {
            if let Some(res) = answer_to_remote(&state, "/api/ssh/host-key/accept", &req).await {
                return Ok(res);
            }
        }
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn reject_host_key(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Json(req): Json<HostKeyReq>,
) -> Result<Response, AppError> {
    let owner = host_key_owner(as_user(&user));
    let dropped = rite_core::known_hosts::reject_pending_host_key(
        state.db.pool(),
        &owner,
        &req.host,
        req.port,
    )
    .await?;
    // A key parked on the instance (a forward) is dropped there, and only when nothing was
    // pending here: as with accept, an answer to this client's own prompt stays here.
    // Nothing pending is not an error on either side.
    if !dropped && let Some(res) = answer_to_remote(&state, "/api/ssh/host-key/reject", &req).await
    {
        return Ok(res);
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// Every host the caller trusts (ADR 0021, addendum).
///
/// Nothing listed this before, which is what made a legitimately rotated host key a dead
/// end: the changed-key refusal offers no accept (§3), and the only way through was Quick
/// SSH, which force-accepts before verification runs (§5).
async fn list_host_keys(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
) -> Result<Json<Vec<rite_core::known_hosts::KnownHost>>, AppError> {
    let owner = host_key_owner(as_user(&user));
    Ok(Json(
        rite_core::known_hosts::list_host_keys(state.db.pool(), &owner).await?,
    ))
}

/// Forget one of the caller's trusted hosts, turning a rotation back into a first contact.
async fn forget_host_key(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Json(req): Json<HostKeyReq>,
) -> Result<StatusCode, AppError> {
    let owner = host_key_owner(as_user(&user));
    let forgotten =
        rite_core::known_hosts::forget_host_key(state.db.pool(), &owner, &req.host, req.port)
            .await?;
    // A host the caller never trusted is not an error to them, but it is not a deletion
    // either — saying which is what lets a UI tell "gone" from "was never yours".
    Ok(if forgotten {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::NOT_FOUND
    })
}

// --- shells -----------------------------------------------------------------

#[derive(Deserialize)]
struct ShellsReq {
    shells: Vec<String>,
}

/// Paths this route will admit to knowing about.
///
/// It used to answer for whatever paths the caller sent, which made it an existence
/// oracle for any authenticated account: ask about `/etc/shadow` or `/root/.ssh/id_rsa`
/// and the answer came back. The client only ever asks about shells
/// (`apps/desktop/src/utils/shells.ts`), so that is all it can ask about.
const KNOWN_SHELL_PATHS: &[&str] = &[
    "/bin/bash",
    "/bin/csh",
    "/bin/dash",
    "/bin/fish",
    "/bin/ksh",
    "/bin/sh",
    "/bin/zsh",
    "/usr/bin/bash",
    "/usr/bin/csh",
    "/usr/bin/dash",
    "/usr/bin/elvish",
    "/usr/bin/fish",
    "/usr/bin/ksh",
    "/usr/bin/nu",
    "/usr/bin/pwsh",
    "/usr/bin/sh",
    "/usr/bin/tcsh",
    "/usr/bin/xonsh",
    "/usr/bin/zsh",
    "/usr/local/bin/bash",
    "/usr/local/bin/fish",
    "/usr/local/bin/nu",
    "/usr/local/bin/pwsh",
    "/usr/local/bin/zsh",
];

/// Whether a local server (no accounts) runs `asked` as a terminal's shell: one of the
/// paths it offers, or a line of `etc_shells` (the text of `/etc/shells`). An absolute path
/// either way, so a name cannot be resolved against whatever `PATH` the server inherited.
fn local_shell_admitted(asked: &str, etc_shells: &str) -> bool {
    if !asked.starts_with('/') {
        return false;
    }
    KNOWN_SHELL_PATHS.contains(&asked)
        || etc_shells
            .lines()
            .map(str::trim)
            .filter(|l| !l.starts_with('#'))
            .any(|l| l == asked)
}

async fn installed_shells(Json(req): Json<ShellsReq>) -> Json<Vec<String>> {
    Json(
        req.shells
            .into_iter()
            .filter(|p| KNOWN_SHELL_PATHS.contains(&p.as_str()))
            .filter(|p| std::path::Path::new(p).exists())
            .collect(),
    )
}

// --- terminal ---------------------------------------------------------------

#[derive(Deserialize)]
// camelCase, like every other request shape here: without it `inheritCwdFrom` reached
// nothing and serde dropped it in silence, which is a split that quietly stopped
// inheriting rather than a split that failed.
#[serde(rename_all = "camelCase")]
struct LocalReq {
    shell: Option<String>,
    /// Open in the same directory as this session's shell, when it can be read.
    ///
    /// A session id and not a path, deliberately. The directory is read from `/proc` on
    /// the machine the shell runs on, which is the server's side of the wire — a client
    /// that named a path would be naming one it cannot see, and a client that could name
    /// any path would be choosing where a shared server spawns a shell.
    inherit_cwd_from: Option<String>,
    /// Where the shell starts: `home`, or an absolute path.
    ///
    /// An absolute path is what the caller's own workspace document names (`[terminal]
    /// newTabCwd`). `home` is what the caller asks for when no pane stands — the client
    /// cannot know the home directory of the machine the shell starts on, and this side
    /// can.
    ///
    /// REFUSED OUTRIGHT IN ACCOUNTS MODE, and the sentence above `inherit_cwd_from` says
    /// why: on a shared instance this would be a client choosing where the server spawns a
    /// shell, which is the whole reason that field carries a session id. The case it is for
    /// is the other one — a desktop's in-process server, where the machine is the caller's
    /// own and the path it names is its own filesystem (ADR 0031).
    ///
    /// A browser names neither, and asks for no directory at all (`utils/newTabCwd.ts`):
    /// every terminal it opens starts in the image's `WORKDIR`, which is the home of the
    /// user the server runs as. Only a split passes `inherit_cwd_from` there.
    cwd: Option<String>,
    /// One program and its arguments, in place of a shell (ADR 0022 §7.1).
    ///
    /// An agent pane on THIS machine: the resume line is the program the PTY runs, not
    /// something typed into a shell afterwards, because a shell discards queued input
    /// while it sets the tty up. It reaches `execvp` as written, so a space or a quote in
    /// a project path is data rather than syntax.
    ///
    /// REFUSED IN ACCOUNTS MODE, like `cwd` above and for a stronger version of the same
    /// reason: there the machine is the instance's, shared by every member, and this
    /// would be any member naming a program for the server to run on it. A browser's
    /// agents come from machines reached over SSH.
    argv: Option<Vec<String>>,
}

/// The instance's shell, as something a PTY can spawn.
///
/// `default_shell` holds a bare name, restricted to four by its admin route, so look for
/// it in the usual places; `LocalSession` resolves what it cannot find against its own
/// fallback list.
fn clamped_shell_name(raw: &str) -> &str {
    match raw.trim() {
        n @ ("bash" | "sh" | "zsh" | "fish") => n,
        // Anything else was written by something other than the admin route — which only
        // accepts those four — so it is not a shell this server agreed to run.
        _ => "bash",
    }
}

/// A directory a client may name for its own shell, as something a PTY can use.
///
/// `accounts` IS PART OF THE RULE and not a caller's business, which is why it is an
/// argument rather than a check beside the call. On a shared instance this would be a
/// client choosing where the server spawns a shell — the thing `inherit_cwd_from` carries a
/// session id to avoid — so there the answer is always `None`, whatever was sent. The case
/// it is for is a desktop's in-process server, where the machine is the caller's own
/// (ADR 0031). One function, so the gate cannot be dropped at a second call site later.
///
/// `home` is a keyword rather than a path so the client never has to know its own home
/// directory: it is read here, on the machine the shell runs on, which is the only side
/// that can answer. The word is also what keeps a username out of a workspace document
/// that travels between machines.
///
/// Anything that is neither the word nor an absolute path is refused. The document parser
/// refuses it first, with a line number, and this is the side that would otherwise resolve
/// a relative path against whatever directory the process happens to stand in.
fn named_start_dir(raw: &str, accounts: bool) -> Option<std::path::PathBuf> {
    if accounts {
        return None;
    }
    match raw.trim() {
        // Duplicated from `NEW_TAB_CWD_HOME` in `store/layoutsFormat.ts` — across two
        // languages there is nothing to import — and `e2e/new-tab-cwd-check.mjs` asserts
        // the two words are the same, so neither side can rename it alone.
        "home" => std::env::var_os("HOME").map(std::path::PathBuf::from),
        p if p.starts_with('/') => Some(std::path::PathBuf::from(p)),
        _ => None,
    }
}

/// How a host key may be treated, in the order the console offers them. `strict` is the
/// default and the only one that refuses an unknown host; the others exist for a first
/// connection to a machine whose key nobody has recorded yet.
const HOST_KEY_MODES: [&str; 3] = ["strict", "warn", "accept"];

/// The four agreed shell names, in the order the console offers them.
const AGREED_SHELLS: [&str; 4] = ["bash", "sh", "zsh", "fish"];

/// Where a shell name is looked for. One list, so the probe below and the path the
/// session is given can never disagree about what "zsh" means.
const SHELL_DIRS: [&str; 3] = ["/usr/bin", "/bin", "/usr/local/bin"];

/// The resolved path for an agreed shell name, if this machine has it.
///
/// The membership test lives here rather than in the callers, so the only way to obtain
/// a path is to have named one of the four: `shell_path_of("../bin/sh")` would otherwise
/// join to `/usr/bin/../bin/sh`, which exists. A caller that forgets to check is then
/// still safe, and the property is testable in one place.
fn shell_path_of(name: &str) -> Option<String> {
    if !AGREED_SHELLS.contains(&name) {
        return None;
    }
    SHELL_DIRS
        .iter()
        .map(|dir| format!("{dir}/{name}"))
        .find(|candidate| std::path::Path::new(candidate).exists())
}

/// The shells this instance can actually run.
///
/// The console used to offer all four whatever the container held, and a minimal server
/// image has two of them: picking one of the others set every terminal on the instance to
/// a program that is not installed. So the offer is a probe, not a list — and it is also
/// the set a member may choose from, which is why nothing downstream has to re-derive it.
fn offered_shells() -> &'static [String] {
    // Probed once. Not for the syscalls — `/api/server/mode` is fetched a handful of times
    // per client, not polled — but because the answer must not move under the feature: the
    // console offers this set, a member picks from it and `chosen_shell_path` resolves
    // against it, and a set that changed between two of those calls would turn a valid
    // pick into a fallback with nothing to explain it. A container gains a shell by being
    // rebuilt, which restarts this process anyway.
    static OFFERED: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();
    OFFERED.get_or_init(|| {
        AGREED_SHELLS
            .iter()
            .filter(|name| shell_path_of(name).is_some())
            .map(|name| (*name).to_string())
            .collect()
    })
}

/// The shell this server runs for a member who asked for `asked`.
///
/// `asked` is a NAME, never a path: a path from a client is how any binary in the
/// container became a PTY the caller could drive. A name this instance does not offer —
/// a stale pick, a client that guessed — falls back to the instance default rather than
/// failing, because the default is always something this machine has.
async fn chosen_shell_path(state: &ServerState, asked: Option<&str>) -> Result<String, AppError> {
    if state.setting_bool("allow_shell_choice", false).await? {
        if let Some(path) = asked.map(str::trim).and_then(shell_path_of) {
            return Ok(path);
        }
    }
    server_shell_path(state).await
}

async fn server_shell_path(state: &ServerState) -> Result<String, AppError> {
    let setting = state.setting_text("default_shell", "bash").await?;
    let name = clamped_shell_name(&setting);
    // An administrator who picked a shell this machine has since lost (or never had, from
    // before the console probed) still gets a terminal: bash is in every image we ship.
    Ok(shell_path_of(name)
        .or_else(|| shell_path_of("bash"))
        .unwrap_or_else(|| name.to_string()))
}

async fn create_local(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Json(req): Json<LocalReq>,
) -> Result<Response, AppError> {
    // A shell ON a shared instance runs as the server's own user, beside every member's
    // sealed data: the administrator's decision (`allow_instance_shell`), off by default.
    if state.accounts && !state.setting_bool("allow_instance_shell", false).await? {
        return Ok(instance_switch_refusal(
            "a shell on this server is turned off by its administrator (allow_instance_shell)",
        ));
    }
    // On a shared server the shell is the instance's choice, which is what the client is
    // told (`defaultShell` in /api/server/mode, shown read-only). The caller used to name
    // the program instead: any path that existed in the container was spawned in a PTY it
    // could then drive, for any account and whatever the administrator had chosen. On a
    // local vault the shell stays the person's own — it is their machine.
    let shell = if state.accounts {
        Some(chosen_shell_path(&state, req.shell.as_deref()).await?)
    } else {
        // This machine's own shell, but a shell: one this server offers or one the system
        // lists as a login shell. A desktop in a server context used to forward the
        // instance's `defaultShell` here, and any program that existed was spawned.
        match req.shell {
            Some(asked) => {
                let listed = tokio::fs::read_to_string("/etc/shells")
                    .await
                    .unwrap_or_default();
                if !local_shell_admitted(&asked, &listed) {
                    return Ok((
                        StatusCode::BAD_REQUEST,
                        format!("{asked} is not a shell on this machine (see /etc/shells)"),
                    )
                        .into_response());
                }
                Some(asked)
            }
            None => None,
        }
    };
    // Only a session the caller owns may be inherited from. Without this check, any
    // member of a shared instance could open a shell in another member's directory —
    // which is both where they are working and, often enough, their username and the name
    // of whatever they are working on.
    let inherit = req
        .inherit_cwd_from
        .filter(|from| state.owns_session(from, as_user(&user)));
    // See `LocalReq::cwd` and `named_start_dir`, which holds the whole rule — including
    // that a shared instance names nothing, exactly as the shell above is not the
    // caller's to name.
    let named = req
        .cwd
        .as_deref()
        .and_then(|raw| named_start_dir(raw, state.accounts));
    // Two answers to one question, so the precedence is settled here rather than by each
    // caller. A split naming the pane it was cut from is explicit about that one pane and
    // wins over a standing preference; a client sends one or the other anyway, since
    // `utils/newTabCwd.ts` returns a union.
    let start = match (inherit.as_ref(), named) {
        (Some(from), _) => LocalStart::Inherit(from),
        (None, Some(dir)) => LocalStart::In(dir),
        (None, None) => LocalStart::Wherever,
    };
    // A named program and a shell are two answers to one question, so one of them wins
    // here rather than in each caller. `argv` is the agent's; everything else is a pane.
    let argv = req.argv.filter(|a| !state.accounts && !a.is_empty());
    let id = match argv {
        Some(argv) => {
            state
                .sessions
                .create_local_program(state.events_sink(), argv, start)
                .await?
        }
        None => {
            state
                .sessions
                .create_local_session(state.events_sink(), shell.clone(), start)
                .await?
        }
    };
    state.record_session_owner(&id, as_user(&user));
    // The shell the session was given, so a client (and a test) can see that on a server
    // the answer is the instance's and not whatever was asked for.
    Ok(Json(json!({ "sessionId": id, "shell": shell })).into_response())
}

/// The refusal of an instance switch that is off, worded after the setting to look for.
fn instance_switch_refusal(why: &'static str) -> Response {
    (StatusCode::FORBIDDEN, why).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartForwardReq {
    connection_id: String,
    #[serde(default)]
    bind_host: Option<String>,
    local_port: u16,
    remote_host: String,
    remote_port: u16,
    /// See `ConnectSshReq`.
    #[serde(default)]
    session_secret: Option<String>,
}

/// Where a forward may listen.
///
/// On a shared server the listening socket is the SERVER's, so a caller-chosen bind host
/// would publish a tunnel into whatever that machine can reach, to whoever can reach the
/// machine. Loopback there, whatever was asked. On a local vault it is the person's own
/// computer and their own choice.
fn forward_bind_host(accounts: bool, asked: Option<&str>) -> &str {
    if accounts {
        return "127.0.0.1";
    }
    asked.unwrap_or("127.0.0.1")
}

async fn start_forward(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Json(req): Json<StartForwardReq>,
) -> Result<Json<rite_core::terminal::PortForwardInfo>, AppError> {
    let bind_host = forward_bind_host(state.accounts, req.bind_host.as_deref());
    let info = state
        .sessions
        .start_local_forward(
            &req.connection_id,
            bind_host,
            req.local_port,
            &req.remote_host,
            req.remote_port,
            state.events_for(as_user(&user)),
            req.session_secret.clone(),
            &host_key_owner(as_user(&user)),
        )
        .await?;
    state.record_forward(&info.id, as_user(&user), None);
    Ok(Json(info))
}

/// Start a local forward on an ad-hoc target the browser already decrypted
/// (accounts/collections). The vault path looks the connection up by id; here there
/// is nothing to look up, so the target and its jump chain come in on the request.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartQuickForwardReq {
    /// The caller's own id for this machine (a collection item id). Echoed back on
    /// the running forward so the UI can pair it with the saved row; the server
    /// already stores these ids, so carrying it leaks nothing it can't see.
    connection_id: String,
    host: String,
    port: u16,
    username: String,
    auth_method: QuickAuthMethod,
    #[serde(default)]
    jumps: Vec<QuickHop>,
    #[serde(default)]
    bind_host: Option<String>,
    local_port: u16,
    remote_host: String,
    remote_port: u16,
    /// Where this target came from. `connection_id` above is echoed, not checked — it is
    /// the caller's own id for the row — so the proof is named separately and read by
    /// `ad_hoc_target_allowed`.
    #[serde(default)]
    collection_id: Option<String>,
    #[serde(default)]
    item_id: Option<String>,
}

async fn start_quick_forward(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Json(req): Json<StartQuickForwardReq>,
) -> Result<Response, AppError> {
    // A forward is a standing tunnel from the server into the target, so it needs at
    // least what a one-shot command needs.
    if !ad_hoc_target_allowed(
        &state,
        as_user(&user),
        req.collection_id.as_deref().zip(req.item_id.as_deref()),
    )
    .await?
    {
        return Ok(ad_hoc_refusal());
    }
    let bind_host = forward_bind_host(state.accounts, req.bind_host.as_deref());
    // The collection a forward is shared with, when the request PROVES its machine is one
    // of that collection's items. `ad_hoc_target_allowed` checks the proof only while
    // ad-hoc targets are refused, so it is checked here on its own.
    let collection = proven_collection(
        &state,
        as_user(&user),
        req.collection_id.as_deref(),
        req.item_id.as_deref(),
    )
    .await?;
    let auth = match quick_auth(&state, req.auth_method) {
        Ok(auth) => auth,
        Err(refusal) => return Ok(refusal.into_response()),
    };
    let hops = match quick_hops(&state, req.jumps) {
        Ok(hops) => hops,
        Err(refusal) => return Ok(refusal.into_response()),
    };
    let mut connection = quick_connection("fwd", &req.host, req.port, &req.username, auth.clone());
    connection.id = req.connection_id;
    let info = state
        .sessions
        .start_quick_local_forward(
            connection,
            auth,
            hops,
            bind_host,
            req.local_port,
            &req.remote_host,
            req.remote_port,
            state.events_for(as_user(&user)),
            &host_key_owner(as_user(&user)),
        )
        .await?;
    state.record_forward(&info.id, as_user(&user), collection);
    Ok(Json(info).into_response())
}

/// The collection `item` belongs to, when `user` is a member of it and the item is really
/// one of its machines; `None` for anything else, an ad-hoc target included.
async fn proven_collection(
    state: &ServerState,
    user: Option<&User>,
    collection: Option<&str>,
    item: Option<&str>,
) -> Result<Option<String>, AppError> {
    let (Some(user), Some(collection), Some(item)) = (user, collection, item) else {
        return Ok(None);
    };
    let member = coll_role(state, user, collection).await?.is_some();
    let holds = member
        && coll::list_items(state.db.pool(), collection)
            .await?
            .iter()
            .any(|i| i.id == item);
    Ok(holds.then(|| collection.to_string()))
}

/// May `user` see and stop forward `id`?
///
/// A local vault is one person: yes. On a shared server a forward is a standing tunnel
/// from the server's own network into a target, so it belongs to whoever opened it, to
/// the instance's administrators (the oversight role; managers have none over
/// connections, as they have none over collections), and — when its machine was proved
/// to come from a collection — to that collection's owners and editors, who govern the
/// machine. A viewer only connects. One function, so a later sharing rule lands here.
async fn may_manage_forward(
    state: &ServerState,
    user: Option<&User>,
    id: &str,
) -> Result<bool, AppError> {
    if !state.accounts {
        return Ok(true);
    }
    let Some(user) = user else {
        return Ok(false);
    };
    if user.role == Role::Admin {
        return Ok(true);
    }
    let owner = state.forward_owners.lock().unwrap().get(id).cloned();
    let Some(owner) = owner else {
        return Ok(false);
    };
    if owner.user_id == user.id {
        return Ok(true);
    }
    Ok(match owner.collection_id {
        Some(collection) => matches!(
            coll_role(state, user, &collection).await?,
            Some(coll::CollectionRole::Owner | coll::CollectionRole::Editor)
        ),
        None => false,
    })
}

async fn stop_forward(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Path(id): Path<String>,
) -> Result<Response, AppError> {
    if !may_manage_forward(&state, as_user(&user), &id).await? {
        return Ok((StatusCode::FORBIDDEN, "not your forward").into_response());
    }
    state.sessions.stop_forward(&id).await?;
    state.forward_owners.lock().unwrap().remove(&id);
    Ok(Json(json!({ "ok": true })).into_response())
}

async fn list_forwards(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
) -> Result<Json<Vec<rite_core::terminal::PortForwardInfo>>, AppError> {
    let all = state.sessions.list_forwards().await;
    Ok(Json(visible_forwards(&state, as_user(&user), all).await?))
}

/// The forwards of `all` that `user` may see (`may_manage_forward`).
async fn visible_forwards(
    state: &ServerState,
    user: Option<&User>,
    all: Vec<rite_core::terminal::PortForwardInfo>,
) -> Result<Vec<rite_core::terminal::PortForwardInfo>, AppError> {
    let mut out = Vec::with_capacity(all.len());
    for f in all {
        if may_manage_forward(state, user, &f.id).await? {
            out.push(f);
        }
    }
    Ok(out)
}

#[derive(Deserialize)]
struct PreconnectReq {
    command: String,
}

async fn run_preconnect(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Json(req): Json<PreconnectReq>,
) -> Result<Response, AppError> {
    // A hook is a command line run as the server's own user, the same reach as a shell on
    // the instance — so it has a switch of its own, off by default. A desktop client runs
    // its hooks on its own machine (`served_locally`) and never reaches this.
    if state.accounts
        && !state
            .setting_bool("allow_instance_preconnect", false)
            .await?
    {
        return Ok(instance_switch_refusal(
            "a pre-connect hook on this server is turned off by its administrator \
             (allow_instance_preconnect)",
        ));
    }
    let id = state
        .sessions
        .run_preconnect(state.events_sink(), req.command)
        .await?;
    state.record_session_owner(&id, as_user(&user));
    Ok(Json(json!({ "sessionId": id })).into_response())
}

// --- Local-vault collections (ADR 0018) --------------------------------------------
//
// A local vault holds collections exactly as a server does, but rite-core is the
// crypto boundary: it decrypts with the master key and hands the webview plaintext
// metadata. Machines come back credential-free (`authType` only), like everywhere
// else on this path — connecting stays "by id" so the password never leaves Rust.

/// A machine in a local collection, as the UI sees it: no credentials.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalMachine {
    id: String,
    collection_id: String,
    name: String,
    protocol: String,
    hostname: String,
    port: u16,
    username: String,
    auth_type: String,
    /// The key file this machine uses, when it names one (ADR 0024 §6). A path is not a
    /// secret, and withholding it meant a key-based machine reopened as "Password" — so
    /// typing a password there silently converted it to password authentication.
    #[serde(skip_serializing_if = "Option::is_none")]
    key_path: Option<String>,
    /// Whether a key passphrase is kept with this machine (ADR 0024 §4). Not a secret: it
    /// is the difference between "this key has no passphrase" and "it has one and Rite
    /// holds it", and without it the form's "remember this passphrase" box could only ever
    /// render unticked — on a machine whose passphrase is in fact stored.
    has_stored_passphrase: bool,
    /// Whether an SSH password is kept with this machine (ADR 0024 §4). Its sibling above,
    /// and not a secret for the same reason: without it the form's "remember this password"
    /// box could only render unticked on a machine whose password is in fact stored.
    has_stored_password: bool,
    /// This machine keeps no key passphrase / no password, so whoever opens it must ask
    /// (ADR 0024 §4). Published because the local vault's client cannot derive the first:
    /// a key with no passphrase and a key whose passphrase was not kept both hold none.
    needs_passphrase: bool,
    needs_password: bool,
    color: Option<String>,
    icon: Option<String>,
    folder: Option<String>,
    notes: Option<String>,
    ssh_keep_alive_override: Option<String>,
    ssh_keep_alive_interval: Option<i64>,
    preconnect: Option<String>,
    jump: Option<String>,
    forwards: Vec<rite_core::connection::PortForwardConfig>,
    hc: Option<bool>,
    /// The labels this machine carries. Out of the sealed item, like everything above it.
    labels: Vec<String>,
    /// Passive "last seen" (ADR 0017), from the side table — never inside the blob.
    last_used_at: Option<i64>,
    created_at: i64,
    updated_at: i64,
}

impl LocalMachine {
    fn from_stored(
        collection_id: &str,
        m: rite_core::local_collections::StoredMachine,
        last_used_at: Option<i64>,
    ) -> Self {
        let (created_at, updated_at) = (m.created_at, m.updated_at);
        let r = m.record;
        Self {
            id: m.id,
            collection_id: collection_id.to_string(),
            auth_type: r.auth_method.type_str().to_string(),
            key_path: match &r.auth_method {
                AuthMethod::PublicKey { key_path, .. } => Some(key_path.clone()),
                _ => None,
            },
            has_stored_passphrase: r.auth_method.has_stored_passphrase(),
            has_stored_password: r.auth_method.has_stored_password(),
            needs_passphrase: r.needs_passphrase,
            needs_password: r.needs_password,
            name: r.name,
            protocol: r.protocol,
            hostname: r.hostname,
            port: r.port,
            username: r.username,
            color: r.color,
            icon: r.icon,
            folder: r.folder,
            notes: r.notes,
            ssh_keep_alive_override: r.ssh_keep_alive_override,
            ssh_keep_alive_interval: r.ssh_keep_alive_interval,
            preconnect: r.preconnect,
            jump: r.jump,
            forwards: r.forwards,
            hc: r.hc,
            labels: r.labels,
            last_used_at,
            created_at,
            updated_at,
        }
    }
}

/// The vault must be unlocked for any of this — the master key is the only way in.
async fn master_key(state: &ServerState) -> Result<[u8; 32], AppError> {
    let key = state.auth.get_master_key().await?;
    Ok(*key.as_bytes())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocalCollectionReq {
    name: String,
    #[serde(default)]
    color: Option<String>,
    /// Declared folders, including empty ones. Absent ⇒ keep what is stored, so a
    /// plain rename cannot drop them.
    #[serde(default)]
    folders: Option<Vec<rite_core::local_collections::CollectionFolder>>,
    /// Collection-wide health-check opt-out. Absent ⇒ keep what is stored.
    #[serde(default)]
    hc: Option<Option<bool>>,
    /// The declared vocabulary. Absent ⇒ keep what is stored, like `folders` and `hc`.
    ///
    /// A word may arrive bare or with its colour; both are accepted and the one with no
    /// colour is written back bare — see `VocabEntry` and `accepted_vocabulary`.
    #[serde(default)]
    labels: Option<Vec<VocabEntry>>,
}

async fn local_list_collections(
    State(state): State<ServerState>,
) -> Result<Json<Vec<rite_core::local_collections::LocalCollection>>, AppError> {
    let key = master_key(&state).await?;
    Ok(Json(
        rite_core::local_collections::list(state.db.pool(), &key).await?,
    ))
}

async fn local_create_collection(
    State(state): State<ServerState>,
    Json(req): Json<LocalCollectionReq>,
) -> Result<Json<rite_core::local_collections::LocalCollection>, AppError> {
    let key = master_key(&state).await?;
    Ok(Json(
        rite_core::local_collections::create(
            state.db.pool(),
            &key,
            &req.name,
            req.color.as_deref(),
        )
        .await?,
    ))
}

async fn local_update_collection(
    State(state): State<ServerState>,
    Path(id): Path<String>,
    Json(req): Json<LocalCollectionReq>,
) -> Result<Json<Value>, AppError> {
    let key = master_key(&state).await?;
    let ok = rite_core::local_collections::update(
        state.db.pool(),
        &key,
        &id,
        rite_core::local_collections::CollectionPatch {
            name: req.name,
            color: req.color,
            folders: req.folders,
            hc: req.hc,
            // Through the same cleaner as the instance list: one route must not accept
            // what the other refuses, or a word declared in a collection could carry a
            // colour the instance list would have dropped.
            labels: req.labels.map(accepted_vocabulary),
        },
    )
    .await?;
    Ok(Json(json!({ "ok": ok })))
}

async fn local_delete_collection(
    State(state): State<ServerState>,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let ok = rite_core::local_collections::delete(state.db.pool(), &id).await?;
    Ok(Json(json!({ "ok": ok })))
}

async fn local_list_machines(
    State(state): State<ServerState>,
    Path(id): Path<String>,
) -> Result<Json<Vec<LocalMachine>>, AppError> {
    let key = master_key(&state).await?;
    let machines = rite_core::local_collections::list_machines(state.db.pool(), &key, &id).await?;
    let seen = rite_core::local_collections::last_used(state.db.pool(), &id).await?;
    Ok(Json(
        machines
            .into_iter()
            .map(|m| {
                let at = seen.get(&m.id).copied();
                LocalMachine::from_stored(&id, m, at)
            })
            .collect(),
    ))
}

async fn local_create_machine(
    State(state): State<ServerState>,
    Path(id): Path<String>,
    Json(record): Json<rite_core::local_collections::MachineRecord>,
) -> Result<Json<Value>, AppError> {
    let key = master_key(&state).await?;
    let item =
        rite_core::local_collections::create_machine(state.db.pool(), &key, &id, &record).await?;
    Ok(Json(json!({ "id": item })))
}

/// A partial edit: the UI never receives credentials, so it cannot send a whole
/// record back. Absent fields keep what is stored (see `MachinePatch`).
/// Read back one machine's stored secret (ADR 0024 §5-6).
///
/// Only here. In accounts mode the client already holds the plaintext it connects with,
/// so there is nothing for a server route to hand over — and nothing for it to withhold,
/// which the ADR says plainly. On a local vault the key lives in this process, so
/// `allow_secret_reveal` is a refusal rather than a convention.
///
/// A path is not a secret and comes back regardless; it is what tells the form which key a
/// machine uses. What is secret comes back only here, only on this explicit request.
async fn local_reveal_machine_secret(
    State(state): State<ServerState>,
    Path((id, item)): Path<(String, String)>,
) -> Result<Response, AppError> {
    if !state.setting_bool("allow_secret_reveal", true).await? {
        return Ok((
            StatusCode::FORBIDDEN,
            "this vault is set to keep its secrets unreadable",
        )
            .into_response());
    }
    let key = master_key(&state).await?;
    let machines = rite_core::local_collections::list_machines(state.db.pool(), &key, &id).await?;
    let Some(machine) = machines.into_iter().find(|m| m.id == item) else {
        return Ok((StatusCode::NOT_FOUND, "unknown machine").into_response());
    };
    Ok(Json(match machine.record.auth_method {
        AuthMethod::Password { password } => json!({ "password": password }),
        AuthMethod::PublicKey {
            key_path,
            passphrase,
        } => json!({ "keyPath": key_path, "passphrase": passphrase }),
        AuthMethod::VaultKey { key, passphrase } => json!({ "key": key, "passphrase": passphrase }),
        // Nothing is stored for an agent, which is the point of using one.
        AuthMethod::Agent { .. } => json!({}),
    })
    .into_response())
}

async fn local_update_machine(
    State(state): State<ServerState>,
    Path((id, item)): Path<(String, String)>,
    Json(patch): Json<rite_core::local_collections::MachinePatch>,
) -> Result<Json<Value>, AppError> {
    let key = master_key(&state).await?;
    let ok = rite_core::local_collections::patch_machine(state.db.pool(), &key, &id, &item, patch)
        .await?;
    Ok(Json(json!({ "ok": ok })))
}

async fn local_delete_machine(
    State(state): State<ServerState>,
    Path((id, item)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let ok = rite_core::local_collections::delete_machine(state.db.pool(), &id, &item).await?;
    Ok(Json(json!({ "ok": ok })))
}

async fn local_get_board(
    State(state): State<ServerState>,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let key = master_key(&state).await?;
    let board = rite_core::local_collections::read_board(state.db.pool(), &key, &id).await?;
    // No board yet reads as an empty board, so the UI has one shape to handle.
    Ok(Json(board.unwrap_or_else(|| json!([]))))
}

async fn local_set_board(
    State(state): State<ServerState>,
    Path(id): Path<String>,
    Json(cards): Json<Value>,
) -> Result<Json<Value>, AppError> {
    let key = master_key(&state).await?;
    let ok = rite_core::local_collections::write_board(state.db.pool(), &key, &id, &cards).await?;
    Ok(Json(json!({ "ok": ok })))
}

#[derive(Deserialize)]
struct ConnectSshReq {
    #[serde(rename = "connectionId")]
    connection_id: String,
    /// A secret the client was asked for because this machine keeps none (ADR 0024 §4).
    /// Used for this session and written nowhere.
    #[serde(default, rename = "sessionSecret")]
    session_secret: Option<String>,
    /// One command to run under the PTY instead of the login shell — an adapter's
    /// resume line, for an agent pane (ADR 0022 §7.1). Absent ⇒ a shell, which is
    /// every terminal pane.
    ///
    /// NO NEW REACH. A terminal pane on this machine already runs whatever its reader
    /// types, so naming the program up front grants nothing a shell did not. What it
    /// buys is a channel that ends when the agent does, instead of a shell left behind.
    #[serde(default)]
    command: Option<String>,
}

/// What a connect request asked to run, as the core names it.
///
/// Blank is a shell, not an empty command: a client that sends `""` has asked for
/// nothing in particular, and exec'ing an empty string would open a channel that
/// closes at once — a pane that dies on arrival for a request that reads as ordinary.
fn program_for(command: Option<&str>) -> rite_core::terminal::RemoteProgram {
    match command.map(str::trim).filter(|c| !c.is_empty()) {
        Some(c) => rite_core::terminal::RemoteProgram::Exec(c.to_string()),
        None => rite_core::terminal::RemoteProgram::Shell,
    }
}

async fn connect_ssh(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Json(req): Json<ConnectSshReq>,
) -> Result<Response, AppError> {
    // Client-execute (ADR 0011 §4 / ADR 0012 phase 6): in a remote context the
    // saved connection is an encrypted vault record — the local server decrypts
    // it and opens SSH from its own network position, streaming on the local /ws.
    if let Some(server) = state.remote_context() {
        let Some(key) = state.vault_key() else {
            return Ok(vault_locked());
        };
        let input = vault_conn::get_input(&state, &server, &key, &req.connection_id)
            .await?
            .ok_or_else(|| AppError(anyhow::anyhow!("connection not found")))?;
        let (connection, auth) = vault_conn::to_connection(&req.connection_id, input)?;
        // The hops are saved connections too, so resolve them from the same remote
        // vault — otherwise a jump host configured on the connection is ignored.
        let jumps =
            vault_conn::resolve_jump_chain(&state, &server, &key, connection.jump.as_deref())
                .await?;
        // A saved connection, so its host key is verified against this client's own
        // known hosts — the record came from the remote, the connection leaves from here.
        let id = state
            .sessions
            .create_quick_ssh_session(
                connection,
                auth,
                state.events_for(as_user(&user)),
                state.interactive_provider(as_user(&user)),
                jumps,
                HostKeyTrust::of(&host_key_owner(as_user(&user))),
                program_for(req.command.as_deref()),
            )
            .await?;
        state.record_session_owner(&id, as_user(&user));
        return Ok(Json(json!({ "sessionId": id })).into_response());
    }
    let id = state
        .sessions
        .create_session(
            req.connection_id.clone(),
            state.events_for(as_user(&user)),
            state.interactive_provider(as_user(&user)),
            req.session_secret.clone(),
            &host_key_owner(as_user(&user)),
            program_for(req.command.as_deref()),
        )
        .await?;
    // Record "last used" in the local vault (ADR 0017 passive status). This is the local
    // single-user DB — the user's own machine — so unlike the accounts context (where it's
    // client-local to stay zero-knowledge) it's fine to persist it server-side here.
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let _ = state
        .db
        .update_connection_last_used(&req.connection_id, now)
        .await;
    state.record_session_owner(&id, as_user(&user));
    Ok(Json(json!({ "sessionId": id })).into_response())
}

/// Quick-connect auth, mirroring the desktop `QuickAuthMethod` wire shape.
#[derive(Deserialize, Clone)]
#[serde(tag = "type", rename_all = "camelCase")]
enum QuickAuthMethod {
    Password {
        password: rite_core::connection::SecretString,
    },
    PublicKey {
        #[serde(rename = "keyPath", alias = "key_path")]
        key_path: String,
        passphrase: Option<rite_core::connection::SecretString>,
    },
    /// A key the client carried, for this session only (ADR 0024). The server decodes it
    /// in memory to authenticate and stores nothing — the same rule the password above
    /// has followed since ADR 0011.
    VaultKey {
        key: rite_core::connection::SecretString,
        passphrase: Option<rite_core::connection::SecretString>,
    },
    Agent {
        identity: Option<String>,
        #[serde(default)]
        forward: bool,
    },
}

/// Convert a quick auth method, refusing a key path where this server would read it off
/// its own filesystem (ADR 0028 §4).
///
/// `terminal.rs` reads `key_path` in the process that opens SSH. On a desktop pointed at a
/// server that is the member's own machine, which is the whole point of the support. Here,
/// in accounts mode, it is this container: a path a member cannot write to, and a file an
/// administrator does put there would authenticate EVERY account that can read the record.
/// That is a shared credential with none of a shared credential's honesty, chosen by
/// nobody. A path-record is a desktop record, and this is where that is true rather than
/// merely asked of the UI.
///
/// Every handler taking a `QuickAuthMethod` goes through here; `e2e/key-support-check.mjs`
/// fails the build if one converts with `.into()` instead.
///
/// The agent is refused for the same reason: here it is the server's `SSH_AUTH_SOCK`, so
/// any account would sign as the server — a credential nobody granted them.
fn quick_auth(state: &ServerState, quick: QuickAuthMethod) -> Result<AuthMethod, KeyPathRefused> {
    if state.accounts && matches!(quick, QuickAuthMethod::PublicKey { .. }) {
        return Err(KeyPathRefused::Path);
    }
    if state.accounts && matches!(quick, QuickAuthMethod::Agent { .. }) {
        return Err(KeyPathRefused::Agent);
    }
    Ok(quick.into())
}

/// The refusal above, as a small enum rather than as a `Response`: a response is 128 bytes,
/// and an `Err` variant that wide widens every `Result` in the call chain (clippy's
/// `result_large_err`, and it is right). Named for its first case, the key path.
enum KeyPathRefused {
    Path,
    Agent,
}

impl IntoResponse for KeyPathRefused {
    fn into_response(self) -> Response {
        let why = match self {
            Self::Path => {
                "a key path is read on the machine that opens SSH — this one is a server, so the key has to travel with the record, or the machine needs a desktop client"
            }
            Self::Agent => {
                "an SSH agent is the one on the machine that opens SSH — this one is a server, whose agent is not yours: carry the key with the record, or use a desktop client"
            }
        };
        (StatusCode::BAD_REQUEST, why).into_response()
    }
}

impl From<QuickAuthMethod> for AuthMethod {
    fn from(quick: QuickAuthMethod) -> Self {
        match quick {
            // Always `Some`: a quick connect carries the password it was given, whether the
            // person typed it into Quick SSH or was asked for it because the machine keeps
            // none (ADR 0024 §4). A request with the field missing is a 422, not a silent
            // attempt with no password.
            QuickAuthMethod::Password { password } => AuthMethod::Password {
                password: Some(password),
            },
            QuickAuthMethod::VaultKey { key, passphrase } => {
                AuthMethod::VaultKey { key, passphrase }
            }
            QuickAuthMethod::PublicKey {
                key_path,
                passphrase,
            } => AuthMethod::PublicKey {
                key_path,
                passphrase,
            },
            QuickAuthMethod::Agent { identity, forward } => AuthMethod::Agent { identity, forward },
        }
    }
}

/// One already-decrypted jump hop, as the browser sends it. The accounts/collections
/// source holds the whole chain in plaintext client-side (the server can't read the
/// blobs), so it resolves the chain itself and hands over the hops in outermost-first
/// order — the same order rite-core's vault-side resolver produces.
#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct QuickHop {
    host: String,
    port: u16,
    username: String,
    auth_method: QuickAuthMethod,
}

/// Build the in-memory hop chain the transport takes. Hops are ad-hoc like the target:
/// never persisted, never written to the vault.
fn quick_hops(
    state: &ServerState,
    hops: Vec<QuickHop>,
) -> Result<Vec<(Connection, AuthMethod)>, KeyPathRefused> {
    hops.into_iter()
        .map(|h| {
            // A hop authenticates like any other target, so it is refused like one: a jump
            // host reached with a path would read the same container.
            let auth = quick_auth(state, h.auth_method)?;
            let conn = quick_connection("jump", &h.host, h.port, &h.username, auth.clone());
            Ok((conn, auth))
        })
        .collect()
}

/// An ad-hoc `Connection` for a target the caller already decrypted. Not persisted.
fn quick_connection(
    prefix: &str,
    host: &str,
    port: u16,
    username: &str,
    auth: AuthMethod,
) -> Connection {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    Connection {
        id: format!("{}-{}", prefix, uuid::Uuid::new_v4()),
        name: format!("{}@{}", username, host),
        protocol: Protocol::SSH,
        hostname: host.to_string(),
        port,
        username: username.to_string(),
        auth_method: auth,
        metadata: ConnectionMetadata {
            color: None,
            icon: None,
            folder: None,
            notes: None,
        },
        ssh_keep_alive_override: None,
        ssh_keep_alive_interval: None,
        preconnect: None,
        jump: None,
        forwards: Vec::new(),
        last_used_at: None,
        created_at: now,
        updated_at: now,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct QuickSshReq {
    host: String,
    port: u16,
    username: String,
    auth_method: QuickAuthMethod,
    /// Resolved jump chain, outermost-first. Absent/empty ⇒ direct.
    #[serde(default)]
    jumps: Vec<QuickHop>,
    /// Where this target came from, when it came from a collection: the item the client
    /// decrypted and the collection holding it. Absent ⇒ ad-hoc, which a server may
    /// forbid. Checked against membership, so claiming an item is not a way in.
    #[serde(default)]
    collection_id: Option<String>,
    #[serde(default)]
    item_id: Option<String>,
    /// See `ConnectSshReq::command`. This is the route a browser reaches a collection's
    /// machine by (ADR 0011), so an agent pane in the web UI arrives here and not at
    /// `/api/terminal/ssh`. The gate above is unchanged — a command is what to run on a
    /// host this caller was already allowed to open a shell on, never a second way in.
    #[serde(default)]
    command: Option<String>,
    /// Quick SSH proper: a host typed into the dialog, whose key is recorded without being
    /// verified first (ADR 0021 §5). Absent means a saved machine the client decrypted,
    /// verified like any saved connection — the safe reading of a request that does not
    /// say. Both used to force-accept, so a saved machine opened from a server context
    /// trusted whatever key answered.
    #[serde(default)]
    accept_any_host_key: bool,
}

/// May this caller have the server open an SSH connection to a target IT NAMED?
///
/// `allow_quick_ssh` is off unless an instance says otherwise, and the refusal has to let
/// a saved connection through: zero-knowledge means the browser decrypts the target and
/// hands it over (ADR 0011), so an ad-hoc target and a saved one arrive here as the same
/// decrypted host. They are told apart by what the saved one can prove — the collection
/// item it came from, checked against this caller's membership. Claiming an item is not a
/// way in.
///
/// FOUR ROUTES TAKE A CALLER-NAMED HOST, and this check lived in one of them. `quick-ssh`
/// enforced it; `/api/terminal/exec-quick`, `/api/forwards/quick` and then
/// `/api/agents/probe-quick` did not. So an instance with the setting off still let any
/// authenticated member open a connection from the server's own network position — the
/// one thing the setting exists to refuse. A member supplies the credentials, so nothing
/// is stolen; what is reached is whatever the server can reach and the member cannot.
///
/// It is one function and not a block per handler because the third and fourth routes are
/// how it was lost: each was written from the shape of the second, which did not have it.
async fn ad_hoc_target_allowed(
    state: &ServerState,
    user: Option<&User>,
    origin: Option<(&str, &str)>,
) -> Result<bool, AppError> {
    if !state.accounts || state.setting_bool("allow_quick_ssh", false).await? {
        return Ok(true);
    }
    let (Some((collection, item)), Some(caller)) = (origin, user) else {
        return Ok(false);
    };
    Ok(coll_role(state, caller, collection).await?.is_some()
        && coll::list_items(state.db.pool(), collection)
            .await?
            .iter()
            .any(|i| i.id == item))
}

/// Quick SSH's host-key trust. `acceptAnyHostKey` is a typed host's opt-out (ADR 0021 §5),
/// honoured only where Quick SSH itself is: not for a request that names a collection item,
/// which is a saved machine and verified like one, and not on an instance with accounts that
/// refuses ad-hoc targets, where every target that gets through is a saved one.
async fn quick_trust(
    state: &ServerState,
    user: Option<&User>,
    req: &QuickSshReq,
) -> Result<HostKeyTrust, AppError> {
    let trust = HostKeyTrust::of(&host_key_owner(user));
    let saved = req.collection_id.is_some() || req.item_id.is_some();
    let typed_allowed = !state.accounts || state.setting_bool("allow_quick_ssh", false).await?;
    Ok(if req.accept_any_host_key && !saved && typed_allowed {
        trust.forcing()
    } else {
        trust
    })
}

/// The refusal, worded after the setting an administrator has to go and find.
fn ad_hoc_refusal() -> Response {
    (
        StatusCode::FORBIDDEN,
        "ad-hoc Quick SSH is disabled by this server",
    )
        .into_response()
}

async fn quick_ssh(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Json(req): Json<QuickSshReq>,
) -> Result<Response, AppError> {
    if !ad_hoc_target_allowed(
        &state,
        as_user(&user),
        req.collection_id.as_deref().zip(req.item_id.as_deref()),
    )
    .await?
    {
        return Ok(ad_hoc_refusal());
    }
    let trust = quick_trust(&state, as_user(&user), &req).await?;
    // Ad-hoc connection, never persisted (mirrors the desktop quick_ssh_connect).
    let auth = match quick_auth(&state, req.auth_method.clone()) {
        Ok(auth) => auth,
        Err(refusal) => return Ok(refusal.into_response()),
    };
    let hops = match quick_hops(&state, req.jumps) {
        Ok(hops) => hops,
        Err(refusal) => return Ok(refusal.into_response()),
    };
    let mut connection =
        quick_connection("quick", &req.host, req.port, &req.username, auth.clone());
    connection.metadata.icon = Some("⚡".to_string());
    connection.metadata.notes = Some("Quick connect (not saved)".to_string());
    let id = state
        .sessions
        .create_quick_ssh_session(
            connection,
            auth,
            state.events_for(as_user(&user)),
            state.interactive_provider(as_user(&user)),
            hops,
            trust,
            program_for(req.command.as_deref()),
        )
        .await?;
    state.record_session_owner(&id, as_user(&user));
    Ok(Json(json!({ "sessionId": id })).into_response())
}

/// Run a one-shot command on a saved connection (agentless dashboard detection) and
/// return its captured output. Vault path — the server decrypts by id.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MachineExecReq {
    connection_id: String,
    command: String,
    /// See `ConnectSshReq`.
    #[serde(default)]
    session_secret: Option<String>,
}

/// Which feature's policy governs a one-shot exec, and therefore which refusal it gets.
///
/// Two gates and not one because an administrator must be able to allow container
/// listings while refusing to let the product enumerate home directories, and the
/// reverse (ADR 0022 §3).
///
/// NEITHER IS A CONFINEMENT, which is worth stating where the gates are rather than
/// leaving to be assumed. Both routes take the command from the caller, and
/// `POST /api/terminal/ssh` carries a command with no gate at all — deliberately, since
/// running an agent is not governed: anyone who can open a terminal pane on a machine
/// can type the same thing themselves, and a switch that hid the button would be relied
/// on while changing nothing. What these two decide is whether RITE generates that
/// traffic and reads those files on the user's behalf, which is a product decision an
/// administrator can legitimately make. The place to actually stop a command is the
/// host, or the machine the user is given.
#[derive(Clone, Copy)]
enum ExecGate {
    Dashboard,
    Agents,
}

impl ExecGate {
    async fn allows(self, state: &ServerState) -> Result<bool, AppError> {
        match self {
            Self::Dashboard => dashboard_probes_allowed(state).await,
            Self::Agents => agent_discovery_allowed(state).await,
        }
    }

    /// The reason, not just the status, because a client that gets this is meant to say
    /// which side refused rather than render an empty panel.
    fn refusal(self) -> Response {
        let why = match self {
            Self::Dashboard => {
                "the machine dashboard's container and service checks are turned off \
                 for the web UI on this server"
            }
            Self::Agents => "agent discovery is turned off for the web UI on this server",
        };
        (StatusCode::FORBIDDEN, why).into_response()
    }
}

async fn machine_exec(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Json(req): Json<MachineExecReq>,
) -> Result<Response, AppError> {
    exec_saved(state, user, req, ExecGate::Dashboard).await
}

/// Agent discovery on a saved machine (ADR 0022 §4). Same request, same transport, its
/// own gate — the command is `agentProbeCmd`'s, built on the client.
async fn agent_probe(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Json(req): Json<MachineExecReq>,
) -> Result<Response, AppError> {
    exec_saved(state, user, req, ExecGate::Agents).await
}

/// Removing one conversation on a saved machine.
///
/// SAME GATE AS LOOKING, AND NO SECOND SWITCH, which is the decision rather than the
/// shortcut. `ExecGate`'s own note holds the rule: these gates decide whether RITE
/// generates the traffic, never what the user may do on a host. Anyone who can open a
/// terminal pane on that machine can type `rm` into it, so a delete adds no right — and a
/// `manage` switch beside `discovery` would be read as a confinement while being none.
///
/// The command is the adapter's `remove`, built on the client (`agentRemoveCmd`), which
/// is where the one check that matters lives: the path has to be named by the
/// conversation's own id.
async fn agent_manage(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Json(req): Json<MachineExecReq>,
) -> Result<Response, AppError> {
    exec_saved(state, user, req, ExecGate::Agents).await
}

/// Agent discovery on THIS machine.
///
/// THE DESKTOP ALWAYS HAS A LOCAL MACHINE, whatever context it is in: a local vault, a
/// window with no vault open at all, or a window signed into an instance. The CLIs are
/// installed on the computer in front of the person, and reaching them is not a question
/// about any vault — which is why this route touches neither. `served_locally` keeps it
/// here even in a server context, so a desktop client probes its own home directory and
/// never the instance's.
///
/// A DEPLOYED INSTANCE HAS NO LOCAL MACHINE TO OFFER, and that is the whole refusal
/// below. Its "local" is the container the server runs in, shared by every member; a
/// browser's agents therefore only ever come from machines reached over SSH. Running
/// this there would hand any member a listing of the host's own home directory, and then
/// a shell on it — which is the one thing a multi-user instance must not do with a route
/// that asks for no credential.
///
/// The discovery gate still applies: `agent_policy` is about whether RITE generates this
/// traffic and reads those files on a user's behalf, and a desktop client obeys it too.
async fn agent_probe_local(
    State(state): State<ServerState>,
    Json(req): Json<LocalProbeReq>,
) -> Result<Response, AppError> {
    agent_local_exec(state, req).await
}

/// Removing one conversation on THIS machine. See `agent_manage` for the gate and
/// `agent_probe_local` for why a deployed instance has no local machine at all.
async fn agent_manage_local(
    State(state): State<ServerState>,
    Json(req): Json<LocalProbeReq>,
) -> Result<Response, AppError> {
    agent_local_exec(state, req).await
}

/// One agent command on this machine, gated and captured.
///
/// One body for both local routes, so the accounts refusal and the discovery gate cannot
/// be present on one and forgotten on the other — which is the whole reason this is a
/// function and not a copy.
async fn agent_local_exec(state: ServerState, req: LocalProbeReq) -> Result<Response, AppError> {
    if state.accounts {
        return Ok((
            StatusCode::GONE,
            "a deployed instance has no local machine to look on: its host is not a \
             member's computer (ADR 0022)",
        )
            .into_response());
    }
    if !ExecGate::Agents.allows(&state).await? {
        return Ok(ExecGate::Agents.refusal());
    }
    let out = rite_core::local_terminal::LocalSession::run_captured(req.command).await?;
    Ok(Json(json!({
        "stdout": out.stdout,
        "stderr": out.stderr,
        "exitStatus": out.exit_status,
    }))
    .into_response())
}

#[derive(Deserialize)]
struct LocalProbeReq {
    command: String,
}

async fn exec_saved(
    state: ServerState,
    user: Option<Extension<Arc<User>>>,
    req: MachineExecReq,
    gate: ExecGate,
) -> Result<Response, AppError> {
    if !gate.allows(&state).await? {
        return Ok(gate.refusal());
    }
    // A deployed instance has no vault to resolve an id in: a member's machines live in
    // collections, encrypted, and this instance is refused a vault key even to an
    // administrator (ADR 0011, ADR 0018). So this answered `Application is locked` — an
    // error, which reads as a fault rather than as an answer, and which would become a
    // lookup the day an instance did hold a vault. The connection table has no owner
    // column, so that lookup would be any member's id against every member's row.
    //
    // Said plainly instead, and before the id is touched. A browser reaches a collection
    // machine through `exec-quick`; a desktop client serves this route itself.
    if state.accounts {
        return Ok((
            StatusCode::GONE,
            "a deployed instance resolves no connection ids: send the decrypted target \
             to /api/terminal/exec-quick (ADR 0011)",
        )
            .into_response());
    }
    let out = state
        .sessions
        .run_remote_command(
            &req.connection_id,
            state.events_for(as_user(&user)),
            &req.command,
            req.session_secret.clone(),
            &host_key_owner(as_user(&user)),
        )
        .await?;
    Ok(Json(out).into_response())
}

/// Run a one-shot command on an ad-hoc target (accounts client-execute) and return
/// its output. The browser already decrypted the target.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MachineExecQuickReq {
    host: String,
    port: u16,
    username: String,
    auth_method: QuickAuthMethod,
    command: String,
    /// Resolved jump chain, outermost-first. Absent/empty ⇒ direct.
    #[serde(default)]
    jumps: Vec<QuickHop>,
    /// Where this target came from, when it came from a collection. See `QuickSshReq`:
    /// the same proof, because this route opens the same connection to run one command
    /// in place of a shell.
    #[serde(default)]
    collection_id: Option<String>,
    #[serde(default)]
    item_id: Option<String>,
}

async fn machine_exec_quick(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Json(req): Json<MachineExecQuickReq>,
) -> Result<Response, AppError> {
    exec_quick(state, user, req, ExecGate::Dashboard).await
}

/// Agent discovery on an ad-hoc target: the browser already decrypted it (ADR 0011).
async fn agent_probe_quick(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Json(req): Json<MachineExecQuickReq>,
) -> Result<Response, AppError> {
    exec_quick(state, user, req, ExecGate::Agents).await
}

/// Removing one conversation on an ad-hoc target. See `agent_manage`.
async fn agent_manage_quick(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Json(req): Json<MachineExecQuickReq>,
) -> Result<Response, AppError> {
    exec_quick(state, user, req, ExecGate::Agents).await
}

async fn exec_quick(
    state: ServerState,
    user: Option<Extension<Arc<User>>>,
    req: MachineExecQuickReq,
    gate: ExecGate,
) -> Result<Response, AppError> {
    if !gate.allows(&state).await? {
        return Ok(gate.refusal());
    }
    // The feature switch above is a product decision; this one is the boundary. A command
    // on a host the caller named is the same outbound connection `quick-ssh` makes.
    if !ad_hoc_target_allowed(
        &state,
        as_user(&user),
        req.collection_id.as_deref().zip(req.item_id.as_deref()),
    )
    .await?
    {
        return Ok(ad_hoc_refusal());
    }
    let auth = match quick_auth(&state, req.auth_method) {
        Ok(auth) => auth,
        Err(refusal) => return Ok(refusal.into_response()),
    };
    let hops = match quick_hops(&state, req.jumps) {
        Ok(hops) => hops,
        Err(refusal) => return Ok(refusal.into_response()),
    };
    let connection = quick_connection("exec", &req.host, req.port, &req.username, auth.clone());
    let out = state
        .sessions
        .run_quick_remote_command(
            connection,
            auth,
            state.events_for(as_user(&user)),
            &req.command,
            &hops,
            &host_key_owner(as_user(&user)),
        )
        .await?;
    Ok(Json(out).into_response())
}

#[derive(Deserialize)]
struct InputReq {
    data: Vec<u8>,
}

/// Whether to trace terminal input, read once.
///
/// **This logs what someone types, which includes passwords.** So it is opt-in through
/// the environment, never a setting, never on by default, and it says so when it starts.
/// It exists because a dead-key bug in the desktop webview cannot be reproduced in the
/// browser Playwright drives: the engines deliver composition differently, and the only
/// ground truth is the bytes that actually arrive.
fn trace_input() -> bool {
    static ON: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ON.get_or_init(|| {
        let on = std::env::var("RITE_TRACE_INPUT").is_ok_and(|v| v == "1");
        if on {
            tracing::warn!(
                "[rite-server] RITE_TRACE_INPUT=1 — terminal input is being logged, \
                 passwords included. Unset it when the trace is captured."
            );
        }
        on
    })
}

async fn send_input(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Path(id): Path<String>,
    Json(req): Json<InputReq>,
) -> Result<Response, AppError> {
    if !state.owns_session(&id, as_user(&user)) {
        return Ok(not_your_session());
    }
    if trace_input() {
        // Hex, because the question is about bytes: a valid two-byte `é` (c3 a9) that
        // reads wrong on screen is an ordering or PTY problem, while a lone c3, a bare
        // `5e` (^) or a three-byte sequence nobody typed is the input method.
        let hex: Vec<String> = req.data.iter().map(|b| format!("{b:02x}")).collect();
        tracing::info!(
            "[trace-input] session={} len={} hex=[{}] utf8={:?}",
            &id[..id.len().min(8)],
            req.data.len(),
            hex.join(" "),
            String::from_utf8_lossy(&req.data)
        );
    }
    state.sessions.send_input(&id, req.data).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn claim(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Path(id): Path<String>,
) -> Response {
    if !state.owns_session(&id, as_user(&user)) {
        return not_your_session();
    }
    let data = state.sessions.claim_session_output(&id).await;
    Json(json!({ "data": base64::engine::general_purpose::STANDARD.encode(&data) })).into_response()
}

#[derive(Deserialize)]
struct ResizeReq {
    cols: u32,
    rows: u32,
}

async fn resize(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Path(id): Path<String>,
    Json(req): Json<ResizeReq>,
) -> Result<Response, AppError> {
    if !state.owns_session(&id, as_user(&user)) {
        return Ok(not_your_session());
    }
    state
        .sessions
        .resize_terminal(&id, req.cols, req.rows)
        .await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn close(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Path(id): Path<String>,
) -> Result<Response, AppError> {
    if !state.owns_session(&id, as_user(&user)) {
        return Ok(not_your_session());
    }
    state.sessions.close_session(&id).await?;
    state.forget_session(&id);
    Ok(StatusCode::NO_CONTENT.into_response())
}

// --- websocket: stream `{event,payload}` messages to the client -------------

async fn ws_handler(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    token: Option<Extension<SessionToken>>,
    ws: WebSocketUpgrade,
) -> Response {
    // Multiplexer (ADR 0012 / 0011 §4): when a remote context is active, merge the
    // LOCAL event stream (client-execute SSH sessions run on this machine) with a
    // bridge to the remote's /ws (server-execute terminals stream through). Both
    // reach the same webview socket, so the two execution modes coexist. The local
    // multiplexer is single-user (not accounts mode), so no per-owner scoping here;
    // the remote does its own scoping.
    let active = { state.context.lock().unwrap().clone() };
    if let ActiveContext::Remote(server) = active {
        let token = state.remote_token.lock().unwrap().clone();
        let remote_url = remote_ws_url(&server.url, token.as_deref());
        let tls = state.tls_config.clone();
        let rx = state.events_tx.subscribe();
        return ws.on_upgrade(move |socket| merge_ws(socket, remote_url, tls, rx));
    }

    // Accounts mode: only forward events for sessions this user owns (ADR 0011
    // multi-user debt). Local/desktop mode (no accounts) forwards everything.
    let accounts = state.accounts;
    let owners = state.session_owners.clone();
    let user_id = as_user(&user).map(|u| u.id.clone());
    let token = token.map(|Extension(SessionToken(t))| t);
    let mut rx = state.events_tx.subscribe();
    let mut revoked = state.revocations.subscribe();
    ws.on_upgrade(move |mut socket| async move {
        loop {
            tokio::select! {
                event = rx.recv() => match event {
                    Ok(msg) => {
                        if event_visible_to(accounts, &owners, user_id.as_deref(), &msg)
                            && socket.send(Message::Text(msg.into())).await.is_err()
                        {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                },
                // The session this socket rides on was revoked: close it, rather than keep
                // streaming to a token the database no longer holds.
                revocation = revoked.recv() => match revocation {
                    Ok(r) if socket_revoked(&r, user_id.as_deref(), token.as_deref()) => {
                        let _ = socket.send(Message::Close(None)).await;
                        break;
                    }
                    Ok(_) => continue,
                    // Missed revocations could include this one: close, and let the client
                    // reconnect on a token that still validates — or fail to.
                    Err(_) => break,
                },
            }
        }
    })
}

/// Whether a revocation closes the socket of `user_id` signed in with `token`.
fn socket_revoked(r: &Revocation, user_id: Option<&str>, token: Option<&str>) -> bool {
    user_id == Some(r.user_id.as_str()) && (r.keep.is_none() || r.keep.as_deref() != token)
}

/// Build the remote's ws(s) URL for the proxy, carrying the session token in the
/// query (browsers can't set WS headers; the local proxy mirrors that).
fn remote_ws_url(base: &str, token: Option<&str>) -> String {
    let ws_base = base
        .replacen("https://", "wss://", 1)
        .replacen("http://", "ws://", 1);
    match token {
        Some(t) => format!("{ws_base}/ws?token={t}"),
        None => format!("{ws_base}/ws"),
    }
}

/// Merge, onto one webview WebSocket, the LOCAL event stream (client-execute SSH
/// sessions) and a bridge to the active remote's `/ws` (server-execute). Events
/// are server→client (terminal input goes over HTTP), so this is one-directional
/// fan-in; inbound frames from the webview are drained. The TLS config carries the
/// pinned verifier (ADR 0012 §4).
async fn merge_ws(
    socket: axum::extract::ws::WebSocket,
    remote_url: String,
    tls: Arc<rustls::ClientConfig>,
    mut local_rx: broadcast::Receiver<String>,
) {
    use futures_util::{SinkExt, StreamExt};

    let (mut sink, mut client_stream) = socket.split();
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Message>(256);

    // Local events (client-execute terminals on this machine) → the webview.
    let tx_local = tx.clone();
    tokio::spawn(async move {
        loop {
            match local_rx.recv().await {
                Ok(msg) => {
                    if tx_local.send(Message::Text(msg.into())).await.is_err() {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });

    // Remote /ws (server-execute terminals on the remote) → the webview.
    let tx_remote = tx.clone();
    tokio::spawn(async move {
        use tokio_tungstenite::tungstenite::Message as T;
        let connector = tokio_tungstenite::Connector::Rustls(tls);
        let remote = match tokio_tungstenite::connect_async_tls_with_config(
            &remote_url,
            None,
            false,
            Some(connector),
        )
        .await
        {
            Ok((stream, _)) => stream,
            Err(e) => {
                tracing::warn!("[rite-server] ws merge: remote connect failed: {e}");
                return;
            }
        };
        let (_w, mut remote_rx) = remote.split();
        while let Some(Ok(msg)) = remote_rx.next().await {
            let out = match msg {
                T::Text(t) => Message::Text(t.as_str().to_owned().into()),
                T::Binary(b) => Message::Binary(b.to_vec().into()),
                T::Close(_) => break,
                _ => continue,
            };
            if tx_remote.send(out).await.is_err() {
                break;
            }
        }
    });
    drop(tx); // only the two pumps hold senders now

    // Forward merged events to the webview until it disconnects.
    loop {
        tokio::select! {
            maybe = rx.recv() => match maybe {
                Some(m) => {
                    if sink.send(m).await.is_err() {
                        break;
                    }
                }
                None => break,
            },
            inbound = client_stream.next() => {
                if inbound.is_none() {
                    break; // webview closed the socket
                }
                // Inbound frames are ignored — terminal input is sent over HTTP.
            }
        }
    }
}

// --- error mapping ----------------------------------------------------------

/// Maps an internal error to a 500 JSON response.
struct AppError(anyhow::Error);

impl From<anyhow::Error> for AppError {
    fn from(e: anyhow::Error) -> Self {
        AppError(e)
    }
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        tracing::error!("[rite-server] request failed: {:#}", self.0);
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": self.0.to_string() })),
        )
            .into_response()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use tower::ServiceExt;

    /// What a connect request asked to run.
    ///
    /// The blank cases are the whole point of the function and the reason it is not an
    /// inline `match` at three call sites: a JSON body built by a client that always
    /// sends the field reaches here as `Some("")`, and exec'ing an empty string opens a
    /// channel that closes at once — a pane that dies on arrival for a request that
    /// looked ordinary. Every blank shape answers "a shell".
    #[test]
    fn a_blank_command_is_a_shell_and_a_real_one_is_not() {
        use rite_core::terminal::RemoteProgram;
        let shell = |c: Option<&str>| matches!(program_for(c), RemoteProgram::Shell);

        assert!(shell(None), "no command at all is a terminal pane");
        assert!(shell(Some("")), "a client that always sends the field");
        assert!(shell(Some("   ")), "and one that sends whitespace");

        match program_for(Some("  claude --resume 3f1c9e7a  ")) {
            RemoteProgram::Exec(command) => assert_eq!(
                command, "claude --resume 3f1c9e7a",
                "the command is trimmed, because the shell on the far side would not be"
            ),
            RemoteProgram::Shell => panic!("a named command must not open a shell"),
        }
    }

    #[test]
    fn register_limiter_caps_per_window_per_key() {
        let rl = RegisterLimiter::default();
        for _ in 0..RegisterLimiter::MAX {
            assert!(
                rl.check_and_record("1.2.3.4").is_none(),
                "attempts under the cap pass"
            );
        }
        assert!(
            rl.check_and_record("1.2.3.4").is_some(),
            "the (MAX+1)th attempt is limited (429)"
        );
        // A different client key has its own independent budget.
        assert!(rl.check_and_record("5.6.7.8").is_none());
    }

    /// One signup attempt from `peer`, carrying `xff` when given. Returns the status.
    async fn register_from(app: &axum::Router, peer: &str, xff: Option<&str>) -> StatusCode {
        let mut req = Request::builder()
            .method(Method::POST)
            .uri("/api/server/register")
            .header("host", "127.0.0.1")
            .header("content-type", "application/json");
        if let Some(xff) = xff {
            req = req.header("x-forwarded-for", xff);
        }
        let mut req = req
            // An empty username: refused after the limiter counts it, which is all this needs.
            .body(Body::from(
                r#"{"username":"","salt":"","params":{"mem":1,"iter":1,"par":1},"authHash":"","masterSalt":"","protectedUserKey":"","publicKey":"","protectedPrivateKey":""}"#,
            ))
            .unwrap();
        req.extensions_mut()
            .insert(axum::extract::ConnectInfo::<std::net::SocketAddr>(
                format!("{peer}:40000").parse().unwrap(),
            ));
        app.clone().oneshot(req).await.unwrap().status()
    }

    /// The signup cap holds against a forged `X-Forwarded-For` (ADR 0026). It used to key on
    /// the first hop of that header, unconditionally, so a fresh made-up address per request
    /// never reached the cap.
    #[tokio::test]
    async fn a_forged_forwarded_for_does_not_escape_the_signup_cap() {
        let app = build_router(test_state().await.with_accounts());
        for n in 0..RegisterLimiter::MAX {
            let forged = format!("1.1.1.{n}");
            assert_ne!(
                register_from(&app, "198.51.100.4", Some(&forged)).await,
                StatusCode::TOO_MANY_REQUESTS,
                "attempt {n} is under the cap"
            );
        }
        assert_eq!(
            register_from(&app, "198.51.100.4", Some("1.1.1.250")).await,
            StatusCode::TOO_MANY_REQUESTS,
            "a new forged address is still the same peer"
        );
        // Another peer has a budget of its own.
        assert_ne!(
            register_from(&app, "198.51.100.5", None).await,
            StatusCode::TOO_MANY_REQUESTS
        );
    }

    /// Behind a declared proxy, the client hop it forwarded is the key — so two clients
    /// behind one proxy do not share a budget, and the one at the cap is refused.
    #[tokio::test]
    async fn behind_a_trusted_proxy_the_forwarded_client_is_the_key() {
        let cfg = config::InstanceConfig::load_from(
            None,
            &[(
                "RITE__trusted_proxies".to_string(),
                "10.0.0.0/8".to_string(),
            )],
        )
        .unwrap();
        let app = build_router(test_state().await.with_accounts().with_config(cfg));
        for _ in 0..RegisterLimiter::MAX {
            // What the client wrote on the left is ignored; the proxy's entry is the key.
            register_from(&app, "10.0.0.2", Some("1.1.1.1, 203.0.113.7")).await;
        }
        assert_eq!(
            register_from(&app, "10.0.0.2", Some("9.9.9.9, 203.0.113.7")).await,
            StatusCode::TOO_MANY_REQUESTS,
            "203.0.113.7 is at the cap whatever it writes before itself"
        );
        assert_ne!(
            register_from(&app, "10.0.0.2", Some("203.0.113.8")).await,
            StatusCode::TOO_MANY_REQUESTS,
            "another client behind the same proxy has its own budget"
        );
    }

    #[test]
    fn vault_key_holder_locks_and_expires() {
        use std::time::Duration;
        let mut h = VaultKeyHolder::new();
        assert!(h.get().is_none(), "starts locked");

        h.unlock([9u8; 32], Some(Duration::from_secs(1000)));
        assert_eq!(h.get(), Some([9u8; 32]), "unlocked key is retrievable");

        // Idle past the timeout → the key is zeroized (server-side auto-lock).
        h.last_active = std::time::Instant::now() - Duration::from_secs(2000);
        assert!(h.get().is_none(), "idle-expired key is gone");
        assert!(!h.check_expiry());

        // No-timeout unlock stays until an explicit lock.
        h.unlock([1u8; 32], None);
        assert!(h.get().is_some());
        h.lock();
        assert!(h.get().is_none(), "explicit lock zeroizes");
    }

    #[test]
    fn a_remote_address_is_https_or_loopback_http_matched_on_the_host() {
        let check = |raw: &str| check_remote_url(&normalize_remote_url(raw));
        // Accepted: https anywhere, http on this machine's loopback only.
        for ok in [
            "https://rite.example.com",
            "https://rite.example.com:8443/base",
            "http://127.0.0.1:8131",
            "http://127.0.0.1",
            "http://127.8.9.10:1421",
            "http://localhost:1421",
            "http://LOCALHOST",
            "http://[::1]:1421",
        ] {
            assert_eq!(check(ok), Ok(()), "{ok} should be accepted");
        }
        // Refused: hosts that only BEGIN like loopback, which a prefix match let through.
        for bad in [
            "http://localhost.example.com",
            "http://localhost.example.com:1421",
            "http://127.0.0.1.example.com",
            "http://localhostevil",
            "http://localhost@evil.example.com",
            "http://rite.example.com",
            "http://10.0.0.1:1421",
            "ftp://rite.example.com",
            "https://:443",
        ] {
            assert_eq!(
                check(bad),
                Err(REMOTE_URL_NOT_HTTPS),
                "{bad} should be refused"
            );
        }
        // No scheme at all is its own message, not a complaint about http.
        for bare in ["example.com", "rite.example.com:8443", "localhost:1421"] {
            assert_eq!(check(bare), Err(REMOTE_URL_NO_SCHEME), "{bare}");
        }
    }

    #[tokio::test]
    async fn the_routes_answer_a_missing_scheme_with_its_own_message() {
        let app = build_router(test_state().await);
        for (method, path) in [
            (Method::POST, "/api/context/servers"),
            (Method::POST, "/api/context/probe"),
            (Method::PATCH, "/api/context/servers/nope"),
        ] {
            for (url, want) in [
                ("example.com", REMOTE_URL_NO_SCHEME),
                ("http://localhost.example.com", REMOTE_URL_NOT_HTTPS),
            ] {
                let res = app
                    .clone()
                    .oneshot(
                        Request::builder()
                            .method(method.clone())
                            .uri(path)
                            .header("host", "127.0.0.1")
                            .header("content-type", "application/json")
                            .body(Body::from(json!({ "url": url }).to_string()))
                            .unwrap(),
                    )
                    .await
                    .unwrap();
                assert_eq!(
                    res.status(),
                    StatusCode::BAD_REQUEST,
                    "{method} {path} {url}"
                );
                let body = axum::body::to_bytes(res.into_body(), usize::MAX)
                    .await
                    .unwrap();
                let v: Value = serde_json::from_slice(&body).unwrap();
                assert_eq!(v["error"], want, "{method} {path} {url}");
            }
        }
    }

    #[test]
    fn remote_url_normalizes_scheme_host_and_trailing_slash() {
        // Scheme + host lowercased, trailing slash dropped; a path is kept (not lowercased).
        assert_eq!(
            normalize_remote_url("  HTTPS://Rite.Example.COM/ "),
            "https://rite.example.com"
        );
        assert_eq!(
            normalize_remote_url("https://rite.example.com"),
            "https://rite.example.com"
        );
        assert_eq!(
            normalize_remote_url("https://Host:8443/Base/"),
            "https://host:8443/Base"
        );
    }

    #[test]
    fn remote_origin_matches_registry_key_semantics() {
        // Same origin key for every spelling that the shell's ContextKey::server collapses:
        // case, trailing slash, and any path all fold to one origin.
        let want = "https://rite.example.com";
        for spelling in [
            "https://rite.example.com",
            "HTTPS://Rite.Example.com/",
            "https://rite.example.com/some/path",
            "  https://RITE.example.com  ",
        ] {
            assert_eq!(
                remote_origin(spelling),
                want,
                "{spelling} should map to {want}"
            );
        }
        // A different port is a different origin.
        assert_ne!(
            remote_origin("https://rite.example.com"),
            remote_origin("https://rite.example.com:8443")
        );
    }

    async fn test_state() -> ServerState {
        let dir = Box::leak(Box::new(tempfile::tempdir().unwrap()));
        ServerState::new(&dir.path().join("vault.db"))
            .await
            .unwrap()
    }

    /// A server on its own never shows its disk (ADR 0034): a container without accounts
    /// refuses this computer's files exactly as an instance with accounts does. Only the
    /// desktop shell's server, which turns `local_disk` on, lists them.
    #[tokio::test]
    async fn this_computers_disk_is_the_desktops_alone() {
        let ask = |app: axum::Router, method: Method, path: &'static str, body: &'static str| async move {
            app.oneshot(
                Request::builder()
                    .method(method)
                    .uri(path)
                    .header("host", "127.0.0.1")
                    .header("content-type", "application/json")
                    .body(Body::from(body))
                    .unwrap(),
            )
            .await
            .unwrap()
            .status()
        };
        let transfer = r#"{"from":{"side":"local","path":"/etc/hostname"},"to":{"side":"local","dir":"/tmp"}}"#;
        for (who, app) in [
            ("a container", build_router(test_state().await)),
            (
                "an instance",
                build_router(test_state().await.with_accounts().with_local_disk()),
            ),
        ] {
            for (method, path, body) in [
                (Method::GET, "/api/files/local/list", ""),
                (
                    Method::POST,
                    "/api/files/local/mkdir",
                    r#"{"dir":"/tmp","name":"x"}"#,
                ),
                (
                    Method::POST,
                    "/api/files/local/delete",
                    r#"{"path":"/tmp/x"}"#,
                ),
                (Method::POST, "/api/transfers", transfer),
            ] {
                let status = ask(app.clone(), method, path, body).await;
                // An instance answers 401 before anything (no session sent); either way, no disk.
                assert!(
                    status == StatusCode::FORBIDDEN || status == StatusCode::UNAUTHORIZED,
                    "{who}: {path} gave {status}"
                );
            }
        }
        // The desktop's server lists it.
        let desktop = build_router(test_state().await.with_local_disk());
        assert_eq!(
            ask(desktop, Method::GET, "/api/files/local/list", "").await,
            StatusCode::OK
        );
    }

    #[test]
    fn only_the_ticket_fetch_skips_the_session() {
        assert!(is_ticket_fetch("/api/sftp/abc/fetch"));
        assert!(!is_ticket_fetch("/api/sftp/abc/fetch/more"));
        assert!(!is_ticket_fetch("/api/sftp//fetch"));
        assert!(!is_ticket_fetch("/api/sftp/abc/download"));
        assert!(!is_ticket_fetch("/api/sftp/abc/fetchx"));
        assert!(!is_ticket_fetch("/api/files/abc/fetch"));
    }

    /// The rule reaches the ROUTE, not just the function (#394).
    ///
    /// The pure function above is where the rule lives; this is the only thing that proves
    /// the middleware asks it. Both halves are needed: a wiring with no rule refuses the
    /// wrong things, a rule with no wiring refuses nothing at all.
    #[tokio::test]
    async fn the_context_routes_are_refused_on_a_deployed_instance() {
        let deployed = build_router(test_state().await.with_accounts());
        let desktop = build_router(test_state().await);

        let ask = |app: axum::Router, method: Method, path: &'static str| async move {
            app.oneshot(
                Request::builder()
                    .method(method)
                    .uri(path)
                    // Loopback, so the token guard is not what answers.
                    .header("host", "127.0.0.1")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"server":"local"}"#))
                    .unwrap(),
            )
            .await
            .unwrap()
            .status()
        };

        // No session is sent, and the refusal still comes first: nobody may do this.
        assert_eq!(
            ask(deployed.clone(), Method::POST, "/api/context/active").await,
            StatusCode::FORBIDDEN,
            "switching a deployed instance's context is refused, not merely unauthorised"
        );
        assert_eq!(
            ask(deployed.clone(), Method::POST, "/api/context/servers").await,
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            ask(deployed.clone(), Method::POST, "/api/context/vault/unlock").await,
            StatusCode::FORBIDDEN,
            "ADR 0011: a deployed instance is not the server that holds a member's key"
        );

        // The read is NOT refused: it falls through to the ordinary session check, like
        // every other route on a deployed instance. 401 and not 403 is the whole point —
        // it says a member with a session reads this, where no session whatsoever opens
        // the writes above.
        assert_eq!(
            ask(deployed, Method::GET, "/api/context").await,
            StatusCode::UNAUTHORIZED,
            "the read is authenticated, not refused outright"
        );

        // And the desktop's own in-process server, which is who this control plane is for,
        // is untouched: the same request gets through to the handler.
        assert_eq!(
            ask(desktop, Method::POST, "/api/context/active").await,
            StatusCode::NO_CONTENT,
            "a client with a machine of its own still switches its own context"
        );
    }

    /// Who may move a deployed instance's active context (#394): nobody.
    ///
    /// Every route is asserted on its own rather than as a set, so moving one shows up as
    /// that one. The methods matter as much as the paths: the same path is a read and a
    /// write, and only the write is refused.
    #[test]
    fn a_deployed_instance_refuses_every_write_to_its_context() {
        let writes = |p: &str, m: Method| writes_the_multiplexer_control_plane(p, &m);

        // The roster: what a member could add, rename, drop, pin or decorate.
        assert!(
            writes("/api/context/servers", Method::POST),
            "adding a remote to the roster is a write"
        );
        assert!(writes("/api/context/servers/abc", Method::DELETE));
        assert!(writes("/api/context/servers/abc", Method::PATCH));
        assert!(writes("/api/context/servers/abc/pin", Method::POST));
        assert!(writes("/api/context/servers/abc/icon", Method::POST));

        // The two that turn the multiplexer on, and the probe that scouts for it.
        assert!(
            writes("/api/context/active", Method::POST),
            "this is the one that proxies every member's traffic to a chosen host"
        );
        assert!(writes("/api/context/probe", Method::POST));

        // ADR 0011: the unwrapped key goes to the trusted LOCAL server, never to a
        // deployed one, which would then hold a member's key.
        assert!(writes("/api/context/vault/unlock", Method::POST));
        assert!(writes("/api/context/vault/lock", Method::POST));

        // Reads are answered. The web UI asks which context is active and gets `local`.
        assert!(
            !writes("/api/context", Method::GET),
            "the active context is readable — the answer is `local` and reveals nothing"
        );
        assert!(!writes("/api/context/vault/status", Method::GET));

        // And the rule is about this control plane, not about writes in general.
        assert!(!writes("/api/connections", Method::POST));
        assert!(!writes("/api/terminal/local", Method::POST));
        // The prefix OVER-matches, on purpose. `/api/admin` is compared segment by segment
        // because there a loose match would hand a door to managers; here a loose match
        // refuses a door, so the same looseness fails closed. A route named like this one
        // and meant to be reachable has to say so deliberately.
        assert!(
            writes("/api/contexts-elsewhere", Method::POST),
            "a route that merely begins like this one is refused, which is the safe way round"
        );
    }

    /// Which terminal requests the local server serves itself in a remote context
    /// (ADR 0011 §4, amended by ADR 0031).
    ///
    /// `/local` is the one this pins hardest: it was proxied, so pressing Terminal on the
    /// desktop opened a shell inside the instance. The values are asserted one by one
    /// rather than as a set, so moving any single route shows up as that route.
    #[tokio::test]
    async fn a_local_terminal_is_served_by_the_client_and_the_roster_is_not() {
        let state = test_state().await;
        let local = |p: &'static str| {
            let s = state.clone();
            async move { served_locally(&s, p).await }
        };

        // Run here: a shell on this machine, and the SSH family, which needs this
        // machine's network.
        assert!(
            local("/api/terminal/local").await,
            "a shell runs on the client"
        );
        assert!(local("/api/terminal/ssh").await);
        assert!(local("/api/terminal/quick-ssh").await);
        assert!(local("/api/terminal/exec").await);
        assert!(local("/api/terminal/exec-quick").await);
        // ADR 0022 §4 rides the same rule: a desktop client discovers agents from its
        // own network position, with its own vault. Which is why `agent_policy.clients`
        // is policy the client obeys and not something a remote could enforce.
        assert!(local("/api/agents/probe").await);
        assert!(local("/api/agents/probe-quick").await);
        assert!(local("/api/agents/manage").await);
        assert!(local("/api/agents/manage-quick").await);
        assert!(local("/api/agents/manage-local").await);

        // Proxied: the session list is the instance's roster, not ours.
        assert!(
            !local("/api/terminal").await,
            "the roster belongs to the instance"
        );
        assert!(!local("/api/terminal/").await);

        // A control request is ours only while we hold that session, and this state holds
        // none — so an id we never opened is the instance's to answer.
        assert!(
            !local("/api/terminal/a-session-we-never-opened/input").await,
            "a session we do not hold is not ours to drive"
        );

        // And nothing outside the family is claimed by this rule.
        assert!(!local("/api/connections").await);

        // Which shells this machine has is this machine's answer (ADR 0031). Proxied, a
        // desktop client in a server context was shown the instance's programs — or none,
        // and then it could not choose its shell at all.
        assert!(
            local("/api/shells").await,
            "the shells that exist here are not the instance's to list"
        );

        // And this machine's settings are not an instance's to supply. Proxied, they let a
        // remote choose `default_shell` — the program `/api/terminal/local` then spawns
        // here — and `host_key_verification_mode`, the TOFU refusal for our own SSH.
        assert!(
            local("/api/settings").await,
            "a remote must not name the program this machine runs"
        );
        assert!(local("/api/settings/default_shell").await);
        assert!(local("/api/settings/host_key_verification_mode").await);
        // Not a prefix match on the word: a different route that merely starts with it
        // stays whatever it was.
        assert!(!local("/api/settings-of-the-instance").await);

        // This machine's layouts file, marks and snippets: a remote must not supply the
        // workspace whose pane commands run here. An account's own stay the instance's.
        assert!(
            local("/api/layouts").await,
            "the layouts file is this machine's"
        );
        assert!(local("/api/marks").await);
        assert!(local("/api/snippets").await);
        assert!(!local("/api/user/layouts").await);
        assert!(!local("/api/user/snippets").await);
    }

    /// A keyboard-interactive challenge raised by a connection this client opened in a
    /// remote context is answered HERE, where it waits (ADR 0011 §4). The route was
    /// proxied, so the code went to the instance, which held no such challenge, and the
    /// connect here waited out its two minutes. An id nothing waits on here still goes on
    /// to the instance, whose own challenges reach this client over the merged /ws.
    #[tokio::test]
    async fn a_kbd_interactive_answer_reaches_the_challenge_that_waits_for_it() {
        // The instance: records every answer it is sent.
        let hits: Arc<std::sync::Mutex<Vec<Value>>> = Arc::default();
        let remote = {
            let hits = hits.clone();
            Router::new().route(
                "/api/ssh/kbd-interactive/respond",
                post(move |Json(body): Json<Value>| {
                    let hits = hits.clone();
                    async move {
                        hits.lock().unwrap().push(body);
                        Json(json!({ "ok": true }))
                    }
                }),
            )
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, remote).await });

        let state = test_state().await;
        *state.context.lock().unwrap() = ActiveContext::Remote(RemoteServer {
            id: "team".into(),
            url: format!("http://127.0.0.1:{port}"),
            label: "Team".into(),
            cert_fingerprint: None,
            icon: None,
        });
        assert!(served_locally(&state, "/api/ssh/kbd-interactive/respond").await);

        // A connection from here asks for a code, as rite-core does mid-handshake.
        let mut events = state.events_tx.subscribe();
        let provider = state.interactive_provider(None).unwrap();
        let waiting = tokio::spawn(async move {
            provider
                .keyboard_interactive(
                    "",
                    "",
                    &[rite_core::events::KbdPrompt {
                        prompt: "Verification code:".into(),
                        echo: false,
                    }],
                )
                .await
        });
        let event: Value = serde_json::from_str(&events.recv().await.unwrap()).unwrap();
        assert_eq!(event["event"], "ssh:kbd-interactive");
        let challenge = event["payload"]["challengeId"]
            .as_str()
            .unwrap()
            .to_string();

        let respond = |id: String| {
            let app = build_router(state.clone());
            async move {
                app.oneshot(
                    Request::builder()
                        .method(Method::POST)
                        .uri("/api/ssh/kbd-interactive/respond")
                        .header("host", "127.0.0.1")
                        .header("content-type", "application/json")
                        .body(Body::from(
                            json!({ "challengeId": id, "responses": ["123456"] }).to_string(),
                        ))
                        .unwrap(),
                )
                .await
                .unwrap()
                .status()
            }
        };

        assert_eq!(respond(challenge.clone()).await, StatusCode::OK);
        let answered = tokio::time::timeout(std::time::Duration::from_secs(5), waiting)
            .await
            .expect("the challenge here was never answered")
            .unwrap();
        assert_eq!(answered, Some(vec!["123456".to_string()]));
        assert!(
            hits.lock().unwrap().is_empty(),
            "an answer to a challenge waiting here went to the instance"
        );

        // Once it has ended, a late answer to it is refused here, never sent on: the
        // instance never asked for this code.
        assert_eq!(respond(challenge).await, StatusCode::GONE);
        assert!(
            hits.lock().unwrap().is_empty(),
            "a late answer to a challenge issued here went to the instance"
        );

        // Nothing waits here under this id: the instance's to answer.
        assert_eq!(
            respond("raised-on-the-instance".into()).await,
            StatusCode::OK
        );
        let sent = hits.lock().unwrap().clone();
        assert_eq!(
            sent.len(),
            1,
            "an id unknown here did not go on to the instance"
        );
        assert_eq!(sent[0]["challengeId"], "raised-on-the-instance");
        assert_eq!(sent[0]["responses"], json!(["123456"]));
    }

    /// Trust promotes the key the dialog showed, or nothing (0.3.3). The pending row is
    /// keyed by host and any later attempt replaces it, so a Trust click carried no say in
    /// WHICH key it trusted. And an answer to a prompt this client holds stays here, for a
    /// reject as for an accept: only an answer with nothing pending here goes on to the
    /// instance, whose forwards park their keys there.
    #[tokio::test]
    async fn trust_promotes_the_key_shown_and_answers_stay_where_the_key_waits() {
        use rite_core::known_hosts::{self, LOCAL_OWNER};
        let hits: Arc<std::sync::Mutex<Vec<(String, Value)>>> = Arc::default();
        let remote = {
            let record = |path: &'static str| {
                let hits = hits.clone();
                post(move |Json(body): Json<Value>| {
                    let hits = hits.clone();
                    async move {
                        hits.lock().unwrap().push((path.to_string(), body));
                        StatusCode::NO_CONTENT
                    }
                })
            };
            Router::new()
                .route("/api/ssh/host-key/accept", record("accept"))
                .route("/api/ssh/host-key/reject", record("reject"))
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, remote).await });

        let state = test_state().await;
        *state.context.lock().unwrap() = ActiveContext::Remote(RemoteServer {
            id: "team".into(),
            url: format!("http://127.0.0.1:{port}"),
            label: "Team".into(),
            cert_fingerprint: None,
            icon: None,
        });
        let key = |line: &str| russh::keys::PublicKey::from_openssh(line).unwrap();
        let shown =
            key("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIlNsBqq9KJVvLMSav/Zy3fIlKG+QYHvO/iir6tdKGti");
        let later =
            key("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAID03I4SoCy8hqzwwiYayUeYiXnxk4gx9tJvq80of1ZGH");
        let fp = known_hosts::calculate_fingerprint;
        let hold = |k: russh::keys::PublicKey| {
            let state = state.clone();
            async move {
                known_hosts::store_pending_host_key(state.db.pool(), LOCAL_OWNER, "h", 22, &k)
                    .await
                    .unwrap()
            }
        };
        let answer = |route: &'static str, body: Value| {
            let app = build_router(state.clone());
            async move {
                let res = app
                    .oneshot(
                        Request::builder()
                            .method(Method::POST)
                            .uri(format!("/api/ssh/host-key/{route}"))
                            .header("host", "127.0.0.1")
                            .header("content-type", "application/json")
                            .body(Body::from(body.to_string()))
                            .unwrap(),
                    )
                    .await
                    .unwrap();
                let status = res.status();
                let bytes = axum::body::to_bytes(res.into_body(), 1 << 16)
                    .await
                    .unwrap();
                (
                    status,
                    serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null),
                )
            }
        };

        // The dialog showed `shown`; a dashboard card's attempt then put `later` on hold.
        hold(shown.clone()).await;
        hold(later.clone()).await;
        let (status, _) = answer("accept", json!({ "host": "h", "port": 22 })).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "a Trust that names no key");
        let (status, body) = answer(
            "accept",
            json!({ "host": "h", "port": 22, "fingerprint": fp(&shown) }),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(body["fingerprint"], fp(&later), "the key to show instead");
        assert!(matches!(
            known_hosts::verify_host_key(state.db.pool(), LOCAL_OWNER, "h", 22, &later)
                .await
                .unwrap(),
            known_hosts::HostKeyVerificationResult::Unknown { .. }
        ));
        assert!(hits.lock().unwrap().is_empty(), "a refusal here went on");

        // Shown again, trusted.
        let (status, _) = answer(
            "accept",
            json!({ "host": "h", "port": 22, "fingerprint": fp(&later) }),
        )
        .await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        assert!(matches!(
            known_hosts::verify_host_key(state.db.pool(), LOCAL_OWNER, "h", 22, &later)
                .await
                .unwrap(),
            known_hosts::HostKeyVerificationResult::Accepted
        ));
        assert!(
            hits.lock().unwrap().is_empty(),
            "an accept answered here went on"
        );

        // A reject of a key on hold here is answered here.
        hold(shown.clone()).await;
        let (status, _) = answer("reject", json!({ "host": "h", "port": 22 })).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        assert!(
            hits.lock().unwrap().is_empty(),
            "a reject answered here went on"
        );

        // Nothing on hold here: the instance's prompt, both ways, fingerprint included.
        answer("reject", json!({ "host": "fwd", "port": 22 })).await;
        answer(
            "accept",
            json!({ "host": "fwd", "port": 22, "fingerprint": "SHA256:abc" }),
        )
        .await;
        let sent = hits.lock().unwrap().clone();
        assert_eq!(
            sent.iter().map(|(p, _)| p.as_str()).collect::<Vec<_>>(),
            ["reject", "accept"]
        );
        assert_eq!(sent[1].1["fingerprint"], "SHA256:abc");
    }

    /// `acceptAnyHostKey` skips nothing for a saved machine, nor where typed hosts are
    /// refused: it was honoured whatever else the request said.
    #[tokio::test]
    async fn accept_any_host_key_is_honoured_for_a_typed_host_only() {
        let req = |extra: Value| {
            let mut body = json!({
                "host": "h", "port": 22, "username": "u",
                "authMethod": { "type": "password", "password": "p" },
                "acceptAnyHostKey": true,
            });
            body.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            serde_json::from_value::<QuickSshReq>(body).unwrap()
        };
        let forced = |state: ServerState, req: QuickSshReq| async move {
            quick_trust(&state, None, &req)
                .await
                .ok()
                .unwrap()
                .force_accept
        };
        let desktop = test_state().await;
        assert!(
            forced(desktop.clone(), req(json!({}))).await,
            "a typed host"
        );
        assert!(!forced(desktop.clone(), req(json!({ "acceptAnyHostKey": false }))).await);
        for proof in [
            json!({ "collectionId": "c", "itemId": "i" }),
            json!({ "collectionId": "c" }),
            json!({ "itemId": "i" }),
        ] {
            assert!(
                !forced(desktop.clone(), req(proof.clone())).await,
                "{proof}"
            );
        }
        let instance = test_state().await.with_accounts();
        assert!(
            !forced(instance.clone(), req(json!({}))).await,
            "typed hosts refused"
        );
        instance
            .db
            .set_setting("allow_quick_ssh", "1")
            .await
            .unwrap();
        assert!(
            forced(instance, req(json!({}))).await,
            "typed hosts allowed"
        );
    }

    fn code_prompt() -> [rite_core::events::KbdPrompt; 1] {
        [rite_core::events::KbdPrompt {
            prompt: "Verification code:".into(),
            echo: false,
        }]
    }

    /// On an instance with accounts the challenge names the member who connected, so
    /// `event_visible_to` shows it to that member's sockets only; a local vault names
    /// nobody, since it has one person.
    #[tokio::test]
    async fn a_kbd_challenge_on_an_instance_reaches_its_member_only() {
        let alice = test_user("alice");
        let owners = std::sync::Mutex::new(HashMap::new());
        for (state, user, owner) in [
            (
                test_state().await.with_accounts(),
                Some(&alice),
                Some("alice"),
            ),
            (test_state().await, None, None),
        ] {
            let mut events = state.events_tx.subscribe();
            let provider = state.interactive_provider(user).unwrap();
            let asking =
                tokio::spawn(
                    async move { provider.keyboard_interactive("", "", &code_prompt()).await },
                );
            let raw = events.recv().await.unwrap();
            let event: Value = serde_json::from_str(&raw).unwrap();
            assert_eq!(
                event["payload"].get("ownerId").and_then(|o| o.as_str()),
                owner
            );
            if owner.is_some() {
                assert!(event_visible_to(true, &owners, Some("alice"), &raw));
                assert!(!event_visible_to(true, &owners, Some("bob"), &raw));
            }
            let id = event["payload"]["challengeId"].as_str().unwrap();
            let pending = state.kbd_challenges.lock().unwrap().remove(id).unwrap();
            let _ = pending.tx.send(None);
            assert_eq!(asking.await.unwrap(), None);
        }
    }

    fn test_user(id: &str) -> User {
        User {
            id: id.to_string(),
            username: id.to_string(),
            role: rite_core::server_auth::Role::User,
            status: "active".to_string(),
            created_at: 0,
            must_change_password: false,
        }
    }

    #[test]
    fn host_key_trust_is_owned_by_the_member_or_by_the_local_vault() {
        // A local vault has no account to name its one person, so it uses the literal; a
        // shared server uses the member's id. Both land in the same column, which is why
        // the two namespaces must not be able to meet (ADR 0021, addendum).
        assert_eq!(
            host_key_owner(None),
            rite_core::known_hosts::LOCAL_OWNER,
            "with no account, the owner is the local vault's one person"
        );
        let alice = test_user("11111111-1111-4111-8111-111111111111");
        let bob = test_user("22222222-2222-4222-8222-222222222222");
        assert_eq!(host_key_owner(Some(&alice)), alice.id);
        assert_ne!(
            host_key_owner(Some(&alice)),
            host_key_owner(Some(&bob)),
            "two members never share an owner"
        );
        // The collision that would hand one member every local row. Member ids are uuids
        // and the literal is not parseable as one, so it cannot be claimed by an account —
        // asserted rather than assumed, because the whole separation rests on it.
        assert!(
            uuid::Uuid::parse_str(rite_core::known_hosts::LOCAL_OWNER).is_err(),
            "the local owner must not be spellable as a member id"
        );
        for u in [&alice, &bob] {
            assert_ne!(host_key_owner(Some(u)), rite_core::known_hosts::LOCAL_OWNER);
        }
    }

    #[tokio::test]
    async fn sessions_are_sealed_to_their_owner() {
        // Local/desktop mode (no accounts): everything is allowed (single user).
        let local = test_state().await;
        assert!(local.owns_session("s1", None));

        // Accounts mode: only the recorded owner may drive the session.
        let state = test_state().await.with_accounts();
        let alice = test_user("alice");
        let bob = test_user("bob");
        state.record_session_owner("s1", Some(&alice));
        assert!(state.owns_session("s1", Some(&alice)));
        assert!(
            !state.owns_session("s1", Some(&bob)),
            "another user is denied"
        );
        assert!(!state.owns_session("s1", None), "anonymous is denied");
        assert!(
            !state.owns_session("ghost", Some(&alice)),
            "an unrecorded session is denied in accounts mode"
        );
        state.forget_session("s1");
        assert!(
            !state.owns_session("s1", Some(&alice)),
            "closed session is forgotten"
        );
    }

    #[test]
    fn ws_events_are_scoped_by_owner() {
        let owners =
            std::sync::Mutex::new(HashMap::from([("s1".to_string(), "alice".to_string())]));
        let data = r#"{"event":"terminal-data","payload":{"sessionId":"s1","data":"x"}}"#;
        // No accounts → everything is visible (single user).
        assert!(event_visible_to(false, &owners, Some("bob"), data));
        // Accounts → a session event reaches only its owner.
        assert!(event_visible_to(true, &owners, Some("alice"), data));
        assert!(!event_visible_to(true, &owners, Some("bob"), data));
        // An event with no session and no owner is still broadcast (documented follow-up).
        let hostkey = r#"{"event":"ssh:host-key-unknown","payload":{"host":"h","port":22}}"#;
        assert!(event_visible_to(true, &owners, Some("bob"), hostkey));
        // A host-key prompt that names its member reaches that member only: it names a
        // host and a fingerprint, and the answer is theirs alone (ADR 0021 addendum).
        let owned = r#"{"event":"ssh:host-key-unknown","payload":{"host":"h","port":22,"ownerId":"alice"}}"#;
        assert!(event_visible_to(true, &owners, Some("alice"), owned));
        assert!(!event_visible_to(true, &owners, Some("bob"), owned));
        assert!(!event_visible_to(true, &owners, None, owned));
    }

    #[tokio::test]
    async fn health_returns_ok() {
        let app = build_router(test_state().await);
        let res = app
            .oneshot(
                Request::get("/api/health")
                    .header("host", "127.0.0.1")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn fresh_vault_is_first_run() {
        let app = build_router(test_state().await);
        let res = app
            .oneshot(
                Request::get("/api/auth/first-run")
                    .header("host", "127.0.0.1")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
    }

    /// WITH NO VAULT, NOTHING IS KEPT — the other half of ADR 0022 §6 as 0.2.9 amends it.
    ///
    /// A name, a colour and a label are what Rite remembers about somebody else's
    /// conversation, and they are sealed: under a vault's master key here, under the
    /// reader's own on an account. With no vault there is nothing to seal with, and for
    /// one unreleased cycle the answer was a JSON file in the clear — the only place Rite
    /// wrote a person's own annotations unsealed. The binary executes; the vault
    /// remembers.
    ///
    /// AT THE ROUTE AND NOT ONLY ON THE SCREEN. The manager draws no gesture that would
    /// reach these, which is the half a reader sees; this is the half that holds when
    /// something else calls them. Both are needed, and the screen's half is held by
    /// `agent-manager.spec.ts`.
    ///
    /// A read answers `null` rather than failing: "there is no support here" is an
    /// answer, and the client tells it from `""` — a fresh vault with nothing named yet.
    #[tokio::test]
    async fn a_window_with_no_vault_keeps_no_marks_and_no_words() {
        let app = build_router(test_state().await);

        let ask = |app: axum::Router, method: Method, path: &'static str, body: &'static str| async move {
            app.oneshot(
                Request::builder()
                    .method(method)
                    .uri(path)
                    .header("host", "127.0.0.1")
                    .header("content-type", "application/json")
                    .body(Body::from(body))
                    .unwrap(),
            )
            .await
            .unwrap()
        };

        let read = ask(app.clone(), Method::GET, "/api/marks", "").await;
        assert_eq!(
            read.status(),
            StatusCode::OK,
            "a read is answered, not refused"
        );
        let body = axum::body::to_bytes(read.into_body(), usize::MAX)
            .await
            .unwrap();
        let payload: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            payload["text"],
            Value::Null,
            "null is 'no support here'; an empty document would be \"\""
        );
        assert_eq!(
            payload["path"],
            Value::Null,
            "and above all not a file on the device"
        );

        let wrote = ask(
            app.clone(),
            Method::PUT,
            "/api/marks",
            r#"{"value":"{\"version\":1,\"marks\":[]}"}"#,
        )
        .await;
        assert_eq!(
            wrote.status(),
            StatusCode::NOT_FOUND,
            "a mark has nowhere to go, so the route says so instead of writing a file"
        );

        // The snippets library is the same decision: a saved command is kept in a vault.
        let read = ask(app.clone(), Method::GET, "/api/snippets", "").await;
        assert_eq!(read.status(), StatusCode::OK);
        let body = axum::body::to_bytes(read.into_body(), usize::MAX)
            .await
            .unwrap();
        let payload: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            payload["text"],
            Value::Null,
            "no support, not an empty library"
        );
        let wrote = ask(
            app.clone(),
            Method::PUT,
            "/api/snippets",
            r#"{"value":"{\"version\":1,\"snippets\":[]}"}"#,
        )
        .await;
        assert_eq!(wrote.status(), StatusCode::NOT_FOUND);

        // The vocabulary is the same decision: a word is declared in a vault, and there
        // is none here to declare it in.
        let words = ask(app.clone(), Method::GET, "/api/labels", "").await;
        assert_eq!(words.status(), StatusCode::OK);
        let body = axum::body::to_bytes(words.into_body(), usize::MAX)
            .await
            .unwrap();
        let payload: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            payload["support"], "none",
            "told apart from `locked`, which is a vault that EXISTS and is shut: one says \
             open it, the other is a section the screen does not draw"
        );
        assert_eq!(payload["labels"], serde_json::json!([]));

        let declared = ask(
            app.clone(),
            Method::PUT,
            "/api/admin/labels",
            r#"{"labels":["prod"]}"#,
        )
        .await;
        assert_eq!(declared.status(), StatusCode::NOT_FOUND);
    }

    /// The handshake ADR 0008 rests on, pinned to exact values.
    ///
    /// This test asserted only that the route answered 200 — under a name that claims it
    /// reports a version. A release could have shipped reporting anything, or nothing, and
    /// this would have stayed green. Pinned now, so a bump has to come through here on
    /// purpose: `version` is the release, `apiVersion` moves ONLY on a breaking change
    /// (0.2.4 added routes and fields, which are additive, so it does not move), and
    /// `minClient` is the oldest client this server still talks to.
    #[tokio::test]
    async fn capabilities_reports_version() {
        let app = build_router(test_state().await);
        let res = app
            .oneshot(
                Request::get("/api/capabilities")
                    .header("host", "127.0.0.1")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        let body = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        let payload: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            payload["version"], "0.3.2",
            "the release this server reports (Cargo.toml's workspace version)"
        );
        assert_eq!(
            payload["apiVersion"], 1,
            "additive changes do not move this"
        );
        assert_eq!(
            payload["minClient"], "0.1.2",
            "the oldest client still supported"
        );
        assert_eq!(
            payload["minClientSince"], "0.2.0",
            "the release that set the oldest client"
        );

        // What the build is, which Settings ▸ System shows and a bug report asks for.
        // Asserted as shapes rather than values — they differ between a checkout and a
        // release image by design — but never empty and never missing: an absent field
        // renders as a blank row that reads like a bug in the page.
        let commit = payload["commit"].as_str().expect("commit is a string");
        assert!(
            !commit.is_empty(),
            "a build says what it is, or says `unknown`"
        );
        // `YYYY-MM-DD HH:MM:SS`, with the time, because the date alone could not tell two
        // builds of the same afternoon apart — and that is exactly when it is asked.
        let built = payload["builtAt"].as_str().expect("builtAt is a string");
        assert!(
            built.len() == 19 && built.split('-').count() == 3 && built.split(':').count() == 3,
            "a build stamp is YYYY-MM-DD HH:MM:SS, got {built}"
        );
    }

    #[tokio::test]
    async fn token_guard_rejects_and_allows() {
        let app = build_router(test_state().await.with_token("secret"));

        // No Host + no token => rejected (non-loopback host).
        let res = app
            .clone()
            .oneshot(Request::get("/api/health").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::FORBIDDEN);

        // Loopback Host but wrong token => 401.
        let res = app
            .clone()
            .oneshot(
                Request::get("/api/health")
                    .header("host", "127.0.0.1")
                    .header("authorization", "Bearer nope")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);

        // Loopback Host + correct token => OK.
        let res = app
            .oneshot(
                Request::get("/api/health")
                    .header("host", "127.0.0.1")
                    .header("authorization", "Bearer secret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn no_sessions_initially() {
        let app = build_router(test_state().await);
        let res = app
            .oneshot(
                Request::get("/api/terminal")
                    .header("host", "127.0.0.1")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
    }

    /// A forward's listening socket belongs to whoever runs the process: the person's own
    /// computer in a local vault, the shared machine on a server. Asking for 0.0.0.0 there
    /// would publish a tunnel into whatever that machine can reach.
    #[test]
    fn a_server_forward_listens_on_loopback_whatever_was_asked() {
        assert_eq!(forward_bind_host(true, Some("0.0.0.0")), "127.0.0.1");
        assert_eq!(forward_bind_host(true, Some("10.0.0.5")), "127.0.0.1");
        assert_eq!(forward_bind_host(true, None), "127.0.0.1");
        // A local vault is the person's own machine, and their own choice.
        assert_eq!(forward_bind_host(false, Some("0.0.0.0")), "0.0.0.0");
        assert_eq!(forward_bind_host(false, None), "127.0.0.1");
    }

    /// `default_shell` is written by a route that accepts four names. Anything else in
    /// that row was put there by something that bypassed it, so it is not run.
    #[test]
    fn only_the_four_agreed_shells_are_run() {
        for ok in ["bash", "sh", "zsh", "fish", " fish "] {
            assert_eq!(clamped_shell_name(ok), ok.trim());
        }
        for not_ok in ["/usr/bin/env", "/bin/bash", "env", "", "python3"] {
            assert_eq!(clamped_shell_name(not_ok), "bash");
        }
    }

    /// The offer is a probe, not a list.
    ///
    /// The console used to offer four shells whatever the container had; the two it did
    /// not have pointed every terminal on the instance at a missing program. Pinned
    /// against the filesystem rather than against a constant, because a test that agrees
    /// with `AGREED_SHELLS` would pass on the bug.
    #[test]
    fn a_shell_is_offered_only_where_it_exists() {
        let offered = offered_shells();
        for name in AGREED_SHELLS {
            let on_disk = ["/usr/bin", "/bin", "/usr/local/bin"]
                .iter()
                .any(|dir| std::path::Path::new(&format!("{dir}/{name}")).exists());
            assert_eq!(
                offered.iter().any(|o| o == name),
                on_disk,
                "{name} is offered iff this machine has it"
            );
        }
        // Whatever else is true of this machine, the shell every image ships is runnable.
        assert!(
            shell_path_of("sh").is_some(),
            "no /bin/sh on the test machine"
        );
    }

    /// A name resolves to the path the session is given; anything shaped like a path
    /// resolves to nothing. This is the property that keeps a delegated choice safe:
    /// `chosen_shell_path` can only ever hand over what `shell_path_of` found.
    #[test]
    fn a_shell_is_named_never_pathed() {
        let sh = shell_path_of("sh").expect("sh");
        assert!(sh.ends_with("/sh"), "{sh} is a resolved path");
        // `/usr/bin/../bin/sh` exists, so "it did not resolve" has to be asserted on the
        // resolver itself and not inferred from the input not being an agreed name — that
        // reading is true of every path and tests nothing.
        for not_a_name in ["/bin/sh", "../bin/sh", "sh ", "/usr/bin/env", "sh;id", ""] {
            assert!(
                shell_path_of(not_a_name).is_none(),
                "{not_a_name} must not resolve to a shell"
            );
        }
    }

    /// Which directory a client may name for its own shell, and where it may not name one.
    ///
    /// The pure half of `[terminal] newTabCwd`. The accounts arm is asserted first because
    /// it is the one that matters: a shared instance answers `None` to every input, so no
    /// later case can be read as "allowed on a server too".
    #[test]
    fn a_client_names_a_directory_only_for_its_own_machine() {
        // A shared instance: nothing is named, whatever was sent. The same three values
        // that work below.
        assert!(
            named_start_dir("/srv/work", true).is_none(),
            "a client naming where a shared server spawns a shell is the whole refusal"
        );
        assert!(named_start_dir("home", true).is_none());
        assert!(named_start_dir("/", true).is_none());

        // A desktop's own server: an absolute path is itself.
        assert_eq!(
            named_start_dir("/srv/work", false),
            Some(std::path::PathBuf::from("/srv/work"))
        );

        // `home` is read here, because the client cannot know it.
        if let Some(home) = std::env::var_os("HOME") {
            assert_eq!(
                named_start_dir("home", false),
                Some(std::path::PathBuf::from(home)),
                "the keyword resolves on the machine the shell starts on"
            );
        }

        // Everything the document parser already refuses, refused again here: this is the
        // side that would resolve a relative path against whatever directory the process
        // happens to stand in.
        assert!(named_start_dir("work", false).is_none(), "a relative path");
        assert!(named_start_dir("./work", false).is_none());
        assert!(named_start_dir("", false).is_none());
        // A tilde is the shell's own expansion, not a path anything can `chdir` to —
        // `home` exists precisely so nobody has to send one.
        assert!(named_start_dir("~", false).is_none());
        assert!(named_start_dir("~/work", false).is_none());
        // `inherit` is no word at all any more — following the standing pane is what an
        // absent key does, and it travels as `inheritCwdFrom` with a session id. Refused
        // here too, so an old client cannot have it read as a relative directory.
        assert!(named_start_dir("inherit", false).is_none());

        // Trimmed, so a document line that ends in a space still starts a shell.
        assert_eq!(
            named_start_dir("  /srv/work  ", false),
            Some(std::path::PathBuf::from("/srv/work"))
        );
    }

    /// The named directory reaches the SPAWN, not just the rule above.
    ///
    /// The route, the request shape, the precedence and the manager, in one assertion.
    /// Without it the serde rename alone could drop the field in silence — which is the
    /// mistake `LocalReq`'s own comment records about `inheritCwdFrom`.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_new_tab_starts_in_the_directory_the_request_named() {
        let state = test_state().await;
        let sessions = state.sessions.clone();
        let app = build_router(state);

        // Somewhere the test process does not already stand, or the assertion would pass
        // without the value ever reaching the spawn.
        let elsewhere = std::fs::canonicalize("/tmp").expect("/tmp");
        assert_ne!(std::env::current_dir().ok(), Some(elsewhere.clone()));

        let response = app
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/terminal/local")
                    .header("host", "127.0.0.1")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"shell":"/bin/sh","cwd":"/tmp"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);

        let body = axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .unwrap();
        let id = serde_json::from_slice::<Value>(&body).unwrap()["sessionId"]
            .as_str()
            .expect("the route answers with a session id")
            .to_string();

        assert_eq!(
            sessions.local_cwd(&id).await,
            Some(elsewhere),
            "the shell did not start in the directory the request named"
        );
    }
}

#[cfg(test)]
mod login_limiter_tests {
    use super::LoginLimiter;

    /// The key is a username off an unauthenticated request, so the map it grows has to
    /// have a ceiling. Both halves are asserted because either alone leaves the hole:
    /// refusing untrackable names does not stop a million valid-looking ones, and a cap
    /// without a sweep would lock the map at its limit and stop defending real accounts.
    #[test]
    fn it_refuses_to_remember_a_name_no_account_could_have() {
        assert!(!LoginLimiter::trackable(""), "an empty name names nothing");
        assert!(
            !LoginLimiter::trackable(&"a".repeat(65)),
            "65 characters is past what registration allows, so no account has it"
        );
        assert!(
            LoginLimiter::trackable("a"),
            "one character is a legal name"
        );
        assert!(
            LoginLimiter::trackable(&"a".repeat(64)),
            "64 characters is the registration bound itself, not past it"
        );
        // Counted in characters and not bytes, or a name of emoji would be refused for
        // being long while naming a perfectly legal account.
        assert!(
            LoginLimiter::trackable(&"é".repeat(64)),
            "64 multi-byte characters are 64 characters"
        );
    }

    #[test]
    fn it_stops_growing_when_the_names_are_made_up() {
        let limiter = LoginLimiter::default();
        for i in 0..(LoginLimiter::MAX_TRACKED + 500) {
            limiter.record_failure(&format!("made-up-{i}"));
        }
        let tracked = limiter.inner.lock().unwrap().len();
        assert!(
            tracked <= LoginLimiter::MAX_TRACKED,
            "the map must not pass its cap, holds {tracked}"
        );
        // And an untrackable name adds nothing at all, cap or no cap.
        let before = limiter.inner.lock().unwrap().len();
        limiter.record_failure(&"x".repeat(65));
        assert_eq!(limiter.inner.lock().unwrap().len(), before);
    }

    /// The realistic shape of the attack: fail against one account, flood the map to try
    /// to evict its counter, fail again. This is what decides the eviction KEY — on
    /// `window_start` alice looks older than every made-up name (her window opened first)
    /// and is evicted every round, so she never reaches five; on `last_seen` she is the
    /// most recently touched entry there is, and survives.
    #[test]
    fn a_flood_between_failures_does_not_reset_the_count() {
        let limiter = LoginLimiter::default();
        let mut flooded = 0;
        for _ in 0..LoginLimiter::MAX_FAILURES {
            limiter.record_failure("alice");
            for _ in 0..(LoginLimiter::MAX_TRACKED / 2) {
                limiter.record_failure(&format!("noise-{flooded}"));
                flooded += 1;
            }
        }
        assert!(
            limiter.locked_for("alice").is_some(),
            "five failures lock the account even when each is followed by a flood"
        );
    }

    /// A real account still gets its lockout while that is going on — the defence has to
    /// survive the thing it defends against.
    #[test]
    fn a_real_account_is_still_locked_out_under_a_name_flood() {
        let limiter = LoginLimiter::default();
        for i in 0..LoginLimiter::MAX_TRACKED {
            limiter.record_failure(&format!("flood-{i}"));
        }
        for _ in 0..LoginLimiter::MAX_FAILURES {
            limiter.record_failure("alice");
        }
        assert!(
            limiter.locked_for("alice").is_some(),
            "alice must be locked after her failures, flood or no flood"
        );
    }
}
