//! Parallel single-pass static-gate engine using `std::thread::scope`.
//!
use crate::gates::hygiene;
use crate::glob::Glob;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::Read as _;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

use serde::Serialize;

use crate::config::{
    load_doc_gc_baseline, load_doc_gc_policy, load_gates_config, load_wildcard_baseline,
};
use crate::gates::doc_gc::{DocClass, DocGcRawFinding};
use crate::gates::live_host_wall::LiveHostMatcher;
use crate::gates::wildcard_barrels::WildcardHit;
use crate::gates::{
    Finding, GateId, GateReport, conformance_lock, doc_gc, live_host_wall, migration_collisions,
    no_prod_stubs, unsourced_numbers, wildcard_barrels,
};
use crate::walker::walk_repo;

const WORK_CHUNK: usize = 32;

#[derive(Debug, Clone)]
pub struct RunOptions {
    pub repo: PathBuf,
    pub only: Option<Vec<GateId>>,
    /// Optional `YYYY-MM-DD` override for `doc-gc` expiry checks (defaults to UTC today).
    pub now_iso: Option<String>,
    /// Optional override for `$SISO_LIVE_HOSTS` (defaults to `std::env::var("SISO_LIVE_HOSTS")`).
    pub env_live_hosts: Option<String>,
    /// Optional worker thread override (defaults to `std::thread::available_parallelism()`).
    pub threads: Option<usize>,
}

impl RunOptions {
    #[must_use]
    pub fn for_repo(repo: impl Into<PathBuf>) -> Self {
        Self {
            repo: repo.into(),
            only: None,
            now_iso: None,
            env_live_hosts: std::env::var("SISO_LIVE_HOSTS").ok(),
            threads: None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct EngineReport {
    pub schema: &'static str,
    pub ok: bool,
    pub files_walked: usize,
    pub files_read: usize,
    #[serde(skip)]
    pub threads: usize,
    #[serde(skip)]
    pub walk_ms: f64,
    #[serde(skip)]
    pub scan_ms: f64,
    #[serde(skip)]
    pub elapsed_ms: f64,
    pub gates: Vec<GateReport>,
}

#[derive(Debug, Default)]
struct WorkerAcc {
    files_read: usize,
    wildcard_scanned: usize,
    wildcard_hits: Vec<(String, WildcardHit)>,
    stubs_scanned: usize,
    stubs_findings: Vec<Finding>,
    live_scanned: usize,
    live_findings: Vec<Finding>,
    doc_gc_inbox: usize,
    doc_gc_permanent: usize,
    doc_gc_findings: Vec<DocGcRawFinding>,
    unsourced_scanned: usize,
    unsourced_findings: Vec<Finding>,
    secrets: Vec<Finding>,
    links: Vec<Finding>,
    drift: Vec<Finding>,
    link_files: usize,
    read_errors: Vec<(String, String)>,
}

fn round2(ms: f64) -> f64 {
    (ms * 100.0).round() / 100.0
}

#[must_use]
pub fn default_threads() -> usize {
    std::thread::available_parallelism()
        .map(std::num::NonZeroUsize::get)
        .unwrap_or(4)
}

#[derive(Debug, Clone, Serialize)]
pub struct QueueReport {
    pub schema: &'static str,
    pub ok: bool,
    pub collisions: Vec<migration_collisions::Collision>,
}

/// Checks the migration numbers of a queue of pull requests, read from the JSON file `queue`, against trunk and each other.
pub fn run_queue(opts: &RunOptions, queue: &std::path::Path) -> Result<QueueReport, String> {
    let cfg = load_gates_config(&opts.repo, None)?.migrations;
    if cfg.dirs.is_empty() && cfg.discover.is_empty() {
        return Err(
            "gates.config.json names no migration folder (migrations.dirs or migrations.discover)"
                .into(),
        );
    }
    let text = std::fs::read(queue).map_err(|e| format!("cannot read {}: {e}", queue.display()))?;
    let input: migration_collisions::Queue = serde_json::from_slice(&text)
        .map_err(|e| format!("invalid queue {}: {e}", queue.display()))?;
    let trunk = match input.trunk {
        Some(files) => files,
        None => walk_repo(&opts.repo, opts.threads.unwrap_or_else(default_threads))?
            .into_iter()
            .map(|f| f.rel_path)
            .collect(),
    };
    let collisions = migration_collisions::queue_collisions(&trunk, &input.queue, &cfg);
    Ok(QueueReport {
        schema: "siso-fast-gates.queue/1",
        ok: collisions.is_empty(),
        collisions,
    })
}

/// Runs the selected gates against `opts.repo` in a single parallel pass.
pub fn run_engine(opts: &RunOptions) -> Result<EngineReport, String> {
    let total_t0 = Instant::now();
    let repo = &opts.repo.canonicalize().map_err(|e| e.to_string())?;
    if !repo.is_dir() {
        return Err(format!(
            "repo path `{}` does not exist or is not a directory",
            repo.display()
        ));
    }

    let mut selected_vec: Vec<GateId> = match &opts.only {
        Some(list) if !list.is_empty() => {
            let mut dedup = Vec::with_capacity(list.len());
            let mut seen = HashSet::new();
            for &g in list {
                if seen.insert(g) {
                    dedup.push(g);
                }
            }
            dedup
        }
        _ => GateId::ALL.to_vec(),
    };
    let gates_cfg = load_gates_config(repo, opts.env_live_hosts.as_deref())?;
    let lock_path = gates_cfg
        .conformance_lock
        .as_deref()
        .unwrap_or("LOCK.sha256");
    if opts.only.is_none() {
        if gates_cfg.conformance_lock.is_none()
            && !repo
                .join(lock_path)
                .try_exists()
                .map_err(|e| e.to_string())?
        {
            selected_vec.retain(|g| *g != GateId::ConformanceLock);
        }
        if !repo
            .join("DOC-GC-POLICY.json")
            .try_exists()
            .map_err(|e| e.to_string())?
        {
            selected_vec.retain(|g| *g != GateId::DocGc);
        }
    }
    let enabled: HashSet<GateId> = selected_vec.iter().copied().collect();

    let run_migrations = enabled.contains(&GateId::MigrationCollisions);
    let run_wildcard = enabled.contains(&GateId::WildcardBarrels);
    let run_stubs = enabled.contains(&GateId::NoProdStubs);
    let run_live = enabled.contains(&GateId::LiveHostWall);
    let run_doc_gc = enabled.contains(&GateId::DocGc);
    let run_unsourced = enabled.contains(&GateId::UnsourcedNumbers);
    let run_conformance = enabled.contains(&GateId::ConformanceLock);

    let run_links = enabled.contains(&GateId::DocLinks);
    let run_secrets = enabled.contains(&GateId::Secrets);
    let threads = opts.threads.unwrap_or_else(default_threads).clamp(1, 64);
    let patterns = run_secrets
        .then(|| hygiene::Patterns::new(&gates_cfg.forbidden_patterns))
        .transpose()?;
    let excludes: Vec<_> = gates_cfg.exclude.iter().map(|g| Glob::new(g)).collect();
    let production: Vec<_> = gates_cfg.production.iter().map(|g| Glob::new(g)).collect();
    let wildcard_baseline_res = if run_wildcard {
        Some(load_wildcard_baseline(repo))
    } else {
        None
    };
    let live_matcher = LiveHostMatcher::new(gates_cfg.live_hosts.clone());

    let now_iso = opts.now_iso.clone().unwrap_or_else(doc_gc::utc_today_iso);
    let now_days = doc_gc::parse_iso_days(&now_iso)
        .filter(|_| now_iso.len() == 10)
        .ok_or_else(|| format!("--now `{now_iso}` is not a valid YYYY-MM-DD date"))?;

    let doc_gc_policy_res = if run_doc_gc {
        Some(load_doc_gc_policy(repo))
    } else {
        None
    };
    let doc_gc_baseline_res = if run_doc_gc {
        Some(load_doc_gc_baseline(repo))
    } else {
        None
    };

    // Single directory walk.
    let walk_t0 = Instant::now();
    let mut files = walk_repo(repo, threads)?;
    files.retain(|f| !excludes.iter().any(|g| g.is_match(&f.rel_path)));
    let lock = if run_conformance {
        conformance_lock::Lock::load(repo, lock_path, &files)
    } else {
        Default::default()
    };
    let walk_ms = walk_t0.elapsed().as_secs_f64() * 1000.0;
    let files_walked = files.len();

    // Each worker shares its read buffer across all applicable gates.
    let scan_t0 = Instant::now();

    let doc_policy_ref = doc_gc_policy_res.as_ref().and_then(|res| res.as_ref().ok());
    let wildcard_ok = wildcard_baseline_res.as_ref().is_some_and(Result::is_ok);
    let live_scan_active = run_live && !live_matcher.is_empty();

    let cursor = AtomicUsize::new(0);
    let mut worker_accs: Vec<WorkerAcc> = Vec::with_capacity(threads);
    let files_ref = &files;
    let production = &production;
    let lock_ref = &lock;
    let live_matcher_ref = &live_matcher;
    let now_iso_ref = now_iso.as_str();
    let cursor_ref = &cursor;

    std::thread::scope(|scope| -> Result<(), String> {
        let mut handles = Vec::with_capacity(threads);
        for _ in 0..threads {
            let patterns = patterns.clone();
            handles.push(scope.spawn(move || -> WorkerAcc {
                let mut acc = WorkerAcc::default();
                let mut read_buf: Vec<u8> = Vec::with_capacity(64 * 1024);
                let mut lower_buf: Vec<u8> = Vec::with_capacity(64 * 1024);

                loop {
                    let start = cursor_ref.fetch_add(WORK_CHUNK, Ordering::Relaxed);
                    if start >= files_ref.len() {
                        break;
                    }
                    let end = (start + WORK_CHUNK).min(files_ref.len());
                    for wf in &files_ref[start..end] {
                        let rel = wf.rel_path.as_str();

                        let want_wildcard =
                            run_wildcard && wildcard_ok && wildcard_barrels::has_js_ts_ext(rel);
                        let want_stubs = run_stubs
                            && no_prod_stubs::should_scan_path(rel)
                            && (production.is_empty()
                                || production.iter().any(|g| g.is_match(rel)));
                        let want_live = live_scan_active
                            && rel != "gates.config.json"
                            && live_host_wall::has_live_scan_ext(rel);

                        let is_md = rel.ends_with(".md");
                        let doc_class: Option<DocClass> = if is_md {
                            doc_policy_ref.and_then(|pol| doc_gc::classify(rel, pol))
                        } else {
                            None
                        };
                        let want_doc_gc = doc_class.is_some();
                        let want_unsourced = run_unsourced && is_md;
                        let want_links = run_links && is_md;
                        let want_lock = run_conformance && lock_ref.contains(rel);
                        if !(want_wildcard
                            || want_stubs
                            || want_live
                            || want_doc_gc
                            || want_unsourced
                            || want_links
                            || want_lock
                            || run_secrets)
                        {
                            continue;
                        }

                        read_buf.clear();
                        match File::open(&wf.abs_path)
                            .and_then(|mut f| f.read_to_end(&mut read_buf))
                        {
                            Ok(_) => {
                                acc.files_read += 1;
                            }
                            Err(err) => {
                                acc.read_errors.push((rel.to_owned(), err.to_string()));
                                continue;
                            }
                        }

                        if let Some(patterns) = &patterns {
                            patterns.scan(rel, &read_buf, &mut acc.secrets);
                        }
                        if want_links {
                            acc.link_files += 1;
                            hygiene::links(repo, rel, &read_buf, &mut acc.links);
                        }
                        if want_lock {
                            lock_ref.check(rel, &read_buf, &mut acc.drift);
                        }
                        if want_wildcard {
                            acc.wildcard_scanned += 1;
                            for hit in wildcard_barrels::scan_file(rel, &read_buf) {
                                acc.wildcard_hits.push((rel.to_owned(), hit));
                            }
                        }

                        if want_stubs {
                            acc.stubs_scanned += 1;
                            no_prod_stubs::scan_file(rel, &read_buf, &mut acc.stubs_findings);
                        }

                        if want_live {
                            acc.live_scanned += 1;
                            live_matcher_ref.scan_file(
                                rel,
                                &read_buf,
                                &mut lower_buf,
                                &mut acc.live_findings,
                            );
                        }

                        if let Some(ref class) = doc_class {
                            match class {
                                DocClass::Inbox => acc.doc_gc_inbox += 1,
                                DocClass::Permanent { .. } => acc.doc_gc_permanent += 1,
                            }
                            if let Some(pol) = doc_policy_ref {
                                let ctx = doc_gc::DocGcScanCtx {
                                    repo,
                                    now_iso: now_iso_ref,
                                    now_days,
                                    ttl_days: pol.inbox_ttl_days,
                                };
                                doc_gc::scan_classified_file(
                                    &ctx,
                                    rel,
                                    &read_buf,
                                    class,
                                    &mut acc.doc_gc_findings,
                                );
                            }
                        }

                        if want_unsourced {
                            acc.unsourced_scanned += 1;
                            unsourced_numbers::scan_file(
                                rel,
                                &read_buf,
                                &mut acc.unsourced_findings,
                            );
                        }
                    }
                }
                acc
            }));
        }

        for h in handles {
            worker_accs.push(h.join().map_err(|_| "scan worker failed")?);
        }
        Ok(())
    })?;

    // Merge worker accumulators.
    let mut files_read = 0usize;
    let mut wildcard_scanned = 0usize;
    let mut wildcard_hits = Vec::new();
    let mut stubs_scanned = 0usize;
    let mut stubs_findings = Vec::new();
    let mut live_scanned = 0usize;
    let mut live_findings = Vec::new();
    let mut doc_gc_inbox = 0usize;
    let mut doc_gc_permanent = 0usize;
    let mut doc_gc_findings = Vec::new();
    let mut unsourced_scanned = 0usize;
    let mut unsourced_findings = Vec::new();
    let mut read_errors = Vec::new();
    let mut secrets = Vec::new();
    let mut links = Vec::new();
    let mut drift = Vec::new();
    let mut link_files = 0;

    for mut acc in worker_accs {
        files_read += acc.files_read;
        secrets.append(&mut acc.secrets);
        links.append(&mut acc.links);
        drift.append(&mut acc.drift);
        link_files += acc.link_files;
        wildcard_scanned += acc.wildcard_scanned;
        wildcard_hits.append(&mut acc.wildcard_hits);
        stubs_scanned += acc.stubs_scanned;
        stubs_findings.append(&mut acc.stubs_findings);
        live_scanned += acc.live_scanned;
        live_findings.append(&mut acc.live_findings);
        doc_gc_inbox += acc.doc_gc_inbox;
        doc_gc_permanent += acc.doc_gc_permanent;
        doc_gc_findings.append(&mut acc.doc_gc_findings);
        unsourced_scanned += acc.unsourced_scanned;
        unsourced_findings.append(&mut acc.unsourced_findings);
        read_errors.append(&mut acc.read_errors);
    }

    if !read_errors.is_empty() {
        read_errors.sort();
        let sample = read_errors
            .iter()
            .take(5)
            .map(|(f, e)| format!("{f}: {e}"))
            .collect::<Vec<_>>()
            .join("; ");
        return Err(format!(
            "failed to read {} file(s): {sample}",
            read_errors.len()
        ));
    }

    let mut reports_by_id: HashMap<GateId, GateReport> = HashMap::new();

    if run_migrations {
        reports_by_id.insert(
            GateId::MigrationCollisions,
            migration_collisions::run(&files, &gates_cfg.migrations),
        );
    }
    if run_secrets {
        reports_by_id.insert(
            GateId::Secrets,
            GateReport::from_findings(GateId::Secrets, files_read, "content checks", secrets),
        );
    }
    if run_links {
        reports_by_id.insert(
            GateId::DocLinks,
            GateReport::from_findings(GateId::DocLinks, link_files, "local Markdown links", links),
        );
    }

    if let Some(baseline_res) = wildcard_baseline_res {
        let rep = match baseline_res {
            Ok(allowed) => wildcard_barrels::evaluate(wildcard_scanned, wildcard_hits, &allowed).0,
            Err(err) => GateReport::from_findings(
                GateId::WildcardBarrels,
                0,
                "baseline error",
                vec![Finding::new(
                    "wildcard-barrel-baseline.json",
                    1,
                    "wildcard-barrels/baseline-error",
                    err,
                )],
            ),
        };
        reports_by_id.insert(GateId::WildcardBarrels, rep);
    }

    if run_stubs {
        reports_by_id.insert(
            GateId::NoProdStubs,
            GateReport::from_findings(
                GateId::NoProdStubs,
                stubs_scanned,
                format!("{stubs_scanned} production file(s) scanned"),
                stubs_findings,
            ),
        );
    }

    if run_live {
        reports_by_id.insert(
            GateId::LiveHostWall,
            GateReport::from_findings(
                GateId::LiveHostWall,
                live_scanned,
                format!(
                    "{live_scanned} file(s) scanned against {} LIVE host(s)",
                    live_matcher.host_count()
                ),
                live_findings,
            ),
        );
    }

    if run_doc_gc {
        let rep = match (&doc_gc_policy_res, &doc_gc_baseline_res) {
            (Some(Err(err)), _) => GateReport::from_findings(
                GateId::DocGc,
                0,
                "policy error",
                vec![Finding::new(
                    "DOC-GC-POLICY.json",
                    1,
                    "doc-gc/policy-error",
                    err,
                )],
            ),
            (_, Some(Err(err))) => GateReport::from_findings(
                GateId::DocGc,
                0,
                "baseline error",
                vec![Finding::new(
                    "doc-gc.baseline.json",
                    1,
                    "doc-gc/baseline-error",
                    err,
                )],
            ),
            (Some(Ok(_)), Some(Ok(baseline_opt))) => doc_gc::evaluate(
                doc_gc_inbox,
                doc_gc_permanent,
                doc_gc_findings,
                baseline_opt.as_ref(),
            ),
            _ => GateReport::from_findings(GateId::DocGc, 0, "skipped", Vec::new()),
        };
        reports_by_id.insert(GateId::DocGc, rep);
    }

    if run_unsourced {
        reports_by_id.insert(
            GateId::UnsourcedNumbers,
            GateReport::from_findings(
                GateId::UnsourcedNumbers,
                unsourced_scanned,
                format!("{unsourced_scanned} markdown file(s) scanned"),
                unsourced_findings,
            ),
        );
    }

    if run_conformance {
        reports_by_id.insert(GateId::ConformanceLock, lock.report(drift));
    }

    let mut gates = Vec::with_capacity(selected_vec.len());
    for id in selected_vec {
        gates.push(reports_by_id.remove(&id).ok_or("missing gate report")?);
    }

    // A different gate might quote a source line containing a protected value.
    let sensitive: HashSet<_> = gates
        .iter()
        .filter(|g| g.id == GateId::Secrets)
        .flat_map(|g| g.findings.iter().map(|f| f.file.clone()))
        .collect();
    for gate in &mut gates {
        if gate.id != GateId::Secrets {
            for finding in &mut gate.findings {
                if sensitive.contains(&finding.file) {
                    finding.message = "details redacted".into();
                }
            }
        }
    }
    let ok = gates.iter().all(|g| g.ok);
    let scan_ms = scan_t0.elapsed().as_secs_f64() * 1000.0;
    let elapsed_ms = total_t0.elapsed().as_secs_f64() * 1000.0;

    Ok(EngineReport {
        schema: "siso-fast-gates/1",
        ok,
        files_walked,
        files_read,
        threads,
        walk_ms: round2(walk_ms),
        scan_ms: round2(scan_ms),
        elapsed_ms: round2(elapsed_ms),
        gates,
    })
}
