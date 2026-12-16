// Starts the HTTP server; the main-guard survives symlinked installs.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startServer } from '../http/server.ts';
import { memoryDb } from '../store/orders-repo.ts';

if (realpathSync(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) startServer(Number(process.env['PORT'] ?? '8080'), memoryDb());
