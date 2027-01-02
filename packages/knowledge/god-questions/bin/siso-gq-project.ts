// Entry point; usage, options and exit codes are in src/cli.ts.
import { mainProject } from '../src/cli.ts';

process.exit(mainProject(process.argv.slice(2)));
