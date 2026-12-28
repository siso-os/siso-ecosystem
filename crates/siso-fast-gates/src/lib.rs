//! Parallel Rust static-gate engine.

pub mod config;
pub mod engine;
pub mod gates;
pub mod glob;
pub mod walker;

pub use engine::{EngineReport, RunOptions, default_threads, run_engine};
pub use gates::{Finding, GateId, GateReport};
