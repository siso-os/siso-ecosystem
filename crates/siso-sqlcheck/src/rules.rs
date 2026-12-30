use crate::lexer::Marker;
use crate::parser::{Action, Constraint, Name, Statement};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Default)]
pub struct Options {
    pub additive: bool,
    pub require_rls: bool,
    pub protected: BTreeSet<String>,
    pub exempt: BTreeSet<String>,
}
pub struct Migration {
    pub path: String,
    pub statements: Vec<(usize, Statement)>,
    pub markers: Vec<Marker>,
    pub comments: Vec<usize>,
}
#[derive(Debug, Default, Clone)]
pub struct Table {
    origin: Option<(usize, usize)>,
    pub columns: Vec<String>,
    pub constraints: Vec<Constraint>,
    pub policies: Vec<String>,
    pub rls: bool,
}
#[derive(Debug)]
pub struct Finding {
    pub file: usize,
    pub line: usize,
    pub rule: &'static str,
    pub message: String,
    pub reason: Option<String>,
}
#[derive(Default)]
pub struct Report {
    pub catalog: BTreeMap<Name, Table>,
    pub findings: Vec<Finding>,
}

fn matches_name(name: &Name, set: &BTreeSet<String>) -> bool {
    set.contains(&name.table.to_ascii_lowercase())
        || set.contains(&name.to_string().to_ascii_lowercase())
}
fn suffix(name: &str, ends: &[&str]) -> bool {
    let lower = name.to_ascii_lowercase();
    ends.iter().any(|s| {
        lower
            .strip_suffix(s)
            .is_some_and(|prefix| prefix.is_empty() || prefix.ends_with('_'))
    })
}
fn protected(name: &Name, options: &Options) -> bool {
    name.schema.eq_ignore_ascii_case("auth")
        || matches_name(name, &options.protected)
        || suffix(
            &name.table,
            &[
                "session",
                "sessions",
                "session_token",
                "session_tokens",
                "refresh_token",
                "refresh_tokens",
                "auth_token",
                "auth_tokens",
                "access_token",
                "access_tokens",
                "api_key",
                "api_keys",
                "credential",
                "credentials",
                "identities",
                "mfa_factors",
            ],
        )
}
fn epoch(col: &str) -> bool {
    suffix(
        col,
        &[
            "epoch",
            "token_version",
            "session_version",
            "security_stamp",
        ],
    )
}

struct Check<'a> {
    options: &'a Options,
    report: Report,
    file: usize,
    line: usize,
    fresh: BTreeSet<Name>,
    // Keep only touched entries for undo, so transaction cost does not grow
    // with the number of earlier migrations.
    undo: Option<BTreeMap<Name, Option<Table>>>,
    previous_fresh: BTreeSet<Name>,
}
impl Check<'_> {
    fn record(&mut self, name: &Name) {
        if let Some(undo) = &mut self.undo {
            undo.entry(name.clone())
                .or_insert_with(|| self.report.catalog.get(name).cloned());
        }
    }
    fn finding(&mut self, rule: &'static str, message: String) {
        self.report.findings.push(Finding {
            file: self.file,
            line: self.line,
            rule,
            message,
            reason: None,
        })
    }
    fn concurrent(&mut self) {
        if self.undo.is_some() {
            self.finding(
                "NO_TX_AROUND_CONCURRENTLY",
                "concurrent index operations must run outside a transaction".into(),
            );
        }
    }
    fn begin(&mut self) {
        self.undo = Some(BTreeMap::new());
        self.previous_fresh = self.fresh.clone();
    }
    fn change(&mut self, name: &mut Name, action: &Action, creating: bool) {
        let additive = self.options.additive;
        let existing = !creating && !self.fresh.contains(name);
        match action {
            Action::Add(col) if existing && col.unsafe_not_null => self.finding(
                "ADD_NOT_NULL_WITHOUT_DEFAULT",
                format!("{name}.{} needs a stable non-null default", col.name),
            ),
            Action::DropColumn(c) if additive => self.finding(
                "DESTRUCTIVE_DROP",
                format!("{name}.{c}: dropping a column destroys data"),
            ),
            Action::ChangeType(c) if additive => self.finding(
                "NON_ADDITIVE_ALTER",
                format!("{name}.{c}: changing column type"),
            ),
            Action::DropConstraint(_)
            | Action::OtherChange
            | Action::Rename(_)
            | Action::RenameColumn(_, _)
                if additive =>
            {
                self.finding(
                    "NON_ADDITIVE_ALTER",
                    format!("{name}: incompatible table change"),
                )
            }
            Action::NoForce | Action::Rls(false) => self.finding(
                "disable-rls",
                format!("{name}: switching row-level security off exposes every row to every role"),
            ),
            _ => {}
        }
        if let Action::Rename(new) = action {
            let old = name.clone();
            name.table = new.clone();
            self.record(name);
            if let Some(table) = self.report.catalog.remove(&old) {
                self.report.catalog.insert(name.clone(), table);
            }
            if self.fresh.remove(&old) {
                self.fresh.insert(name.clone());
            }
            return;
        }
        let table = self.report.catalog.entry(name.clone()).or_default();
        match action {
            Action::Add(c) => {
                if !table.columns.contains(&c.name) {
                    table.columns.push(c.name.clone());
                    table.constraints.extend(c.constraints.iter().cloned());
                }
            }
            Action::Constraint(c) => table.constraints.push(c.clone()),
            Action::DropColumn(c) => {
                table.columns.retain(|s| s != c);
                table
                    .constraints
                    .retain(|con| con.column.as_ref() != Some(c));
            }
            Action::DropConstraint(c) => table.constraints.retain(|s| s.name.as_ref() != Some(c)),
            Action::RenameColumn(old, new) => {
                if let Some(col) = table.columns.iter_mut().find(|s| *s == old) {
                    *col = new.clone();
                    for con in &mut table.constraints {
                        if con.column.as_ref() == Some(old) {
                            con.column = Some(new.clone());
                        }
                    }
                }
            }
            Action::Validate(c) => {
                for con in &mut table.constraints {
                    if con.name.as_ref() == Some(c) {
                        con.valid = true
                    }
                }
            }
            Action::Rls(enabled) => table.rls = *enabled,
            _ => {}
        }
    }
    fn visit(&mut self, s: &Statement) -> Result<(), &'static str> {
        match s {
            Statement::Begin => {
                if self.undo.is_some() {
                    return Err("nested transaction");
                }
                self.begin()
            }
            Statement::Commit(chain) | Statement::Rollback(chain) => {
                let undo = self.undo.take().ok_or("transaction end without BEGIN")?;
                if matches!(s, Statement::Rollback(_)) {
                    self.fresh = std::mem::take(&mut self.previous_fresh);
                    for (name, before) in undo {
                        if let Some(table) = before {
                            self.report.catalog.insert(name, table);
                        } else {
                            self.report.catalog.remove(&name);
                        }
                    }
                }
                if *chain {
                    self.begin()
                }
            }
            Statement::Table {
                name,
                temporary,
                conditional,
                definitions,
            } => {
                if *conditional && self.report.catalog.contains_key(name) {
                    return Ok(());
                }
                self.record(name);
                if !conditional {
                    self.fresh.insert(name.clone());
                }
                let origin = (!temporary).then_some((self.file, self.line));
                self.report.catalog.insert(
                    name.clone(),
                    Table {
                        origin,
                        ..Table::default()
                    },
                );
                let mut relation = name.clone();
                for action in definitions {
                    self.change(&mut relation, action, true)
                }
            }
            Statement::Alter(name, actions) => {
                self.record(name);
                let mut relation = name.clone();
                for action in actions {
                    self.change(&mut relation, action, false)
                }
            }
            Statement::DropPolicy(name, policy) => {
                if self.options.additive {
                    self.finding(
                        "DESTRUCTIVE_DROP",
                        format!("{name}: dropping policy {policy}"),
                    )
                }
                self.record(name);
                if let Some(t) = self.report.catalog.get_mut(name) {
                    t.policies.retain(|p| p != policy);
                }
            }
            Statement::AlterPolicy(name, policy, renamed) => {
                self.record(name);
                if let (Some(t), Some(new)) = (self.report.catalog.get_mut(name), renamed) {
                    for p in t.policies.iter_mut().filter(|p| *p == policy) {
                        p.clone_from(new)
                    }
                }
            }
            Statement::Policy(name, policy) => {
                self.record(name);
                self.report
                    .catalog
                    .entry(name.clone())
                    .or_default()
                    .policies
                    .push(policy.clone());
            }
            Statement::Index { table, concurrent } => {
                if *concurrent {
                    self.concurrent()
                } else if !self.fresh.contains(table) {
                    self.finding(
                        "INDEX_NOT_CONCURRENTLY",
                        format!("{table}: creating an index blocks writes"),
                    )
                }
            }
            Statement::Drop {
                kind,
                names,
                concurrent,
            } => {
                if *concurrent {
                    self.concurrent()
                }
                for name in names {
                    if self.options.additive {
                        self.finding("DESTRUCTIVE_DROP", format!("dropping {kind} {name}"))
                    }
                    if kind == "table" {
                        self.record(name);
                        self.report.catalog.remove(name);
                        if !self.fresh.remove(name) {
                            if protected(name, self.options) {
                                self.finding(
                                    "PROTECTED_TABLE_MUTATION",
                                    format!("{name}: dropping a protected table"),
                                )
                            } else if !self.options.additive {
                                self.finding("drop-table",format!("{name}: dropping this table destroys data no forward-only migration brings back"))
                            }
                        }
                    } else if kind == "schema" || kind == "database" {
                        if !self.options.additive {
                            self.finding("drop-table",format!("{}: dropping this {kind} destroys data no forward-only migration brings back",name.table))
                        }
                        if kind == "schema" {
                            let dropped: Vec<_> = self
                                .report
                                .catalog
                                .keys()
                                .filter(|n| n.schema == name.table)
                                .cloned()
                                .collect();
                            for n in dropped {
                                self.record(&n);
                                self.report.catalog.remove(&n);
                                self.fresh.remove(&n);
                            }
                        }
                    }
                }
            }
            Statement::Truncate(names) => {
                for name in names {
                    if self.options.additive {
                        self.finding(
                            "DESTRUCTIVE_DROP",
                            format!("{name}: truncating deletes every row"),
                        )
                    }
                    if !self.fresh.contains(name) {
                        if protected(name, self.options) {
                            self.finding(
                                "PROTECTED_TABLE_MUTATION",
                                format!("{name}: truncating a protected table"),
                            )
                        } else if !self.options.additive {
                            self.finding("truncate",format!("{name}: truncating deletes every row under an ACCESS EXCLUSIVE lock"))
                        }
                    }
                }
            }
            Statement::Delete(name, false) | Statement::Update(name, _, false)
                if !self.fresh.contains(name) =>
            {
                if let Statement::Update(_, columns, _) = s
                    && let Some(c) = columns.iter().find(|c| epoch(c))
                {
                    self.finding("epoch-bump",format!("{name}.{c}: a bump with no WHERE invalidates every session or grant at once"))
                } else if protected(name, self.options) {
                    let action = if matches!(s, Statement::Delete(..)) {
                        "delete"
                    } else {
                        "update"
                    };
                    self.finding(
                        "PROTECTED_TABLE_MUTATION",
                        format!("{name}: unscoped {action} on a protected table"),
                    )
                }
            }
            Statement::Lock(names, true) => {
                for name in names {
                    self.finding(
                        "LOCK_TABLE_EXCLUSIVE",
                        format!("{name}: exclusive table lock blocks writers"),
                    )
                }
            }
            Statement::Grant {
                revoke: false,
                public,
                elevated,
            } if *public || *elevated => self.finding(
                "GRANT_SUPERUSER_OR_PUBLIC",
                "avoid PUBLIC, superuser and delegable grants".into(),
            ),
            Statement::With(queries) => {
                for query in queries {
                    self.visit(query)?
                }
            }
            _ => {}
        }
        Ok(())
    }
}

pub fn check(files: &[Migration], options: &Options) -> Result<Report, String> {
    let mut c = Check {
        options,
        report: Report::default(),
        file: 0,
        line: 0,
        fresh: BTreeSet::new(),
        undo: None,
        previous_fresh: BTreeSet::new(),
    };
    for (file, m) in files.iter().enumerate() {
        c.file = file;
        c.fresh.clear();
        for marker in &m.markers {
            if marker.reason.is_empty() {
                c.line = marker.line;
                c.finding(
                    "allow-without-reason",
                    format!(
                        "accepting {} needs a reason after the rule name",
                        marker.rule
                    ),
                )
            }
        }
        for (line, s) in &m.statements {
            c.line = *line;
            c.visit(s).map_err(|e| format!("{}:{line}: {e}", m.path))?;
        }
        if c.undo.is_some() {
            return Err(format!("{}: unfinished transaction", m.path));
        }
    }
    if options.require_rls {
        for (name, table) in &c.report.catalog {
            if let Some((file, line)) = table.origin
                && !table.rls
                && !matches_name(name, &options.exempt)
            {
                c.report.findings.push(Finding {
                    file,
                    line,
                    rule: "MISSING_RLS_ENABLE",
                    message: format!("{name}: enable row-level security"),
                    reason: None,
                });
            }
        }
    }
    c.report.findings.sort_by_key(|f| (f.file, f.line));
    for f in &mut c.report.findings {
        let m = &files[f.file];
        if m.markers.is_empty() || f.rule == "allow-without-reason" {
            continue;
        }
        let mut first = f.line;
        while first > 1 && m.comments.binary_search(&(first - 1)).is_ok() {
            first -= 1
        }
        if let Some(marker) = m.markers.iter().find(|v| {
            (first..=f.line).contains(&v.line)
                && !v.reason.is_empty()
                && (v.rule == f.rule || v.rule.strip_prefix("guard/") == Some(f.rule))
        }) {
            f.reason = Some(marker.reason.clone());
        }
    }
    Ok(c.report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{lexer, parser};

    fn migration(sql: &str) -> Migration {
        let lexed = lexer::lex(sql).unwrap();
        Migration {
            path: "change.sql".into(),
            statements: lexed
                .statements
                .into_iter()
                .map(|(line, tokens)| (line, parser::parse(&tokens).unwrap()))
                .collect(),
            comments: lexed.comments,
            markers: lexed.markers,
        }
    }

    #[test]
    fn rollback_restores_prior_file() {
        let files = [
            migration("CREATE TABLE app.t(k int PRIMARY KEY); CREATE POLICY p ON app.t;"),
            migration(
                "BEGIN; DROP POLICY p ON app.t; ALTER TABLE app.t DROP k, ENABLE ROW LEVEL SECURITY; ROLLBACK;",
            ),
        ];
        let r = check(
            &files,
            &Options {
                require_rls: true,
                ..Options::default()
            },
        )
        .unwrap();
        let table = r.catalog.values().next().unwrap();
        assert_eq!(table.columns, ["k"]);
        assert_eq!(table.policies, ["p"]);
        assert_eq!(table.constraints.len(), 1);
        assert_eq!(r.findings[0].rule, "MISSING_RLS_ENABLE");
        assert_eq!(r.findings[0].file, 0);
    }

    #[test]
    fn an_altered_policy_stays_and_a_renamed_one_is_known_by_its_new_name() {
        let files = [
            migration(
                "CREATE TABLE app.t(k int PRIMARY KEY); CREATE POLICY p ON app.t; CREATE POLICY q ON app.t;",
            ),
            migration(
                "ALTER POLICY p ON app.t USING (k = 1); ALTER POLICY p ON app.t RENAME TO r;",
            ),
            migration("BEGIN; ALTER POLICY q ON app.t RENAME TO s; ROLLBACK;"),
        ];
        let r = check(&files, &Options::default()).unwrap();
        assert_eq!(r.catalog.values().next().unwrap().policies, ["r", "q"]);
        assert!(r.findings.is_empty());
    }

    #[test]
    fn policy_and_constraint_lifecycle() {
        let migration = migration(
            "CREATE TABLE t (x int PRIMARY KEY, y text);
            CREATE POLICY p ON t; DROP POLICY p ON t;
            ALTER TABLE t RENAME COLUMN x TO k;
            ALTER TABLE t DROP k, ADD CONSTRAINT len CHECK (length(y)>0) NOT VALID;
            ALTER TABLE t VALIDATE CONSTRAINT len;",
        );
        let r = check(&[migration], &Options::default()).unwrap();
        let table = r.catalog.values().next().unwrap();
        assert_eq!(table.columns, ["y"]);
        assert_eq!(table.constraints.len(), 1);
        assert!(table.constraints[0].valid);
        assert!(table.policies.is_empty());
    }

    #[test]
    fn suppression_and_line_endings() {
        let m = migration("-- sql-safety: allow LOCK_TABLE_EXCLUSIVE planned\rLOCK t;\r\nLOCK x;");
        let r = check(&[m], &Options::default()).unwrap();
        assert_eq!(r.findings.len(), 2);
        assert_eq!(r.findings[0].reason.as_deref(), Some("planned"));
        assert_eq!(r.findings[1].line, 3);
        assert!(r.findings[1].reason.is_none());
    }

    #[test]
    fn protected_and_transaction_state() {
        let m = migration(
            "BEGIN; CREATE INDEX CONCURRENTLY ix ON x(k); COMMIT; DELETE FROM sessions WHERE TRUE; DELETE FROM sessions WHERE k=5;",
        );
        let r = check(&[m], &Options::default()).unwrap();
        assert_eq!(
            r.findings.iter().map(|f| f.rule).collect::<Vec<_>>(),
            ["NO_TX_AROUND_CONCURRENTLY", "PROTECTED_TABLE_MUTATION"]
        );
    }
}
