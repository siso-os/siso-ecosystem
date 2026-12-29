// SPDX-License-Identifier: MIT
mod cow;
mod proxy;
mod sql;
mod wire;

use std::{env, io, path::Path};

fn main() -> io::Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    match args.split_first() {
        Some((flag, [])) if flag == "--version" => {
            println!(concat!(
                env!("CARGO_PKG_NAME"),
                " ",
                env!("CARGO_PKG_VERSION")
            ));
            Ok(())
        }
        Some((sub, [src, dst])) if sub == "clone-dir" => {
            let stats = cow::clone_dir(Path::new(src), Path::new(dst))?;
            println!("{stats}");
            Ok(())
        }
        Some((sub, flags)) if sub == "serve" => {
            let mut opts = std::collections::HashMap::new();
            for pair in flags.chunks(2) {
                let [k, v] = pair else {
                    return Err(io::Error::other("missing option value"));
                };
                if opts.insert(k.as_str(), v.as_str()).is_some() || v.is_empty() {
                    return Err(io::Error::other("duplicate or empty option"));
                }
            }
            if opts.len() != 5 {
                return Err(io::Error::other("expected five serve options"));
            }
            let get = |k| {
                opts.get(k)
                    .copied()
                    .ok_or_else(|| io::Error::other(format!("missing {k}")))
            };
            proxy::serve(
                get("--upstream")?,
                get("--listen")?,
                get("--control")?,
                get("--db")?,
                get("--user")?,
            )
        }
        _ => Err(io::Error::other(
            "usage: clone-dir SRC DST | serve --upstream HOST:PORT --listen HOST:PORT --control HOST:PORT --db NAME --user USER",
        )),
    }
}
