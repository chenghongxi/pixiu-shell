mod model;
mod release;
mod service;
mod version;
pub(crate) use model::{AppInfo, Outcome};
pub(crate) use service::{app_info, check, open_release};
