use anyhow::Result;

use rusqlite::{Connection, OptionalExtension};

use super::model::*;
use uuid::Uuid;
pub(crate) fn load(db: &Connection) -> Result<Preferences> {
    let json: Option<String> = db
        .query_row(
            "SELECT value FROM settings WHERE key='preferences'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    let mut prefs = match json {
        Some(json) => serde_json::from_str(&json)?,
        None => Preferences::default(),
    };
    // 历史版本可能写入已下线的配色名，统一回退到当前默认配色，避免启动时校验失败。
    if !TERMINAL_THEMES.contains(&prefs.terminal_theme.as_str()) {
        prefs.terminal_theme = TERMINAL_THEME.into();
    }
    if prefs.ai_gateways.is_empty() && !prefs.ai_base_url.is_empty() {
        prefs.ai_gateways.push(AiGateway {
            id: Uuid::nil(),
            name: prefs.ai_name.clone(),
            base_url: prefs.ai_base_url.clone(),
            model: prefs.ai_model.clone(),
        });
        prefs.active_ai_gateway_id = Some(Uuid::nil());
    }
    prefs.validate()?;
    Ok(prefs)
}

pub(crate) fn save(db: &mut Connection, prefs: &Preferences) -> Result<()> {
    prefs.validate()?;
    let tx = db.transaction()?;
    tx.execute("INSERT INTO settings(key,value) VALUES('preferences',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [serde_json::to_string(prefs)?])?;
    tx.commit()?;
    Ok(())
}

pub(super) fn workspaces(db: &Connection) -> Result<Vec<Workspace>> {
    let mut stmt = db.prepare("SELECT id,name,layout FROM workspaces ORDER BY updated_at DESC")?;
    let rows = stmt.query_map([], |row| {
        Ok(Workspace {
            id: row.get(0)?,
            name: row.get(1)?,
            layout: row.get(2)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

pub(super) fn save_workspace(db: &Connection, item: Workspace) -> Result<()> {
    db.execute(
        "INSERT INTO workspaces(id,name,layout,created_at,updated_at)
         VALUES(?1,?2,?3,unixepoch(),unixepoch())
         ON CONFLICT(id) DO UPDATE SET name=excluded.name,layout=excluded.layout,updated_at=excluded.updated_at",
        rusqlite::params![item.id, item.name, item.layout],
    )?;
    Ok(())
}

pub(super) fn delete_workspace(db: &Connection, id: String) -> Result<()> {
    db.execute("DELETE FROM workspaces WHERE id=?1", [id])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn settings_survive_reopening() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("data.db");
        let prefs = Preferences {
            theme: "light".into(),
            terminal_theme: "windterm".into(),
            font_size: 17,
            scrollback: 23000,
            terminal_highlight: false,
            terminal_highlight_rules: Some(vec![HighlightRule {
                id: "custom-1".into(),
                name: "OOM".into(),
                pattern: "OOMKilled".into(),
                regex: false,
                case_sensitive: true,
                color: "#ff1234".into(),
                enabled: true,
            }]),
            ai_panel_width: 620,
            ..Preferences::default()
        };
        save(&mut crate::storage::open(&path)?, &prefs)?;
        let restored = load(&crate::storage::open(&path)?)?;
        assert_eq!(restored.theme, "light");
        assert_eq!(restored.terminal_theme, prefs.terminal_theme);
        assert_eq!(restored.font_size, prefs.font_size);
        assert_eq!(restored.scrollback, prefs.scrollback);
        assert!(!restored.terminal_highlight);
        assert_eq!(restored.ai_panel_width, 620);
        let rules = restored.terminal_highlight_rules.unwrap();
        assert_eq!(rules[0].pattern, "OOMKilled");
        assert!(rules[0].case_sensitive);
        assert_eq!(rules[0].color, "#ff1234");
        Ok(())
    }
    #[test]
    fn window_opacity_stays_within_readable_range() {
        let mut prefs = Preferences::default();
        assert_eq!(prefs.window_opacity, 100);
        prefs.window_opacity = MIN_WINDOW_OPACITY;
        assert!(prefs.validate().is_ok());
        prefs.window_opacity = MIN_WINDOW_OPACITY - 1;
        assert!(prefs.validate().is_err());
        prefs.window_opacity = 101;
        assert!(prefs.validate().is_err());
    }
    #[test]
    fn highlight_rules_validate_bounds() -> Result<()> {
        let mut prefs: Preferences = serde_json::from_value(serde_json::json!({
            "terminalHighlightRules": [{
                "id": "custom-1", "name": "OOM", "pattern": "OOMKilled",
                "regex": false, "caseSensitive": true, "color": "#ff1234", "enabled": true
            }]
        }))?;
        assert!(prefs.validate().is_ok());
        let rule = prefs.terminal_highlight_rules.as_ref().unwrap()[0].clone();
        prefs.terminal_highlight_rules.as_mut().unwrap()[0].pattern = "x".repeat(257);
        assert!(prefs.validate().is_err());
        prefs.terminal_highlight_rules = Some(vec![rule.clone()]);
        prefs.terminal_highlight_rules.as_mut().unwrap()[0].color = "invalid".into();
        assert!(prefs.validate().is_err());
        prefs.terminal_highlight_rules = Some(vec![rule.clone(), rule.clone()]);
        assert!(prefs.validate().is_err());
        prefs.terminal_highlight_rules = Some(vec![rule; 65]);
        assert!(prefs.validate().is_err());
        Ok(())
    }
    #[test]
    fn stored_preferences_tolerate_legacy_and_unknown_keys() {
        let stored = r#"{
            "theme": "dark",
            "panelOpacity": 45,
            "someFieldFromANewerBuild": true
        }"#;
        let prefs: Preferences = serde_json::from_str(stored).unwrap();
        assert_eq!(prefs.window_opacity, 45);
        assert_eq!(prefs.font_size, Preferences::default().font_size);
        assert!(prefs.terminal_highlight);
    }
    #[test]
    fn capture_preferences_validate_bounds() {
        let mut prefs = Preferences::default();
        assert_eq!(prefs.capture_interface, "any");
        assert_eq!(prefs.capture_packet_limit, 200);
        assert_eq!(prefs.capture_duration_secs, 30);
        assert_eq!(prefs.capture_snaplen, 1500);
        assert!(!prefs.capture_use_sudo);
        assert!(prefs.validate().is_ok());

        prefs.capture_interface = "eth0; rm -rf /".into();
        assert!(prefs.validate().is_err());

        prefs.capture_interface = "eth0.100".into();
        prefs.capture_packet_limit = 5;
        assert!(prefs.validate().is_err());

        prefs.capture_packet_limit = 500;
        prefs.capture_snaplen = 32;
        assert!(prefs.validate().is_err());

        prefs.capture_snaplen = 0;
        assert!(prefs.validate().is_ok());
    }
}
