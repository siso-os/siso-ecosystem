// Entry point; usage, options and exit codes are in src/cli.ts.
import { mainAblate } from '../src/cli.ts';

process.exit(mainAblate(process.argv.slice(2)));
