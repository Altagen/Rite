//! WebSocket implementation of rite-core's `SessionEvents`.
//!
//! rite-core emits session/host-key events through the `SessionEvents` trait,
//! and this broadcasts them to every connected WebSocket client as
//! `{ "event": <name>, "payload": {...} }` JSON — the exact shapes the React
//! frontend consumes, so one frontend works over HTTP+WS everywhere.

use async_trait::async_trait;
use base64::Engine as _;
use rite_core::events::{InteractiveAuth, KbdPrompt, SessionEvents};
use serde_json::json;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::sync::{broadcast, oneshot};

pub struct WsSessionEvents {
    tx: broadcast::Sender<String>,
    /// The member whose connection this is, on an instance with accounts. Stamped on the
    /// host-key prompts as `ownerId` so the socket filter shows them to that member only.
    owner: Option<String>,
}

impl WsSessionEvents {
    pub fn new(tx: broadcast::Sender<String>) -> Self {
        Self { tx, owner: None }
    }

    pub fn with_owner(mut self, owner: Option<String>) -> Self {
        self.owner = owner;
        self
    }

    /// A host-key payload, with the owner when there is one.
    fn host_key_payload(&self, mut payload: serde_json::Value) -> serde_json::Value {
        if let (Some(owner), Some(obj)) = (&self.owner, payload.as_object_mut()) {
            obj.insert("ownerId".into(), json!(owner));
        }
        payload
    }

    fn emit(&self, event: &str, payload: serde_json::Value) {
        let msg = json!({ "event": event, "payload": payload }).to_string();
        // Ignore send errors: no subscribers just means nobody is listening yet.
        let _ = self.tx.send(msg);
    }
}

impl SessionEvents for WsSessionEvents {
    fn terminal_data(&self, session_id: &str, data: &[u8]) {
        let data_base64 = base64::engine::general_purpose::STANDARD.encode(data);
        self.emit(
            "terminal-data",
            json!({ "sessionId": session_id, "data": data_base64 }),
        );
    }

    fn terminal_exit(&self, session_id: &str, exit_status: u32) {
        self.emit(
            "terminal-exit",
            json!({ "sessionId": session_id, "exitStatus": exit_status }),
        );
    }

    fn terminal_closed(&self, session_id: &str) {
        self.emit("terminal-closed", json!({ "sessionId": session_id }));
    }

    fn terminal_error(&self, session_id: &str, error: &str) {
        self.emit(
            "terminal-error",
            json!({ "sessionId": session_id, "error": error }),
        );
    }

    fn connection_dead(&self, session_id: &str, reason: &str) {
        self.emit(
            "connection-dead",
            json!({ "sessionId": session_id, "reason": reason }),
        );
    }

    fn host_key_unknown(&self, host: &str, port: u16, key_type: &str, fingerprint: &str) {
        self.emit(
            "ssh:host-key-unknown",
            self.host_key_payload(
                json!({ "host": host, "port": port, "keyType": key_type, "fingerprint": fingerprint }),
            ),
        );
    }

    fn host_key_added(&self, host: &str, port: u16, key_type: &str, fingerprint: &str) {
        self.emit(
            "ssh:host-key-added",
            self.host_key_payload(
                json!({ "host": host, "port": port, "keyType": key_type, "fingerprint": fingerprint }),
            ),
        );
    }

    fn host_key_changed(
        &self,
        host: &str,
        port: u16,
        old_fingerprint: &str,
        new_fingerprint: &str,
    ) {
        self.emit(
            "ssh:host-key-changed",
            self.host_key_payload(json!({
                "host": host, "port": port,
                "oldFingerprint": old_fingerprint, "newFingerprint": new_fingerprint,
            })),
        );
    }
}

/// A keyboard-interactive challenge awaiting the client's answer.
pub struct KbdPending {
    /// The user who triggered the connect — only they may answer.
    pub owner: String,
    pub tx: oneshot::Sender<Option<Vec<String>>>,
}

/// Pending keyboard-interactive challenges, keyed by a random challenge id.
pub type KbdRegistry = Arc<Mutex<HashMap<String, KbdPending>>>;

/// Bridges rite-core's keyboard-interactive prompts to the connecting client over
/// the WebSocket: broadcast the challenge (with a random id), then await the
/// answers the client POSTs back to `/api/ssh/kbd-interactive/respond`.
pub struct WsInteractiveAuth {
    tx: broadcast::Sender<String>,
    registry: KbdRegistry,
    owner: String,
    /// Stamp `owner` on the challenge as `ownerId`, on an instance with accounts, so the
    /// socket filter shows it to that member only. A challenge broadcast to every member
    /// showed its prompt to all of them, and on a desktop client attached to the instance
    /// it opened the dialog for somebody else's connection.
    announce_owner: bool,
}

impl WsInteractiveAuth {
    pub fn new(
        tx: broadcast::Sender<String>,
        registry: KbdRegistry,
        owner: String,
        announce_owner: bool,
    ) -> Self {
        Self {
            tx,
            registry,
            owner,
            announce_owner,
        }
    }
}

#[async_trait]
impl InteractiveAuth for WsInteractiveAuth {
    async fn keyboard_interactive(
        &self,
        name: &str,
        instructions: &str,
        prompts: &[KbdPrompt],
    ) -> Option<Vec<String>> {
        let challenge_id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        self.registry.lock().unwrap().insert(
            challenge_id.clone(),
            KbdPending {
                owner: self.owner.clone(),
                tx,
            },
        );

        let prompts_json: Vec<_> = prompts
            .iter()
            .map(|p| json!({ "prompt": p.prompt, "echo": p.echo }))
            .collect();
        let mut payload = json!({
            "challengeId": challenge_id,
            "name": name,
            "instructions": instructions,
            "prompts": prompts_json,
        });
        if self.announce_owner
            && let Some(obj) = payload.as_object_mut()
        {
            obj.insert("ownerId".into(), json!(self.owner));
        }
        let msg = json!({ "event": "ssh:kbd-interactive", "payload": payload }).to_string();
        let _ = self.tx.send(msg);

        // Await the client's answer; a lost or ignored challenge must not hang the
        // connect forever.
        let result = tokio::time::timeout(std::time::Duration::from_secs(120), rx).await;
        // Drop any leftover entry (timeout, or the receiver went away).
        self.registry.lock().unwrap().remove(&challenge_id);
        match result {
            Ok(Ok(answers)) => answers, // Some(answers), or None if the user cancelled
            _ => None,                  // timed out or the sender was dropped
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The host-key prompts of a member's connection name the member; nothing else does.
    #[test]
    fn host_key_prompts_carry_their_owner_and_nothing_else_does() {
        let (tx, mut rx) = broadcast::channel(8);
        let owned = WsSessionEvents::new(tx.clone()).with_owner(Some("alice".into()));
        owned.host_key_unknown("h", 22, "ssh-ed25519", "SHA256:x");
        owned.host_key_changed("h", 22, "SHA256:old", "SHA256:new");
        owned.terminal_closed("s1");
        WsSessionEvents::new(tx).host_key_unknown("h", 22, "ssh-ed25519", "SHA256:x");

        let next = |rx: &mut broadcast::Receiver<String>| {
            serde_json::from_str::<serde_json::Value>(&rx.try_recv().unwrap()).unwrap()
        };
        assert_eq!(next(&mut rx)["payload"]["ownerId"], "alice");
        assert_eq!(next(&mut rx)["payload"]["ownerId"], "alice");
        assert!(next(&mut rx)["payload"].get("ownerId").is_none());
        assert!(next(&mut rx)["payload"].get("ownerId").is_none());
    }

    fn code_prompt() -> [KbdPrompt; 1] {
        [KbdPrompt {
            prompt: "Verification code:".into(),
            echo: false,
        }]
    }

    /// A keyboard-interactive challenge on an instance with accounts names its member, so
    /// the socket filter shows it to that member alone; without accounts it names nobody.
    #[tokio::test]
    async fn a_kbd_challenge_names_its_member_only_when_asked_to() {
        for (announce, expected) in [(true, Some("alice")), (false, None)] {
            let (tx, mut rx) = broadcast::channel(8);
            let registry: KbdRegistry = Arc::default();
            let auth = WsInteractiveAuth::new(tx, registry.clone(), "alice".into(), announce);
            let asking =
                tokio::spawn(
                    async move { auth.keyboard_interactive("", "", &code_prompt()).await },
                );
            let event: serde_json::Value = serde_json::from_str(&rx.recv().await.unwrap()).unwrap();
            assert_eq!(
                event["payload"].get("ownerId").and_then(|o| o.as_str()),
                expected,
                "announce_owner = {announce}"
            );
            let id = event["payload"]["challengeId"].as_str().unwrap();
            let pending = registry.lock().unwrap().remove(id).unwrap();
            assert_eq!(pending.owner, "alice");
            let _ = pending.tx.send(None);
            assert_eq!(asking.await.unwrap(), None);
        }
    }
}
