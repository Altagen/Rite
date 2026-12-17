//! End-to-end transport test for the real SSH client path (`terminal.rs`).
//!
//! `terminal.rs` carries every interactive session yet had no test. Here we
//! stand up an in-process russh **server** on loopback and drive it through the
//! genuine [`SshSession::connect`] client — the same code the desktop shell and
//! rite-server run — so a regression in connect / auth / PTY / shell / data
//! round-trip / resize / close, or in host-key (MITM) rejection, fails CI.
//!
//! It exercises our client against russh's own server (not OpenSSH), so it
//! guards *our* logic, not cross-implementation interop.

use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rite_core::auth::AuthManager;
use rite_core::connection::{
    AuthMethod, Connection, ConnectionMetadata, CreateConnectionInput, Protocol,
};
use rite_core::connections_manager::ConnectionsManager;
use rite_core::db::Database;
use rite_core::events::{SessionEvents, SharedEvents};
use rite_core::known_hosts;
use rite_core::terminal::{HostKeyTrust, RemoteProgram, SessionManager, SshSession};

use russh::server::{
    Auth, ChannelOpenHandle, Config as ServerConfig, Handler, Msg, Server, Session,
};
use russh::{Channel, ChannelId, ChannelMsg};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const USER: &str = "tester";
const PASS: &str = "s3cret";
const BANNER: &[u8] = b"RITE-TEST-BANNER\r\n";

// ---------------------------------------------------------------------------
// Minimal in-process SSH server
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct TestServer;

impl Server for TestServer {
    type Handler = TestHandler;
    fn new_client(&mut self, _peer: Option<SocketAddr>) -> TestHandler {
        TestHandler::default()
    }
}

/// `with_pty` is how this server tells the two exec paths apart, which is what sshd
/// does too: an exec on a channel that asked for a PTY is an interactive program and
/// the channel stays open for as long as it runs; an exec with no PTY is the one-shot
/// probe, answered and closed. Without the distinction the agent path would look
/// exactly like `run_remote_command` and the test would prove nothing.
#[derive(Default)]
struct TestHandler {
    with_pty: bool,
}

impl Handler for TestHandler {
    type Error = russh::Error;

    async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
        if user == USER && password == PASS {
            Ok(Auth::Accept)
        } else {
            Ok(Auth::reject())
        }
    }

    // Accept any key whose signature verifies. Lets the RSA-hash-negotiation path be
    // exercised end-to-end.
    //
    // `VerifiedPublicKey` RATHER THAN `&PublicKey` SINCE russh 0.65, and the type is the
    // point: the old signature handed a handler a key with nothing saying whether its
    // signature had been checked, which is the shape of the advisory this bump carries
    // (the agent server never called `Agent::confirm`). A handler can no longer accept an
    // unverified key by forgetting to ask.
    async fn auth_publickey(
        &mut self,
        _user: &str,
        _key: russh::server::VerifiedPublicKey<'_>,
    ) -> Result<Auth, Self::Error> {
        Ok(Auth::Accept)
    }

    async fn channel_open_session(
        &mut self,
        _channel: Channel<Msg>,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        reply.accept().await;
        Ok(())
    }

    async fn pty_request(
        &mut self,
        channel: ChannelId,
        _term: &str,
        _cols: u32,
        _rows: u32,
        _pw: u32,
        _ph: u32,
        _modes: &[(russh::Pty, u32)],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.with_pty = true;
        session.channel_success(channel)?;
        Ok(())
    }

    async fn shell_request(
        &mut self,
        channel: ChannelId,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel)?;
        // Emulate a shell's initial output (MOTD / prompt).
        session.data(channel, BANNER.to_vec())?;
        Ok(())
    }

    async fn data(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        // Deterministic echo with a marker so the round-trip is unambiguous.
        let mut out = b"echo:".to_vec();
        out.extend_from_slice(data);
        session.data(channel, out)?;
        Ok(())
    }

    async fn window_change_request(
        &mut self,
        _channel: ChannelId,
        _cols: u32,
        _rows: u32,
        _pw: u32,
        _ph: u32,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        Ok(())
    }

    /// One-shot `exec` (the agentless dashboard probe path). Answers with the command
    /// on stdout and a fixed marker on stderr, then an exit status: the command
    /// "fail" exits 3, anything else exits 0 — so both branches are observable.
    async fn exec_request(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel)?;
        let command = String::from_utf8_lossy(data).to_string();
        if self.with_pty {
            // An interactive program: it announces itself and keeps running, so the
            // channel is left open and the data handler above keeps echoing.
            session.data(channel, format!("started:{command}").into_bytes())?;
            return Ok(());
        }
        // A SILENT COMMAND, AND `EOF` BEFORE THE STATUS — the order a real sshd uses for
        // something that prints nothing, and the order this server never used.
        //
        // The reader broke out of its loop on `Eof`, so with no data to arrive first the
        // status was never read and a command that SUCCEEDED came back as
        // `exit_status: None`. Every test here printed something, so every test got the
        // lucky order; `rm -f` prints nothing, and a removal that had happened was
        // reported as "Removal failed, exit null". Pinned deliberately rather than left
        // to whichever order a server happens to pick.
        if command == "silent" {
            session.eof(channel)?;
            session.exit_status_request(channel, 0)?;
            session.close(channel)?;
            return Ok(());
        }
        session.data(channel, format!("ran:{command}").into_bytes())?;
        session.extended_data(channel, 1, b"on-stderr".to_vec())?;
        let code = if command == "fail" { 3 } else { 0 };
        session.exit_status_request(channel, code)?;
        session.eof(channel)?;
        session.close(channel)?;
        Ok(())
    }
}

/// Bind an ephemeral loopback port and run the test SSH server on it.
/// Returns the port the client should dial.
async fn spawn_test_server() -> u16 {
    let key =
        russh::keys::PrivateKey::random(&mut rand::rng(), russh::keys::Algorithm::Ed25519).unwrap();
    let config = Arc::new(ServerConfig {
        keys: vec![key],
        auth_rejection_time: Duration::from_millis(50),
        ..Default::default()
    });

    let socket = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = socket.local_addr().unwrap().port();

    tokio::spawn(async move {
        let mut server = TestServer;
        let _ = server.run_on_socket(config, &socket).await;
    });

    port
}

// ---------------------------------------------------------------------------
// In-process bastion (jump host): authenticates, then forwards any direct-tcpip
// channel to the requested address by splicing it to a real TCP connection —
// exactly what a ProxyJump bastion does. Chainable: pointing one bastion at
// another simply nests the tunnels.
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct BastionServer {
    /// direct-tcpip channels this bastion has relayed. Lets a test assert the hop
    /// was really traversed — reaching the target proves nothing on loopback, where
    /// a direct connection would succeed too.
    relayed: Arc<AtomicUsize>,
}

impl Server for BastionServer {
    type Handler = BastionHandler;
    fn new_client(&mut self, _peer: Option<SocketAddr>) -> BastionHandler {
        BastionHandler {
            relayed: self.relayed.clone(),
        }
    }
}

struct BastionHandler {
    relayed: Arc<AtomicUsize>,
}

impl Handler for BastionHandler {
    type Error = russh::Error;

    async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
        if user == USER && password == PASS {
            Ok(Auth::Accept)
        } else {
            Ok(Auth::reject())
        }
    }

    async fn channel_open_direct_tcpip(
        &mut self,
        mut channel: Channel<Msg>,
        host_to_connect: &str,
        port_to_connect: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        let addr = format!("{}:{}", host_to_connect, port_to_connect);
        // Dropping `reply` without accepting auto-rejects, so only accept on success.
        if let Ok(mut tcp) = tokio::net::TcpStream::connect(&addr).await {
            self.relayed.fetch_add(1, Ordering::SeqCst);
            reply.accept().await;
            // Splice the SSH channel ↔ the forwarded TCP socket (the manual pump
            // from russh's own direct-tcpip example — reliable across versions).
            tokio::spawn(async move {
                let mut buf = vec![0u8; 65536];
                let mut tcp_closed = false;
                loop {
                    tokio::select! {
                        r = tcp.read(&mut buf), if !tcp_closed => match r {
                            Ok(0) => { tcp_closed = true; let _ = channel.eof().await; }
                            Ok(n) => { if channel.data(&buf[..n]).await.is_err() { break; } }
                            Err(_) => break,
                        },
                        msg = channel.wait() => match msg {
                            Some(ChannelMsg::Data { data }) => {
                                if tcp.write_all(&data).await.is_err() { break; }
                            }
                            Some(ChannelMsg::Eof) | None => break,
                            _ => {}
                        },
                    }
                }
            });
        }
        Ok(())
    }
}

/// Bind an ephemeral loopback port and run a forwarding bastion on it, returning
/// its port and the counter of direct-tcpip channels it relayed.
async fn spawn_counted_bastion_server() -> (u16, Arc<AtomicUsize>) {
    let relayed = Arc::new(AtomicUsize::new(0));
    let port = spawn_bastion_with(relayed.clone()).await;
    (port, relayed)
}

/// Bind an ephemeral loopback port and run a forwarding bastion on it.
async fn spawn_bastion_server() -> u16 {
    spawn_bastion_with(Arc::new(AtomicUsize::new(0))).await
}

async fn spawn_bastion_with(relayed: Arc<AtomicUsize>) -> u16 {
    let key =
        russh::keys::PrivateKey::random(&mut rand::rng(), russh::keys::Algorithm::Ed25519).unwrap();
    let config = Arc::new(ServerConfig {
        keys: vec![key],
        auth_rejection_time: Duration::from_millis(50),
        ..Default::default()
    });
    let socket = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = socket.local_addr().unwrap().port();
    tokio::spawn(async move {
        let mut server = BastionServer { relayed };
        let _ = server.run_on_socket(config, &socket).await;
    });
    port
}

/// A saved connection for a jump host (reuses the loopback + test credentials).
fn jump_connection(port: u16) -> Connection {
    let mut c = test_connection(port);
    c.id = format!("jump-{port}");
    c.name = format!("bastion-{port}");
    c
}

// ---------------------------------------------------------------------------
// Event sink spy — accumulates all session output bytes
// ---------------------------------------------------------------------------

#[derive(Default)]
struct Spy {
    out: Arc<Mutex<Vec<u8>>>,
    host_key_changed: Arc<Mutex<bool>>,
    host_key_unknown: Arc<Mutex<bool>>,
}

/// A target/hop pair as the ad-hoc (accounts client-execute) paths take them: the
/// caller decrypted them, so they arrive as values rather than vault ids.
fn hop(port: u16) -> (Connection, AuthMethod) {
    (
        jump_connection(port),
        AuthMethod::Password {
            password: Some(PASS.to_string().into()),
        },
    )
}

impl SessionEvents for Spy {
    fn terminal_data(&self, _session_id: &str, data: &[u8]) {
        self.out.lock().unwrap().extend_from_slice(data);
    }
    fn terminal_exit(&self, _session_id: &str, _exit_status: u32) {}
    fn terminal_closed(&self, _session_id: &str) {}
    fn terminal_error(&self, _session_id: &str, _error: &str) {}
    fn connection_dead(&self, _session_id: &str, _reason: &str) {}
    fn host_key_unknown(&self, _host: &str, _port: u16, _key_type: &str, _fingerprint: &str) {
        *self.host_key_unknown.lock().unwrap() = true;
    }
    fn host_key_added(&self, _host: &str, _port: u16, _key_type: &str, _fingerprint: &str) {}
    fn host_key_changed(&self, _host: &str, _port: u16, _old_fp: &str, _new_fp: &str) {
        *self.host_key_changed.lock().unwrap() = true;
    }
}

/// Poll `haystack` until it contains `needle`, or the deadline passes.
async fn wait_for(haystack: &Arc<Mutex<Vec<u8>>>, needle: &[u8], timeout: Duration) -> bool {
    let start = Instant::now();
    loop {
        {
            let g = haystack.lock().unwrap();
            if g.windows(needle.len()).any(|w| w == needle) {
                return true;
            }
        }
        if start.elapsed() > timeout {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn test_db() -> (tempfile::TempDir, Arc<sqlx::SqlitePool>) {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::new(&dir.path().join("test.db")).await.unwrap();
    let pool = Arc::new(db.pool().clone());
    (dir, pool)
}

fn test_connection(port: u16) -> Connection {
    Connection {
        id: "test-conn".into(),
        name: "test".into(),
        protocol: Protocol::SSH,
        hostname: "127.0.0.1".into(),
        port,
        username: USER.into(),
        auth_method: AuthMethod::Password {
            password: Some(PASS.to_string().into()),
        },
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
        created_at: 0,
        updated_at: 0,
        last_used_at: None,
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

/// The full happy path: TCP connect → password auth → PTY → shell → receive the
/// server banner → send input and see it echoed → resize → close. This is the
/// contract the whole product rides on.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ssh_session_connects_authenticates_and_round_trips() {
    let port = spawn_test_server().await;
    let (_dir, pool) = test_db().await;

    let spy = Arc::new(Spy::default());
    let out = spy.out.clone();
    let events: SharedEvents = spy;

    // force_accept_host_key = true → Quick-SSH TOFU path (host key saved, no prompt).
    let session = SshSession::connect(
        test_connection(port),
        AuthMethod::Password {
            password: Some(PASS.to_string().into()),
        },
        events,
        pool,
        None,
        HostKeyTrust::local().forcing(),
        None,
        Vec::new(),
        RemoteProgram::Shell,
    )
    .await
    .expect("SSH session should connect and authenticate");

    // Switch to streaming and fold any already-buffered bytes into the spy, so
    // the assertion is race-free whether the banner arrived before or after.
    let buffered = session.claim_initial_output().await;
    out.lock().unwrap().extend_from_slice(&buffered);

    assert!(
        wait_for(&out, BANNER, Duration::from_secs(5)).await,
        "should receive the shell banner"
    );

    session
        .send_input(b"ping\n")
        .await
        .expect("send_input should succeed");
    assert!(
        wait_for(&out, b"echo:ping", Duration::from_secs(5)).await,
        "server should echo our input back through the channel"
    );

    session
        .resize(120, 40)
        .await
        .expect("resize should succeed");
    session.close().await.expect("close should succeed");
}

/// A saved machine opens a SHELL, and nothing else.
///
/// `create_session` is the path every saved-machine terminal takes and it had no test:
/// the transport tests above drive `SshSession::connect` directly, so changing what
/// this call site asks for went unnoticed. A mutation proved it — swapping its
/// `RemoteProgram::Shell` for a command left all sixteen tests green.
///
/// The assertion is the banner, which only `shell_request` emits on the test server, so
/// it cannot be satisfied by an exec. It needs an unlocked vault and a saved machine,
/// which is also the first end-to-end coverage this entry point has had.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_saved_machine_opens_a_shell() {
    let (out, mgr, session_id, _dir) = open_saved_machine(RemoteProgram::Shell).await;

    assert!(
        wait_for(&out, BANNER, Duration::from_secs(5)).await,
        "a saved machine opens a login shell, so its banner must arrive"
    );
    // And not through the other request: `started:` is what an exec answers with.
    assert!(
        !String::from_utf8_lossy(&out.lock().unwrap()).contains("started:"),
        "a terminal pane must not be opened by running a command"
    );

    mgr.close_session(&session_id).await.expect("close");
}

/// The same saved machine, asked for a program instead.
///
/// `create_session` is the only path a machine in the vault opens by, so this is where
/// an agent pane in the product arrives — and until the program reached this far, the
/// enum existed and nothing could use it. Asserted both ways round: the command must
/// start, and the login shell must NOT, because an agent pane that also sourced the
/// account's rc files would read its prompt as the agent's first output.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_saved_machine_can_run_one_program() {
    let resume = "claude --resume 3f1c9e7a-58b4-4c21";
    let (out, mgr, session_id, _dir) = open_saved_machine(RemoteProgram::Exec(resume.into())).await;

    assert!(
        wait_for(
            &out,
            format!("started:{resume}").as_bytes(),
            Duration::from_secs(5)
        )
        .await,
        "a saved machine must be able to run one named program under its PTY"
    );
    assert!(
        !String::from_utf8_lossy(&out.lock().unwrap()).contains("RITE-TEST-BANNER"),
        "the login shell must not run as well — its prompt would read as the agent's"
    );

    mgr.close_session(&session_id).await.expect("close");
}

/// A machine in an unlocked vault, opened with the given program.
///
/// Returns the output sink, the manager, the session and the tempdir — the last one
/// because dropping it takes the database with it, and the session is still live.
async fn open_saved_machine(
    program: RemoteProgram,
) -> (
    Arc<std::sync::Mutex<Vec<u8>>>,
    SessionManager,
    String,
    tempfile::TempDir,
) {
    let port = spawn_test_server().await;
    let dir = tempfile::tempdir().unwrap();
    let db = Database::new(&dir.path().join("t.db")).await.unwrap();
    sqlx::query(
        "INSERT OR REPLACE INTO settings (key, value, updated_at) \
         VALUES ('host_key_verification_mode', 'accept', strftime('%s','now'))",
    )
    .execute(db.pool())
    .await
    .unwrap();
    let auth = AuthManager::new(db.clone());
    auth.setup_master_password("Str0ng!P@ss1").await.unwrap();
    auth.unlock("Str0ng!P@ss1").await.unwrap();
    let conns = ConnectionsManager::new(db.clone(), auth.clone());
    let info = conns
        .create_connection(CreateConnectionInput {
            name: "host".into(),
            protocol: "SSH".into(),
            hostname: "127.0.0.1".into(),
            port,
            username: USER.into(),
            auth_method: AuthMethod::Password {
                password: Some(PASS.to_string().into()),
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

    let mgr = SessionManager::new(db.clone(), auth.clone());
    let spy = Arc::new(Spy::default());
    let out = spy.out.clone();
    let events: SharedEvents = spy;

    let session_id = mgr
        .create_session(
            info.id.clone(),
            events,
            None,
            None,
            known_hosts::LOCAL_OWNER,
            program,
        )
        .await
        .expect("a saved machine should open a session");

    let buffered = mgr.claim_session_output(&session_id).await;
    out.lock().unwrap().extend_from_slice(&buffered);

    (out, mgr, session_id, dir)
}

/// A PTY, then a named program — the path ADR 0022 §7.1 said the core still owed.
///
/// Until this existed, `connect` asked for a PTY and then a shell, unconditionally.
/// Neither of the two shapes that did exist could carry an agent's resume command:
/// `run_remote_command` is exec with NO pty under a 15 s cap, and typing the command
/// into a shell after a delay is forbidden by name, because a shell discards queued
/// input while it sets the tty up — an early send is gone, not late.
///
/// The test server tells the two execs apart the way sshd does, on whether the channel
/// asked for a PTY first. Asserted on `started:` and not on `ran:`: the one-shot probe
/// answers `ran:` and closes, so matching that would pass against the old path and
/// prove nothing. And the session must keep LIVING afterwards — input round-trips and
/// a resize is accepted — because an agent is long-lived and a channel that closed on
/// its first reply would be `run_remote_command` wearing a different name.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ssh_session_runs_one_program_under_a_pty() {
    let port = spawn_test_server().await;
    let (_dir, pool) = test_db().await;

    let spy = Arc::new(Spy::default());
    let out = spy.out.clone();
    let events: SharedEvents = spy;

    let session = SshSession::connect(
        test_connection(port),
        AuthMethod::Password {
            password: Some(PASS.to_string().into()),
        },
        events,
        pool,
        None,
        HostKeyTrust::local().forcing(),
        None,
        Vec::new(),
        // A command line, not an argv: SSH "exec" carries a string and sshd hands it to
        // the login shell, so the quoting is this caller's to get right.
        RemoteProgram::Exec("claude --resume 3f1c9e7a-58b4-4c21".into()),
    )
    .await
    .expect("a session should open with a PTY and a command");

    let buffered = session.claim_initial_output().await;
    out.lock().unwrap().extend_from_slice(&buffered);

    // The command reached the server as written, through the exec request.
    assert!(
        wait_for(
            &out,
            b"started:claude --resume 3f1c9e7a-58b4-4c21",
            Duration::from_secs(5)
        )
        .await,
        "the command should arrive through exec, on a channel that has a PTY"
    );
    // And NOT through the one-shot path, which would have answered and closed.
    assert!(
        !String::from_utf8_lossy(&out.lock().unwrap()).contains("ran:"),
        "an exec with a PTY must not be answered as the one-shot probe"
    );
    // No shell was asked for: the banner is what `shell_request` emits.
    assert!(
        !out.lock()
            .unwrap()
            .windows(BANNER.len())
            .any(|w| w == BANNER),
        "a named program must not come with a login shell as well"
    );

    // Still alive: an agent is interactive and long-lived.
    session
        .send_input(b"hello\n")
        .await
        .expect("the channel should still take input");
    assert!(
        wait_for(&out, b"echo:hello", Duration::from_secs(5)).await,
        "the channel should still be open after the program started"
    );
    session
        .resize(120, 40)
        .await
        .expect("a PTY was allocated, so a resize must be accepted");
    session.close().await.expect("close should succeed");
}

/// Security-critical: if a known host presents a *different* key, the connection
/// must be rejected (potential MITM) regardless of verification mode.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ssh_session_rejects_changed_host_key() {
    let port = spawn_test_server().await;
    let (_dir, pool) = test_db().await;

    // Seed known_hosts with a DIFFERENT key for this host:port, simulating a
    // previously-trusted server whose key has since changed.
    let bogus = russh::keys::PrivateKey::random(&mut rand::rng(), russh::keys::Algorithm::Ed25519)
        .unwrap()
        .public_key()
        .clone();
    known_hosts::add_host_key(&pool, known_hosts::LOCAL_OWNER, "127.0.0.1", port, &bogus)
        .await
        .unwrap();

    let spy = Arc::new(Spy::default());
    let changed = spy.host_key_changed.clone();
    let events: SharedEvents = spy;

    // force_accept_host_key = false → the real verification path (defaults to strict).
    let result = SshSession::connect(
        test_connection(port),
        AuthMethod::Password {
            password: Some(PASS.to_string().into()),
        },
        events,
        pool,
        None,
        HostKeyTrust::local(),
        None,
        Vec::new(),
        RemoteProgram::Shell,
    )
    .await;

    assert!(
        result.is_err(),
        "connection to a host whose key changed must be rejected"
    );
    assert!(
        *changed.lock().unwrap(),
        "a host_key_changed event must be emitted for the UI"
    );
}

/// Public-key auth with an **RSA** key — path coverage for the rsa-sha2 branch:
/// decode → `best_supported_rsa_hash()` → sign → authenticate, with no panic.
/// (russh's own server accepts both ssh-rsa and rsa-sha2, so this can't by itself
/// prove SHA-1 is refused; the OpenSSH >= 8.8 rejection is guarded by code review.
/// The point is that the RSA auth path stays working through terminal.rs.)
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ssh_session_authenticates_with_rsa_key() {
    let port = spawn_test_server().await;
    let (dir, pool) = test_db().await;

    // Throwaway RSA key written as an OpenSSH private key on disk (the format
    // terminal.rs loads from `key_path`).
    let rsa = russh::keys::PrivateKey::random(
        &mut rand::rng(),
        russh::keys::Algorithm::Rsa { hash: None },
    )
    .expect("RSA keygen");
    let pem = rsa
        .to_openssh(russh::keys::ssh_key::LineEnding::LF)
        .expect("serialize RSA key");
    let key_path = dir.path().join("id_rsa");
    tokio::fs::write(&key_path, pem.as_bytes()).await.unwrap();

    let mut conn = test_connection(port);
    conn.auth_method = AuthMethod::PublicKey {
        key_path: key_path.to_string_lossy().into_owned(),
        passphrase: None,
    };

    let spy = Arc::new(Spy::default());
    let out = spy.out.clone();
    let events: SharedEvents = spy;

    let session = SshSession::connect(
        conn.clone(),
        conn.auth_method.clone(),
        events,
        pool,
        None,
        HostKeyTrust::local().forcing(),
        None,
        Vec::new(),
        RemoteProgram::Shell,
    )
    .await
    .expect("RSA public-key auth should succeed with rsa-sha2 negotiation");

    let buffered = session.claim_initial_output().await;
    out.lock().unwrap().extend_from_slice(&buffered);
    assert!(
        wait_for(&out, BANNER, Duration::from_secs(5)).await,
        "should receive the shell banner after RSA auth"
    );
    session.close().await.expect("close should succeed");
}

/// A dead endpoint must surface a clean error rather than hang or panic. Here the
/// port is not listening, so connect fails fast (refused); the 20s timeout in
/// `SshSession::connect` covers the slower filtered/drop-SYN case.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ssh_session_fails_cleanly_on_refused_connection() {
    // Bind then drop a listener to obtain a port that is almost certainly free.
    let dead_port = {
        let l = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        l.local_addr().unwrap().port()
    };
    let (_dir, pool) = test_db().await;

    let spy = Arc::new(Spy::default());
    let events: SharedEvents = spy;

    let result = SshSession::connect(
        test_connection(dead_port),
        AuthMethod::Password {
            password: Some(PASS.to_string().into()),
        },
        events,
        pool,
        None,
        HostKeyTrust::local().forcing(),
        None,
        Vec::new(),
        RemoteProgram::Shell,
    )
    .await;

    assert!(
        result.is_err(),
        "connecting to a dead endpoint must return an error, not hang"
    );
}

// ---------------------------------------------------------------------------
// Keyboard-interactive (2FA / OTP / PAM) — a server that rejects the password
// method and drives auth via a single masked prompt.
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct KbdServer {
    label: &'static str,
    expect: &'static str,
}

impl Server for KbdServer {
    type Handler = KbdHandler;
    fn new_client(&mut self, _peer: Option<SocketAddr>) -> KbdHandler {
        KbdHandler {
            label: self.label,
            expect: self.expect,
        }
    }
}

struct KbdHandler {
    label: &'static str,
    expect: &'static str,
}

impl Handler for KbdHandler {
    type Error = russh::Error;

    // Reject the password method so the client falls through to keyboard-interactive.
    async fn auth_password(&mut self, _user: &str, _password: &str) -> Result<Auth, Self::Error> {
        Ok(Auth::reject())
    }

    async fn auth_keyboard_interactive<'a>(
        &'a mut self,
        _user: &str,
        _submethods: &str,
        response: Option<russh::server::Response<'a>>,
    ) -> Result<Auth, Self::Error> {
        match response {
            // First contact: issue the challenge with one masked prompt.
            None => Ok(Auth::Partial {
                name: "".into(),
                instructions: "Second factor".into(),
                prompts: std::borrow::Cow::Owned(vec![(
                    std::borrow::Cow::Owned(self.label.to_string()),
                    false,
                )]),
            }),
            // The client answered: accept iff it matches.
            Some(mut resp) => {
                let ans = resp
                    .next()
                    .map(|b| String::from_utf8_lossy(b.as_ref()).into_owned())
                    .unwrap_or_default();
                if ans == self.expect {
                    Ok(Auth::Accept)
                } else {
                    Ok(Auth::reject())
                }
            }
        }
    }

    async fn channel_open_session(
        &mut self,
        _channel: Channel<Msg>,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        reply.accept().await;
        Ok(())
    }

    async fn pty_request(
        &mut self,
        channel: ChannelId,
        _term: &str,
        _cols: u32,
        _rows: u32,
        _pw: u32,
        _ph: u32,
        _modes: &[(russh::Pty, u32)],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel)?;
        Ok(())
    }

    async fn shell_request(
        &mut self,
        channel: ChannelId,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel)?;
        session.data(channel, BANNER.to_vec())?;
        Ok(())
    }
}

async fn spawn_kbd_server(label: &'static str, expect: &'static str) -> u16 {
    let key =
        russh::keys::PrivateKey::random(&mut rand::rng(), russh::keys::Algorithm::Ed25519).unwrap();
    let config = Arc::new(ServerConfig {
        keys: vec![key],
        auth_rejection_time: Duration::from_millis(50),
        ..Default::default()
    });
    let socket = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = socket.local_addr().unwrap().port();
    tokio::spawn(async move {
        let mut server = KbdServer { label, expect };
        let _ = server.run_on_socket(config, &socket).await;
    });
    port
}

/// A prompt provider that always returns canned answers (stands in for the UI).
struct StaticProvider {
    answers: Vec<String>,
}

#[async_trait::async_trait]
impl rite_core::events::InteractiveAuth for StaticProvider {
    async fn keyboard_interactive(
        &self,
        _name: &str,
        _instructions: &str,
        _prompts: &[rite_core::events::KbdPrompt],
    ) -> Option<Vec<String>> {
        Some(self.answers.clone())
    }
}

/// A one-time-code prompt (not password-labelled) is collected from the provider
/// and sent back — the 2FA second-factor path.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ssh_session_completes_keyboard_interactive_via_provider() {
    let port = spawn_kbd_server("Verification code:", "123456").await;
    let (_dir, pool) = test_db().await;

    let spy = Arc::new(Spy::default());
    let out = spy.out.clone();
    let events: SharedEvents = spy;
    let provider: rite_core::events::SharedInteractive = Arc::new(StaticProvider {
        answers: vec!["123456".into()],
    });

    let session = SshSession::connect(
        test_connection(port),
        AuthMethod::Password {
            password: Some(PASS.to_string().into()),
        },
        events,
        pool,
        None,
        HostKeyTrust::local().forcing(),
        Some(provider),
        Vec::new(),
        RemoteProgram::Shell,
    )
    .await
    .expect("keyboard-interactive should complete via the provider");

    let buffered = session.claim_initial_output().await;
    out.lock().unwrap().extend_from_slice(&buffered);
    assert!(
        wait_for(&out, BANNER, Duration::from_secs(5)).await,
        "should reach the shell after answering the challenge"
    );
    session.close().await.expect("close should succeed");
}

/// A masked "Password:" prompt is auto-answered from the connection's password —
/// no provider, so the user is never asked for what Rite already holds.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ssh_session_autoanswers_keyboard_interactive_password() {
    let port = spawn_kbd_server("Password:", PASS).await;
    let (_dir, pool) = test_db().await;

    let spy = Arc::new(Spy::default());
    let out = spy.out.clone();
    let events: SharedEvents = spy;

    let session = SshSession::connect(
        test_connection(port),
        AuthMethod::Password {
            password: Some(PASS.to_string().into()),
        },
        events,
        pool,
        None,
        HostKeyTrust::local().forcing(),
        None, // no UI provider — the password prompt must be auto-answered
        Vec::new(),
        RemoteProgram::Shell,
    )
    .await
    .expect("a keyboard-interactive password prompt should be auto-answered");

    let buffered = session.claim_initial_output().await;
    out.lock().unwrap().extend_from_slice(&buffered);
    assert!(
        wait_for(&out, BANNER, Duration::from_secs(5)).await,
        "should reach the shell after the auto-answered password"
    );
    session.close().await.expect("close should succeed");
}

// ---------------------------------------------------------------------------
// Public key accepted as a first factor, then a keyboard-interactive second
// factor. This is the shared partial-success → keyboard-interactive path that
// agent + 2FA now routes through: the primary returns partial-success (not a
// hard error) and the fallthrough finishes the login. (The agent leg itself
// needs a live SSH_AUTH_SOCK agent, so it can't be tested hermetically; this
// covers the mechanism it feeds.)
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct Pubkey2faServer {
    expect: &'static str,
}

impl Server for Pubkey2faServer {
    type Handler = Pubkey2faHandler;
    fn new_client(&mut self, _peer: Option<SocketAddr>) -> Pubkey2faHandler {
        Pubkey2faHandler {
            expect: self.expect,
        }
    }
}

struct Pubkey2faHandler {
    expect: &'static str,
}

impl Handler for Pubkey2faHandler {
    type Error = russh::Error;

    // Accept the key as a first factor, but demand a second (partial success).
    async fn auth_publickey(
        &mut self,
        _user: &str,
        _key: russh::server::VerifiedPublicKey<'_>,
    ) -> Result<Auth, Self::Error> {
        Ok(Auth::Reject {
            proceed_with_methods: None,
            partial_success: true,
        })
    }

    async fn auth_keyboard_interactive<'a>(
        &'a mut self,
        _user: &str,
        _submethods: &str,
        response: Option<russh::server::Response<'a>>,
    ) -> Result<Auth, Self::Error> {
        match response {
            None => Ok(Auth::Partial {
                name: "".into(),
                instructions: "Second factor".into(),
                prompts: std::borrow::Cow::Owned(vec![(
                    std::borrow::Cow::Borrowed("Verification code:"),
                    false,
                )]),
            }),
            Some(mut resp) => {
                let ans = resp
                    .next()
                    .map(|b| String::from_utf8_lossy(b.as_ref()).into_owned())
                    .unwrap_or_default();
                if ans == self.expect {
                    Ok(Auth::Accept)
                } else {
                    Ok(Auth::reject())
                }
            }
        }
    }

    async fn channel_open_session(
        &mut self,
        _channel: Channel<Msg>,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        reply.accept().await;
        Ok(())
    }

    async fn pty_request(
        &mut self,
        channel: ChannelId,
        _term: &str,
        _cols: u32,
        _rows: u32,
        _pw: u32,
        _ph: u32,
        _modes: &[(russh::Pty, u32)],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel)?;
        Ok(())
    }

    async fn shell_request(
        &mut self,
        channel: ChannelId,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel)?;
        session.data(channel, BANNER.to_vec())?;
        Ok(())
    }
}

async fn spawn_pubkey_2fa_server(expect: &'static str) -> u16 {
    let key =
        russh::keys::PrivateKey::random(&mut rand::rng(), russh::keys::Algorithm::Ed25519).unwrap();
    let config = Arc::new(ServerConfig {
        keys: vec![key],
        auth_rejection_time: Duration::from_millis(50),
        ..Default::default()
    });
    let socket = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = socket.local_addr().unwrap().port();
    tokio::spawn(async move {
        let mut server = Pubkey2faServer { expect };
        let _ = server.run_on_socket(config, &socket).await;
    });
    port
}

/// Primary public-key auth returns partial success → the server then asks for a
/// one-time code, which the provider supplies. Guards the fallthrough that agent
/// + 2FA relies on.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ssh_session_publickey_then_second_factor() {
    let port = spawn_pubkey_2fa_server("246810").await;
    let (dir, pool) = test_db().await;

    let key =
        russh::keys::PrivateKey::random(&mut rand::rng(), russh::keys::Algorithm::Ed25519).unwrap();
    let pem = key
        .to_openssh(russh::keys::ssh_key::LineEnding::LF)
        .expect("serialize key");
    let key_path = dir.path().join("id_ed25519");
    tokio::fs::write(&key_path, pem.as_bytes()).await.unwrap();

    let mut conn = test_connection(port);
    conn.auth_method = AuthMethod::PublicKey {
        key_path: key_path.to_string_lossy().into_owned(),
        passphrase: None,
    };

    let spy = Arc::new(Spy::default());
    let out = spy.out.clone();
    let events: SharedEvents = spy;
    let provider: rite_core::events::SharedInteractive = Arc::new(StaticProvider {
        answers: vec!["246810".into()],
    });

    let session = SshSession::connect(
        conn.clone(),
        conn.auth_method.clone(),
        events,
        pool,
        None,
        HostKeyTrust::local().forcing(),
        Some(provider),
        Vec::new(),
        RemoteProgram::Shell,
    )
    .await
    .expect("a partial-success primary should complete via the second factor");

    let buffered = session.claim_initial_output().await;
    out.lock().unwrap().extend_from_slice(&buffered);
    assert!(
        wait_for(&out, BANNER, Duration::from_secs(5)).await,
        "should reach the shell after the second factor"
    );
    session.close().await.expect("close should succeed");
}

/// Jump host (ProxyJump): reach the target *through* one bastion. The client
/// TCP-connects + authenticates the bastion, opens a direct-tcpip channel to the
/// target, and runs the whole SSH handshake + shell over that tunnel. Proves the
/// channel-generic transport (`open_jump_tunnel` + `connect_stream`) end-to-end.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ssh_session_connects_through_a_jump_host() {
    let target_port = spawn_test_server().await;
    let bastion_port = spawn_bastion_server().await;
    let (_dir, pool) = test_db().await;

    let spy = Arc::new(Spy::default());
    let out = spy.out.clone();
    let events: SharedEvents = spy;

    let session = SshSession::connect(
        test_connection(target_port),
        AuthMethod::Password {
            password: Some(PASS.to_string().into()),
        },
        events,
        pool,
        None,
        HostKeyTrust::local().forcing(),
        None,
        vec![(
            jump_connection(bastion_port),
            AuthMethod::Password {
                password: Some(PASS.to_string().into()),
            },
        )],
        RemoteProgram::Shell,
    )
    .await
    .expect("session should connect through the jump host");

    let buffered = session.claim_initial_output().await;
    out.lock().unwrap().extend_from_slice(&buffered);
    assert!(
        wait_for(&out, BANNER, Duration::from_secs(5)).await,
        "should reach the target shell through the bastion"
    );

    session
        .send_input(b"ping\n")
        .await
        .expect("send should succeed through the tunnel");
    assert!(
        wait_for(&out, b"echo:ping", Duration::from_secs(5)).await,
        "input should round-trip through the tunnel"
    );

    session.close().await.expect("close should succeed");
}

/// Chained jump hosts: reach the target through TWO bastions (client → b1 → b2 →
/// target). Exercises the tunnelled `connect_stream` hop (b2 reached *through* b1)
/// on top of the TCP-facing first hop — the multi-hop path built by resolving a
/// jump-of-jump chain.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ssh_session_connects_through_two_jump_hosts() {
    let target_port = spawn_test_server().await;
    let b2_port = spawn_bastion_server().await;
    let b1_port = spawn_bastion_server().await;
    let (_dir, pool) = test_db().await;

    let spy = Arc::new(Spy::default());
    let out = spy.out.clone();
    let events: SharedEvents = spy;

    // Establishment order: outermost (TCP) first — b1, then b2 tunnelled through b1.
    let session = SshSession::connect(
        test_connection(target_port),
        AuthMethod::Password {
            password: Some(PASS.to_string().into()),
        },
        events,
        pool,
        None,
        HostKeyTrust::local().forcing(),
        None,
        vec![
            (
                jump_connection(b1_port),
                AuthMethod::Password {
                    password: Some(PASS.to_string().into()),
                },
            ),
            (
                jump_connection(b2_port),
                AuthMethod::Password {
                    password: Some(PASS.to_string().into()),
                },
            ),
        ],
        RemoteProgram::Shell,
    )
    .await
    .expect("session should connect through two chained jump hosts");

    let buffered = session.claim_initial_output().await;
    out.lock().unwrap().extend_from_slice(&buffered);
    assert!(
        wait_for(&out, BANNER, Duration::from_secs(5)).await,
        "should reach the target shell through both bastions"
    );

    session.close().await.expect("close should succeed");
}

/// Local port forwarding: bind a local port and tunnel accepted TCP connections
/// over SSH (a direct-tcpip channel per connection) to a remote service. Stands up
/// an echo TCP service, a forward-capable SSH host, and an unlocked vault holding a
/// saved connection, then proves bytes round-trip through the forwarded local port
/// and that start/stop bookkeeping is correct.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn local_port_forward_tunnels_tcp() {
    // The "remote" service the forward targets: a TCP echo server.
    let echo = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let echo_port = echo.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut sock, _)) = echo.accept().await {
            tokio::spawn(async move {
                let mut buf = [0u8; 1024];
                loop {
                    match sock.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            if sock.write_all(&buf[..n]).await.is_err() {
                                break;
                            }
                        }
                    }
                }
            });
        }
    });

    // The SSH host the forward rides: a server that forwards direct-tcpip channels.
    let ssh_port = spawn_bastion_server().await;

    // Unlocked vault with a saved connection to that SSH host. TOFU the host key so
    // the (unknown) key is accepted silently rather than prompting.
    let dir = tempfile::tempdir().unwrap();
    let db = Database::new(&dir.path().join("t.db")).await.unwrap();
    sqlx::query(
        "INSERT OR REPLACE INTO settings (key, value, updated_at) \
         VALUES ('host_key_verification_mode', 'accept', strftime('%s','now'))",
    )
    .execute(db.pool())
    .await
    .unwrap();
    let auth = AuthManager::new(db.clone());
    auth.setup_master_password("Str0ng!P@ss1").await.unwrap();
    auth.unlock("Str0ng!P@ss1").await.unwrap();
    let conns = ConnectionsManager::new(db.clone(), auth.clone());
    let info = conns
        .create_connection(CreateConnectionInput {
            name: "host".into(),
            protocol: "SSH".into(),
            hostname: "127.0.0.1".into(),
            port: ssh_port,
            username: USER.into(),
            auth_method: AuthMethod::Password {
                password: Some(PASS.to_string().into()),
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

    let mgr = SessionManager::new(db.clone(), auth.clone());
    let events: SharedEvents = Arc::new(Spy::default());
    let fwd = mgr
        .start_local_forward(
            &info.id,
            "127.0.0.1",
            0,
            "127.0.0.1",
            echo_port,
            events,
            None,
            known_hosts::LOCAL_OWNER,
        )
        .await
        .expect("forward should start");
    assert_eq!(mgr.list_forwards().await.len(), 1);

    // Connect through the forwarded local port and expect the echo service to answer.
    let mut client = tokio::net::TcpStream::connect(("127.0.0.1", fwd.local_port))
        .await
        .expect("should connect to the forwarded local port");
    client.write_all(b"tunnel-hello").await.unwrap();
    let mut buf = [0u8; 64];
    let n = tokio::time::timeout(Duration::from_secs(5), client.read(&mut buf))
        .await
        .expect("read should not time out")
        .expect("read should succeed");
    assert_eq!(
        &buf[..n],
        b"tunnel-hello",
        "bytes should round-trip through the local forward"
    );

    mgr.stop_forward(&fwd.id).await.unwrap();
    assert_eq!(mgr.list_forwards().await.len(), 0);
}

// ---------------------------------------------------------------------------
// Ad-hoc ("quick") paths — accounts / collections client-execute
// ---------------------------------------------------------------------------
//
// A collection machine is ciphertext to the server, so the browser decrypts it and
// hands over the target *and its resolved jump chain*. These tests pin that the
// chain is honoured: before, every quick path hardcoded "no jumps", so a jump host
// configured on a collection machine was silently ignored and the client connected
// direct. They drive the same SessionManager entry points rite-server calls.
//
// Those targets are saved machines, so their host keys are verified like any saved
// connection's — they were force-accepted like Quick SSH until 0.3.3. The tests about
// jumps and output trust on first use (`tofu`); the refusals have tests of their own.

/// Accept-mode verification for a test database: an unknown key is recorded and trusted.
async fn tofu(db: &Database) {
    sqlx::query(
        "INSERT OR REPLACE INTO settings (key, value, updated_at) \
         VALUES ('host_key_verification_mode', 'accept', strftime('%s','now'))",
    )
    .execute(db.pool())
    .await
    .unwrap();
}

/// One-shot exec over its own channel: output, stderr and exit status all captured.
/// This is what the machine dashboard's `docker ps` / `systemctl` probes ride on.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn quick_remote_command_captures_output_and_exit_status() {
    let port = spawn_test_server().await;
    let dir = tempfile::tempdir().unwrap();
    let db = Database::new(&dir.path().join("t.db")).await.unwrap();
    tofu(&db).await;
    let auth = AuthManager::new(db.clone());
    let mgr = SessionManager::new(db.clone(), auth);
    let events: SharedEvents = Arc::new(Spy::default());

    let out = mgr
        .run_quick_remote_command(
            test_connection(port),
            AuthMethod::Password {
                password: Some(PASS.to_string().into()),
            },
            events.clone(),
            "docker ps",
            &[],
            known_hosts::LOCAL_OWNER,
        )
        .await
        .expect("exec should succeed");

    assert_eq!(out.stdout, "ran:docker ps");
    assert_eq!(out.stderr, "on-stderr");
    assert_eq!(out.exit_status, Some(0));

    // A non-zero exit is reported rather than swallowed — the dashboard needs it to
    // tell "docker is absent" from "docker said no".
    let failed = mgr
        .run_quick_remote_command(
            test_connection(port),
            AuthMethod::Password {
                password: Some(PASS.to_string().into()),
            },
            events,
            "fail",
            &[],
            known_hosts::LOCAL_OWNER,
        )
        .await
        .expect("a failing command is still a successful exec");
    assert_eq!(failed.exit_status, Some(3));
}

/// A COMMAND THAT PRINTS NOTHING STILL REPORTS ITS STATUS.
///
/// The read broke out of its loop on `Eof`, and `Eof` arrives before the exit status for
/// a command with no output — so the status was never read and a command that SUCCEEDED
/// came back as `None`. Every other test here prints something and therefore got the
/// lucky order, which is why this went unseen until the agent manager removed a
/// conversation: `rm -f` says nothing, and a removal that had happened was reported on
/// screen as "Removal failed, exit null".
///
/// The test server sends `eof` and then the status for `silent`, which is the order a
/// real sshd uses, so this fails on the old reader rather than depending on timing.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_silent_command_still_reports_that_it_succeeded() {
    let port = spawn_test_server().await;
    let dir = tempfile::tempdir().unwrap();
    let db = Database::new(&dir.path().join("t.db")).await.unwrap();
    tofu(&db).await;
    let auth = AuthManager::new(db.clone());
    let mgr = SessionManager::new(db.clone(), auth);
    let events: SharedEvents = Arc::new(Spy::default());

    let out = mgr
        .run_quick_remote_command(
            test_connection(port),
            AuthMethod::Password {
                password: Some(PASS.to_string().into()),
            },
            events,
            "silent",
            &[],
            known_hosts::LOCAL_OWNER,
        )
        .await
        .expect("exec should succeed");

    assert_eq!(out.stdout, "", "a silent command prints nothing");
    // THE POINT. `None` here is what made a caller comparing against 0 report a failure.
    assert_eq!(
        out.exit_status,
        Some(0),
        "the status must survive an early Eof"
    );
}

/// The same exec, reached through a bastion: the hops the caller resolved are used.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn quick_remote_command_runs_through_a_jump_host() {
    let target_port = spawn_test_server().await;
    let (bastion_port, relayed) = spawn_counted_bastion_server().await;
    let dir = tempfile::tempdir().unwrap();
    let db = Database::new(&dir.path().join("t.db")).await.unwrap();
    tofu(&db).await;
    let auth = AuthManager::new(db.clone());
    let mgr = SessionManager::new(db.clone(), auth);
    let events: SharedEvents = Arc::new(Spy::default());

    let out = mgr
        .run_quick_remote_command(
            test_connection(target_port),
            AuthMethod::Password {
                password: Some(PASS.to_string().into()),
            },
            events,
            "systemctl list-units",
            &[hop(bastion_port)],
            known_hosts::LOCAL_OWNER,
        )
        .await
        .expect("exec should reach the target through the bastion");

    assert_eq!(out.stdout, "ran:systemctl list-units");
    assert_eq!(out.exit_status, Some(0));
    assert_eq!(
        relayed.load(Ordering::SeqCst),
        1,
        "the exec must ride the bastion, not connect direct"
    );
}

/// Opening a terminal on a collection machine that sits behind a bastion. The
/// bastion-only server has no shell, so reaching the banner proves the session
/// really terminated on the target and not on the hop.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn quick_session_connects_through_a_jump_host() {
    let target_port = spawn_test_server().await;
    let (bastion_port, relayed) = spawn_counted_bastion_server().await;
    let dir = tempfile::tempdir().unwrap();
    let db = Database::new(&dir.path().join("t.db")).await.unwrap();
    tofu(&db).await;
    let auth = AuthManager::new(db.clone());
    let mgr = SessionManager::new(db.clone(), auth);

    let spy = Arc::new(Spy::default());
    let out = spy.out.clone();
    let events: SharedEvents = spy;

    let session_id = mgr
        .create_quick_ssh_session(
            test_connection(target_port),
            AuthMethod::Password {
                password: Some(PASS.to_string().into()),
            },
            events,
            None,
            vec![hop(bastion_port)],
            HostKeyTrust::of(known_hosts::LOCAL_OWNER),
            RemoteProgram::Shell,
        )
        .await
        .expect("quick session should connect through the jump host");

    let buffered = mgr.claim_session_output(&session_id).await;
    out.lock().unwrap().extend_from_slice(&buffered);
    assert!(
        wait_for(&out, BANNER, Duration::from_secs(5)).await,
        "should reach the target shell through the bastion"
    );

    mgr.send_input(&session_id, b"ping\n".to_vec())
        .await
        .expect("input should reach the target through the tunnel");
    assert!(
        wait_for(&out, b"echo:ping", Duration::from_secs(5)).await,
        "input should round-trip through the tunnel"
    );
    // The target is reachable directly on loopback, so only the bastion's own
    // relay count proves the jump chain was honoured rather than ignored.
    assert_eq!(
        relayed.load(Ordering::SeqCst),
        1,
        "the session must ride the bastion, not connect direct"
    );
}

/// A port forward on a collection machine, through a bastion: bytes must reach the
/// echo service that only the target's network position can see.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn quick_local_forward_tunnels_tcp_through_a_jump_host() {
    let echo = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let echo_port = echo.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut sock, _)) = echo.accept().await {
            tokio::spawn(async move {
                let mut buf = [0u8; 1024];
                loop {
                    match sock.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            if sock.write_all(&buf[..n]).await.is_err() {
                                break;
                            }
                        }
                    }
                }
            });
        }
    });

    // Both the forward host and the hop must relay direct-tcpip channels.
    let ssh_port = spawn_bastion_server().await;
    let (bastion_port, relayed) = spawn_counted_bastion_server().await;

    let dir = tempfile::tempdir().unwrap();
    let db = Database::new(&dir.path().join("t.db")).await.unwrap();
    tofu(&db).await;
    let auth = AuthManager::new(db.clone());
    let mgr = SessionManager::new(db.clone(), auth);
    let events: SharedEvents = Arc::new(Spy::default());

    let fwd = mgr
        .start_quick_local_forward(
            test_connection(ssh_port),
            AuthMethod::Password {
                password: Some(PASS.to_string().into()),
            },
            vec![hop(bastion_port)],
            "127.0.0.1",
            0,
            "127.0.0.1",
            echo_port,
            events,
            known_hosts::LOCAL_OWNER,
        )
        .await
        .expect("quick forward should start through the jump host");

    // The caller's machine id is stamped on the running forward, so the UI can pair
    // it with the saved row instead of showing a started forward as stopped.
    assert_eq!(fwd.connection_id, test_connection(ssh_port).id);
    assert_eq!(mgr.list_forwards().await.len(), 1);

    let mut client = tokio::net::TcpStream::connect(("127.0.0.1", fwd.local_port))
        .await
        .expect("should connect to the forwarded local port");
    client.write_all(b"quick-tunnel").await.unwrap();
    let mut buf = [0u8; 64];
    let n = tokio::time::timeout(Duration::from_secs(5), client.read(&mut buf))
        .await
        .expect("echo should answer through the tunnel")
        .expect("read should succeed");
    assert_eq!(&buf[..n], b"quick-tunnel");
    assert_eq!(
        relayed.load(Ordering::SeqCst),
        1,
        "the forward's SSH session must ride the bastion, not connect direct"
    );

    mgr.stop_forward(&fwd.id).await.unwrap();
    assert!(mgr.list_forwards().await.is_empty());
}

/// A saved machine's one-shot command verifies the host key, and says so quietly.
///
/// The dashboard's cards and the agent discovery ride this path, from a timer as much as
/// from a click. An unknown key in strict mode refuses the connection — it used to be
/// force-accepted, so a dashboard in a server context trusted whatever answered — and the
/// refusal is a sentence, not the trust dialog: nobody asked to connect.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_saved_machines_one_shot_refuses_an_unknown_key_without_asking() {
    let port = spawn_test_server().await;
    let dir = tempfile::tempdir().unwrap();
    let db = Database::new(&dir.path().join("t.db")).await.unwrap();
    let mgr = SessionManager::new(db.clone(), AuthManager::new(db.clone()));
    let spy = Arc::new(Spy::default());
    let asked = spy.host_key_unknown.clone();
    let events: SharedEvents = spy;

    let err = mgr
        .run_quick_remote_command(
            test_connection(port),
            AuthMethod::Password {
                password: Some(PASS.to_string().into()),
            },
            events,
            "docker ps",
            &[],
            known_hosts::LOCAL_OWNER,
        )
        .await
        .expect_err("strict mode must refuse an unknown key");
    assert_eq!(err.to_string(), rite_core::terminal::HOST_KEY_NOT_TRUSTED);
    assert!(
        !*asked.lock().unwrap(),
        "a one-shot must not raise the trust dialog"
    );
    assert!(
        known_hosts::list_host_keys(db.pool(), known_hosts::LOCAL_OWNER)
            .await
            .unwrap()
            .is_empty(),
        "nothing was trusted"
    );
}

/// A changed key on a one-shot is refused in every mode, and named as such.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_saved_machines_one_shot_refuses_a_changed_key_in_every_mode() {
    let port = spawn_test_server().await;
    let dir = tempfile::tempdir().unwrap();
    let db = Database::new(&dir.path().join("t.db")).await.unwrap();
    tofu(&db).await;
    let bogus = russh::keys::PrivateKey::random(&mut rand::rng(), russh::keys::Algorithm::Ed25519)
        .unwrap()
        .public_key()
        .clone();
    known_hosts::add_host_key(
        db.pool(),
        known_hosts::LOCAL_OWNER,
        "127.0.0.1",
        port,
        &bogus,
    )
    .await
    .unwrap();
    let mgr = SessionManager::new(db.clone(), AuthManager::new(db.clone()));
    let spy = Arc::new(Spy::default());
    let alerted = spy.host_key_changed.clone();
    let events: SharedEvents = spy;

    let err = mgr
        .run_quick_remote_command(
            test_connection(port),
            AuthMethod::Password {
                password: Some(PASS.to_string().into()),
            },
            events,
            "docker ps",
            &[],
            known_hosts::LOCAL_OWNER,
        )
        .await
        .expect_err("a changed key is never accepted");
    assert_eq!(err.to_string(), rite_core::terminal::HOST_KEY_CHANGED);
    assert!(
        !*alerted.lock().unwrap(),
        "held back, like the unknown-key prompt"
    );
}

/// A saved machine opened as a terminal from a server context verifies the key, and
/// raises the trust dialog — this one the person asked for.
///
/// `create_quick_ssh_session` is shared with Quick SSH proper, so the caller passes the
/// trust: verifying for a saved machine, force-accepting for a typed host.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_saved_machine_opened_from_a_server_context_verifies_the_host_key() {
    let port = spawn_test_server().await;
    let dir = tempfile::tempdir().unwrap();
    let db = Database::new(&dir.path().join("t.db")).await.unwrap();
    let mgr = SessionManager::new(db.clone(), AuthManager::new(db.clone()));
    let spy = Arc::new(Spy::default());
    let asked = spy.host_key_unknown.clone();
    let events: SharedEvents = spy;
    let open = |trust: HostKeyTrust, events: SharedEvents| {
        mgr.create_quick_ssh_session(
            test_connection(port),
            AuthMethod::Password {
                password: Some(PASS.to_string().into()),
            },
            events,
            None,
            Vec::new(),
            trust,
            RemoteProgram::Shell,
        )
    };

    assert!(
        open(HostKeyTrust::of(known_hosts::LOCAL_OWNER), events.clone())
            .await
            .is_err(),
        "strict mode refuses an unknown key"
    );
    assert!(*asked.lock().unwrap(), "and asks, through the dialog");

    // The dialog's Trust promotes the pending key it showed; the retry then connects.
    let (_, shown) =
        known_hosts::pending_host_key(db.pool(), known_hosts::LOCAL_OWNER, "127.0.0.1", port)
            .await
            .unwrap()
            .expect("the offered key is on hold");
    assert_eq!(
        known_hosts::accept_pending_host_key(
            db.pool(),
            known_hosts::LOCAL_OWNER,
            "127.0.0.1",
            port,
            &shown
        )
        .await
        .unwrap(),
        known_hosts::PendingAnswer::Accepted
    );
    open(HostKeyTrust::of(known_hosts::LOCAL_OWNER), events.clone())
        .await
        .expect("a trusted key connects");

    // Quick SSH proper still force-accepts, on a host nobody has trusted.
    let other = tempfile::tempdir().unwrap();
    let fresh = Database::new(&other.path().join("t.db")).await.unwrap();
    SessionManager::new(fresh.clone(), AuthManager::new(fresh.clone()))
        .create_quick_ssh_session(
            test_connection(port),
            AuthMethod::Password {
                password: Some(PASS.to_string().into()),
            },
            events,
            None,
            Vec::new(),
            HostKeyTrust::of(known_hosts::LOCAL_OWNER).forcing(),
            RemoteProgram::Shell,
        )
        .await
        .expect("Quick SSH force-accepts (ADR 0021 §5)");
}

/// A saved machine's port forward from a server context verifies the key too.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_saved_machines_forward_refuses_an_unknown_key() {
    let ssh_port = spawn_bastion_server().await;
    let dir = tempfile::tempdir().unwrap();
    let db = Database::new(&dir.path().join("t.db")).await.unwrap();
    let mgr = SessionManager::new(db.clone(), AuthManager::new(db.clone()));
    let spy = Arc::new(Spy::default());
    let asked = spy.host_key_unknown.clone();
    let events: SharedEvents = spy;

    let refused = mgr
        .start_quick_local_forward(
            test_connection(ssh_port),
            AuthMethod::Password {
                password: Some(PASS.to_string().into()),
            },
            Vec::new(),
            "127.0.0.1",
            0,
            "127.0.0.1",
            9,
            events,
            known_hosts::LOCAL_OWNER,
        )
        .await;
    assert!(refused.is_err(), "strict mode refuses an unknown key");
    assert!(
        *asked.lock().unwrap(),
        "the forward was asked for, so it asks"
    );
    assert!(mgr.list_forwards().await.is_empty());
}

/// Inheriting a working directory is a LOCAL question, and the server is what says so.
///
/// The client names whichever session a pane holds — local or SSH — because a check on its
/// side would be the same rule in two places, and the side that can read a directory at
/// all is this one. So the refusal lives here.
///
/// NO SHELL IS SPAWNED. An earlier version opened a real local session as a control and
/// the test never returned, with or without `close_session` — cargo reported it as
/// "running for over 60 seconds", which is a hang and not a failure. That is worth looking
/// at on its own and is NOT this feature's: the end-to-end path, with a real shell and a
/// real directory, is proven by `e2e/tests/cwd-inherit.spec.ts`, and `shell_cwd` has its
/// own three tests in `local_terminal.rs`. What is left for this one is the answer the
/// manager gives when it holds nothing for an id, which is the answer the client relies on
/// when it names a session without checking what kind it is.
#[tokio::test]
async fn a_working_directory_is_never_inherited_from_what_the_manager_does_not_hold() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::new(&dir.path().join("cwd.db")).await.unwrap();
    let auth = AuthManager::new(db.clone());
    let mgr = SessionManager::new(db.clone(), auth);

    // Gone, never existed, or another member's: one answer for all three, which is what
    // lets the client name a session id without first deciding whether it may.
    assert!(
        mgr.local_cwd(&"no-such-session".to_string())
            .await
            .is_none(),
        "a session that is not there has no directory"
    );
    assert!(
        mgr.local_cwd(&String::new()).await.is_none(),
        "nor has an empty id"
    );
}
