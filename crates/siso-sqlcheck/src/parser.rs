// Statement grammar for migration checks. Expressions and function bodies
// stay opaque except where a safety rule needs their top-level structure.
use crate::lexer::Token::{self, Group, Symbol};
type Parsed<T> = Result<T, &'static str>;

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Name {
    pub schema: String,
    pub table: String,
}
impl std::fmt::Display for Name {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}", self.schema, self.table)
    }
}
#[derive(Clone, Debug)]
pub struct Constraint {
    pub name: Option<String>,
    pub kind: &'static str,
    pub valid: bool,
    pub column: Option<String>,
}
#[derive(Debug)]
pub struct Column {
    pub name: String,
    pub unsafe_not_null: bool,
    pub constraints: Vec<Constraint>,
}
#[derive(Debug)]
pub enum Action {
    Add(Column),
    Constraint(Constraint),
    Validate(String),
    DropColumn(String),
    DropConstraint(String),
    ChangeType(String),
    RenameColumn(String, String),
    Rename(String),
    OtherChange,
    Rls(bool),
    NoForce,
    Safe,
}
#[derive(Debug)]
pub enum Statement {
    Begin,
    Commit(bool),
    Rollback(bool),
    Table {
        name: Name,
        temporary: bool,
        conditional: bool,
        definitions: Vec<Action>,
    },
    Alter(Name, Vec<Action>),
    Index {
        table: Name,
        concurrent: bool,
    },
    Drop {
        kind: String,
        names: Vec<Name>,
        concurrent: bool,
    },
    Truncate(Vec<Name>),
    Delete(Name, bool),
    Update(Name, Vec<String>, bool),
    Lock(Vec<Name>, bool),
    Grant {
        revoke: bool,
        public: bool,
        elevated: bool,
    },
    Policy(Name, String),
    /// The table, the policy, and its new name when it gets one.
    AlterPolicy(Name, String, Option<String>),
    DropPolicy(Name, String),
    With(Vec<Statement>),
    Other,
}

#[derive(Clone, Copy)]
struct Cursor<'a>(&'a [Token<'a>]);
impl<'a> Cursor<'a> {
    fn eat(&mut self, w: &str) -> bool {
        if self.0.first().is_some_and(|t| t.is(w)) {
            self.0 = &self.0[1..];
            true
        } else {
            false
        }
    }
    fn phrase(&mut self, words: &[&str]) -> bool {
        let mut trial = *self;
        if words.iter().all(|w| trial.eat(w)) {
            *self = trial;
            true
        } else {
            false
        }
    }
    fn need(&mut self, w: &str) -> Parsed<()> {
        self.eat(w).then_some(()).ok_or("missing required keyword")
    }
    fn symbol(&mut self, c: char) -> bool {
        if self.0.first() == Some(&Symbol(c)) {
            self.0 = &self.0[1..];
            true
        } else {
            false
        }
    }
    fn ident(&mut self) -> Parsed<String> {
        let name = match self.0.first() {
            Some(Token::Word(s)) => s.to_ascii_lowercase(),
            Some(Token::Quoted(s)) => s.replace("\"\"", "\""),
            _ => return Err("expected identifier"),
        };
        self.0 = &self.0[1..];
        Ok(name)
    }
    fn name(&mut self) -> Parsed<Name> {
        let first = self.ident()?;
        if self.symbol('.') {
            Ok(Name {
                schema: first,
                table: self.ident()?,
            })
        } else {
            Ok(Name {
                schema: "public".into(),
                table: first,
            })
        }
    }
    fn relation(&mut self) -> Parsed<Name> {
        self.eat("only");
        let n = self.name()?;
        self.symbol('*');
        Ok(n)
    }
    fn relations(&mut self) -> Parsed<Vec<Name>> {
        let mut names = vec![self.relation()?];
        while self.symbol(',') {
            names.push(self.relation()?)
        }
        Ok(names)
    }
    fn group(&mut self) -> Parsed<&'a [Token<'a>]> {
        if let Some((Group(g), rest)) = self.0.split_first() {
            self.0 = rest;
            Ok(g)
        } else {
            Err("expected parenthesized list")
        }
    }
    fn end(self) -> Parsed<()> {
        if self.0.is_empty() {
            Ok(())
        } else {
            Err("unexpected trailing tokens")
        }
    }
    fn present(self) -> Parsed<()> {
        if self.0.is_empty() {
            Err("incomplete clause")
        } else {
            Ok(())
        }
    }
    fn constraint(&mut self, inline: bool) -> Parsed<Option<Constraint>> {
        let name = if self.eat("constraint") {
            Some(self.ident()?)
        } else {
            None
        };
        let kind = if self.phrase(&["primary", "key"]) {
            "primary key"
        } else if self.eat("unique") {
            "unique"
        } else if self.eat("check") {
            "check"
        } else if self.phrase(&["foreign", "key"]) {
            "foreign key"
        } else if self.eat("exclude") {
            "exclude"
        } else if inline && self.eat("references") {
            "references"
        } else if inline && self.phrase(&["not", "null"]) {
            "not null"
        } else if name.is_some() {
            return Err("expected constraint kind");
        } else {
            return Ok(None);
        };
        if kind == "unique" && self.eat("nulls") {
            self.eat("not");
            self.need("distinct")?;
        }
        let needs_group = kind == "check"
            || (!inline && kind != "exclude" && !self.0.first().is_some_and(|t| t.is("using")));
        if needs_group && self.group()?.is_empty() {
            return Err("empty constraint");
        }
        if matches!(kind, "references" | "foreign key") {
            if kind == "foreign key" {
                self.need("references")?;
            }
            self.name()?;
            if matches!(self.0.first(), Some(Group(_))) && self.group()?.is_empty() {
                return Err("empty referenced key");
            }
        }
        let valid = !self
            .0
            .windows(2)
            .any(|p| p[0].is("not") && p[1].is("valid"));
        Ok(Some(Constraint {
            name,
            kind,
            valid,
            column: None,
        }))
    }
    fn definition(mut self, column_keyword: bool) -> Parsed<Action> {
        if !column_keyword && let Some(c) = self.constraint(false)? {
            return Ok(Action::Constraint(c));
        }
        let name = self.ident()?;
        let mut not_null = false;
        let mut safe_default = false;
        if self.0.first().is_none_or(|t| {
            t.ident().is_none()
                || [
                    "not",
                    "null",
                    "default",
                    "constraint",
                    "primary",
                    "unique",
                    "check",
                ]
                .iter()
                .any(|w| t.is(w))
        }) {
            return Err("expected column type");
        }
        self.0 = &self.0[1..];
        let mut constraints = Vec::new();
        while !self.0.is_empty() {
            if self.eat("default") {
                self.present()?;
                let end = self
                    .0
                    .iter()
                    .position(|t| {
                        [
                            "not",
                            "constraint",
                            "primary",
                            "unique",
                            "check",
                            "references",
                            "generated",
                        ]
                        .iter()
                        .any(|w| t.is(w))
                    })
                    .unwrap_or(self.0.len());
                if end == 0 {
                    return Err("empty default");
                }
                safe_default = constant(&self.0[..end]);
                self.0 = &self.0[end..];
            } else if let Some(mut c) = self.constraint(true)? {
                c.column = Some(name.clone());
                not_null |= matches!(c.kind, "not null" | "primary key");
                constraints.push(c);
            } else {
                self.0 = &self.0[1..]
            }
        }
        Ok(Action::Add(Column {
            name,
            unsafe_not_null: not_null && !safe_default,
            constraints,
        }))
    }
    fn action(mut self) -> Parsed<Action> {
        if self.eat("add") {
            let col = self.eat("column");
            self.phrase(&["if", "not", "exists"]);
            return self.definition(col);
        }
        let a = if self.eat("drop") {
            let constraint = self.eat("constraint");
            if !constraint {
                self.eat("column");
            }
            self.phrase(&["if", "exists"]);
            let name = self.ident()?;
            if !self.eat("cascade") {
                self.eat("restrict");
            }
            if constraint {
                Action::DropConstraint(name)
            } else {
                Action::DropColumn(name)
            }
        } else if self.eat("alter") {
            self.eat("column");
            let column = self.ident()?;
            if self.phrase(&["set", "data", "type"]) || self.eat("type") {
                self.ident()?;
                if self.0.last().is_some_and(|t| t.is("using")) {
                    return Err("empty USING clause");
                }
                return Ok(Action::ChangeType(column));
            }
            let set = self.eat("set");
            if set || self.eat("drop") {
                if self.eat("default") {
                    if set {
                        self.present()?;
                    } else {
                        self.end()?;
                    }
                } else {
                    self.need("not")?;
                    self.need("null")?;
                    self.end()?;
                }
                return Ok(Action::OtherChange);
            }
            return Err("expected column change");
        } else if self.eat("rename") {
            if self.eat("to") {
                Action::Rename(self.ident()?)
            } else {
                self.eat("column");
                let old = self.ident()?;
                self.need("to")?;
                Action::RenameColumn(old, self.ident()?)
            }
        } else if self.phrase(&["validate", "constraint"]) {
            Action::Validate(self.ident()?)
        } else if self.phrase(&["enable", "row", "level", "security"]) {
            Action::Rls(true)
        } else if self.phrase(&["disable", "row", "level", "security"]) {
            Action::Rls(false)
        } else if self.phrase(&["no", "force", "row", "level", "security"]) {
            Action::NoForce
        } else if self.phrase(&["force", "row", "level", "security"]) {
            Action::Safe
        } else if self.eat("enable") {
            // DISABLE TRIGGER is not read on purpose: it switches a guard off.
            if !self.eat("always") {
                self.eat("replica");
            }
            self.need("trigger")?;
            self.ident()?;
            Action::Safe
        } else if self.eat("set") {
            self.settings()?;
            Action::Safe
        } else {
            return Err("unsupported ALTER TABLE action");
        };
        self.end()?;
        Ok(a)
    }
    /// The query that fills a new table, read as any other statement: what it changes counts too.
    fn query(mut self, depth: usize) -> Parsed<Statement> {
        if self.eat("with") {
            self.settings()?;
        }
        if self.phrase(&["on", "commit"])
            && !(self.eat("drop")
                || self.phrase(&["delete", "rows"])
                || self.phrase(&["preserve", "rows"]))
        {
            return Err("invalid ON COMMIT");
        }
        self.need("as")?;
        if !["select", "with", "values"]
            .iter()
            .any(|w| self.0.first().is_some_and(|t| t.is(w)))
        {
            return Err("expected a query");
        }
        self.statement(depth + 1)
    }
    /// The storage settings of a table or a view, in brackets.
    fn settings(&mut self) -> Parsed<()> {
        if self.group()?.is_empty() {
            return Err("empty settings");
        }
        Ok(())
    }
    fn create(mut self, depth: usize) -> Parsed<Statement> {
        let temporary = self.eat("temp") || self.eat("temporary");
        self.eat("unlogged");
        if self.eat("table") {
            let conditional = self.phrase(&["if", "not", "exists"]);
            let name = self.name()?;
            if !matches!(self.0.first(), Some(Group(_))) {
                let made = Statement::Table {
                    name,
                    temporary,
                    conditional,
                    definitions: Vec::new(),
                };
                return Ok(Statement::With(vec![made, self.query(depth)?]));
            }
            let body = self.group()?;
            let mut definitions = Vec::new();
            if !body.is_empty() {
                for part in body.split(|t| *t == Symbol(',')) {
                    definitions.push(Cursor(part).definition(false)?);
                }
            }
            if !self.0.is_empty()
                && !["inherits", "partition", "using", "with", "on", "tablespace"]
                    .iter()
                    .any(|w| self.0[0].is(w))
            {
                return Err("unsupported CREATE TABLE suffix");
            }
            return Ok(Statement::Table {
                name,
                temporary,
                conditional,
                definitions,
            });
        }
        let unique = self.eat("unique");
        if self.eat("index") {
            let concurrent = self.eat("concurrently");
            let named = self.phrase(&["if", "not", "exists"]);
            if named || !self.eat("on") {
                self.ident()?;
                self.need("on")?;
            }
            let table = self.relation()?;
            if self.eat("using") {
                self.ident()?;
            }
            let keys = self.group()?;
            if keys.split(|t| *t == Symbol(',')).any(<[Token]>::is_empty) {
                return Err("missing index key");
            }
            if self.eat("include") && self.group()?.is_empty() {
                return Err("empty index INCLUDE");
            }
            if self.eat("nulls") {
                self.eat("not");
                self.need("distinct")?;
            }
            if self.eat("with") {
                self.group()?;
            }
            if self.eat("tablespace") {
                self.ident()?;
            }
            if self.eat("where") {
                self.present()?;
            } else {
                self.end()?;
            }
            return Ok(Statement::Index { table, concurrent });
        }
        if unique || temporary {
            return Err("expected table or index");
        }
        if self.eat("policy") {
            let policy = self.ident()?;
            self.need("on")?;
            let name = self.name()?;
            if self.eat("as") && !(self.eat("restrictive") || self.eat("permissive")) {
                return Err("invalid policy mode");
            }
            if self.eat("for")
                && !["all", "select", "insert", "update", "delete"]
                    .iter()
                    .any(|w| self.eat(w))
            {
                return Err("invalid policy command");
            }
            self.policy_rule()?;
            return Ok(Statement::Policy(name, policy));
        }
        let replaced = self.phrase(&["or", "replace"]);
        let kind = self.ident()?;
        self.present()?;
        match kind.as_str() {
            "function" | "procedure" => {
                self.name()?;
                self.group()?;
                if !self
                    .0
                    .windows(2)
                    .any(|p| p[0].is("as") && matches!(p[1], Token::Literal | Token::One))
                {
                    return Err("expected quoted routine body");
                }
            }
            "constraint" if !replaced => {
                self.need("trigger")?;
                self.present()?;
            }
            "trigger" | "extension" | "schema" | "type" | "view" | "sequence" | "materialized"
            | "domain" | "role" | "database" => {}
            _ => return Err("unsupported CREATE statement"),
        }
        Ok(Statement::Other)
    }
    /// Who a policy is for and what it lets through: the same words end CREATE POLICY and ALTER POLICY.
    fn policy_rule(mut self) -> Parsed<()> {
        if self.eat("to") {
            self.ident()?;
            while self.symbol(',') {
                self.ident()?;
            }
        }
        if self.eat("using") && self.group()?.is_empty() {
            return Err("empty policy expression");
        }
        if self.phrase(&["with", "check"]) && self.group()?.is_empty() {
            return Err("empty policy check");
        }
        self.end()
    }
    fn alter_policy(mut self) -> Parsed<Statement> {
        let policy = self.ident()?;
        self.need("on")?;
        let table = self.name()?;
        if self.phrase(&["rename", "to"]) {
            let renamed = self.ident()?;
            self.end()?;
            return Ok(Statement::AlterPolicy(table, policy, Some(renamed)));
        }
        // PostgreSQL takes an ALTER POLICY that changes nothing; here it is a line somebody did not finish.
        self.present()?;
        self.policy_rule()?;
        Ok(Statement::AlterPolicy(table, policy, None))
    }
    /// ALTER TYPE .. ADD VALUE. Any other change to a type is not read: it can rewrite a table.
    fn new_value(mut self) -> Parsed<Statement> {
        self.name()?;
        self.need("add")?;
        self.need("value")?;
        self.phrase(&["if", "not", "exists"]);
        self.literal()?;
        if self.eat("before") || self.eat("after") {
            self.literal()?;
        }
        self.end()?;
        Ok(Statement::Other)
    }
    /// ALTER SEQUENCE .. OWNED BY a column. A new start or step is not read.
    fn owned_sequence(mut self) -> Parsed<Statement> {
        self.phrase(&["if", "exists"]);
        self.name()?;
        self.need("owned")?;
        self.need("by")?;
        self.name()?;
        if self.symbol('.') {
            self.ident()?;
        }
        self.end()?;
        Ok(Statement::Other)
    }
    fn literal(&mut self) -> Parsed<()> {
        match self.0.first() {
            Some(Token::Literal | Token::One) => {
                self.0 = &self.0[1..];
                Ok(())
            }
            _ => Err("expected a quoted value"),
        }
    }
    fn drop_stmt(mut self) -> Parsed<Statement> {
        self.eat("foreign");
        self.eat("materialized");
        let kind = self.ident()?;
        if !matches!(
            kind.as_str(),
            "table"
                | "view"
                | "schema"
                | "database"
                | "function"
                | "procedure"
                | "routine"
                | "index"
                | "sequence"
                | "type"
                | "owned"
                | "extension"
                | "policy"
                | "trigger"
                | "rule"
                | "domain"
                | "role"
                | "user"
        ) {
            return Err("unsupported DROP statement");
        }
        let concurrent = kind == "index" && self.eat("concurrently");
        self.phrase(&["if", "exists"]);
        if kind == "policy" {
            let policy = self.ident()?;
            self.need("on")?;
            let table = self.name()?;
            if !self.eat("cascade") {
                self.eat("restrict");
            }
            self.end()?;
            return Ok(Statement::DropPolicy(table, policy));
        }
        if kind == "owned" {
            self.need("by")?;
        }
        let mut names = Vec::new();
        loop {
            names.push(self.name()?);
            if matches!(kind.as_str(), "function" | "procedure" | "routine")
                && matches!(self.0.first(), Some(Group(_)))
            {
                self.group()?;
            }
            if matches!(kind.as_str(), "trigger" | "rule") {
                self.need("on")?;
                self.name()?;
            }
            if !self.symbol(',') {
                break;
            }
        }
        if !self.eat("cascade") {
            self.eat("restrict");
        }
        self.end()?;
        Ok(Statement::Drop {
            kind,
            names,
            concurrent,
        })
    }
    fn privilege(mut self, revoke: bool) -> Parsed<Statement> {
        let split = if revoke { "from" } else { "to" };
        let at = self
            .0
            .iter()
            .position(|t| t.is(split))
            .ok_or("missing grantee clause")?;
        let head = &self.0[..at];
        if head.is_empty() || head.last().is_some_and(|t| t.is("on")) {
            return Err("invalid privilege");
        }
        self.0 = &self.0[at + 1..];
        let mut public = false;
        loop {
            self.eat("group");
            public |= self.0.first().is_some_and(|t| t.is("public"));
            self.ident()?;
            if !self.symbol(',') {
                break;
            }
        }
        let elevated = self.phrase(&["with", "grant", "option"])
            || self.phrase(&["with", "admin", "option"])
            || (!head.iter().any(|t| t.is("on")) && head.iter().any(|t| t.is("superuser")));
        if self.phrase(&["granted", "by"]) {
            self.ident()?;
        }
        if revoke && !self.eat("cascade") {
            self.eat("restrict");
        }
        self.end()?;
        Ok(Statement::Grant {
            revoke,
            public,
            elevated,
        })
    }
    fn lock(mut self) -> Parsed<Statement> {
        self.eat("table");
        let tables = self.relations()?;
        let exclusive = if self.eat("in") {
            let mode = self
                .0
                .iter()
                .position(|t| t.is("mode"))
                .ok_or("missing lock mode")?;
            let value = match &self.0[..mode] {
                [e] if e.is("exclusive") => true,
                [a, e] if a.is("access") && e.is("exclusive") => true,
                [s, r, e] if s.is("share") && r.is("row") && e.is("exclusive") => true,
                [s] if s.is("share") => false,
                [a, b]
                    if (a.is("access") || a.is("row")) && b.is("share")
                        || a.is("row") && b.is("exclusive") =>
                {
                    false
                }
                [s, u, e] if s.is("share") && u.is("update") && e.is("exclusive") => false,
                _ => return Err("invalid lock mode"),
            };
            self.0 = &self.0[mode + 1..];
            value
        } else {
            true
        };
        self.eat("nowait");
        self.end()?;
        Ok(Statement::Lock(tables, exclusive))
    }
    fn mutation(mut self, update: bool) -> Parsed<Statement> {
        if !update {
            self.need("from")?;
        }
        let name = self.relation()?;
        if self.eat("as")
            || self.0.first().is_some_and(|t| {
                !["where", "returning", "set", "using"]
                    .iter()
                    .any(|w| t.is(w))
            })
        {
            self.ident()?;
        }
        let mut columns = Vec::new();
        if update {
            self.need("set")?;
            let end = self
                .0
                .iter()
                .position(|t| t.is("where") || t.is("returning") || t.is("from"))
                .unwrap_or(self.0.len());
            for set in self.0[..end].split(|t| *t == Symbol(',')) {
                let mut assignment = Cursor(set);
                if matches!(set.first(), Some(Group(_))) {
                    for col in assignment.group()?.split(|t| *t == Symbol(',')) {
                        columns.push(Cursor(col).ident()?);
                    }
                } else {
                    columns.push(assignment.ident()?);
                }
                if !assignment.symbol('=') {
                    return Err("expected assignment");
                }
                assignment.present()?;
            }
            self.0 = &self.0[end..];
        }
        if self.eat(if update { "from" } else { "using" }) {
            let end = self
                .0
                .iter()
                .position(|t| t.is("where") || t.is("returning"))
                .unwrap_or(self.0.len());
            if end == 0 {
                return Err("missing source relation");
            }
            self.0 = &self.0[end..];
        }
        let scoped = if self.eat("where") {
            let end = self
                .0
                .iter()
                .position(|t| t.is("returning"))
                .unwrap_or(self.0.len());
            if end == 0 {
                return Err("empty WHERE");
            }
            let all = tautology(&self.0[..end]);
            self.0 = &self.0[end..];
            !all
        } else {
            false
        };
        if self.eat("returning") {
            self.present()?
        } else {
            self.end()?
        }
        Ok(if update {
            Statement::Update(name, columns, scoped)
        } else {
            Statement::Delete(name, scoped)
        })
    }
    fn statement(mut self, depth: usize) -> Parsed<Statement> {
        if depth > 64 {
            return Err("too many nested queries");
        }
        if self.eat("with") {
            self.eat("recursive");
            let mut queries = Vec::new();
            loop {
                self.ident()?;
                if matches!(self.0.first(), Some(Group(_))) {
                    self.group()?;
                }
                self.need("as")?;
                if self.eat("not") {
                    self.need("materialized")?;
                } else {
                    self.eat("materialized");
                }
                queries.push(Cursor(self.group()?).statement(depth + 1)?);
                if !self.symbol(',') {
                    break;
                }
            }
            queries.push(self.statement(depth + 1)?);
            return Ok(Statement::With(queries));
        }
        if self.eat("begin") || self.phrase(&["start", "transaction"]) {
            if !self.eat("transaction") {
                self.eat("work");
            }
            while !self.0.is_empty() {
                if self.phrase(&["isolation", "level"]) {
                    if !(self.eat("serializable")
                        || self.phrase(&["read", "committed"])
                        || self.phrase(&["read", "uncommitted"])
                        || self.phrase(&["repeatable", "read"]))
                    {
                        return Err("invalid isolation level");
                    }
                } else if !(self.phrase(&["read", "only"])
                    || self.phrase(&["read", "write"])
                    || self.eat("deferrable")
                    || self.phrase(&["not", "deferrable"]))
                {
                    return Err("invalid BEGIN");
                }
                self.symbol(',');
            }
            return Ok(Statement::Begin);
        }
        let commit = self.eat("commit") || self.eat("end");
        if commit || self.eat("rollback") || self.eat("abort") {
            if !self.eat("transaction") {
                self.eat("work");
            }
            let chain = if self.eat("and") {
                let chain = !self.eat("no");
                self.need("chain")?;
                chain
            } else {
                false
            };
            self.end()?;
            return Ok(if commit {
                Statement::Commit(chain)
            } else {
                Statement::Rollback(chain)
            });
        }
        if self.eat("create") {
            return self.create(depth);
        }
        if self.eat("drop") {
            return self.drop_stmt();
        }
        if self.eat("alter") {
            if self.phrase(&["default", "privileges"]) {
                let at = self
                    .0
                    .iter()
                    .position(|t| t.is("grant") || t.is("revoke"))
                    .ok_or("expected grant or revoke")?;
                return Cursor(&self.0[at + 1..]).privilege(self.0[at].is("revoke"));
            }
            if self.eat("policy") {
                return self.alter_policy();
            }
            if self.eat("type") {
                return self.new_value();
            }
            if self.eat("sequence") {
                return self.owned_sequence();
            }
            if self.eat("view") {
                self.phrase(&["if", "exists"]);
                self.name()?;
                self.need("set")?;
                self.settings()?;
                self.end()?;
                return Ok(Statement::Other);
            }
            self.eat("foreign");
            self.need("table")?;
            self.phrase(&["if", "exists"]);
            let table = self.relation()?;
            let actions = self
                .0
                .split(|t| *t == Symbol(','))
                .map(|part| Cursor(part).action())
                .collect::<Parsed<_>>()?;
            return Ok(Statement::Alter(table, actions));
        }
        if self.eat("truncate") {
            self.eat("table");
            let tables = self.relations()?;
            if self.eat("restart") || self.eat("continue") {
                self.need("identity")?;
            }
            if !self.eat("cascade") {
                self.eat("restrict");
            }
            self.end()?;
            return Ok(Statement::Truncate(tables));
        }
        if self.eat("delete") {
            return self.mutation(false);
        }
        if self.eat("update") {
            return self.mutation(true);
        }
        if self.eat("lock") {
            return self.lock();
        }
        if self.eat("grant") {
            return self.privilege(false);
        }
        if self.eat("revoke") {
            return self.privilege(true);
        }
        if self.eat("do") {
            if self.eat("language") {
                self.ident()?;
            }
            if !matches!(self.0.first(), Some(Token::Literal | Token::One)) {
                return Err("expected DO body");
            }
            self.0 = &self.0[1..];
            if self.eat("language") {
                self.ident()?;
            }
            self.end()?;
            return Ok(Statement::Other);
        }
        if [
            "select", "insert", "values", "set", "reset", "comment", "analyze", "vacuum", "show",
        ]
        .iter()
        .any(|w| self.eat(w))
        {
            self.present()?;
            return Ok(Statement::Other);
        }
        Err("unsupported statement")
    }
}

// Prove constant defaults conservatively. Calls of unknown volatility are
// unsafe. PostgreSQL's transaction timestamps are stable within a statement.
fn constant(expr: &[Token]) -> bool {
    match expr {
        [Token::Literal | Token::One] => true,
        [Group(g)] => constant(g),
        [t] => [
            "true",
            "false",
            "current_timestamp",
            "current_date",
            "current_time",
            "localtimestamp",
            "localtime",
        ]
        .iter()
        .any(|w| t.is(w)),
        [t, Group(g)] => t.is("now") && g.is_empty(),
        [Symbol('+' | '-'), rest @ ..] if !matches!(rest.first(), Some(Symbol('+' | '-'))) => {
            constant(rest)
        }
        [v, Symbol(':'), Symbol(':'), ty, ..] if ty.ident().is_some() => {
            constant(std::slice::from_ref(v))
                && expr[4..]
                    .iter()
                    .all(|t| t.ident().is_some() || matches!(t, Symbol('.') | Token::Array(_)))
        }
        [
            Token::Literal | Token::One,
            Symbol('.'),
            Token::Literal | Token::One,
        ] => true,
        _ => false,
    }
}
fn tautology(expr: &[Token]) -> bool {
    expr.split(|t| t.is("or")).any(|part| match part {
        [Group(g)] => tautology(g),
        [t] => t.is("true"),
        [a, b] => a.is("not") && b.is("false"),
        [Token::One, Symbol('='), Token::One] => true,
        _ => false,
    })
}
pub fn parse(tokens: &[Token]) -> Parsed<Statement> {
    Cursor(tokens).statement(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn stmt(s: &str) -> Parsed<Statement> {
        parse(&crate::lexer::lex(s).unwrap().statements[0].1)
    }
    #[test]
    fn broken_migrations() {
        for s in [
            "BEGIN x",
            "ALTER TABLE t",
            "ALTER TABLE t DROP",
            "CREATE INDEX ON t ()",
            "CREATE TABLE x(a int,)",
            "DELETE FROM x WHERE",
            "LOCK TABLE x IN FAST MODE",
            "GRANT SELECT ON t TO",
            "DROP TABLE x,",
            "unknown x",
        ] {
            assert!(stmt(s).is_err(), "{s}")
        }
    }
    #[test]
    fn structure() {
        let Statement::Alter(name,actions)=stmt(r#"ALTER TABLE ONLY app."T" ADD a numeric(9,2) DEFAULT 1 NOT NULL, ADD CONSTRAINT c CHECK (a IN (1,2)) NOT VALID"#).unwrap() else {panic!()};
        assert_eq!(name.table, "T");
        assert!(matches!(
            actions.as_slice(),
            [
                Action::Add(Column {
                    unsafe_not_null: false,
                    ..
                }),
                Action::Constraint(Constraint { valid: false, .. })
            ]
        ));
    }
    #[test]
    fn scopes() {
        for s in ["true", "(NOT FALSE)", "(1=1) OR x", "x OR '1'='1'"] {
            assert!(matches!(
                stmt(&format!("DELETE FROM t WHERE {s} RETURNING id")),
                Ok(Statement::Delete(_, false))
            ))
        }
        assert!(matches!(
            stmt("DELETE FROM t USING (SELECT x FROM y WHERE z) q"),
            Ok(Statement::Delete(_, false))
        ));
    }
    #[test]
    fn statements_that_valid_migrations_use() {
        for good in [
            "ALTER TYPE app.state ADD VALUE IF NOT EXISTS 'closed'",
            "ALTER TYPE state ADD VALUE 'closed' BEFORE 'open'",
            "ALTER SEQUENCE app.code_seq OWNED BY app.invoices.code",
            "ALTER SEQUENCE code_seq OWNED BY NONE",
            "ALTER VIEW app.recent SET (security_invoker = true)",
        ] {
            assert!(matches!(stmt(good), Ok(Statement::Other)), "{good}")
        }
        for good in [
            "ALTER TABLE t ENABLE ALWAYS TRIGGER checked",
            "ALTER TABLE t ENABLE TRIGGER checked",
            "ALTER TABLE t SET (fillfactor = 70)",
        ] {
            assert!(matches!(stmt(good), Ok(Statement::Alter(_, _))), "{good}")
        }
        assert!(stmt("CREATE TABLE t (a int, b int, UNIQUE NULLS NOT DISTINCT (a, b))").is_ok());
        for bad in [
            "ALTER TYPE state ADD VALUE",
            "ALTER TYPE state RENAME VALUE 'a' TO 'b'",
            "ALTER TYPE state ALTER ATTRIBUTE a TYPE text",
            "ALTER SEQUENCE code_seq OWNED BY",
            "ALTER SEQUENCE code_seq RESTART",
            "ALTER VIEW recent SET ()",
            "ALTER VIEW recent RENAME TO old",
            "ALTER TABLE t ENABLE ALWAYS TRIGGER",
            "ALTER TABLE t DISABLE TRIGGER checked",
            "ALTER TABLE t SET ()",
            "ALTER TABLE t SET UNLOGGED",
            "CREATE TABLE t (a int, UNIQUE NULLS (a))",
        ] {
            assert!(stmt(bad).is_err(), "{bad}")
        }
    }
    #[test]
    fn a_table_made_from_a_query_is_a_table_and_its_query_is_read() {
        for good in [
            "CREATE TEMP TABLE t ON COMMIT DROP AS SELECT 1",
            "CREATE TABLE t WITH (fillfactor = 70) AS VALUES (1)",
            "CREATE TEMP TABLE t ON COMMIT DROP AS WITH q AS (SELECT 1) SELECT x FROM q",
        ] {
            let Ok(Statement::With(parts)) = stmt(good) else {
                panic!("{good}")
            };
            assert!(matches!(parts[0], Statement::Table { .. }), "{good}")
        }
        let Ok(Statement::With(parts)) =
            stmt("CREATE TABLE t AS WITH gone AS (DELETE FROM x RETURNING id) SELECT id FROM gone")
        else {
            panic!()
        };
        assert!(
            matches!(&parts[1], Statement::With(q) if matches!(q[0], Statement::Delete(_, false)))
        );
        for bad in [
            "CREATE TABLE t",
            "CREATE TABLE t AS",
            "CREATE TABLE t AS nonsense",
            "CREATE TABLE t AS DELETE FROM x",
            "CREATE TEMP TABLE t ON COMMIT AS SELECT 1",
        ] {
            assert!(stmt(bad).is_err(), "{bad}")
        }
    }
    #[test]
    fn alter_policy() {
        for good in [
            "ALTER POLICY seen ON app.t USING (owner = (select app.me())) WITH CHECK (owner = (select app.me()))",
            "ALTER POLICY seen ON app.t TO reader, public",
            "ALTER POLICY seen ON app.t WITH CHECK (true)",
        ] {
            let Ok(Statement::AlterPolicy(table, policy, None)) = stmt(good) else {
                panic!("{good}")
            };
            assert_eq!(
                (table.to_string().as_str(), policy.as_str()),
                ("app.t", "seen")
            );
        }
        assert!(matches!(
            stmt("ALTER POLICY seen ON app.t RENAME TO read"),
            Ok(Statement::AlterPolicy(_, _, Some(new))) if new == "read"
        ));
        for bad in [
            "ALTER POLICY seen",
            "ALTER POLICY seen ON app.t",
            "ALTER POLICY seen ON app.t USING ()",
            "ALTER POLICY seen ON app.t WITH CHECK ()",
            "ALTER POLICY seen ON app.t USING (true) nonsense",
            "ALTER POLICY seen ON app.t FOR SELECT USING (true)",
            "ALTER POLICY seen ON app.t RENAME TO",
            "ALTER POLICY seen ON app.t RENAME TO read USING (true)",
        ] {
            assert!(stmt(bad).is_err(), "{bad}")
        }
    }
    #[test]
    fn create_constraint_trigger() {
        assert!(matches!(
            stmt("CREATE CONSTRAINT TRIGGER t_check AFTER INSERT ON app.events DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.fn_check()"),
            Ok(Statement::Other)
        ));
        for bad in [
            "CREATE CONSTRAINT TRIGGER",
            "CREATE CONSTRAINT bogus x",
            "CREATE OR REPLACE CONSTRAINT TRIGGER t_check AFTER INSERT ON app.events FOR EACH ROW EXECUTE FUNCTION app.fn_check()",
        ] {
            assert!(stmt(bad).is_err(), "{bad}");
        }
    }
}
