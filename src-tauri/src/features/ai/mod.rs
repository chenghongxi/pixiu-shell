mod builtin;
mod context;
mod discovery;
mod environment;
pub(crate) mod history;
mod inventory;
mod mcp;
mod metrics;
mod model;
mod pipeline;
mod policy;
mod projection;
mod provider;
mod runs;
mod runtime;
mod service;
mod tools;
pub(crate) use builtin::validate as validate_builtin;
pub(crate) use mcp::{ai_mcp_discover, ai_mcp_key};
pub(crate) use model::AiRequest;
pub(crate) use runtime::ai_respond;
pub(crate) use service::{
    AiService, ai_cancel, ai_chat, ai_key_configured, ai_key_save, ai_models,
};
