//! Zero-dependency native core for `packages/ui-verify/pixel-diff.ts`:
//! - `dominant_share`: run-length-collapsed open-addressed RGBA frequency counter (non-vacuity guard).
//! - `diff_images`: exact IEEE-754 parity with `pixel-diff.ts` (YIQ delta, Vysniauskas AA, bbox, heatmap),
//!   always computing vacuity BEFORE any identical-image fast path so blank screens never silently pass.
//! - `crc32`: slice-by-8 ISO-HDLC PNG CRC-32.
//! - `unfilter_to_rgba` / `filter_rgba`: PNG row filters 0..=4 (fixed or adaptive minimum-sum-of-absolutes)
//!   and colour-type conversion (0, 2, 3, 4, 6 -> RGBA).

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BBox {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

#[derive(Clone, Debug, PartialEq)]
pub struct DiffOutput {
    pub baseline_share: f64,
    pub candidate_share: f64,
    pub raw_mismatched: u32,
    pub perceptual_mismatched: u32,
    pub antialiased: u32,
    pub bbox: Option<BBox>,
    pub heatmap: Vec<u8>,
}

/// Fast open-addressed u32 -> u32 table where count == 0 denotes an empty slot.
struct ColorTable {
    entries: Vec<(u32, u32)>,
    used: usize,
    mask: usize,
}

impl ColorTable {
    fn with_capacity(cap_pow2: usize) -> Self {
        let cap = cap_pow2.max(16).next_power_of_two();
        Self {
            entries: vec![(0, 0); cap],
            used: 0,
            mask: cap - 1,
        }
    }

    #[inline(always)]
    fn hash(key: u32) -> usize {
        // Fibonacci / Murmur-style avalanche for packed RGBA u32.
        let mut x = key;
        x ^= x >> 16;
        x = x.wrapping_mul(0x7feb_352d);
        x ^= x >> 15;
        x = x.wrapping_mul(0x846c_a68b);
        x ^= x >> 16;
        x as usize
    }

    #[inline(always)]
    fn add(&mut self, key: u32, count: u32) -> u32 {
        if self.used * 2 >= self.entries.len() {
            self.grow();
        }
        let mut idx = Self::hash(key) & self.mask;
        loop {
            let slot = &mut self.entries[idx];
            if slot.1 == 0 {
                slot.0 = key;
                slot.1 = count;
                self.used += 1;
                return count;
            }
            if slot.0 == key {
                slot.1 += count;
                return slot.1;
            }
            idx = (idx + 1) & self.mask;
        }
    }

    #[cold]
    fn grow(&mut self) {
        let new_cap = self.entries.len() * 2;
        let new_mask = new_cap - 1;
        let mut next = vec![(0u32, 0u32); new_cap];
        for &(k, c) in &self.entries {
            if c == 0 {
                continue;
            }
            let mut idx = Self::hash(k) & new_mask;
            while next[idx].1 != 0 {
                idx = (idx + 1) & new_mask;
            }
            next[idx] = (k, c);
        }
        self.entries = next;
        self.mask = new_mask;
    }
}

/// Counts the most common RGBA colour in `rgba` using run-length collapsing + open-addressed hashing.
/// Returns `(top_count, total_pixels, share)`.
pub fn dominant_share(rgba: &[u8], width: u32, height: u32) -> (u32, u32, f64) {
    let total = width.saturating_mul(height);
    if total == 0 {
        return (0, 0, 1.0);
    }
    let expected = (total as usize).saturating_mul(4);
    let slice = &rgba[..expected.min(rgba.len())];
    let (pxs, _) = slice.as_chunks::<4>();
    let mut chunks = pxs.iter();
    let Some(first) = chunks.next() else {
        return (0, total, 1.0);
    };
    let mut run_key = u32::from_be_bytes(*first);
    let mut run_len: u32 = 1;
    let mut top: u32 = 1;
    let mut table: Option<ColorTable> = None;

    for px in chunks {
        let key = u32::from_be_bytes(*px);
        if key == run_key {
            run_len += 1;
        } else {
            let tbl = table.get_or_insert_with(|| ColorTable::with_capacity(4096));
            let n = tbl.add(run_key, run_len);
            if n > top {
                top = n;
            }
            run_key = key;
            run_len = 1;
        }
    }

    if let Some(tbl) = table.as_mut() {
        let n = tbl.add(run_key, run_len);
        if n > top {
            top = n;
        }
    } else {
        // Entire image was a single colour.
        top = run_len;
    }

    (top, total, f64::from(top) / f64::from(total))
}

#[inline(always)]
fn rgb2y(r: f64, g: f64, b: f64) -> f64 {
    r * 0.298_895_31 + g * 0.586_622_47 + b * 0.114_482_23
}

#[inline(always)]
fn rgb2i(r: f64, g: f64, b: f64) -> f64 {
    r * 0.595_977_99 - g * 0.274_176_1 - b * 0.321_801_89
}

#[inline(always)]
fn rgb2q(r: f64, g: f64, b: f64) -> f64 {
    r * 0.211_470_17 - g * 0.522_617_11 + b * 0.311_146_94
}

#[inline(always)]
fn blend(c: f64, a: f64) -> f64 {
    255.0 + (c - 255.0) * a
}

#[inline(always)]
fn grey_byte(r: u8, g: u8, b: u8, a: u8) -> u8 {
    let g_val = blend(
        rgb2y(f64::from(r), f64::from(g), f64::from(b)),
        0.1 * (f64::from(a) / 255.0),
    );
    // Matches ECMA-262 ToUint8 for Uint8Array assignment (truncates toward zero, masked to 0xff).
    (g_val.trunc() as i32 & 0xff) as u8
}

#[inline(always)]
fn color_delta(a: &[u8], b: &[u8], k: usize, m: usize, y_only: bool) -> f64 {
    let (r1b, g1b, b1b, a1b) = (a[k], a[k + 1], a[k + 2], a[k + 3]);
    let (r2b, g2b, b2b, a2b) = (b[m], b[m + 1], b[m + 2], b[m + 3]);
    if a1b == a2b && r1b == r2b && g1b == g2b && b1b == b2b {
        return 0.0;
    }
    let (mut r1, mut g1, mut b1) = (f64::from(r1b), f64::from(g1b), f64::from(b1b));
    let (mut r2, mut g2, mut b2) = (f64::from(r2b), f64::from(g2b), f64::from(b2b));
    if a1b < 255 {
        let f = f64::from(a1b) / 255.0;
        r1 = blend(r1, f);
        g1 = blend(g1, f);
        b1 = blend(b1, f);
    }
    if a2b < 255 {
        let f = f64::from(a2b) / 255.0;
        r2 = blend(r2, f);
        g2 = blend(g2, f);
        b2 = blend(b2, f);
    }
    let y1 = rgb2y(r1, g1, b1);
    let y2 = rgb2y(r2, g2, b2);
    let y = y1 - y2;
    if y_only {
        return y;
    }
    let i = rgb2i(r1, g1, b1) - rgb2i(r2, g2, b2);
    let q = rgb2q(r1, g1, b1) - rgb2q(r2, g2, b2);
    let delta = 0.5053 * y * y + 0.299 * i * i + 0.1957 * q * q;
    if y1 > y2 { -delta } else { delta }
}

#[inline]
fn has_many_siblings(d: &[u8], x1: usize, y1: usize, w: usize, h: usize) -> bool {
    let x0 = x1.saturating_sub(1);
    let y0 = y1.saturating_sub(1);
    let x2 = (x1 + 1).min(w - 1);
    let y2 = (y1 + 1).min(h - 1);
    let pos = (y1 * w + x1) * 4;
    let mut zeroes: u32 = u32::from(x1 == x0 || x1 == x2 || y1 == y0 || y1 == y2);
    let (r0, g0, b0, a0) = (d[pos], d[pos + 1], d[pos + 2], d[pos + 3]);
    for x in x0..=x2 {
        for y in y0..=y2 {
            if x == x1 && y == y1 {
                continue;
            }
            let p = (y * w + x) * 4;
            if r0 == d[p] && g0 == d[p + 1] && b0 == d[p + 2] && a0 == d[p + 3] {
                zeroes += 1;
                if zeroes > 2 {
                    return true;
                }
            }
        }
    }
    false
}

#[inline]
fn antialiased(d: &[u8], x1: usize, y1: usize, w: usize, h: usize, other: &[u8]) -> bool {
    let x0 = x1.saturating_sub(1);
    let y0 = y1.saturating_sub(1);
    let x2 = (x1 + 1).min(w - 1);
    let y2 = (y1 + 1).min(h - 1);
    let pos = (y1 * w + x1) * 4;
    let mut zeroes: u32 = u32::from(x1 == x0 || x1 == x2 || y1 == y0 || y1 == y2);
    let mut min = 0.0_f64;
    let mut max = 0.0_f64;
    let (mut min_x, mut min_y, mut max_x, mut max_y) = (0usize, 0usize, 0usize, 0usize);
    for x in x0..=x2 {
        for y in y0..=y2 {
            if x == x1 && y == y1 {
                continue;
            }
            let delta = color_delta(d, d, pos, (y * w + x) * 4, true);
            if delta == 0.0 {
                zeroes += 1;
                if zeroes > 2 {
                    return false;
                }
            } else if delta < min {
                min = delta;
                min_x = x;
                min_y = y;
            } else if delta > max {
                max = delta;
                max_x = x;
                max_y = y;
            }
        }
    }
    if min == 0.0 || max == 0.0 {
        return false;
    }
    (has_many_siblings(d, min_x, min_y, w, h) && has_many_siblings(other, min_x, min_y, w, h))
        || (has_many_siblings(d, max_x, max_y, w, h)
            && has_many_siblings(other, max_x, max_y, w, h))
}

/// Full diff matching `packages/ui-verify/pixel-diff.ts` byte-for-byte.
/// Always computes `baseline_share` and `candidate_share` BEFORE taking the identical-image
/// fast path, so blank screens are ALWAYS refused upstream.
pub fn diff_images(
    baseline: &[u8],
    candidate: Option<&[u8]>,
    width: u32,
    height: u32,
    yiq_threshold: f64,
    exact: bool,
) -> DiffOutput {
    let w = width as usize;
    let h = height as usize;
    let len = w * h * 4;
    let a = &baseline[..len];

    let (_, _, baseline_share) = dominant_share(a, width, height);
    let identical = match candidate {
        None => true,
        Some(b) => a == &b[..len],
    };

    if identical {
        // Fast path for identical images (after vacuity): zero YIQ/AA checks, greyscale heatmap only.
        let mut heat = vec![255u8; len];
        let mut last_px: Option<u32> = None;
        let mut last_g = 0u8;
        for (src, dst) in a.as_chunks::<4>().0.iter().zip(heat.as_chunks_mut::<4>().0.iter_mut()) {
            let key = u32::from_ne_bytes(*src);
            let g = if last_px == Some(key) {
                last_g
            } else {
                let gv = grey_byte(src[0], src[1], src[2], src[3]);
                last_px = Some(key);
                last_g = gv;
                gv
            };
            dst[0] = g;
            dst[1] = g;
            dst[2] = g;
        }
        return DiffOutput {
            baseline_share,
            candidate_share: baseline_share,
            raw_mismatched: 0,
            perceptual_mismatched: 0,
            antialiased: 0,
            bbox: None,
            heatmap: heat,
        };
    }

    let b = match candidate {
        Some(buf) => &buf[..len],
        None => a,
    };
    let (_, _, candidate_share) = dominant_share(b, width, height);

    let max_delta = 35_215.0 * yiq_threshold * yiq_threshold;
    let mut heat = vec![255u8; len];
    let mut raw: u32 = 0;
    let mut diff: u32 = 0;
    let mut aa: u32 = 0;
    let mut x0 = w;
    let mut y0 = h;
    let mut x1: isize = -1;
    let mut y1: isize = -1;

    for y in 0..h {
        let row_off = y * w * 4;
        for x in 0..w {
            let p = row_off + x * 4;
            let same = a[p] == b[p]
                && a[p + 1] == b[p + 1]
                && a[p + 2] == b[p + 2]
                && a[p + 3] == b[p + 3];
            if same {
                let g = grey_byte(a[p], a[p + 1], a[p + 2], a[p + 3]);
                heat[p] = g;
                heat[p + 1] = g;
                heat[p + 2] = g;
                continue;
            }
            raw += 1;
            let delta = color_delta(a, b, p, p, false);
            let (mut r, mut g, mut bl) = if delta.abs() > max_delta {
                if antialiased(a, x, y, w, h, b) || antialiased(b, x, y, w, h, a) {
                    aa += 1;
                    (255u8, 255u8, 0u8)
                } else {
                    diff += 1;
                    if x < x0 {
                        x0 = x;
                    }
                    if y < y0 {
                        y0 = y;
                    }
                    if (x as isize) > x1 {
                        x1 = x as isize;
                    }
                    if (y as isize) > y1 {
                        y1 = y as isize;
                    }
                    (255u8, 0u8, 0u8)
                }
            } else {
                let gv = grey_byte(a[p], a[p + 1], a[p + 2], a[p + 3]);
                (gv, gv, gv)
            };
            if exact {
                r = 255;
                g = 0;
                bl = 0;
                if x < x0 {
                    x0 = x;
                }
                if y < y0 {
                    y0 = y;
                }
                if (x as isize) > x1 {
                    x1 = x as isize;
                }
                if (y as isize) > y1 {
                    y1 = y as isize;
                }
            }
            heat[p] = r;
            heat[p + 1] = g;
            heat[p + 2] = bl;
        }
    }

    let bbox = if x1 < 0 {
        None
    } else {
        Some(BBox {
            x: x0 as u32,
            y: y0 as u32,
            width: (x1 as usize - x0 + 1) as u32,
            height: (y1 as usize - y0 + 1) as u32,
        })
    };

    DiffOutput {
        baseline_share,
        candidate_share,
        raw_mismatched: raw,
        perceptual_mismatched: diff,
        antialiased: aa,
        bbox,
        heatmap: heat,
    }
}

// ---- Slice-by-8 PNG CRC-32 (ISO-HDLC) ----------------------------------------------------------

const CRC_TABLES: [[u32; 256]; 8] = {
    let mut tables = [[0u32; 256]; 8];
    let mut n = 0usize;
    while n < 256 {
        let mut c = n as u32;
        let mut k = 0;
        while k < 8 {
            c = if (c & 1) != 0 {
                0xedb8_8320 ^ (c >> 1)
            } else {
                c >> 1
            };
            k += 1;
        }
        tables[0][n] = c;
        n += 1;
    }
    let mut t = 1usize;
    while t < 8 {
        let mut i = 0usize;
        while i < 256 {
            let prev = tables[t - 1][i];
            tables[t][i] = tables[0][(prev & 0xff) as usize] ^ (prev >> 8);
            i += 1;
        }
        t += 1;
    }
    tables
};

pub fn crc32(bytes: &[u8]) -> u32 {
    let mut c = 0xffff_ffff_u32;
    let (chunks, remainder) = bytes.as_chunks::<8>();
    for ch in chunks {
        let lo = u32::from_le_bytes([ch[0], ch[1], ch[2], ch[3]]) ^ c;
        let hi = u32::from_le_bytes([ch[4], ch[5], ch[6], ch[7]]);
        c = CRC_TABLES[7][(lo & 0xff) as usize]
            ^ CRC_TABLES[6][((lo >> 8) & 0xff) as usize]
            ^ CRC_TABLES[5][((lo >> 16) & 0xff) as usize]
            ^ CRC_TABLES[4][((lo >> 24) & 0xff) as usize]
            ^ CRC_TABLES[3][(hi & 0xff) as usize]
            ^ CRC_TABLES[2][((hi >> 8) & 0xff) as usize]
            ^ CRC_TABLES[1][((hi >> 16) & 0xff) as usize]
            ^ CRC_TABLES[0][((hi >> 24) & 0xff) as usize];
    }
    for &b in remainder {
        c = CRC_TABLES[0][((c ^ u32::from(b)) & 0xff) as usize] ^ (c >> 8);
    }
    !c
}

// ---- PNG row unfilter + RGBA expansion & adaptive/fixed row filtering --------------------------

#[inline(always)]
fn paeth(a: u8, b: u8, c: u8) -> u8 {
    let ai = i32::from(a);
    let bi = i32::from(b);
    let ci = i32::from(c);
    let p = ai + bi - ci;
    let pa = (p - ai).abs();
    let pb = (p - bi).abs();
    let pc = (p - ci).abs();
    if pa <= pb && pa <= pc {
        a
    } else if pb <= pc {
        b
    } else {
        c
    }
}

fn unfilter_row(filter: u8, row: &mut [u8], prev: &[u8], bpp: usize) -> Result<(), String> {
    let n = row.len();
    match filter {
        0 => Ok(()),
        1 => {
            for i in bpp..n {
                row[i] = row[i].wrapping_add(row[i - bpp]);
            }
            Ok(())
        }
        2 => {
            for i in 0..n {
                row[i] = row[i].wrapping_add(prev[i]);
            }
            Ok(())
        }
        3 => {
            for i in 0..bpp.min(n) {
                row[i] = row[i].wrapping_add(prev[i] >> 1);
            }
            for i in bpp..n {
                let avg = ((u16::from(row[i - bpp]) + u16::from(prev[i])) >> 1) as u8;
                row[i] = row[i].wrapping_add(avg);
            }
            Ok(())
        }
        4 => {
            for i in 0..bpp.min(n) {
                row[i] = row[i].wrapping_add(paeth(0, prev[i], 0));
            }
            for i in bpp..n {
                row[i] = row[i].wrapping_add(paeth(row[i - bpp], prev[i], prev[i - bpp]));
            }
            Ok(())
        }
        other => Err(format!("png: unknown filter type {other}")),
    }
}

pub fn unfilter_to_rgba(
    raw: &[u8],
    width: u32,
    height: u32,
    color_type: u8,
    palette: &[u8],
    trns: &[u8],
) -> Result<Vec<u8>, String> {
    let channels: usize = match color_type {
        0 | 3 => 1,
        2 => 3,
        4 => 2,
        6 => 4,
        other => return Err(format!("png: unsupported colour type {other}")),
    };
    let w = width as usize;
    let h = height as usize;
    let stride = w * channels;
    let needed = h * (stride + 1);
    if raw.len() < needed {
        return Err("png: image data is truncated".to_string());
    }

    if color_type == 6 {
        let mut out = vec![0u8; h * stride];
        let zeros = vec![0u8; stride];
        for y in 0..h {
            let src_off = y * (stride + 1);
            let filter = raw[src_off];
            let dst_off = y * stride;
            out[dst_off..dst_off + stride].copy_from_slice(&raw[src_off + 1..src_off + 1 + stride]);
            if y == 0 {
                unfilter_row(filter, &mut out[0..stride], &zeros, 4)?;
            } else {
                let (prev_slice, cur_slice) = out.split_at_mut(dst_off);
                let prev = &prev_slice[dst_off - stride..dst_off];
                unfilter_row(filter, &mut cur_slice[0..stride], prev, 4)?;
            }
        }
        return Ok(out);
    }

    let mut out = vec![0u8; w * h * 4];
    let mut prev = vec![0u8; stride];
    let mut cur = vec![0u8; stride];
    for y in 0..h {
        let src_off = y * (stride + 1);
        let filter = raw[src_off];
        cur.copy_from_slice(&raw[src_off + 1..src_off + 1 + stride]);
        unfilter_row(filter, &mut cur, &prev, channels)?;
        let dst_row = &mut out[y * w * 4..(y + 1) * w * 4];
        match color_type {
            2 => {
                for i in 0..w {
                    let s = i * 3;
                    let d = i * 4;
                    dst_row[d] = cur[s];
                    dst_row[d + 1] = cur[s + 1];
                    dst_row[d + 2] = cur[s + 2];
                    dst_row[d + 3] = 255;
                }
            }
            0 => {
                for (&g, dst) in cur.iter().take(w).zip(dst_row.as_chunks_mut::<4>().0.iter_mut()) {
                    *dst = [g, g, g, 255];
                }
            }
            4 => {
                for (ga, dst) in cur.as_chunks::<2>().0.iter().take(w).zip(dst_row.as_chunks_mut::<4>().0.iter_mut()) {
                    *dst = [ga[0], ga[0], ga[0], ga[1]];
                }
            }
            3 => {
                for (&idx, dst) in cur.iter().take(w).zip(dst_row.as_chunks_mut::<4>().0.iter_mut()) {
                    let k = usize::from(idx);
                    if k * 3 + 2 >= palette.len() {
                        return Err(format!("png: palette index {k} out of range"));
                    }
                    *dst = [
                        palette[k * 3],
                        palette[k * 3 + 1],
                        palette[k * 3 + 2],
                        trns.get(k).copied().unwrap_or(255),
                    ];
                }
            }
            _ => unreachable!(),
        }
        std::mem::swap(&mut prev, &mut cur);
    }
    Ok(out)
}

#[inline]
fn filter_row_rgba(filter: u8, row: &[u8], prev: &[u8], out: &mut [u8]) -> u64 {
    out[0] = filter;
    let dst = &mut out[1..];
    let n = row.len();
    let mut score: u64 = 0;
    match filter {
        0 => {
            dst.copy_from_slice(row);
            for &v in dst.iter() {
                score += u64::from(if v < 128 {
                    v
                } else {
                    256u16.wrapping_sub(u16::from(v)) as u8
                });
            }
        }
        1 => {
            for i in 0..4.min(n) {
                let v = row[i];
                dst[i] = v;
                score += u64::from(if v < 128 { v } else { (256u16 - u16::from(v)) as u8 });
            }
            for i in 4..n {
                let v = row[i].wrapping_sub(row[i - 4]);
                dst[i] = v;
                score += u64::from(if v < 128 { v } else { (256u16 - u16::from(v)) as u8 });
            }
        }
        2 => {
            for i in 0..n {
                let v = row[i].wrapping_sub(prev[i]);
                dst[i] = v;
                score += u64::from(if v < 128 { v } else { (256u16 - u16::from(v)) as u8 });
            }
        }
        3 => {
            for i in 0..4.min(n) {
                let pred = prev[i] >> 1;
                let v = row[i].wrapping_sub(pred);
                dst[i] = v;
                score += u64::from(if v < 128 { v } else { (256u16 - u16::from(v)) as u8 });
            }
            for i in 4..n {
                let pred = ((u16::from(row[i - 4]) + u16::from(prev[i])) >> 1) as u8;
                let v = row[i].wrapping_sub(pred);
                dst[i] = v;
                score += u64::from(if v < 128 { v } else { (256u16 - u16::from(v)) as u8 });
            }
        }
        _ => {
            for i in 0..4.min(n) {
                let pred = paeth(0, prev[i], 0);
                let v = row[i].wrapping_sub(pred);
                dst[i] = v;
                score += u64::from(if v < 128 { v } else { (256u16 - u16::from(v)) as u8 });
            }
            for i in 4..n {
                let pred = paeth(row[i - 4], prev[i], prev[i - 4]);
                let v = row[i].wrapping_sub(pred);
                dst[i] = v;
                score += u64::from(if v < 128 { v } else { (256u16 - u16::from(v)) as u8 });
            }
        }
    }
    score
}

/// Filter RGBA pixels into PNG scanlines (`height * (width * 4 + 1)`).
/// `filter_mode`: `0..=4` fixed filter, `255` adaptive minimum-sum-of-absolutes.
pub fn filter_rgba(rgba: &[u8], width: u32, height: u32, filter_mode: u8) -> Vec<u8> {
    let w = width as usize;
    let h = height as usize;
    let stride = w * 4;
    let mut filtered = vec![0u8; h * (stride + 1)];
    let zeros = vec![0u8; stride];
    let mut trial = vec![0u8; stride + 1];

    for y in 0..h {
        let row = &rgba[y * stride..(y + 1) * stride];
        let prev = if y == 0 {
            &zeros[..]
        } else {
            &rgba[(y - 1) * stride..y * stride]
        };
        let dest = &mut filtered[y * (stride + 1)..(y + 1) * (stride + 1)];
        if filter_mode <= 4 {
            filter_row_rgba(filter_mode, row, prev, dest);
        } else {
            let mut best = u64::MAX;
            for f in 0u8..=4 {
                let score = filter_row_rgba(f, row, prev, &mut trial);
                if score < best {
                    best = score;
                    dest.copy_from_slice(&trial);
                }
            }
        }
    }
    filtered
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crc32_matches_iso_hdlc_check_value() {
        assert_eq!(crc32(b"123456789"), 0xcbf4_3926);
        let long = b"1234567890abcdef1234567890abcdefXYZ";
        let mut expected = 0xffff_ffff_u32;
        for &b in long {
            expected = CRC_TABLES[0][((expected ^ u32::from(b)) & 0xff) as usize] ^ (expected >> 8);
        }
        assert_eq!(crc32(long), !expected);
    }

    #[test]
    fn dominant_share_detects_blank_and_near_blank() {
        let blank = vec![255u8; 200 * 100 * 4];
        let (top, total, share) = dominant_share(&blank, 200, 100);
        assert_eq!(top, 20_000);
        assert_eq!(total, 20_000);
        assert_eq!(share, 1.0);

        let mut speck = blank;
        for p in 0..25 {
            speck[p * 4] = 220;
            speck[p * 4 + 1] = 38;
            speck[p * 4 + 2] = 38;
        }
        let (top2, _, share2) = dominant_share(&speck, 200, 100);
        assert_eq!(top2, 19_975);
        assert!(share2 > 0.995);
    }

    #[test]
    fn identical_blank_images_still_report_blank_share_not_silent_pass() {
        let blank = vec![255u8; 200 * 100 * 4];
        let out = diff_images(&blank, None, 200, 100, 0.1, false);
        assert_eq!(out.baseline_share, 1.0);
        assert_eq!(out.candidate_share, 1.0);
        assert_eq!(out.raw_mismatched, 0);
        assert_eq!(out.heatmap.len(), blank.len());
    }

    #[test]
    fn diff_images_detects_shift_bbox_and_exact_mode() {
        let (w, h) = (80u32, 40u32);
        let mut a = vec![255u8; (w * h * 4) as usize];
        for y in 0..8usize {
            for x in 0..w as usize {
                let p = (y * w as usize + x) * 4;
                a[p] = 17;
                a[p + 1] = 24;
                a[p + 2] = 39;
            }
        }
        for y in 16..26usize {
            for x in 20..40usize {
                let p = (y * w as usize + x) * 4;
                a[p] = 37;
                a[p + 1] = 99;
                a[p + 2] = 235;
            }
        }
        let mut b = a.clone();
        // Sub-threshold 1-unit red wobble on one pixel
        b[(18 * w as usize + 25) * 4] = 38;
        let soft = diff_images(&a, Some(&b), w, h, 0.1, false);
        assert_eq!(soft.raw_mismatched, 1);
        assert_eq!(soft.perceptual_mismatched, 0);
        assert_eq!(soft.bbox, None);

        let exact = diff_images(&a, Some(&b), w, h, 0.1, true);
        assert_eq!(exact.raw_mismatched, 1);
        assert_eq!(
            exact.bbox,
            Some(BBox {
                x: 25,
                y: 18,
                width: 1,
                height: 1
            })
        );
    }

    #[test]
    fn png_filter_and_unfilter_roundtrip_all_modes() {
        let (w, h) = (37u32, 23u32);
        let mut rgba = vec![0u8; (w * h * 4) as usize];
        let mut s = 12_345u32;
        for i in 0..(w * h) as usize {
            s = s.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            let x = i % w as usize;
            let y = i / w as usize;
            rgba[i * 4] = (x * 7) as u8;
            rgba[i * 4 + 1] = (y * 11) as u8;
            rgba[i * 4 + 2] = (s >> 16) as u8;
            rgba[i * 4 + 3] = if x.is_multiple_of(5) { 128 } else { 255 };
        }
        for mode in [0u8, 1, 2, 3, 4, 255] {
            let filtered = filter_rgba(&rgba, w, h, mode);
            let back = unfilter_to_rgba(&filtered, w, h, 6, &[], &[]);
            assert_eq!(back, Ok(rgba.clone()), "mode {mode}");
        }
    }

    #[test]
    fn unfilter_converts_grey_rgb_palette_and_grey_alpha() {
        assert_eq!(
            unfilter_to_rgba(&[0, 0, 200], 2, 1, 0, &[], &[]),
            Ok(vec![0, 0, 0, 255, 200, 200, 200, 255])
        );
        assert_eq!(
            unfilter_to_rgba(&[0, 10, 20, 30], 1, 1, 2, &[], &[]),
            Ok(vec![10, 20, 30, 255])
        );
        assert_eq!(
            unfilter_to_rgba(&[0, 90, 7], 1, 1, 4, &[], &[]),
            Ok(vec![90, 90, 90, 7])
        );
        assert_eq!(
            unfilter_to_rgba(&[0, 1, 0], 2, 1, 3, &[1, 2, 3, 4, 5, 6], &[0]),
            Ok(vec![4, 5, 6, 255, 1, 2, 3, 0])
        );
    }
}
