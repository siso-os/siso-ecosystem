//! What each top-level declaration of a file gives to others, and which
//! names it needs for that. Built from the syntax alone: no checker.
//!
//! A type goes from one file to another only through a declaration that some
//! identifier names. So the files that an edit can reach are the ones that
//! reach a changed declaration through names (`affected`).

use rustc_hash::{FxHashMap, FxHashSet, FxHasher};
use std::hash::Hasher;
use std::sync::Arc;
use ts_goport::prelude::*;

pub type FileId = u32;

/// The declaration that stands for the code outside the declarations.
pub const FLOW: &str = "\u{1}flow";

/// All exports of a module, or a whole namespace.
pub const ALL: &str = "*";

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum Ref {
    Local(Name),
    /// `a.b`, where `a` can be a namespace.
    Dot(Name, Name),
    /// An export of another file; `ALL` is all of them.
    Export(FileId, Name),
}

/// A part of a file that is checked alone: a statement at its top.
#[derive(Debug)]
pub struct Unit {
    pub uses: Box<[Ref]>,
}

#[derive(Clone, Default, Debug)]
pub struct Decl {
    /// The hash of the parts that say their type.
    pub declared: u64,
    /// The hash of the parts whose type the checker infers.
    pub inferred: u64,
    pub infers: bool,
    /// The printed type does not tell all of the inferred type.
    pub opaque: bool,
    pub refs: FxHashSet<Ref>,
}

#[derive(Default, Debug)]
pub struct FileGraph {
    pub decls: FxHashMap<Name, Decl>,
    pub imports: FxHashMap<Name, Ref>,
    pub exports: FxHashMap<Name, Ref>,
    pub stars: Vec<FileId>,
    /// What each statement names, bodies too.
    pub units: Vec<Unit>,
    /// The statements that are no declaration, and values that can narrow.
    pub flow: u64,
    /// Changes types for everyone: a script, or a global augmentation.
    pub global: bool,
    pub deps: FxHashSet<FileId>,
    /// Which file each import is.
    pub resolved: u64,
}

/// From a module specifier to a file of the program.
pub type Resolve<'a> = &'a dyn Fn(&str) -> Option<FileId>;

struct Walk<'a> {
    text: &'a str,
    resolve: Resolve<'a>,
    declared: FxHasher,
    inferred: FxHasher,
    /// Greater than 0 inside a part whose type is inferred.
    depth: u32,
    decl: Decl,
}

fn is_type_declaration(kind: SyntaxKind) -> bool {
    matches!(
        kind,
        SyntaxKind::ClassDeclaration
            | SyntaxKind::ClassExpression
            | SyntaxKind::InterfaceDeclaration
            | SyntaxKind::TypeAliasDeclaration
            | SyntaxKind::EnumDeclaration
    )
}

fn module_text(node: Node) -> Option<&'static str> {
    if node.is_nil() {
        return None;
    }
    let node = if node.kind() == SyntaxKind::LiteralType { node.literal() } else { node };
    is_string_literal_like(node).then(|| node.text())
}

impl<'a> Walk<'a> {
    fn new(text: &'a str, resolve: Resolve<'a>) -> Self {
        Walk {
            text,
            resolve,
            declared: FxHasher::default(),
            inferred: FxHasher::default(),
            depth: 0,
            decl: Decl::default(),
        }
    }

    fn eat(&mut self, from: i32, to: i32) {
        if from < to {
            let text = self.text[from as usize..to as usize].trim();
            let hasher = if self.depth > 0 { &mut self.inferred } else { &mut self.declared };
            hasher.write(text.as_bytes());
            hasher.write_u8(0xff);
        }
    }

    fn name(&mut self, name: Name) {
        self.decl.refs.insert(Ref::Local(name));
    }

    /// `left.right`.
    fn dot(&mut self, left: Node, right: Node) {
        if left.kind() == SyntaxKind::Identifier && right.kind() == SyntaxKind::Identifier {
            self.decl.refs.insert(Ref::Dot(left.text_name(), right.text_name()));
        } else {
            self.node(left);
        }
    }

    fn module(&mut self, specifier: &str, name: &str) {
        if let Some(file) = (self.resolve)(specifier) {
            let r = Ref::Export(file, name.into());
            self.decl.refs.insert(r);
        }
    }

    /// The names that an import or export statement asks its module for, and
    /// the ones it gives on.
    fn module_names(&mut self, s: Node) {
        let specifier = module_text(s.module_specifier());
        let is_import = s.kind() == SyntaxKind::ImportDeclaration;
        let clause = if is_import { s.import_clause() } else { s.export_clause() };
        if clause.is_nil() {
            if let Some(m) = specifier.filter(|_| !is_import) {
                self.module(m, ALL);
            }
            return;
        }
        if is_import && clause.name().is_some() {
            self.module(specifier.unwrap_or(""), "default");
        }
        let list = if is_import { clause.named_bindings() } else { clause };
        if list.is_nil()
            || matches!(list.kind(), SyntaxKind::NamespaceImport | SyntaxKind::NamespaceExport)
        {
            return;
        }
        for e in list.elements().iter() {
            let from = e.property_name();
            let from = if from.is_some() { from } else { e.name() };
            match specifier {
                Some(m) => self.module(m, from.text()),
                None => self.name(from.text_name()),
            }
        }
    }

    /// Hashes `node` and collects its names. `skip` is left out of both.
    fn node_without(&mut self, node: Node, skip: Node, inferred: Node) {
        let mut at = skip_trivia(self.text, node.pos());
        let mut children = Vec::new();
        node.for_each_child(|c| {
            children.push(c);
            false
        });
        children.sort_by_key(|c| c.pos());
        for c in children {
            if c.pos() < at && c.end() <= at {
                continue;
            }
            if c == skip {
                self.eat(at, c.pos());
                at = c.end();
            } else if c == inferred {
                self.eat(at, c.pos());
                self.decl.infers = true;
                self.depth += 1;
                self.node(c);
                self.eat(c.pos(), c.end());
                self.depth -= 1;
                at = c.end();
            } else if self.has_own_rule(c) {
                self.eat(at, c.pos());
                self.node(c);
                at = c.end();
            } else {
                self.node(c);
            }
        }
        self.eat(at, node.end());
    }

    /// A child whose text `node` hashes itself. Only the shape of a
    /// declaration has them; in an inferred part all text counts.
    fn has_own_rule(&self, node: Node) -> bool {
        self.depth == 0
            && matches!(
                node.kind(),
                SyntaxKind::MethodDeclaration
                    | SyntaxKind::GetAccessor
                    | SyntaxKind::SetAccessor
                    | SyntaxKind::Constructor
                    | SyntaxKind::PropertyDeclaration
                    | SyntaxKind::ClassStaticBlockDeclaration
            )
    }

    fn names_of_children(&mut self, node: Node, but: Node) {
        node.for_each_child(|c| {
            if c != but || c.kind() == SyntaxKind::ComputedPropertyName {
                self.node(c);
            }
            false
        });
    }

    fn node(&mut self, node: Node) {
        let kind = node.kind();
        if self.depth > 0 && is_type_declaration(kind) {
            self.decl.opaque = true;
        }
        if self.depth == 0 {
            match kind {
                SyntaxKind::MethodDeclaration | SyntaxKind::GetAccessor => {
                    let body = node.body();
                    if node.type_().is_some() {
                        self.node_without(node, body, Node::NIL);
                    } else {
                        self.node_without(node, Node::NIL, body);
                    }
                    return;
                }
                SyntaxKind::SetAccessor | SyntaxKind::Constructor => {
                    self.node_without(node, node.body(), Node::NIL);
                    return;
                }
                SyntaxKind::ClassStaticBlockDeclaration => return,
                SyntaxKind::PropertyDeclaration => {
                    let value = node.initializer();
                    if node.type_().is_some() {
                        self.node_without(node, value, Node::NIL);
                    } else {
                        self.node_without(node, Node::NIL, value);
                    }
                    return;
                }
                _ => {}
            }
        }
        match kind {
            SyntaxKind::Identifier => self.name(node.text_name()),
            SyntaxKind::PropertyAccessExpression => self.dot(node.expression(), node.name()),
            SyntaxKind::QualifiedName => self.dot(node.left(), node.right()),
            SyntaxKind::MetaProperty => {}
            SyntaxKind::PropertyAssignment
            | SyntaxKind::PropertySignature
            | SyntaxKind::PropertyDeclaration
            | SyntaxKind::MethodSignature
            | SyntaxKind::MethodDeclaration
            | SyntaxKind::GetAccessor
            | SyntaxKind::SetAccessor
            | SyntaxKind::EnumMember
            | SyntaxKind::NamedTupleMember => self.names_of_children(node, node.name()),
            SyntaxKind::BindingElement => self.names_of_children(node, node.property_name()),
            SyntaxKind::ImportType => {
                if let Some(specifier) = module_text(node.argument()) {
                    let mut first = node.qualifier();
                    while first.is_some() && first.kind() == SyntaxKind::QualifiedName {
                        first = first.left();
                    }
                    let name = if first.is_some() { first.text() } else { "*" };
                    self.module(specifier, name);
                }
                for argument in node.type_arguments().iter() {
                    self.node(argument);
                }
            }
            SyntaxKind::CallExpression if is_import_call(node) => {
                match node.arguments().first().and_then(module_text) {
                    Some(specifier) => self.module(specifier, "*"),
                    None => self.names_of_children(node, Node::NIL),
                }
            }
            _ => self.names_of_children(node, Node::NIL),
        }
    }
}

fn mix(a: u64, b: u64) -> u64 {
    (a.rotate_left(5) ^ b).wrapping_mul(0x9e37_79b9_7f4a_7c15)
}

/// The names that a declaration name or a binding pattern makes.
fn bound_names(name: Node, out: &mut Vec<&'static str>) {
    if name.is_nil() {
        return;
    }
    if name.kind() == SyntaxKind::Identifier {
        out.push(name.text());
        return;
    }
    name.for_each_child(|c| {
        if c.kind() == SyntaxKind::BindingElement {
            bound_names(c.name(), out);
        }
        false
    });
}

impl FileGraph {
    /// Merges another declaration of the same name (overloads, interfaces).
    fn add(&mut self, name: &str, d: Decl) {
        let own = self.decls.entry(Name::from(name)).or_default();
        own.declared = mix(own.declared, d.declared);
        own.inferred = mix(own.inferred, d.inferred);
        own.infers |= d.infers;
        own.opaque |= d.opaque;
        own.refs.extend(d.refs);
    }

    /// The names that code outside the declarations uses: it can narrow a
    /// value that an inferred type reads.
    fn flow_names(&mut self, node: Node, text: &str, resolve: Resolve) {
        let mut w = Walk::new(text, resolve);
        w.depth = 1;
        w.node(node);
        self.decls.entry(FLOW.into()).or_default().refs.extend(w.decl.refs);
    }

    fn eat_flow(&mut self, text: &str) {
        let mut h = FxHasher::default();
        h.write(text.as_bytes());
        self.flow = mix(self.flow, h.finish());
    }

    pub fn build(file: Node, resolve: Resolve) -> FileGraph {
        let info = source_file_info(file);
        let text = &*source_file_text(file);
        let mut g = FileGraph {
            global: info.external_module_indicator.is_nil()
                || !info.module_augmentations.is_empty()
                || !info.ambient_module_names.is_empty(),
            ..FileGraph::default()
        };
        for s in file.statements().iter() {
            let mut w = Walk::new(text, resolve);
            w.depth = 1;
            match s.kind() {
                // An import or export is checked again when its target changes.
                SyntaxKind::ImportDeclaration | SyntaxKind::ExportDeclaration => {
                    g.statement(s, text, resolve);
                    w.module_names(s);
                }
                _ => {
                    g.statement(s, text, resolve);
                    w.node(s);
                }
            }
            g.units.push(Unit { uses: w.decl.refs.into_iter().collect() });
        }
        if g.decls.contains_key(&Name::from(FLOW)) {
            for d in g.decls.values_mut().filter(|d| d.infers) {
                d.refs.insert(Ref::Local(FLOW.into()));
            }
        }
        for spec in info.imports.iter() {
            g.deps.extend(module_text(spec).and_then(resolve));
        }
        g
    }

    fn statement(&mut self, s: Node, text: &str, resolve: Resolve) {
        let own_text = || text[skip_trivia(text, s.pos()) as usize..s.end() as usize].trim_end();
        match s.kind() {
            SyntaxKind::ImportDeclaration => {
                let clause = s.import_clause();
                let to = module_text(s.module_specifier()).and_then(resolve);
                if clause.is_nil() {
                    return;
                }
                let mut put = |name: Node, export: &str| {
                    let to = to.map_or(Ref::Local("".into()), |f| Ref::Export(f, export.into()));
                    self.imports.insert(name.text().into(), to);
                };
                if clause.name().is_some() {
                    put(clause.name(), "default");
                }
                let bindings = clause.named_bindings();
                if bindings.is_some() {
                    if bindings.kind() == SyntaxKind::NamespaceImport {
                        put(bindings.name(), "*");
                    } else {
                        for e in bindings.elements().iter() {
                            let from = e.property_name();
                            let from = if from.is_some() { from } else { e.name() };
                            put(e.name(), from.text());
                        }
                    }
                }
            }
            SyntaxKind::ExportDeclaration => {
                let has_module = s.module_specifier().is_some();
                let to = module_text(s.module_specifier()).and_then(resolve);
                let clause = s.export_clause();
                if clause.is_nil() {
                    self.stars.extend(to);
                } else if clause.kind() == SyntaxKind::NamespaceExport {
                    if let Some(to) = to {
                        self.exports
                            .insert(clause.name().text().into(), Ref::Export(to, "*".into()));
                    }
                } else {
                    for e in clause.elements().iter() {
                        let from = e.property_name();
                        let from = if from.is_some() { from } else { e.name() };
                        let target = match (has_module, to) {
                            (true, Some(to)) => Ref::Export(to, from.text().into()),
                            (true, None) => Ref::Local("".into()),
                            _ => Ref::Local(from.text().into()),
                        };
                        self.exports.insert(e.name().text().into(), target);
                    }
                }
            }
            SyntaxKind::VariableStatement => {
                let exported = s.modifier_flags().intersects(ModifierFlags::EXPORT);
                // `const` or `let` and `declare` say something about the type.
                let list = s.declaration_list();
                let head = &text[skip_trivia(text, s.pos()) as usize..];
                let first = list.declarations().nodes().first().map_or(0, |d| d.pos());
                let head = &head[..(first - skip_trivia(text, s.pos())).max(0) as usize];
                for d in list.declarations().nodes().iter() {
                    let mut w = Walk::new(text, resolve);
                    w.declared.write(head.as_bytes());
                    let value = d.initializer();
                    if d.type_().is_some() {
                        w.node_without(d, value, Node::NIL);
                        if value.is_some() {
                            self.eat_flow(&text[value.pos() as usize..value.end() as usize]);
                            self.flow_names(value, text, resolve);
                        }
                    } else {
                        w.node_without(d, Node::NIL, value);
                    }
                    self.finish(w, d.name(), exported, false);
                }
            }
            SyntaxKind::FunctionDeclaration
            | SyntaxKind::ClassDeclaration
            | SyntaxKind::InterfaceDeclaration
            | SyntaxKind::TypeAliasDeclaration
            | SyntaxKind::EnumDeclaration
            | SyntaxKind::ModuleDeclaration
            | SyntaxKind::ImportEqualsDeclaration
            | SyntaxKind::ExportAssignment => {
                let flags = s.modifier_flags();
                let mut w = Walk::new(text, resolve);
                match s.kind() {
                    SyntaxKind::FunctionDeclaration if s.type_().is_some() => {
                        w.node_without(s, s.body(), Node::NIL);
                    }
                    SyntaxKind::FunctionDeclaration => w.node_without(s, Node::NIL, s.body()),
                    SyntaxKind::ExportAssignment => {
                        w.node_without(s, Node::NIL, s.expression());
                    }
                    SyntaxKind::ClassDeclaration => {
                        w.node_without(s, Node::NIL, Node::NIL);
                        // A field with neither type nor value gets its type
                        // from the constructor.
                        for m in s.members().iter() {
                            if m.kind() == SyntaxKind::PropertyDeclaration
                                && m.type_().is_nil()
                                && m.initializer().is_nil()
                            {
                                w.declared.write(own_text().as_bytes());
                                break;
                            }
                        }
                    }
                    _ => w.node_without(s, Node::NIL, Node::NIL),
                }
                let is_default = s.kind() == SyntaxKind::ExportAssignment
                    || flags.intersects(ModifierFlags::DEFAULT);
                let name = if s.kind() == SyntaxKind::ExportAssignment { Node::NIL } else { s.name() };
                self.finish(w, name, flags.intersects(ModifierFlags::EXPORT), is_default);
            }
            _ => {
                self.eat_flow(own_text());
                self.flow_names(s, text, resolve);
                // `f.x = ...` adds a member to the type of `f`.
                if s.kind() == SyntaxKind::ExpressionStatement {
                    let e = s.expression();
                    if e.kind() == SyntaxKind::BinaryExpression {
                        let mut left = e.left();
                        while matches!(
                            left.kind(),
                            SyntaxKind::PropertyAccessExpression | SyntaxKind::ElementAccessExpression
                        ) {
                            left = left.expression();
                        }
                        if left.kind() == SyntaxKind::Identifier && left != e.left() {
                            let mut w = Walk::new(text, resolve);
                            w.node_without(e, Node::NIL, Node::NIL);
                            self.finish(w, left, false, false);
                        }
                    }
                }
            }
        }
    }

    fn finish(&mut self, w: Walk, name: Node, exported: bool, is_default: bool) {
        let mut d = w.decl;
        d.declared = w.declared.finish();
        d.inferred = w.inferred.finish();
        let mut names = Vec::new();
        bound_names(name, &mut names);
        if is_default {
            let local = names.first().copied().unwrap_or("default");
            self.exports.insert("default".into(), Ref::Local(local.into()));
            if names.is_empty() {
                names.push("default");
            }
        }
        for n in names {
            if exported && !is_default {
                self.exports.insert(n.into(), Ref::Local(n.into()));
            }
            self.add(n, d.clone());
        }
    }
}

#[derive(Clone, Default)]
pub struct Graph {
    pub files: FxHashMap<FileId, Arc<FileGraph>>,
    pub importers: FxHashMap<FileId, FxHashSet<FileId>>,
}

/// What an edit of a file did to its declarations.
#[derive(Default, Debug)]
pub struct Diff {
    pub locals: Vec<Name>,
    /// These changed only where a type is inferred: ask the checker.
    pub doubts: Vec<Name>,
    pub exports: Vec<Name>,
    pub everything: bool,
}

pub fn diff(old: &FileGraph, new: &FileGraph) -> Diff {
    let mut d = Diff { everything: old.global != new.global, ..Diff::default() };
    let flow = old.flow != new.flow;
    for (name, o) in &old.decls {
        match new.decls.get(name) {
            Some(n) if n.declared == o.declared && n.infers == o.infers => {
                if n.infers && (n.inferred != o.inferred || flow) {
                    if n.inferred != o.inferred && (n.opaque || o.opaque) {
                        d.locals.push(name.clone());
                    } else {
                        d.doubts.push(name.clone());
                    }
                }
            }
            _ => d.locals.push(name.clone()),
        }
    }
    d.locals.extend(new.decls.keys().filter(|n| !old.decls.contains_key(*n)).cloned());
    for (name, o) in &old.imports {
        if new.imports.get(name) != Some(o) {
            d.locals.push(name.clone());
        }
    }
    d.locals.extend(new.imports.keys().filter(|n| !old.imports.contains_key(*n)).cloned());
    for (name, o) in &old.exports {
        if new.exports.get(name) != Some(o) {
            d.exports.push(name.clone());
        }
    }
    d.exports.extend(new.exports.keys().filter(|n| !old.exports.contains_key(*n)).cloned());
    if old.stars != new.stars {
        d.exports.push("*".into());
    }
    let same = d.locals.is_empty() && d.doubts.is_empty() && d.exports.is_empty() && !flow;
    d.everything |= new.global && !same;
    d
}

impl Graph {
    pub fn put(&mut self, id: FileId, g: FileGraph) {
        if let Some(old) = self.files.get(&id) {
            for d in &old.deps {
                if let Some(s) = self.importers.get_mut(d) {
                    s.remove(&id);
                }
            }
        }
        for d in &g.deps {
            self.importers.entry(*d).or_default().insert(id);
        }
        self.files.insert(id, Arc::new(g));
    }

    pub fn remove(&mut self, id: FileId) {
        self.put(id, FileGraph::default());
        self.files.remove(&id);
    }

    /// Every file that can see the change, and what of it changed there.
    pub fn affected(&self, changed: impl IntoIterator<Item = (FileId, Ref)>) -> Reached {
        // `Ref::Export` in the work list is an export of the file itself.
        let mut out: Reached = FxHashMap::default();
        let mut seen: FxHashSet<(FileId, Ref)> = FxHashSet::default();
        let mut todo: Vec<(FileId, Ref)> = changed.into_iter().collect();
        let all = Name::from(ALL);
        while let Some((f, r)) = todo.pop() {
            if !seen.insert((f, r)) {
                continue;
            }
            let Ref::Export(_, name) = r else {
                out.entry(f).or_default().insert(r);
                let Some(g) = self.files.get(&f) else { continue };
                for (n, d) in &g.decls {
                    if d.refs.iter().any(|x| is_hit(x, &r)) {
                        todo.push((f, Ref::Local(*n)));
                    }
                }
                for (n, x) in &g.exports {
                    let hit = match r {
                        // `export { ns }` gives the whole namespace.
                        Ref::Dot(ns, _) => *x == Ref::Local(ns),
                        _ => *x == r,
                    };
                    if hit {
                        todo.push((f, Ref::Export(f, *n)));
                    }
                }
                continue;
            };
            // The importers of the export `name` of `f`.
            for &i in self.importers.get(&f).into_iter().flatten() {
                let Some(g) = self.files.get(&i) else { continue };
                let hits = |x: &Ref| {
                    matches!(x, Ref::Export(to, n) if *to == f && (name == all || *n == name))
                };
                for (n, x) in &g.imports {
                    if hits(x) {
                        todo.push((i, Ref::Local(*n)));
                    } else if *x == Ref::Export(f, all) {
                        todo.push((i, Ref::Dot(*n, name)));
                    }
                }
                for (n, x) in &g.exports {
                    if hits(x) || *x == Ref::Export(f, all) {
                        todo.push((i, Ref::Export(i, *n)));
                    }
                }
                let hits = |x: &Ref| hits(x) || *x == Ref::Export(f, all);
                for (n, d) in &g.decls {
                    if d.refs.iter().any(hits) {
                        todo.push((i, Ref::Local(*n)));
                    }
                }
                if g.stars.contains(&f) && &*name != "default" {
                    todo.push((i, Ref::Export(i, name)));
                }
                out.entry(i).or_default().insert(Ref::Export(f, name));
            }
        }
        out
    }

    /// The statements of `file` that name something in `changed`.
    pub fn units(&self, file: FileId, changed: &FxHashSet<Ref>) -> Vec<usize> {
        let Some(g) = self.files.get(&file) else { return Vec::new() };
        let hit = |u: &Unit| u.uses.iter().any(|x| changed.iter().any(|r| is_hit(x, r)));
        (0..g.units.len()).filter(|&i| hit(&g.units[i])).collect()
    }
}

pub type Reached = FxHashMap<FileId, FxHashSet<Ref>>;

/// Whether a use `x` sees the change `r`.
fn is_hit(x: &Ref, r: &Ref) -> bool {
    match (x, r) {
        (Ref::Dot(a, _), Ref::Local(b)) | (Ref::Local(a), Ref::Dot(b, _)) => a == b,
        (Ref::Dot(a, m), Ref::Dot(b, n)) => a == b && (m == n || &**n == ALL),
        (Ref::Export(f, a), Ref::Export(g, b)) => {
            f == g && (a == b || &**a == ALL || &**b == ALL)
        }
        _ => x == r,
    }
}
