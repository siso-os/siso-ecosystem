// Bounded RFC 1951/1952 decoder for compressed base64 runs.
const LIMIT: usize = 1 << 20;
struct Bits<'a> {
    data: &'a [u8],
    pos: usize,
}
impl Bits<'_> {
    fn take(&mut self, n: usize) -> Option<usize> {
        let mut v = 0;
        for i in 0..n {
            v |= (((self.data.get(self.pos / 8)? >> (self.pos % 8)) & 1) as usize) << i;
            self.pos += 1
        }
        Some(v)
    }
    fn align(&mut self) {
        self.pos = self.pos.next_multiple_of(8)
    }
}
struct Huffman {
    count: [usize; 16],
    symbols: Vec<usize>,
}
impl Huffman {
    fn new(lens: &[usize]) -> Option<Self> {
        let mut count = [0; 16];
        let mut symbols = Vec::new();
        let mut space = 1;
        for (len, n) in count.iter_mut().enumerate().skip(1) {
            for (sym, &l) in lens.iter().enumerate() {
                if l == len {
                    *n += 1;
                    symbols.push(sym)
                }
            }
            space = (space * 2usize).checked_sub(*n)?;
        }
        Some(Self { count, symbols })
    }
    fn read(&self, b: &mut Bits) -> Option<usize> {
        let mut code = 0;
        let mut index = 0;
        for &n in &self.count[1..] {
            code = 2 * code + b.take(1)?;
            if code < n {
                return self.symbols.get(index + code).copied();
            }
            code -= n;
            index += n
        }
        None
    }
}
fn tables(b: &mut Bits, kind: usize) -> Option<(Huffman, Huffman)> {
    if kind == 1 {
        let mut lengths = [8; 288];
        lengths[144..256].fill(9);
        lengths[256..280].fill(7);
        return Some((Huffman::new(&lengths)?, Huffman::new(&[5; 32])?));
    }
    if kind != 2 {
        return None;
    }
    let nl = b.take(5)? + 257;
    let nd = b.take(5)? + 1;
    let nc = b.take(4)? + 4;
    let mut keys = [0; 19];
    for &i in &[
        16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
    ][..nc]
    {
        keys[i] = b.take(3)?
    }
    let codes = Huffman::new(&keys)?;
    let mut lens = Vec::new();
    while lens.len() < nl + nd {
        let (v, n) = match codes.read(b)? {
            16 => (*lens.last()?, 3 + b.take(2)?),
            17 => (0, 3 + b.take(3)?),
            18 => (0, 11 + b.take(7)?),
            v => (v, 1),
        };
        lens.resize(lens.len() + n, v)
    }
    if lens.len() != nl + nd || lens[256] == 0 {
        return None;
    }
    Some((Huffman::new(&lens[..nl])?, Huffman::new(&lens[nl..])?))
}
fn inflate(b: &mut Bits, out: &mut Vec<u8>) -> Option<()> {
    let start = out.len();
    loop {
        let last = b.take(1)?;
        let kind = b.take(2)?;
        if kind == 0 {
            b.align();
            let n = b.take(16)?;
            if b.take(16)? ^ n != 65535 || out.len() + n > LIMIT {
                return None;
            }
            for _ in 0..n {
                out.push(b.take(8)? as u8)
            }
        } else {
            let (lit, dist) = tables(b, kind)?;
            loop {
                match lit.read(b)? {
                    256 => break,
                    c @ 0..=255 => out.push(c as u8),
                    c @ 257..=285 => {
                        let idx = c - 257;
                        let len = [
                            3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51,
                            59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
                        ][idx]
                            + b.take(if idx == 28 {
                                0
                            } else {
                                (idx / 4).saturating_sub(1)
                            })?;
                        let k = dist.read(b)?;
                        if k > 29 {
                            return None;
                        }
                        let bits = (k / 2).saturating_sub(1);
                        let d = if k < 4 {
                            k + 1
                        } else {
                            1 + ((2 + k % 2) << bits) + b.take(bits)?
                        };
                        if d > out.len() - start || out.len() + len > LIMIT {
                            return None;
                        }
                        for _ in 0..len {
                            out.push(out[out.len() - d])
                        }
                    }
                    _ => return None,
                }
                if out.len() > LIMIT {
                    return None;
                }
            }
        }
        if last == 1 {
            break;
        }
    }
    b.align();
    let mut crc = !0u32;
    for &v in &out[start..] {
        crc ^= v as u32;
        for _ in 0..8 {
            crc = (crc >> 1) ^ if crc & 1 != 0 { 0xedb88320 } else { 0 }
        }
    }
    if b.take(32)? as u32 != !crc || b.take(32)? != out.len() - start {
        return None;
    }
    Some(())
}
pub fn decode(data: &[u8]) -> Option<Vec<u8>> {
    let mut b = Bits { data, pos: 0 };
    let mut out = Vec::new();
    while b.pos < data.len() * 8 {
        if b.take(24)? != 0x088b1f {
            return None;
        }
        let flags = b.take(8)?;
        if flags > 31 {
            return None;
        }
        b.pos += 48;
        if flags & 4 != 0 {
            b.pos += 8 * b.take(16)?
        }
        for f in [8, 16] {
            if flags & f != 0 {
                while b.take(8)? != 0 {}
            }
        }
        if flags & 2 != 0 {
            b.pos += 16
        }
        inflate(&mut b, &mut out)?
    }
    Some(out)
}
