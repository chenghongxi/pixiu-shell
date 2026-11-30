#[derive(Default)]
struct VisibleText(bool);

impl vte::Perform for VisibleText {
    fn print(&mut self, value: char) {
        self.0 |= !value.is_whitespace();
    }
}

#[derive(Default)]
pub(super) struct OutputActivity {
    parser: vte::Parser,
    text: VisibleText,
}

impl OutputActivity {
    pub(super) fn observe(&mut self, bytes: &[u8]) {
        if !self.text.0 {
            self.parser.advance(&mut self.text, bytes);
        }
    }

    pub(super) fn visible(&self) -> bool {
        self.text.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_controls_and_window_titles_are_not_process_output() {
        let mut output = OutputActivity::default();
        for byte in b"\x1b[6n\x1b[m\x1b]0;cmd.exe\x07\x1b[?25h" {
            output.observe(&[*byte]);
        }
        assert!(!output.visible());
        output.observe(b"permission denied");
        assert!(output.visible());
    }

    #[test]
    fn split_utf8_text_counts_as_visible_output() {
        let mut output = OutputActivity::default();
        for byte in [0xe4, 0xb8, 0xad] {
            output.observe(&[byte]);
        }
        assert!(output.visible());
    }
}
