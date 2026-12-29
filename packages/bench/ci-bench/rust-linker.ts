// SPDX-License-Identifier: MIT
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const CARGO = /\bcargo\s+(?:\+\S+\s+)?(?:build|test|nextest\s+run)\b/;
const FAST_LINKER = new RegExp([
  /-fuse-ld=\S*(?:mold|lld|wild)\b/,
  /\blinker(?:-flavor)?\s*=\s*['"]?[\w./-]*(?:mold|lld|wild)\b/,
  /\blinker-features=\+lld\b/,
  /\bCARGO_TARGET_\w+_LINKER\s*[:=]\s*['"]?\S*(?:mold|lld|wild)\b/,
  /\bmold\s+-run\b/,
  /\buses:\s*['"]?[\w.-]+\/setup-mold@/,
].map((rx) => rx.source).join('|'));

function text(repo: string, path: string): string {
  const full = resolve(repo, path);
  if (relative(resolve(repo), full).startsWith('..') || !existsSync(full) || !statSync(full).isFile()) return '';
  return readFileSync(full, 'utf8').replace(/(^|\s)(?:#|\/\/).*$/gm, '');
}

/** Cargo reads its config from the folder it runs in and upwards. A linker set for Windows, macOS or wasm says nothing about Linux. */
function cargoConfig(repo: string, full: string): boolean {
  const folders = ['', ...[...full.matchAll(/(?:\bworking-directory:|\bcd)\s+['"]?([\w./-]+)/g)].map((m) => m[1] ?? '')];
  return folders.some((dir) => ['config.toml', 'config'].some((name) =>
    text(repo, join(dir, '.cargo', name)).split(/^(?=\s*\[)/m).some((section) =>
      !/^\s*\[[^\n]*(?:windows|darwin|apple|macos|wasm)/.test(section) && FAST_LINKER.test(section))));
}

function calledScripts(repo: string, full: string): boolean {
  const paths = [...full.matchAll(/[\w@.-]+(?:\/[\w@.-]+)*\.(?:sh|bash|py|[cm]?[jt]s)\b/g)].map((m) => m[0]);
  for (const m of full.matchAll(/\buses:\s*['"]?\.\/([\w./-]+)/g)) paths.push(join(m[1] ?? '', 'action.yml'), join(m[1] ?? '', 'action.yaml'));
  if (/\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?[\w:-]+/.test(full)) paths.push('package.json');
  if (/\bmake\s+[\w-]/.test(full)) paths.push('Makefile');
  if (/\bjust\s+[\w-]/.test(full)) paths.push('justfile');
  return paths.some((path) => FAST_LINKER.test(text(repo, path)));
}

/** Rust 1.90 made its own `rust-lld` the default, for x86_64-unknown-linux-gnu alone:
 *  https://blog.rust-lang.org/2025/09/01/rust-lld-on-1.90.0-stable/. A job that never says which Rust it runs proves nothing. */
function linksWithLldAlready(repo: string, full: string): boolean {
  if (/(?:aarch64|arm64|armv7|riscv64|-arm\b|-musl\b)/i.test(full)) return false;
  const files = text(repo, 'rust-toolchain.toml') || text(repo, 'rust-toolchain');
  const channel = /\bchannel\s*=\s*['"]([\w.-]+)/.exec(files)?.[1] ?? files.trim();
  const said = [
    ...full.matchAll(/\bRUSTUP_TOOLCHAIN\s*[:=]\s*['"]?([\w.-]+)/g),
    ...full.matchAll(/\brust-toolchain@([\w.-]+)/g),
    ...full.matchAll(/\btoolchain:\s*['"]?([\w.-]+)/g),
    ...full.matchAll(/\brustup\s+(?:toolchain\s+install|default|update|override\s+set)\s+['"]?([\w.-]+)/g),
    ...full.matchAll(/\bcargo\s+\+([\w.-]+)/g),
  ].map((m) => m[1] ?? '').concat(channel).filter((name) => /^(?:\d+\.\d+|stable|beta|nightly)/.test(name));
  return said.length > 0 && said.every((name) => {
    const minor = /^1\.(\d+)/.exec(name)?.[1];
    return minor === undefined ? !/^\d/.test(name) : Number(minor) >= 90;
  });
}

function onLinux(job: string): boolean {
  const runner = /^\s*runs-on:(.*(?:\n\s+-\s.*)*)/m.exec(job)?.[1] ?? '';
  return /\b(?:ubuntu|linux)\b/i.test(runner) || (/\bmatrix\./.test(runner) && /\bubuntu-/i.test(job));
}

export function hasSlowRustLinker(repo: string, full: string, job: string): boolean {
  return CARGO.test(job) && onLinux(job) && !FAST_LINKER.test(full) && !linksWithLldAlready(repo, full) &&
    !cargoConfig(repo, full) && !calledScripts(repo, full);
}
