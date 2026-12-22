//! Compatible rendering: WebKitGTK without its DMA-BUF renderer, as a per-machine setting.
//!
//! On some multi-monitor Wayland setups (seen on KDE, AMD, a window on the non-primary
//! screen) the DMA-BUF renderer stops repainting the window after a scroll inside a
//! dialog: clicks land on what is no longer drawn until a resize. WebKitGTK's own
//! `WEBKIT_DISABLE_DMABUF_RENDERER=1` cures it. Off by default, because everyone else
//! keeps the faster path.
//!
//! The switch lives in `device.json` (this machine, not a vault) under [`PREF_KEY`],
//! written by the page like every other device preference. WebKitGTK reads the variable
//! from the process environment when the first webview is created, so the decision is
//! taken at start and a change applies at the next launch.
//!
//! An explicit `WEBKIT_DISABLE_DMABUF_RENDERER` in the environment always wins: whoever
//! set it knows something about this machine the setting does not.

/// The variable WebKitGTK reads.
pub const ENV_VAR: &str = "WEBKIT_DISABLE_DMABUF_RENDERER";

/// The `device.json` key the page writes (`"true"` when on, absent when off).
pub const PREF_KEY: &str = "rite.compatible-rendering";

/// What the shell does at start, and what it tells the page.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Plan {
    /// Set [`ENV_VAR`]`=1` before GTK starts.
    pub set_var: bool,
    /// The DMA-BUF renderer is off for this run.
    pub active: bool,
    /// The environment named the variable, so the setting is not consulted.
    pub from_env: bool,
}

/// Is the switch on in these device preferences? The page stores strings, a hand edit
/// may store a boolean; anything else is off.
pub fn pref_on(prefs: &serde_json::Value) -> bool {
    match prefs.get(PREF_KEY) {
        Some(serde_json::Value::String(s)) => s == "true",
        Some(serde_json::Value::Bool(b)) => *b,
        _ => false,
    }
}

/// The decision. `None` where the setting does not exist (not Linux).
///
/// `explicit` is the variable's value if the environment has it. WebKitGTK treats any
/// value but `"0"` as "disable", so `active` follows that rule.
pub fn plan(linux: bool, explicit: Option<&str>, setting_on: bool) -> Option<Plan> {
    if !linux {
        return None;
    }
    Some(match explicit {
        Some(value) => Plan {
            set_var: false,
            active: value != "0",
            from_env: true,
        },
        None => Plan {
            set_var: setting_on,
            active: setting_on,
            from_env: false,
        },
    })
}

/// The `window.__RITE_RENDERING__` payload: present only where the switch is offered.
pub fn inject(plan: Option<Plan>) -> String {
    match plan {
        Some(p) => serde_json::json!({ "active": p.active, "fromEnv": p.from_env }).to_string(),
        None => "undefined".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn off_by_default() {
        assert!(!pref_on(&json!({})));
        assert_eq!(
            plan(true, None, false),
            Some(Plan {
                set_var: false,
                active: false,
                from_env: false
            })
        );
    }

    #[test]
    fn the_setting_sets_the_variable() {
        assert!(pref_on(&json!({ PREF_KEY: "true" })));
        assert!(pref_on(&json!({ PREF_KEY: true })));
        assert_eq!(
            plan(true, None, true),
            Some(Plan {
                set_var: true,
                active: true,
                from_env: false
            })
        );
    }

    #[test]
    fn anything_else_is_off() {
        for v in [
            json!("false"),
            json!("1"),
            json!(1),
            json!(null),
            json!(false),
        ] {
            assert!(!pref_on(&json!({ PREF_KEY: v })), "{v}");
        }
    }

    #[test]
    fn an_explicit_variable_wins_over_the_setting() {
        // Set to disable, setting off: the environment's choice, not touched.
        assert_eq!(
            plan(true, Some("1"), false),
            Some(Plan {
                set_var: false,
                active: true,
                from_env: true
            })
        );
        // Set to "0", setting on: WebKit keeps DMA-BUF and the shell does not override.
        assert_eq!(
            plan(true, Some("0"), true),
            Some(Plan {
                set_var: false,
                active: false,
                from_env: true
            })
        );
    }

    #[test]
    fn not_offered_off_linux() {
        assert_eq!(plan(false, None, true), None);
        assert_eq!(plan(false, Some("1"), true), None);
        assert_eq!(inject(None), "undefined");
    }

    #[test]
    fn the_page_learns_the_state() {
        let p = plan(true, Some("1"), false);
        assert_eq!(inject(p), r#"{"active":true,"fromEnv":true}"#);
    }
}
