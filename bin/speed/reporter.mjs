// Node loads the reporter before processing --import.
import { load } from './load.mjs';
export default (await load('packages/testloop/reporter.ts')).default;
