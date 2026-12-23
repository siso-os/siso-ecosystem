// Loaded before a program by a drill (node --import): its clock runs ahead by the number of days in the file CLOCK_FILE.
import { readFileSync } from 'node:fs';

const Real = Date, DAY = 86_400_000;
const ahead = () => { try { return Number(readFileSync(process.env.CLOCK_FILE, 'utf8')) * DAY; } catch { return 0; } };
globalThis.Date = class Date extends Real {
  constructor(...given) { if (given.length === 0) super(Real.now() + ahead()); else super(...given); }
  static now() { return Real.now() + ahead(); }
};
