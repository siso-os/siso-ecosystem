// Move a live site to a new version, have it go back by itself when anything fails, and rehearse both on a copy first.
//   forward(moves)       the new one up and asked before anyone is sent there; any failure ends with the old one serving
//   back(moves)          the old one again, however far the move had come
//   rehearse({ world })  the same move with every step failed and killed, before and after it took effect
// example/run.ts does it with real programs, a real kill and an undo that runs in a program of its own.
export { back, forward } from './cutover.core.ts';
export type { Moves, Outcome, Version } from './cutover.core.ts';
export { rehearse } from './rehearse.ts';
export type { Rehearsal, RehearsalOptions, RehearsalRow, Standing, World } from './rehearse.ts';
