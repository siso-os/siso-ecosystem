//! Parallel Rust static-gate engine.

pub mod config;
pub mod engine;
pub mod gates;
pub mod glob;
pub mod walker;

pub use engine::{EngineReport, QueueReport, RunOptions, default_threads, run_engine, run_queue};
pub use gates::{Finding, GateId, GateReport};
