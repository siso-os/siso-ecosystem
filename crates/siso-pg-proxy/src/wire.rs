// SPDX-License-Identifier: MIT
//! PG v3, local trust auth only. Never expose the backend cancellation key.
use std::io::{self, Error, Read, Result, Write};

pub const READY: u8 = b'Z';
const V3: u32 = 196608;
const SSL: u32 = 80877103;
const GSS: u32 = 80877104;

fn body(r: &mut impl Read, max: u32) -> Result<Vec<u8>> {
    let mut head = [0; 4];
    r.read_exact(&mut head)?;
    let len = u32::from_be_bytes(head);
    if !(4..=max).contains(&len) {
        return Err(Error::other("invalid PG frame length"));
    }
    let mut data = vec![0; (len - 4) as usize];
    r.read_exact(&mut data)?;
    Ok(data)
}

pub fn read(r: &mut impl Read) -> Result<(u8, Vec<u8>)> {
    let mut tag = [0];
    r.read_exact(&mut tag)?;
    Ok((tag[0], body(r, 64 * 1024 * 1024)?))
}

pub fn send(w: &mut impl Write, tag: u8, data: &[u8]) -> Result<()> {
    let mut buf = Vec::with_capacity(data.len() + 5);
    if tag != 0 {
        buf.push(tag)
    }
    buf.extend_from_slice(&((data.len() + 4) as u32).to_be_bytes());
    buf.extend_from_slice(data);
    w.write_all(&buf)
}

pub fn string(data: &[u8]) -> Result<(&str, &[u8])> {
    let end = data
        .iter()
        .position(|&v| v == 0)
        .ok_or_else(|| Error::other("missing PG string terminator"))?;
    let s = std::str::from_utf8(&data[..end]).map_err(|_| Error::other("UTF8 required"))?;
    Ok((s, &data[end + 1..]))
}

pub fn query(w: &mut impl Write, sql: &str) -> Result<()> {
    send(w, b'Q', format!("{sql}\0").as_bytes())
}

pub fn reject(w: &mut impl Write, msg: &str) -> Result<()> {
    send(
        w,
        b'E',
        format!("SERROR\0C0A000\0Mpg-proxy: {msg}\0\0").as_bytes(),
    )
}

pub fn frontend(s: &mut (impl Read + Write), db: &str, user: &str) -> Result<()> {
    loop {
        let packet = body(s, 10000)?;
        let Some((version, mut params)) = packet.split_first_chunk::<4>() else {
            return Err(Error::other("short startup"));
        };
        match u32::from_be_bytes(*version) {
            SSL | GSS if params.is_empty() => {
                s.write_all(b"N")?;
                continue;
            }
            V3 => {}
            _ => return Err(Error::other("PG v3 required")),
        }
        let (mut u, mut d) = (None, None);
        while params != [0] {
            let (key, rest) = string(params)?;
            let (val, rest) = string(rest)?;
            match key {
                "user" => u = Some(val),
                "database" => d = Some(val),
                "options" if !val.is_empty() => {
                    return Err(Error::other("startup options disabled"));
                }
                _ => {}
            }
            params = rest;
        }
        if u != Some(user) || d.or(u) != Some(db) {
            return Err(Error::other("wrong proxy user or database"));
        }
        return Ok(());
    }
}

pub fn upstream(s: &mut (impl Read + Write), db: &str, user: &str) -> io::Result<Vec<u8>> {
    let mut packet = V3.to_be_bytes().to_vec();
    packet.extend_from_slice(
        format!("user\0{user}\0database\0{db}\0client_encoding\0UTF8\0\0").as_bytes(),
    );
    send(s, 0, &packet)?;
    let mut welcome = Vec::new();
    let mut auth = false;
    loop {
        let (tag, data) = read(s)?;
        match tag {
            b'R' if data == [0; 4] => auth = true,
            b'S' => {}
            b'K' | b'N' => continue,
            READY if auth && data == b"I" => return Ok(welcome),
            _ => {
                return Err(Error::other(
                    "upstream startup failed, expected trust auth and idle backend",
                ));
            }
        }
        send(&mut welcome, tag, &data)?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn framing_and_limits() -> Result<()> {
        let mut buf = Vec::new();
        query(&mut buf, "BEGIN")?;
        send(&mut buf, READY, b"T")?;
        let mut stream = buf.as_slice();
        assert_eq!(read(&mut stream)?, (b'Q', b"BEGIN\0".to_vec()));
        assert_eq!(read(&mut stream)?, (READY, b"T".to_vec()));
        for mut bad in [
            b"Q\0\0\0\x03".as_slice(),
            b"Q\xff\xff\xff\xff",
            b"Z\0\0\0\x05",
        ] {
            assert!(read(&mut bad).is_err());
        }
        Ok(())
    }
}
