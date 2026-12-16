// Entry point; see src/cli.ts for usage, options and exit codes.
import { main } from '../src/cli.ts';

process.exit(main(process.argv.slice(2)));
