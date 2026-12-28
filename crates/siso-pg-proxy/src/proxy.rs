// SPDX-License-Identifier: MIT
//! One trusted test worker, one upstream. RESET is serialized with whole queries
//! and is refused between extended-protocol messages until Sync.
use crate::{
    sql::{Action, Kind, batch},
    wire::{self, READY},
};
use std::{
    io::{BufRead, BufReader, Error, Read, Result, Write},
    net::{TcpListener, TcpStream},
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};

const START: &str = "BEGIN; SAVEPOINT siso_slot";
// ROLLBACK TO retains its target. Release it before recreating the slot to
// bound subtransaction depth. Prepared statements outlive rollback.
const RESET: &str = "ROLLBACK TO SAVEPOINT siso_slot; RELEASE SAVEPOINT siso_slot; DEALLOCATE ALL; SELECT pg_catalog.pg_advisory_unlock_all(); SAVEPOINT siso_slot";

#[derive(Default)]
struct Extended {
    pending: bool,
    discard: bool,
    // Transaction statements and their portals must be unnamed. Ordinary
    // parameterized queries can use both named and unnamed statements.
    parsed: Option<Action>,
    bound: Option<Action>,
}

struct Slot {
    pg: BufReader<TcpStream>,
    state: u8,
    depth: usize,
    ext: Extended,
    times: Vec<u128>,
}

type Shared = Arc<Mutex<Slot>>;

fn status(data: &[u8], failed: bool) -> Result<u8> {
    match (data, failed) {
        (b"T", false) => Ok(b'T'),
        (b"E", true) => Ok(b'E'),
        _ => Err(Error::other(
            "poisoned: lost outer transaction or unexpected ReadyForQuery",
        )),
    }
}

impl Slot {
    fn internal(&mut self, sql: &str) -> Result<()> {
        wire::query(self.pg.get_mut(), sql)?;
        let mut failed = false;
        loop {
            let (tag, data) = wire::read(&mut self.pg)?;
            match tag {
                b'E' => failed = true,
                READY => {
                    self.state = status(&data, failed)?;
                    if failed {
                        return Err(Error::other("internal transaction failed"));
                    }
                    return Ok(());
                }
                _ => {}
            }
        }
    }

    fn reset(&mut self) -> Result<u128> {
        if self.state != b'T' {
            return Err(Error::other("poisoned: backend is not in T state"));
        }
        if self.ext.pending {
            return Err(Error::other("Sync required before RESET"));
        }
        let start = Instant::now();
        self.state = b'!';
        self.internal(RESET)?;
        self.depth = 0;
        self.ext = Extended::default();
        let us = start.elapsed().as_micros();
        self.times.push(us);
        Ok(us)
    }

    fn stats(&self) -> String {
        let mut times = self.times.clone();
        let n = times.len();
        let avg = times.iter().sum::<u128>() as f64 / n.max(1) as f64;
        let p95 = if n == 0 {
            0
        } else {
            *times.select_nth_unstable((95 * n).div_ceil(100) - 1).1
        };
        format!(
            r#"{{"resets":{n},"avg_us":{avg:.2},"p95_us":{p95},"tx_depth":{},"state":"{}"}}"#,
            self.depth, self.state as char
        )
    }

    fn ready(&self, client: &mut TcpStream) -> Result<()> {
        wire::send(client, READY, &[self.state])
    }

    fn simple(&mut self, client: &mut TcpStream, data: &[u8]) -> Result<()> {
        let (sql, tail) = wire::string(data)?;
        if !tail.is_empty() {
            return Err(Error::other("trailing query bytes"));
        }
        let stmts = match batch(sql) {
            Ok(v) => v,
            Err(e) => {
                wire::reject(client, &e.to_string())?;
                return self.ready(client);
            }
        };
        self.ext = Extended::default();
        for stmt in stmts {
            let action = Action {
                kind: stmt.kind,
                depth: self.depth,
            };
            wire::query(self.pg.get_mut(), &action.rewrite(stmt.sql))?;
            let mut failed = false;
            loop {
                let (tag, body) = wire::read(&mut self.pg)?;
                match tag {
                    READY => {
                        self.state = status(&body, failed)?;
                        break;
                    }
                    b'E' => failed = true,
                    b'C' => {
                        if let Some(cmd) = action.completed(&mut self.depth) {
                            wire::send(client, tag, cmd)?;
                            continue;
                        }
                    }
                    b'G' | b'H' | b'W' => return Err(Error::other("COPY disabled")),
                    _ => {}
                }
                wire::send(client, tag, &body)?;
            }
            if failed {
                break;
            }
            if action.kind == Kind::Rollback && action.depth > 0 {
                self.internal(&format!("RELEASE SAVEPOINT siso_tx_{}", action.depth))?;
            }
        }
        self.ready(client)
    }

    fn prepare(&mut self, data: &mut Vec<u8>) -> Result<()> {
        let (name, rest) = wire::string(data)?;
        let (sql, types) = wire::string(rest)?;
        let stmts = batch(sql)?;
        let [stmt] = stmts.as_slice() else {
            return Err(Error::other("Parse requires one statement"));
        };
        if name.is_empty() {
            self.ext.parsed = None
        }
        if stmt.kind != Kind::Plain {
            if !name.is_empty() {
                return Err(Error::other("named transaction control disabled"));
            }
            let action = Action {
                kind: stmt.kind,
                depth: self.depth,
            };
            let mut buf = format!("\0{}\0", action.rewrite(sql)).into_bytes();
            buf.extend_from_slice(types);
            *data = buf;
            self.ext.parsed = Some(action);
        }
        Ok(())
    }

    fn inspect(&mut self, tag: u8, data: &mut Vec<u8>) -> Result<Option<Action>> {
        match tag {
            b'P' => self.prepare(data)?,
            b'B' => {
                let (portal, rest) = wire::string(data)?;
                let (name, _) = wire::string(rest)?;
                let action = if name.is_empty() {
                    self.ext.parsed
                } else {
                    None
                };
                if portal.is_empty() {
                    self.ext.bound = action
                } else if action.is_some() {
                    return Err(Error::other("named transaction portal disabled"));
                }
            }
            b'E' if wire::string(data)?.0.is_empty() => {
                if self.ext.bound.is_some_and(|a| a.depth != self.depth) {
                    return Err(Error::other("stale transaction depth"));
                }
                return Ok(self.ext.bound);
            }
            _ => {}
        }
        Ok(None)
    }

    fn extended(&mut self, client: &mut TcpStream, tag: u8, mut data: Vec<u8>) -> Result<()> {
        if tag == b'H' {
            return Ok(());
        } // Every operation below already flushes.
        if self.ext.discard && tag != b'S' {
            return Ok(());
        }
        self.ext.pending = true;
        let action = match self.inspect(tag, &mut data) {
            Ok(action) => action,
            Err(e) => {
                self.ext.discard = true;
                return wire::reject(client, &e.to_string());
            }
        };
        let mut request = Vec::new();
        wire::send(&mut request, tag, &data)?;
        if tag != b'S' {
            wire::send(&mut request, b'H', &[])?
        }
        self.pg.get_mut().write_all(&request)?;
        loop {
            let (reply, mut body) = wire::read(&mut self.pg)?;
            if reply == READY {
                if tag != b'S' {
                    return Err(Error::other("unexpected ReadyForQuery"));
                }
                self.state = status(&body, body == b"E")?;
                self.ext.pending = false;
                self.ext.discard = false;
                return self.ready(client);
            }
            if reply == b'E' {
                self.ext.discard = true
            }
            if matches!(reply, b'G' | b'H' | b'W') {
                return Err(Error::other("COPY disabled"));
            }
            if reply == b'C'
                && let Some(cmd) = action.and_then(|a| a.completed(&mut self.depth))
            {
                body = cmd.to_vec()
            }
            wire::send(client, reply, &body)?;
            if tag != b'S'
                && matches!(
                    reply,
                    b'1' | b'2' | b'3' | b'T' | b'n' | b'C' | b'I' | b's' | b'E'
                )
            {
                return Ok(());
            }
        }
    }

    fn dispatch(&mut self, client: &mut TcpStream, tag: u8, data: Vec<u8>) -> Result<()> {
        match tag {
            b'Q' if !self.ext.pending => self.simple(client, &data),
            b'P' | b'B' | b'D' | b'E' | b'C' | b'H' | b'S' => self.extended(client, tag, data),
            _ => Err(Error::other("unsupported message or missing Sync")),
        }
    }
}

fn session(
    client: &mut TcpStream,
    shared: &Shared,
    welcome: &[u8],
    db: &str,
    user: &str,
) -> Result<()> {
    client.set_nodelay(true)?;
    wire::frontend(client, db, user)?;
    {
        let slot = shared.lock().unwrap();
        if slot.state != b'T' {
            return Err(Error::other("backend unavailable"));
        }
        client.write_all(welcome)?;
        slot.ready(client)?;
    }
    let mut reader = BufReader::new(client.try_clone()?);
    loop {
        let (tag, data) = wire::read(&mut reader)?;
        if tag == b'X' {
            return Ok(());
        }
        let mut slot = shared.lock().unwrap();
        if slot.state == b'!' {
            return Err(Error::other("poisoned backend"));
        }
        if let Err(e) = slot.dispatch(client, tag, data) {
            slot.state = b'!';
            return Err(e);
        }
    }
}

fn control(mut stream: TcpStream, shared: Shared) -> Result<()> {
    stream.set_nodelay(true)?;
    let mut reader = BufReader::new(stream.try_clone()?);
    loop {
        let mut line = String::new();
        if reader.by_ref().take(64).read_line(&mut line)? == 0 || !line.ends_with('\n') {
            return Ok(());
        }
        let answer = match line.trim() {
            "RESET" => match shared.lock().unwrap().reset() {
                Ok(us) => format!("OK {us}"),
                Err(e) => format!("ERR {e}"),
            },
            "STATS" => shared.lock().unwrap().stats(),
            "SHUTDOWN" => {
                writeln!(stream, "OK")?;
                std::process::exit(0)
            }
            _ => "ERR unknown command".into(),
        };
        writeln!(stream, "{answer}")?;
    }
}

pub fn serve(upstream: &str, listen: &str, control_addr: &str, db: &str, user: &str) -> Result<()> {
    let clients = TcpListener::bind(listen)?;
    let controls = TcpListener::bind(control_addr)?;
    let mut pg = TcpStream::connect(upstream)?;
    for addr in [
        clients.local_addr()?,
        controls.local_addr()?,
        pg.peer_addr()?,
    ] {
        if !addr.ip().is_loopback() {
            return Err(Error::other("loopback only"));
        }
    }
    pg.set_nodelay(true)?;
    pg.set_read_timeout(Some(Duration::from_secs(30)))?;
    let welcome = wire::upstream(&mut pg, db, user)?;
    let mut slot = Slot {
        pg: BufReader::new(pg),
        state: b'I',
        depth: 0,
        ext: Extended::default(),
        times: Vec::new(),
    };
    slot.internal(START)?;
    let shared = Arc::new(Mutex::new(slot));
    println!("READY {} {}", clients.local_addr()?, controls.local_addr()?);
    let backend = shared.clone();
    thread::spawn(move || {
        for stream in controls.incoming().flatten() {
            let state = backend.clone();
            thread::spawn(move || {
                let _ = control(stream, state);
            });
        }
    });
    for client in clients.incoming() {
        let mut client = client?;
        if let Err(e) = session(&mut client, &shared, &welcome, db, user) {
            let _ = wire::reject(&mut client, &e.to_string());
        }
        let mut slot = shared.lock().unwrap();
        if slot.ext.pending {
            slot.state = b'!'
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn poison_detection() {
        assert_eq!(status(b"T", false).unwrap(), b'T');
        assert_eq!(status(b"E", true).unwrap(), b'E');
        for state in [b"I".as_slice(), b"", b"TT", b"E", b"?"] {
            assert!(status(state, false).is_err());
        }
        assert!(status(b"T", true).is_err());
    }
}
