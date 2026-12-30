pub(super) fn command_allowed(locked: bool, name: &str) -> bool {
    !locked
        || matches!(
            name,
            "lock_status"
                | "screen_unlock"
                | "preferences_load"
                | "workspace_restore"
                | "ai_cancel"
                | "terminal_close"
                | "system_shell_info"
        )
}

pub(super) fn resize_only(command: &str, payload: &serde_json::Value) -> bool {
    command == "terminal_input"
        && payload["input"]["type"] == "resize"
        && payload["input"].get("data").is_none()
        && ["cols", "rows"].iter().all(|key| {
            payload["input"][key]
                .as_u64()
                .is_some_and(|size| (1..=65535).contains(&size))
        })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn locked_commands_only_allow_unlock_cleanup_and_resize() {
        for name in [
            "terminal_open",
            "terminal_clipboard_text",
            "terminal_input",
            "local_hosts",
            "save_host",
            "lock_configure",
        ] {
            assert!(!command_allowed(true, name));
            assert!(command_allowed(false, name));
        }
        assert!(command_allowed(true, "screen_unlock"));
        assert!(resize_only(
            "terminal_input",
            &serde_json::json!({"input":{"type":"resize","cols":80,"rows":24}})
        ));
        assert!(!resize_only(
            "terminal_input",
            &serde_json::json!({"input":{"type":"input","data":"whoami\r"}})
        ));
        assert!(!resize_only(
            "terminal_input",
            &serde_json::json!({"input":{"type":"resize","cols":80,"rows":24,"data":"injected"}})
        ));
    }
}
