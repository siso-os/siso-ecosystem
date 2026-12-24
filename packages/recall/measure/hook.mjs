// A test that forks itself hands its flags on: only the process that was asked to is watched.
if (process.env.RECALL_MODE) await import('./hook-body.mjs');
