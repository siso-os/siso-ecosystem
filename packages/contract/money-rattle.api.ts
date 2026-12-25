// SPDX-License-Identifier: MIT
// Door of the proved split of cents. It stands apart from contract.api.ts because it reads money.wasm, which a browser does not have.
export { minorUnitExponent, splitHamilton } from './money-rattle.ts';
export type { KnownCurrency } from './money-rattle.ts';
