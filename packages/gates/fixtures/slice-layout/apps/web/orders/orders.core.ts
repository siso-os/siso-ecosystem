// Planted: a pure core file reads the clock and imports a shell file.
import { send } from './orders.shell.ts';
export const total = (cents: number[]): number => cents.reduce((a, b) => a + b, Date.now());
export const ship = send;
