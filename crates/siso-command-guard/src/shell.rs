//! The part of the shell's grammar that needs no running: words, quotes, `;` `&&` `||` `|` `&`, groups, comments, redirects,
//! and variables, which stand for the value the command itself gave them or else for their own name, as in shell-normalize.ts.
//! `None` for the rest: substitutions, heredocs, brace lists, and any expansion with an operator.

use std::collections::HashMap;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Word {
    pub text: String,
    /// Some of it was in quotes, so the shell does not expand it as a glob.
    pub quoted: bool,
    /// How much of its start was typed bare: a name and `=` there make it an assignment.
    bare: usize,
}

impl Word {
    /// The name and value of `NAME=value`.
    fn assignment(&self) -> Option<(&str, &str)> {
        let (name, value) = self.text.split_once('=')?;
        let head = |c: char| c.is_ascii_alphabetic() || c == '_';
        let named = name.starts_with(head) && name.chars().all(|c| head(c) || c.is_ascii_digit());
        (named && name.len() < self.bare).then_some((name, value))
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Cmd {
    pub words: Vec<Word>,
    /// Files it writes or reads through a redirect. A copy of a file descriptor (`2>&1`) is none.
    pub files: Vec<Word>,
    /// `NAME=value` before the command.
    pub assigns: Vec<(String, String)>,
    /// Variables it names whose value comes from the environment.
    pub refs: Vec<String>,
}

/// Words that only introduce the command after them.
const LEADS: &[&str] = &["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "!", "{", "}", "time"];

/// `>&` copies a descriptor and every other redirect names a file.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Redirect {
    File,
    Descriptor,
}

#[derive(Default)]
struct Lexer {
    cmds: Vec<Cmd>,
    cur: Cmd,
    word: Option<Word>,
    pending: Option<Redirect>,
    vars: HashMap<String, String>,
}

impl Lexer {
    fn push(&mut self, c: char, quoted: bool) {
        let w = self.word.get_or_insert_default();
        if !quoted && !w.quoted && w.bare == w.text.len() {
            w.bare += c.len_utf8();
        }
        w.text.push(c);
        w.quoted |= quoted;
    }

    /// `$NAME`. Text with a space would make several words of an unquoted one, and no text none at all.
    fn expand(&mut self, name: &str, quoted: bool) -> Option<()> {
        let text = match self.vars.get(name) {
            Some(value) => value.clone(),
            None => {
                self.cur.refs.push(name.to_string());
                format!("${name}")
            }
        };
        if !quoted && (text.is_empty() || text.contains([' ', '\t', '\n'])) {
            return None;
        }
        let w = self.word.get_or_insert_default();
        w.quoted = true;
        w.text.push_str(&text);
        Some(())
    }

    fn end_word(&mut self) -> Option<()> {
        let Some(w) = self.word.take() else {
            return Some(());
        };
        match self.pending.take() {
            None => self.cur.words.push(w),
            Some(Redirect::File) => self.cur.files.push(w),
            Some(Redirect::Descriptor) => {
                if w.text.is_empty() || !w.text.bytes().all(|b| b.is_ascii_digit()) {
                    return None;
                }
            }
        }
        Some(())
    }

    fn end_cmd(&mut self) -> Option<()> {
        self.end_word()?;
        if self.pending.is_some() {
            return None;
        }
        let mut done = std::mem::take(&mut self.cur);
        let leads = done.words.iter().take_while(|w| !w.quoted && LEADS.contains(&w.text.as_str())).count();
        done.words.drain(..leads);
        let named = done.words.iter().map_while(Word::assignment).map(|(k, v)| (k.to_string(), v.to_string()));
        done.assigns = named.collect();
        done.words.drain(..done.assigns.len());
        if done.words.is_empty() {
            self.vars.extend(done.assigns.iter().cloned());
        }
        if !done.assigns.is_empty() || !done.words.is_empty() || !done.files.is_empty() {
            self.cmds.push(done);
        }
        Some(())
    }

    /// `2` in `2>file` is a descriptor, not a word.
    fn redirect(&mut self, kind: Redirect) -> Option<()> {
        if self.word.as_ref().is_some_and(|w| !w.quoted && w.text.bytes().all(|b| b.is_ascii_digit())) {
            self.word = None;
        }
        self.end_word()?;
        if self.pending.is_some() {
            return None;
        }
        self.pending = Some(kind);
        Some(())
    }
}

/// The name after `$`: `NAME`, `{NAME}` or `?`.
fn variable(it: &mut std::iter::Peekable<std::str::Chars<'_>>) -> Option<String> {
    if it.next_if_eq(&'?').is_some() {
        return Some("?".to_string());
    }
    let braced = it.next_if_eq(&'{').is_some();
    let mut name = String::new();
    while let Some(c) = it.next_if(|c| c.is_ascii_alphanumeric() || *c == '_') {
        name.push(c);
    }
    let whole = !name.is_empty() && !name.starts_with(|c: char| c.is_ascii_digit());
    (whole && (!braced || it.next() == Some('}'))).then_some(name)
}

pub fn split(src: &str) -> Option<Vec<Cmd>> {
    let mut lx = Lexer::default();
    let mut it = src.chars().peekable();
    while let Some(c) = it.next() {
        match c {
            ' ' | '\t' => lx.end_word()?,
            '\n' | ';' => {
                lx.end_cmd()?;
                if c == ';' && it.peek() == Some(&';') {
                    return None;
                }
            }
            '|' => {
                lx.end_cmd()?;
                let _ = it.next_if(|n| matches!(n, '|' | '&'));
            }
            '&' if it.peek() == Some(&'>') => {
                it.next();
                let _ = it.next_if_eq(&'>');
                lx.end_word()?;
                lx.redirect(Redirect::File)?;
            }
            '&' => {
                lx.end_cmd()?;
                let _ = it.next_if_eq(&'&');
            }
            '>' => {
                let kind = if it.next_if_eq(&'&').is_some() { Redirect::Descriptor } else { Redirect::File };
                if kind == Redirect::File {
                    let _ = it.next_if(|n| matches!(n, '>' | '|'));
                }
                lx.redirect(kind)?;
            }
            '<' => {
                if matches!(it.peek(), Some('<' | '&' | '>' | '(')) {
                    return None;
                }
                lx.redirect(Redirect::File)?;
            }
            '#' if lx.word.is_none() => while it.next_if(|n| *n != '\n').is_some() {},
            '\'' => {
                lx.word.get_or_insert_default().quoted = true;
                loop {
                    match it.next()? {
                        '\'' => break,
                        q => lx.push(q, true),
                    }
                }
            }
            '"' => {
                lx.word.get_or_insert_default().quoted = true;
                loop {
                    match it.next()? {
                        '"' => break,
                        '`' => return None,
                        '$' => {
                            let name = variable(&mut it)?;
                            lx.expand(&name, true)?;
                        }
                        '\\' => match it.next()? {
                            '\n' => {}
                            e @ ('$' | '`' | '"' | '\\') => lx.push(e, true),
                            other => {
                                lx.push('\\', true);
                                lx.push(other, true);
                            }
                        },
                        q => lx.push(q, true),
                    }
                }
            }
            '$' => {
                let name = variable(&mut it)?;
                lx.expand(&name, false)?;
            }
            '\\' => match it.next()? {
                '\n' => {}
                d => lx.push(d, true),
            },
            '(' | ')' => lx.end_cmd()?,
            // A group stands alone; in a word a brace may open a list.
            '{' | '}' if lx.word.is_none() && it.peek().is_none_or(|n| " \t\n;&|)".contains(*n)) => lx.push(c, false),
            '`' | '{' | '}' => return None,
            c if c.is_control() => return None,
            c => lx.push(c, false),
        }
    }
    lx.end_cmd()?;
    Some(lx.cmds)
}
