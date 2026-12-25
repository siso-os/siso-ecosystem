# The memory of a machine

`onepass live serve` is one process a user. It ends itself after 30 idle minutes, or when its own program changes.
`siso check --push` and `--pr` start it when there is none and ask it for One Pass's answer; not in CI, and not with `SISO_LIVE=0`. Other
callers ask it only with `SISO_LIVE=1`. When it is not there, the caller does the work and gives the same answer.

## Is this answer still true?

From TypeScript, `live.api.ts`:

```ts
const bin = await liveBin(repo);
const answer = remembered({ root, about: `my-tool 3 --strict ${process.version}`, bin }, (eyes) => work(eyes));
```

- `work` looks at the disk only through `eyes`: `bytes(path)`, `there(path)`, `names(folder)`. What it learns in any other way is a
  dependency the memory does not know of, and then a kept answer can be wrong.
- `about` holds everything else the answer depends on: the tool's version, its arguments, the environment it reads, the day.
- An answer is given again when all that was seen is seen again, in this checkout or another. Up to eight are kept for each question.

From any other language, the program itself:

| Words | Input | Exit |
|---|---|---|
| `live recall <root> <question>` | | 0: the answer, it holds. 4: the answer, but work it out as well and compare. 3: do the work |
| `live keep <question>` | what was seen, an empty line, the answer | 0: kept. 3: not kept |
| `live differs <question> <how>` | | The kept answer was wrong: everything kept is dropped, and it is logged |

What was seen, a line each. A path is relative to the root, or absolute:

- `bytes <sha256> <path>`
- `there yes <path>` or `there no <path>`; a dangling link is there
- `names <sha256> <path>`: the sha256 of the lines `f name`, `d name`, `l name` or `o name` (file, folder, link, other), sorted by bytes

## Who imports whom

`live graph [folder] [--skip=<folder names>] [--unnamed=<folder names>]` gives the module graph of any repo as one line of JSON: every
import, export-from, `import()` and `new URL('./x.ts', import.meta.url)` of its `.ts`, `.tsx` and `.mts` files, with kind, line and the
file it means. From TypeScript that is `modules(kit)` in `graph.api.ts`; the first who asks starts the server, and an asker who waits 5
seconds does the work itself. A file is taken apart once for all checkouts; after an edit only that file is read. Each file also comes
with its size (lines holding more than a comment), and an import whose names the file never uses, or uses only as types, is marked `idle`.
Inside a test (`NODE_TEST_CONTEXT`) the server is not asked, so a recorder of what a test opens sees every file; `SISO_LIVE=1` says nobody
records. The program knows no rule about the graph: who may import whom is the asking repo's. Who only wants the sizes of a few files asks
`size <files>` (`moduleSizes`).

## Before anybody asks

The server listens to the six checkouts it was asked about last, for ten minutes after the last question (`pkg/watch` of Blood: inotify,
FSEvents). After a save it reads the changed file and runs the whole-repo checks, so the next question finds that done. When the tree
has been left alone for 50 ms the whole answer is laid ready under the tree's name: one hash over every name, kind and stamp in it, all
else that was read, git's refs, the day and the program.

What is heard is never a reason to believe anything. Every question has the tree looked at after it was asked, and the answer that lies
ready is given only when that look has the same name (`is_for` in `ready.blood`). A lost event costs time. `judge-live.test.ts` lets the
queue run over and changes files while the server stands still; `one-pass.yml` also builds the engine without that one line and is red
when the judge does not notice. `live status` counts saves heard, queues lost and answers laid ready.

## What it trusts

A file is not read again while its inode, size and both times are the same, and only if it had been left alone for 50 ms when it was
read (3 seconds where the file system counts whole seconds). A program cannot set the change time back. Two gaps are known: a
write through mapped memory may move the times late, and a clock that is set back can hide a change. One question in fifty is
answered from zero as well, by the caller, and compared.
