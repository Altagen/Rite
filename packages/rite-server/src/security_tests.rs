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
