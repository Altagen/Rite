//! HTTP-level tests for the 0.3.3 server hardening: each one drives the real router, with a
//! real session where the rule depends on who asks.

use super::*;
use axum::body::Body;
use tower::ServiceExt;

pub(crate) async fn test_state() -> ServerState {
    let dir = Box::leak(Box::new(tempfile::tempdir().unwrap()));
    ServerState::new(&dir.path().join("vault.db"))
        .await
        .unwrap()
}

/// An account with `role`, and a session token for it.
pub(crate) async fn signed_in(state: &ServerState, name: &str, role: Role) -> (User, String) {
    let vault = server_auth::VaultKey {
        master_salt: vec![7; 16],
        protected_user_key: "v1.iv.ct".into(),
        public_key: "00".into(),
        protected_private_key: "v1.iv.ct".into(),
    };
    let user = server_auth::create_user(
        state.db.pool(),
        name,
        &[1; 16],
        KdfParams::recommended(),
        &format!("hash-of-{name}"),
        role,
        &vault,
        false,
    )
    .await
    .unwrap();
    let token = server_auth::create_session(state.db.pool(), &user.id)
        .await
        .unwrap();
    (user, token)
}

/// One request against `app`, from loopback, with an optional bearer token.
pub(crate) async fn call(
    app: &Router,
    method: Method,
    path: &str,
    token: Option<&str>,
    body: &str,
) -> (StatusCode, String) {
    let mut req = Request::builder()
        .method(method)
        .uri(path)
        .header("host", "127.0.0.1")
        .header("content-type", "application/json");
    if let Some(t) = token {
        req = req.header("authorization", format!("Bearer {t}"));
    }
    let res = app
        .clone()
        .oneshot(req.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = res.status();
    let bytes = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    (status, String::from_utf8_lossy(&bytes).into_owned())
}

/// C2. `/api/auth/reset` wiped every account on a shared server, for any member, and
/// `/api/server/bootstrap` then made the caller the administrator. The whole local-vault
/// family is refused there now, for a member and for an administrator alike.
#[tokio::test]
async fn a_shared_server_refuses_the_local_vault_auth_routes_to_everyone() {
    let state = test_state().await.with_accounts();
    let (_, member) = signed_in(&state, "member", Role::User).await;
    let (_, admin) = signed_in(&state, "admin", Role::Admin).await;
    let app = build_router(state.clone());

    let routes: [(Method, &str, &str); 8] = [
        (Method::POST, "/api/auth/reset", ""),
        (
            Method::POST,
            "/api/auth/setup",
            r#"{"password":"Correct-Horse-9"}"#,
        ),
        (Method::POST, "/api/auth/unlock", r#"{"password":"x"}"#),
        (Method::POST, "/api/auth/lock", ""),
        (
            Method::POST,
            "/api/auth/change-master-password",
            r#"{"old":"a","new":"b"}"#,
        ),
        (
            Method::POST,
            "/api/auth/validate-password",
            r#"{"password":"x"}"#,
        ),
        (Method::GET, "/api/auth/first-run", ""),
        (Method::GET, "/api/auth/locked", ""),
    ];
    for (who, token) in [("a member", &member), ("an administrator", &admin)] {
        for (method, path, body) in routes.clone() {
            let (status, _) = call(&app, method, path, Some(token), body).await;
            assert_eq!(status, StatusCode::GONE, "{who}: {path}");
        }
    }
    // Nothing was wiped: both accounts are still there and still signed in.
    assert!(server_auth::has_any_user(state.db.pool()).await.unwrap());
    let (status, _) = call(&app, Method::GET, "/api/server/me", Some(&member), "").await;
    assert_eq!(status, StatusCode::OK, "the member's session survived");

    // A local vault keeps its own routes.
    let local = build_router(test_state().await);
    let (status, body) = call(&local, Method::GET, "/api/auth/first-run", None, "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, "true");
    let (status, _) = call(
        &local,
        Method::POST,
        "/api/auth/validate-password",
        None,
        r#"{"password":"x"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
}

/// The desktop in a server context keeps its own vault's master password to itself.
#[tokio::test]
async fn the_local_vault_auth_routes_are_never_proxied() {
    let state = test_state().await;
    for path in [
        "/api/auth/unlock",
        "/api/auth/reset",
        "/api/auth/first-run",
        "/api/auth/change-master-password",
    ] {
        assert!(served_locally(&state, path).await, "{path}");
    }
    assert!(!served_locally(&state, "/api/authority").await);
    assert!(!is_local_vault_auth("/api/authx/reset"));
}

/// C3. A shell on a shared instance, and a pre-connect hook run there, are each the
/// administrator's switch, off by default — for members and administrators alike.
#[tokio::test]
async fn a_shell_and_a_hook_on_the_instance_wait_for_their_switches() {
    let state = test_state().await.with_accounts();
    let (_, member) = signed_in(&state, "member", Role::User).await;
    let (_, admin) = signed_in(&state, "admin", Role::Admin).await;
    let app = build_router(state.clone());
    // `sh`, not the default: an interactive bash in a test PTY outlives the runtime.
    let (status, _) = call(
        &app,
        Method::PATCH,
        "/api/admin/default-shell",
        Some(&admin),
        r#"{"shell":"sh"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let routes = [
        (
            "/api/terminal/local",
            "{}",
            "/api/admin/instance-shell",
            "allowInstanceShell",
        ),
        (
            "/api/terminal/preconnect",
            r#"{"command":"true"}"#,
            "/api/admin/instance-preconnect",
            "allowInstancePreconnect",
        ),
    ];
    for (route, body, switch, key) in routes {
        let (_, mode) = call(&app, Method::GET, "/api/server/mode", None, "").await;
        let mode: Value = serde_json::from_str(&mode).unwrap();
        assert_eq!(mode[key], json!(false), "{key} is published, and off");
        for token in [&member, &admin] {
            let (status, why) = call(&app, Method::POST, route, Some(token), body).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{route} while off");
            assert!(why.contains("administrator"), "{route}: {why}");
        }
        // A member cannot turn it on.
        let on = r#"{"enabled":true}"#;
        let (status, _) = call(&app, Method::PATCH, switch, Some(&member), on).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (status, _) = call(&app, Method::PATCH, switch, Some(&admin), on).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        let (_, mode) = call(&app, Method::GET, "/api/server/mode", None, "").await;
        let mode: Value = serde_json::from_str(&mode).unwrap();
        assert_eq!(mode[key], json!(true));
        for token in [&member, &admin] {
            let (status, body) = call(&app, Method::POST, route, Some(token), body).await;
            assert_eq!(status, StatusCode::OK, "{route} once on: {body}");
            let id: Value = serde_json::from_str(&body).unwrap();
            let _ = state
                .sessions
                .close_session(id["sessionId"].as_str().unwrap())
                .await;
        }
    }
}

/// A declared switch is the operator's: the console route refuses to move it.
#[tokio::test]
async fn the_instance_switches_can_be_declared_as_code() {
    let cfg = config::InstanceConfig::load_from(
        None,
        &[
            ("RITE__allow_instance_shell".to_string(), "true".to_string()),
            (
                "RITE__allow_instance_preconnect".to_string(),
                "true".to_string(),
            ),
        ],
    )
    .unwrap();
    let state = test_state().await.with_accounts().with_config(cfg);
    let (_, admin) = signed_in(&state, "admin", Role::Admin).await;
    let app = build_router(state);
    let (_, mode) = call(&app, Method::GET, "/api/server/mode", None, "").await;
    let mode: Value = serde_json::from_str(&mode).unwrap();
    assert_eq!(mode["allowInstanceShell"], json!(true));
    assert_eq!(mode["allowInstancePreconnect"], json!(true));
    for switch in [
        "/api/admin/instance-shell",
        "/api/admin/instance-preconnect",
    ] {
        let off = r#"{"enabled":false}"#;
        let (status, _) = call(&app, Method::PATCH, switch, Some(&admin), off).await;
        assert_ne!(status, StatusCode::NO_CONTENT, "{switch} is declared");
    }
}

/// A local vault is its owner's machine: no switch stands between them and a shell.
#[tokio::test]
async fn a_local_vault_opens_its_own_shell_and_hook() {
    let state = test_state().await;
    let app = build_router(state.clone());
    for (route, body) in [
        // `sh`, not the default: an interactive bash in a test PTY outlives the runtime.
        ("/api/terminal/local", r#"{"shell":"/bin/sh"}"#),
        ("/api/terminal/preconnect", r#"{"command":"true"}"#),
    ] {
        let (status, body) = call(&app, Method::POST, route, None, body).await;
        assert_eq!(status, StatusCode::OK, "{route}: {body}");
        let id: Value = serde_json::from_str(&body).unwrap();
        let _ = state
            .sessions
            .close_session(id["sessionId"].as_str().unwrap())
            .await;
    }
    // And the desktop in a server context runs its hook itself (ADR 0031).
    assert!(served_locally(&state, "/api/terminal/preconnect").await);
}

/// A local server's terminal runs a shell, not any program a caller names: a desktop in a
/// server context forwarded the instance's `defaultShell` to its own `/api/terminal/local`.
#[tokio::test]
async fn a_local_terminal_runs_a_shell_and_nothing_else() {
    let etc = "# comment\n/bin/sh\n/opt/custom/bin/myshell\n";
    assert!(local_shell_admitted("/bin/sh", etc));
    assert!(local_shell_admitted("/usr/bin/zsh", ""), "an offered path");
    assert!(
        local_shell_admitted("/opt/custom/bin/myshell", etc),
        "a listed login shell"
    );
    assert!(!local_shell_admitted("/usr/bin/env", etc));
    assert!(!local_shell_admitted("/tmp/evil", etc));
    assert!(!local_shell_admitted("# comment", etc));
    assert!(
        !local_shell_admitted("sh", "sh\n"),
        "a name is resolved by no PATH"
    );

    let app = build_router(test_state().await);
    for asked in ["/usr/bin/env", "/tmp/evil", "env"] {
        let body = json!({ "shell": asked }).to_string();
        let (status, why) = call(&app, Method::POST, "/api/terminal/local", None, &body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{asked}: {why}");
        assert!(why.contains("/etc/shells"), "{why}");
    }
}

/// One request from `host`, with no session.
async fn from_host(app: &Router, host: &str) -> StatusCode {
    let req = Request::builder()
        .uri("/api/health")
        .header("host", host)
        .body(Body::empty())
        .unwrap();
    app.clone().oneshot(req).await.unwrap().status()
}

/// H2. With no authentication in front of the API, the Host is checked whatever the
/// bind: a DNS-rebound name pointing at loopback is not loopback.
#[tokio::test]
async fn an_unauthenticated_server_answers_only_a_loopback_host() {
    let open = build_router(test_state().await);
    for host in [
        "127.0.0.1:1421",
        "localhost:1421",
        "127.0.0.1",
        "[::1]:1421",
        "[::1]",
    ] {
        assert_eq!(from_host(&open, host).await, StatusCode::OK, "{host}");
    }
    for host in [
        "rebind.example.com:1421",
        "localhost.example.com",
        "127.0.0.1.nip.io",
        "[::2]:1421",
        "",
    ] {
        assert_eq!(
            from_host(&open, host).await,
            StatusCode::FORBIDDEN,
            "{host:?}"
        );
    }
    // Accounts are authentication: an instance is reached by its public name.
    let instance = build_router(test_state().await.with_accounts());
    assert_eq!(
        from_host(&instance, "rite.example.com").await,
        StatusCode::OK
    );
}

fn forward(id: &str) -> rite_core::terminal::PortForwardInfo {
    rite_core::terminal::PortForwardInfo {
        id: id.to_string(),
        connection_id: "c".into(),
        bind_host: "127.0.0.1".into(),
        local_port: 1,
        remote_host: "h".into(),
        remote_port: 2,
    }
}

/// A forward is its opener's, the administrators', and — when its machine came from a
/// collection — that collection's owners' and editors'. Nobody else lists or stops it.
#[tokio::test]
async fn a_forward_is_managed_by_its_owner_admins_and_its_collection_editors() {
    let state = test_state().await.with_accounts();
    let db = state.db.pool().clone();
    let (alice, alice_t) = signed_in(&state, "alice", Role::User).await;
    let (bob, bob_t) = signed_in(&state, "bob", Role::User).await;
    let (carol, carol_t) = signed_in(&state, "carol", Role::User).await;
    let (dave, dave_t) = signed_in(&state, "dave", Role::User).await;
    let (manager, manager_t) = signed_in(&state, "mgr", Role::Manager).await;
    let (admin, admin_t) = signed_in(&state, "root", Role::Admin).await;
    let shared = coll::create_collection(&db, "n", &alice.id, "m", "i")
        .await
        .unwrap();
    coll::add_member(
        &db,
        &shared,
        &bob.id,
        coll::CollectionRole::Editor,
        "m",
        "i",
    )
    .await
    .unwrap();
    coll::add_member(
        &db,
        &shared,
        &carol.id,
        coll::CollectionRole::Viewer,
        "m",
        "i",
    )
    .await
    .unwrap();

    state.record_forward("from-collection", Some(&alice), Some(shared.clone()));
    state.record_forward("ad-hoc", Some(&alice), None);
    let all = || {
        vec![
            forward("from-collection"),
            forward("ad-hoc"),
            forward("unknown"),
        ]
    };
    let seen = |ids: Vec<rite_core::terminal::PortForwardInfo>| {
        ids.into_iter().map(|f| f.id).collect::<Vec<_>>()
    };

    let expect: [(&User, &[&str]); 6] = [
        (&alice, &["from-collection", "ad-hoc"]),
        (&bob, &["from-collection"]),
        (&carol, &[]),
        (&dave, &[]),
        (&manager, &[]),
        (&admin, &["from-collection", "ad-hoc", "unknown"]),
    ];
    for (user, ids) in expect {
        assert_eq!(
            seen(
                visible_forwards(&state, Some(user), all())
                    .await
                    .ok()
                    .unwrap()
            ),
            ids.to_vec(),
            "{} lists",
            user.username
        );
    }

    let app = build_router(state.clone());
    let stop = |id: &'static str, t: String| {
        let app = app.clone();
        async move {
            call(
                &app,
                Method::DELETE,
                &format!("/api/forwards/{id}"),
                Some(&t),
                "",
            )
            .await
            .0
        }
    };
    for t in [&carol_t, &dave_t, &manager_t] {
        assert_eq!(
            stop("from-collection", t.clone()).await,
            StatusCode::FORBIDDEN
        );
    }
    for t in [&bob_t, &carol_t, &dave_t, &manager_t] {
        assert_eq!(stop("ad-hoc", t.clone()).await, StatusCode::FORBIDDEN);
    }
    assert_eq!(stop("from-collection", bob_t).await, StatusCode::OK);
    assert_eq!(stop("ad-hoc", alice_t).await, StatusCode::OK);
    assert_eq!(stop("unknown", admin_t).await, StatusCode::OK);

    // A local vault is one person.
    let local = test_state().await;
    assert_eq!(
        seen(visible_forwards(&local, None, all()).await.ok().unwrap()).len(),
        3
    );
}

/// A forward is shared with a collection only on proof: a member naming one of its items.
#[tokio::test]
async fn a_forward_names_its_collection_only_on_proof() {
    let state = test_state().await.with_accounts();
    let db = state.db.pool().clone();
    let (alice, _) = signed_in(&state, "alice", Role::User).await;
    let (dave, _) = signed_in(&state, "dave", Role::User).await;
    let shared = coll::create_collection(&db, "n", &alice.id, "m", "i")
        .await
        .unwrap();
    let item = coll::create_item(&db, &shared, "blob").await.unwrap().id;
    let proof = |u, c: &str, i: &str| {
        let (s, c, i) = (state.clone(), c.to_string(), i.to_string());
        async move {
            proven_collection(&s, Some(u), Some(&c), Some(&i))
                .await
                .ok()
                .unwrap()
        }
    };
    assert_eq!(proof(&alice, &shared, &item).await, Some(shared.clone()));
    assert_eq!(proof(&alice, &shared, "not-an-item").await, None);
    assert_eq!(
        proof(&dave, &shared, &item).await,
        None,
        "dave is no member"
    );
    assert_eq!(
        proven_collection(&state, Some(&alice), None, None)
            .await
            .ok()
            .unwrap(),
        None
    );
}

/// A member named a path and the server read it: a file oracle, and `/dev/zero` until the
/// memory ran out. A shared server reads neither an SSH config nor its own agent for
/// anyone; a local vault still does both.
#[tokio::test]
async fn a_shared_server_reads_no_ssh_config_and_no_agent_of_its_own() {
    let state = test_state().await.with_accounts();
    let (_, member) = signed_in(&state, "member", Role::User).await;
    let (_, admin) = signed_in(&state, "admin", Role::Admin).await;
    let app = build_router(state);
    for token in [&member, &admin] {
        let (status, _) = call(
            &app,
            Method::POST,
            "/api/ssh-config/parse",
            Some(token),
            r#"{"configPath":"/etc/passwd"}"#,
        )
        .await;
        assert_eq!(status, StatusCode::GONE);
        let (status, _) = call(
            &app,
            Method::GET,
            "/api/ssh/agent-identities",
            Some(token),
            "",
        )
        .await;
        assert_eq!(status, StatusCode::GONE);
    }

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("config");
    std::fs::write(&path, "Host box\n  HostName 10.0.0.9\n").unwrap();
    let state = test_state().await;
    for p in [
        "/api/ssh-config/parse",
        "/api/ssh-config/default-path",
        "/api/ssh/agent-identities",
    ] {
        assert!(
            served_locally(&state, p).await,
            "the desktop reads its own {p}"
        );
    }
    let local = build_router(state);
    let body = json!({ "configPath": path }).to_string();
    let (status, body) = call(&local, Method::POST, "/api/ssh-config/parse", None, &body).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body.contains("10.0.0.9"), "{body}");
}

/// On a shared server the SSH agent is the server's own: a member asking for "agent" auth
/// signed as the server. Refused there, at the target and at every hop; a desktop's own
/// server still offers its user's agent.
#[tokio::test]
async fn a_shared_server_lends_nobody_its_ssh_agent() {
    let agent = || QuickAuthMethod::Agent {
        identity: None,
        forward: false,
    };
    let shared = test_state().await.with_accounts();
    assert!(matches!(
        quick_auth(&shared, agent()),
        Err(KeyPathRefused::Agent)
    ));
    assert!(matches!(
        quick_auth(&test_state().await, agent()),
        Ok(AuthMethod::Agent { .. })
    ));

    let (_, admin) = signed_in(&shared, "admin", Role::Admin).await;
    let app = build_router(shared);
    let on = r#"{"enabled":true}"#;
    let (status, _) = call(
        &app,
        Method::PATCH,
        "/api/admin/quick-ssh",
        Some(&admin),
        on,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let target = |auth: &str, hop: &str| {
        format!(
            r#"{{"host":"127.0.0.1","port":1,"username":"u","authMethod":{auth},"jumps":[{hop}]}}"#
        )
    };
    let password = r#"{"type":"password","password":"p"}"#;
    let hop_by_agent =
        r#"{"host":"127.0.0.1","port":1,"username":"u","authMethod":{"type":"agent"}}"#;
    for body in [
        target(r#"{"type":"agent"}"#, ""),
        target(password, hop_by_agent),
    ] {
        let (status, why) = call(
            &app,
            Method::POST,
            "/api/terminal/quick-ssh",
            Some(&admin),
            &body,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert!(why.contains("agent"), "{why}");
    }
}

/// A password body the server accepts: fresh credentials, client-derived.
fn new_credentials() -> String {
    json!({
        "salt": "01".repeat(16),
        "params": { "mem": 19456, "iter": 2, "par": 1 },
        "authHash": "new-hash",
        "masterSalt": "02".repeat(16),
        "protectedUserKey": "v1.iv.ct",
        "publicKey": "00",
        "protectedPrivateKey": "v1.iv.ct",
    })
    .to_string()
}

async fn still_valid(state: &ServerState, token: &str) -> bool {
    server_auth::validate_session(state.db.pool(), token)
        .await
        .unwrap()
        .is_some()
}

/// A second session for an existing account.
async fn another_session(state: &ServerState, user: &User) -> String {
    server_auth::create_session(state.db.pool(), &user.id)
        .await
        .unwrap()
}

/// Changing one's own password ends every OTHER session of the account; the caller's own
/// carries on, and no other account is touched.
#[tokio::test]
async fn a_new_password_ends_the_other_sessions() {
    let state = test_state().await.with_accounts();
    let (alice, here) = signed_in(&state, "alice", Role::User).await;
    let elsewhere = another_session(&state, &alice).await;
    let (_, bob) = signed_in(&state, "bob", Role::User).await;
    let mut revoked = state.revocations.subscribe();
    let app = build_router(state.clone());

    let (status, _) = call(
        &app,
        Method::POST,
        "/api/server/change-password",
        Some(&here),
        &new_credentials(),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(
        still_valid(&state, &here).await,
        "the caller's own session stays"
    );
    assert!(!still_valid(&state, &elsewhere).await, "another one ends");
    assert!(
        still_valid(&state, &bob).await,
        "another account is untouched"
    );

    // The live sockets follow: the other session's closes, the caller's does not.
    let r = revoked.try_recv().expect("a revocation is announced");
    assert!(socket_revoked(&r, Some(&alice.id), Some(&elsewhere)));
    assert!(!socket_revoked(&r, Some(&alice.id), Some(&here)));
    assert!(!socket_revoked(&r, Some("bob-id"), Some(&elsewhere)));
}

/// An administrator's reset, a disabled account and a deleted one end everything the
/// account had open: sessions, sockets, terminals, forwards.
#[tokio::test]
async fn a_reset_disabled_or_deleted_account_keeps_nothing_open() {
    let state = test_state().await.with_accounts();
    let (_, admin) = signed_in(&state, "admin", Role::Admin).await;
    let app = build_router(state.clone());

    for action in ["reset", "disable", "delete"] {
        let (user, token) = signed_in(&state, &format!("member-{action}"), Role::User).await;
        let other = another_session(&state, &user).await;
        let terminal = state
            .sessions
            .create_local_session(
                state.events_sink(),
                Some("/bin/sh".into()),
                LocalStart::Wherever,
            )
            .await
            .unwrap();
        state.record_session_owner(&terminal, Some(&user));
        state.record_forward(&format!("fwd-{action}"), Some(&user), None);
        let mut revoked = state.revocations.subscribe();

        let (method, path, body) = match action {
            "reset" => (
                Method::POST,
                format!("/api/admin/users/{}/reset", user.id),
                new_credentials(),
            ),
            "disable" => (
                Method::PATCH,
                format!("/api/admin/users/{}/status", user.id),
                r#"{"status":"disabled"}"#.to_string(),
            ),
            _ => (
                Method::DELETE,
                format!("/api/admin/users/{}", user.id),
                String::new(),
            ),
        };
        let (status, body) = call(&app, method, &path, Some(&admin), &body).await;
        assert_eq!(status, StatusCode::NO_CONTENT, "{action}: {body}");

        assert!(!still_valid(&state, &token).await, "{action}: session");
        assert!(
            !still_valid(&state, &other).await,
            "{action}: every session"
        );
        let r = revoked.try_recv().expect("a revocation is announced");
        assert!(
            socket_revoked(&r, Some(&user.id), Some(&token)),
            "{action}: socket"
        );
        assert!(
            !state.sessions.has_session(&terminal).await,
            "{action}: the terminal is closed"
        );
        assert!(
            !state
                .forward_owners
                .lock()
                .unwrap()
                .contains_key(&format!("fwd-{action}")),
            "{action}: the forward is stopped"
        );
    }
    assert!(still_valid(&state, &admin).await);
}

/// The signup limiter's map has a ceiling: a new address sweeps every expired window,
/// then evicts the oldest live one if it must, and the map never passes the cap.
#[test]
fn the_signup_limiter_stops_growing() {
    let rl = RegisterLimiter::default();
    let now = std::time::Instant::now();
    {
        let mut map = rl.inner.lock().unwrap();
        let old = now - RegisterLimiter::WINDOW * 2;
        map.insert("expired-1".into(), (1, old));
        map.insert("expired-2".into(), (1, old));
        for n in 0..RegisterLimiter::MAX_TRACKED - 2 {
            map.insert(format!("live-{n}"), (1, now));
        }
    }
    rl.check_and_record("newcomer");
    {
        let map = rl.inner.lock().unwrap();
        assert!(!map.contains_key("expired-1") && !map.contains_key("expired-2"));
        assert_eq!(
            map.len(),
            RegisterLimiter::MAX_TRACKED - 1,
            "every expired window went, and no live one"
        );
    }
    for n in 0..100 {
        rl.check_and_record(&format!("flood-{n}"));
        assert!(rl.inner.lock().unwrap().len() <= RegisterLimiter::MAX_TRACKED);
    }
}

/// A signup from a fresh address in the same IPv6 /64 is the same client.
#[tokio::test]
async fn an_ipv6_64_shares_one_signup_budget() {
    let app = build_router(test_state().await.with_accounts());
    let signup = |peer: String| {
        let app = app.clone();
        async move {
            let mut req = Request::builder()
                .method(Method::POST)
                .uri("/api/server/register")
                .header("host", "127.0.0.1")
                .header("content-type", "application/json")
                .body(Body::from(
                    r#"{"username":"","salt":"","params":{"mem":1,"iter":1,"par":1},"authHash":"","masterSalt":"","protectedUserKey":"","publicKey":"","protectedPrivateKey":""}"#,
                ))
                .unwrap();
            req.extensions_mut()
                .insert(axum::extract::ConnectInfo::<std::net::SocketAddr>(
                    format!("[{peer}]:40000").parse().unwrap(),
                ));
            app.oneshot(req).await.unwrap().status()
        }
    };
    for n in 0..RegisterLimiter::MAX {
        assert_ne!(
            signup(format!("2001:db8:1:2::{n:x}")).await,
            StatusCode::TOO_MANY_REQUESTS
        );
    }
    assert_eq!(
        signup("2001:db8:1:2:dead:beef:0:1".into()).await,
        StatusCode::TOO_MANY_REQUESTS,
        "a new address in the same /64 is the same budget"
    );
    assert_ne!(
        signup("2001:db8:1:3::1".into()).await,
        StatusCode::TOO_MANY_REQUESTS
    );
}

/// `trusted_proxies` is parsed once, when the configuration is applied.
#[tokio::test]
async fn the_trusted_proxies_are_parsed_once_at_start() {
    let cfg = config::InstanceConfig::load_from(
        None,
        &[(
            "RITE__trusted_proxies".to_string(),
            "10.0.0.0/8".to_string(),
        )],
    )
    .unwrap();
    let state = test_state().await.with_config(cfg);
    let mut h = HeaderMap::new();
    h.insert("x-forwarded-for", "203.0.113.7".parse().unwrap());
    assert_eq!(
        state
            .trusted_proxies
            .client_key(Some("10.0.0.2".parse().unwrap()), &h),
        "203.0.113.7"
    );
}

/// A roster entry saved under an older rule is checked again when it is activated: an
/// `http://` address that only begins like loopback is refused, and the context stays
/// local, so the session token never travels to it.
#[tokio::test]
async fn an_old_roster_entry_is_checked_again_when_activated() {
    let state = test_state().await;
    let entry = |id: &str, url: &str| RemoteServer {
        id: id.into(),
        url: url.into(),
        label: id.into(),
        cert_fingerprint: None,
        icon: None,
    };
    save_roster(
        &state,
        &[
            entry("old", "http://localhost.example.com"),
            entry("good", "https://rite.example.com"),
        ],
    )
    .await
    .ok()
    .unwrap();
    let app = build_router(state.clone());
    let (status, body) = call(
        &app,
        Method::POST,
        "/api/context/active",
        None,
        r#"{"server":"old"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert!(state.remote_context().is_none(), "the context stays local");

    let (status, _) = call(
        &app,
        Method::POST,
        "/api/context/active",
        None,
        r#"{"server":"good"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(state.remote_context().is_some());
}

/// The desktop window gets a strict CSP like a browser does; it used to get none, so a
/// script injected into the page could load from anywhere and talk to anything.
#[tokio::test]
async fn the_desktop_window_is_served_a_strict_csp() {
    for state in [
        test_state().await,
        test_state().await.with_token("launch-token"),
    ] {
        let desktop = state.token.is_some();
        let res = build_router(state)
            .oneshot(
                Request::builder()
                    .uri("/")
                    .header("host", "127.0.0.1")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let csp = res
            .headers()
            .get("Content-Security-Policy")
            .unwrap_or_else(|| panic!("desktop={desktop}: no CSP"))
            .to_str()
            .unwrap()
            .to_string();
        assert!(csp.contains("default-src 'self'"), "{csp}");
        assert!(
            csp.contains("script-src 'self' 'wasm-unsafe-eval';"),
            "{csp}"
        );
        assert!(csp.contains("object-src 'none'"), "{csp}");
        assert_eq!(csp.contains("ws://127.0.0.1:*"), desktop, "{csp}");
        assert!(!csp.contains("'unsafe-eval'"), "{csp}");
    }
    // Only the desktop bench, which evaluates its driver's expressions, gets eval.
    let bench = content_security_policy(true, true);
    assert!(bench.to_str().unwrap().contains("'unsafe-eval'"));
    let browser = content_security_policy(false, true);
    assert!(!browser.to_str().unwrap().contains("'unsafe-eval'"));
}
