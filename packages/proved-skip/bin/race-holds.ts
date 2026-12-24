// race-holds.ts <the proved program>: the same questions to the proved core and to holds.core.ts. Every answer must be the same.
import { spawnSync } from 'node:child_process';
import { holds } from '../holds.core.ts';
import { answersOf, questions } from '../fixtures/questions.ts';

const asked = questions(100_000), sized = (b: Uint8Array): Uint8Array[] => { const n = Buffer.alloc(4); n.writeUInt32LE(b.length); return [n, b]; };
const input = Buffer.concat(asked.flatMap(([a, b]) => [...sized(a), ...sized(b)]));
const { stdout, status } = spawnSync(process.argv[2] ?? '', [], { input, encoding: 'utf8', maxBuffer: 1 << 24 });
const proved = stdout.trim().split('').map((c) => c === '1');
const plain = asked.map(([a, b]) => holds(a, b)), apart = plain.filter((x, i) => x !== proved[i]).length;
const skip = proved.filter(Boolean).length, first512 = answersOf(proved.slice(0, 512));
process.stdout.write(`${JSON.stringify({ status, asked: asked.length, answered: proved.length, skip, apart, first512 })}\n`);
process.exitCode = status === 0 && apart === 0 && proved.length === asked.length ? 0 : 1;
