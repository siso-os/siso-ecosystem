// Entry point; usage, options and exit codes are in src/cli.ts.
import { mainCalibrate } from '../src/cli.ts';

process.exit(mainCalibrate(process.argv.slice(2)));
