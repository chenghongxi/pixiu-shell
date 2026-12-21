mod ai;
mod ai_history;
mod capture;
mod databases;
mod dialogs;
mod files;
mod history;
mod hostkey;
mod hosts;
mod identities;
mod monitor;
mod registry;
mod security;
mod settings;
mod terminal;
mod update;
mod workspace;
pub(crate) use hostkey::attach as attach_hostkey;
pub(crate) use registry::handle;
pub(crate) type CommandResult<T> = std::result::Result<T, String>;
pub(crate) fn error(error: impl std::fmt::Display) -> String {
    error.to_string()
}

mod guard;
