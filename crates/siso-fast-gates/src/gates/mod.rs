//! Static gate definitions and shared report types.

pub mod conformance_lock;
pub mod doc_gc;
pub mod hygiene;
pub mod live_host_wall;
pub mod migration_collisions;
pub mod no_prod_stubs;
pub mod unsourced_numbers;
pub mod wildcard_barrels;

use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum GateId {
    MigrationCollisions,
    WildcardBarrels,
    NoProdStubs,
    LiveHostWall,
    DocGc,
    UnsourcedNumbers,
    ConformanceLock,
    Secrets,
    DocLinks,
}

impl GateId {
    pub const ALL: [GateId; 9] = [
        GateId::MigrationCollisions,
        GateId::WildcardBarrels,
        GateId::NoProdStubs,
        GateId::LiveHostWall,
        GateId::DocGc,
        GateId::UnsourcedNumbers,
        GateId::ConformanceLock,
        GateId::Secrets,
        GateId::DocLinks,
    ];

    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::MigrationCollisions => "migration-collisions",
            Self::WildcardBarrels => "wildcard-barrels",
            Self::NoProdStubs => "no-prod-stubs",
            Self::LiveHostWall => "live-host-wall",
            Self::DocGc => "doc-gc",
            Self::UnsourcedNumbers => "unsourced-numbers",
            Self::DocLinks => "doc-links",
            Self::Secrets => "secrets",
            Self::ConformanceLock => "conformance-lock",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim() {
            "migration-collisions" => Ok(Self::MigrationCollisions),
            "wildcard-barrels" => Ok(Self::WildcardBarrels),
            "no-prod-stubs" => Ok(Self::NoProdStubs),
            "live-host-wall" => Ok(Self::LiveHostWall),
            "doc-gc" => Ok(Self::DocGc),
            "unsourced-numbers" => Ok(Self::UnsourcedNumbers),
            "secrets" => Ok(Self::Secrets),
            "doc-links" => Ok(Self::DocLinks),
            "conformance-lock" => Ok(Self::ConformanceLock),
            other => {
                let valid = Self::ALL
                    .iter()
                    .map(|g| g.as_str())
                    .collect::<Vec<_>>()
                    .join(", ");
                Err(format!("unknown gate `{other}` (valid gates: {valid})"))
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Finding {
    pub file: String,
    pub line: usize,
    pub rule: String,
    pub message: String,
}

impl Finding {
    #[must_use]
    pub fn new(
        file: impl Into<String>,
        line: usize,
        rule: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            file: file.into(),
            line,
            rule: rule.into(),
            message: message.into(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct GateReport {
    pub id: GateId,
    pub ok: bool,
    pub scanned: usize,
    pub detail: String,
    pub findings: Vec<Finding>,
}

impl GateReport {
    #[must_use]
    pub fn from_findings(
        id: GateId,
        scanned: usize,
        detail: impl Into<String>,
        mut findings: Vec<Finding>,
    ) -> Self {
        findings.sort_by(|a, b| {
            a.file
                .cmp(&b.file)
                .then_with(|| a.line.cmp(&b.line))
                .then_with(|| a.rule.cmp(&b.rule))
                .then_with(|| a.message.cmp(&b.message))
        });
        let ok = findings.is_empty();
        Self {
            id,
            ok,
            scanned,
            detail: detail.into(),
            findings,
        }
    }
}
