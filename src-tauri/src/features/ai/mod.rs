pub(crate) mod history;
mod model;
mod runs;
mod service;
pub(crate) use model::AiRequest;
pub(crate) use service::{
    AiService, ai_cancel, ai_chat, ai_key_configured, ai_key_save, ai_models,
};
