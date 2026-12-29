use std::io::{self, BufReader, BufWriter, ErrorKind, Read, Write};
use std::process::ExitCode;
use std::time::Instant;

use bedrock_pixel_diff::{crc32, diff_images, dominant_share, filter_rgba, unfilter_to_rgba};

const MAGIC: &[u8; 4] = b"SPD1";
const OP_DOMINANT_SHARE: u8 = 1;
const OP_DIFF_IMAGES: u8 = 2;
const OP_PNG_UNFILTER: u8 = 3;
const OP_PNG_FILTER: u8 = 4;
const OP_CRC32: u8 = 5;

fn read_u8(r: &mut impl Read) -> io::Result<u8> {
    let mut b = [0u8; 1];
    r.read_exact(&mut b)?;
    Ok(b[0])
}

fn read_u32(r: &mut impl Read) -> io::Result<u32> {
    let mut b = [0u8; 4];
    r.read_exact(&mut b)?;
    Ok(u32::from_le_bytes(b))
}

fn read_f64(r: &mut impl Read) -> io::Result<f64> {
    let mut b = [0u8; 8];
    r.read_exact(&mut b)?;
    Ok(f64::from_le_bytes(b))
}

fn read_vec(r: &mut impl Read, len: usize) -> io::Result<Vec<u8>> {
    let mut buf = vec![0u8; len];
    r.read_exact(&mut buf)?;
    Ok(buf)
}

fn write_err(w: &mut impl Write, msg: &str) -> io::Result<()> {
    w.write_all(MAGIC)?;
    w.write_all(&[1u8])?;
    let bytes = msg.as_bytes();
    w.write_all(&(bytes.len() as u32).to_le_bytes())?;
    w.write_all(bytes)?;
    w.flush()
}

fn handle_one(r: &mut impl Read, w: &mut impl Write) -> io::Result<bool> {
    let mut magic = [0u8; 4];
    match r.read_exact(&mut magic) {
        Ok(()) => {}
        Err(e) if e.kind() == ErrorKind::UnexpectedEof => return Ok(false),
        Err(e) => return Err(e),
    }
    if &magic != MAGIC {
        return Err(io::Error::new(
            ErrorKind::InvalidData,
            "bad request magic (expected SPD1)",
        ));
    }
    let op = read_u8(r)?;
    match op {
        OP_DOMINANT_SHARE => {
            let width = read_u32(r)?;
            let height = read_u32(r)?;
            let len = (width as usize)
                .checked_mul(height as usize)
                .and_then(|p| p.checked_mul(4))
                .ok_or_else(|| io::Error::new(ErrorKind::InvalidData, "image size overflow"))?;
            let rgba = read_vec(r, len)?;
            let (top, total, share) = dominant_share(&rgba, width, height);
            w.write_all(MAGIC)?;
            w.write_all(&[0u8])?;
            w.write_all(&top.to_le_bytes())?;
            w.write_all(&total.to_le_bytes())?;
            w.write_all(&share.to_le_bytes())?;
            w.flush()?;
        }
        OP_DIFF_IMAGES => {
            let width = read_u32(r)?;
            let height = read_u32(r)?;
            let flags = read_u8(r)?;
            let yiq_threshold = read_f64(r)?;
            let exact = (flags & 1) != 0;
            let identical = (flags & 2) != 0;
            let len = (width as usize)
                .checked_mul(height as usize)
                .and_then(|p| p.checked_mul(4))
                .ok_or_else(|| io::Error::new(ErrorKind::InvalidData, "image size overflow"))?;
            let baseline = read_vec(r, len)?;
            let candidate = if identical {
                None
            } else {
                Some(read_vec(r, len)?)
            };
            let out = diff_images(
                &baseline,
                candidate.as_deref(),
                width,
                height,
                yiq_threshold,
                exact,
            );
            w.write_all(MAGIC)?;
            w.write_all(&[0u8])?;
            w.write_all(&out.baseline_share.to_le_bytes())?;
            w.write_all(&out.candidate_share.to_le_bytes())?;
            w.write_all(&out.raw_mismatched.to_le_bytes())?;
            w.write_all(&out.perceptual_mismatched.to_le_bytes())?;
            w.write_all(&out.antialiased.to_le_bytes())?;
            match out.bbox {
                Some(b) => {
                    w.write_all(&[1u8])?;
                    w.write_all(&b.x.to_le_bytes())?;
                    w.write_all(&b.y.to_le_bytes())?;
                    w.write_all(&b.width.to_le_bytes())?;
                    w.write_all(&b.height.to_le_bytes())?;
                }
                None => {
                    w.write_all(&[0u8; 17])?;
                }
            }
            w.write_all(&(out.heatmap.len() as u32).to_le_bytes())?;
            w.write_all(&out.heatmap)?;
            w.flush()?;
        }
        OP_PNG_UNFILTER => {
            let width = read_u32(r)?;
            let height = read_u32(r)?;
            let color_type = read_u8(r)?;
            let raw_len = read_u32(r)? as usize;
            let palette_len = read_u32(r)? as usize;
            let trns_len = read_u32(r)? as usize;
            let raw = read_vec(r, raw_len)?;
            let palette = read_vec(r, palette_len)?;
            let trns = read_vec(r, trns_len)?;
            match unfilter_to_rgba(&raw, width, height, color_type, &palette, &trns) {
                Ok(rgba) => {
                    w.write_all(MAGIC)?;
                    w.write_all(&[0u8])?;
                    w.write_all(&(rgba.len() as u32).to_le_bytes())?;
                    w.write_all(&rgba)?;
                    w.flush()?;
                }
                Err(msg) => write_err(w, &msg)?,
            }
        }
        OP_PNG_FILTER => {
            let width = read_u32(r)?;
            let height = read_u32(r)?;
            let filter_mode = read_u8(r)?;
            let len = (width as usize)
                .checked_mul(height as usize)
                .and_then(|p| p.checked_mul(4))
                .ok_or_else(|| io::Error::new(ErrorKind::InvalidData, "image size overflow"))?;
            let rgba = read_vec(r, len)?;
            let filtered = filter_rgba(&rgba, width, height, filter_mode);
            w.write_all(MAGIC)?;
            w.write_all(&[0u8])?;
            w.write_all(&(filtered.len() as u32).to_le_bytes())?;
            w.write_all(&filtered)?;
            w.flush()?;
        }
        OP_CRC32 => {
            let len = read_u32(r)? as usize;
            let data = read_vec(r, len)?;
            let crc = crc32(&data);
            w.write_all(MAGIC)?;
            w.write_all(&[0u8])?;
            w.write_all(&crc.to_le_bytes())?;
            w.flush()?;
        }
        other => {
            return Err(io::Error::new(
                ErrorKind::InvalidData,
                format!("unknown opcode {other}"),
            ));
        }
    }
    Ok(true)
}

fn bench(width: u32, height: u32) {
    let n = (width as usize).saturating_mul(height as usize).saturating_mul(4);
    let mut a = vec![255u8; n];
    for y in 0..height as usize {
        for x in 0..width as usize {
            let p = (y * width as usize + x) * 4;
            if y < 64 {
                a[p] = 17;
                a[p + 1] = 24;
                a[p + 2] = 39;
            } else if (200..600).contains(&x) && (200..400).contains(&y) {
                a[p] = 37;
                a[p + 1] = 99;
                a[p + 2] = 235;
            }
        }
    }
    let mut b = a.clone();
    for y in 200..400.min(height as usize) {
        if (width as usize) > 200 {
            let p = (y * width as usize + 200) * 4;
            b[p] = 220;
            b[p + 1] = 38;
            b[p + 2] = 38;
        }
    }

    let t0 = Instant::now();
    let (_, _, share) = dominant_share(&a, width, height);
    let share_ms = t0.elapsed().as_secs_f64() * 1000.0;

    let t1 = Instant::now();
    let id = diff_images(&a, None, width, height, 0.1, false);
    let diff_eq_ms = t1.elapsed().as_secs_f64() * 1000.0;

    let t2 = Instant::now();
    let ne = diff_images(&a, Some(&b), width, height, 0.1, false);
    let diff_ne_ms = t2.elapsed().as_secs_f64() * 1000.0;

    let t3 = Instant::now();
    let filt = filter_rgba(&a, width, height, 255);
    let filter_ms = t3.elapsed().as_secs_f64() * 1000.0;

    let t4 = Instant::now();
    let back = unfilter_to_rgba(&filt, width, height, 6, &[], &[]).unwrap_or_default();
    let unfilter_ms = t4.elapsed().as_secs_f64() * 1000.0;

    println!(
        "{{\"width\":{width},\"height\":{height},\"share\":{share:.6},\"shareMs\":{share_ms:.3},\"diffIdenticalMs\":{diff_eq_ms:.3},\"diffChangedMs\":{diff_ne_ms:.3},\"rawMismatched\":{},\"perceptualMismatched\":{},\"filterAdaptiveMs\":{filter_ms:.3},\"unfilterMs\":{unfilter_ms:.3},\"roundtripOk\":{}}}",
        ne.raw_mismatched,
        ne.perceptual_mismatched,
        id.raw_mismatched == 0 && back.len() == a.len()
    );
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("--bench") {
        let w = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(1920);
        let h = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(1080);
        bench(w, h);
        return ExitCode::SUCCESS;
    }
    let worker = args.iter().any(|a| a == "--worker");
    let mut reader = BufReader::with_capacity(1 << 20, io::stdin().lock());
    let mut writer = BufWriter::with_capacity(1 << 20, io::stdout().lock());
    loop {
        match handle_one(&mut reader, &mut writer) {
            Ok(true) if worker => continue,
            Ok(_) => return ExitCode::SUCCESS,
            Err(e) => {
                eprintln!("bedrock-pixel-diff: {e}");
                return ExitCode::from(2);
            }
        }
    }
}
