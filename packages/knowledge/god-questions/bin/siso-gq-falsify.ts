// Entry point; usage, options and exit codes are in src/cli.ts.
import { mainFalsify } from '../src/cli.ts';

process.exit(mainFalsify(process.argv.slice(2)));
