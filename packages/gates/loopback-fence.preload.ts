// node --import <this file> app.ts: the loopback fence goes up before the app's first import. Each refusal is one line on stderr.
import { installLoopbackFence } from './loopback-fence.ts';

installLoopbackFence({ onBlocked: (error) => { process.stderr.write(`loopback-fence: ${error.message}\n`); } });
