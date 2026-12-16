// Entry point for the self-stacking OSS radar harvest flywheel; see src/harvest.ts.
import { main } from '../src/harvest.ts';

process.exit(main(process.argv.slice(2)));
