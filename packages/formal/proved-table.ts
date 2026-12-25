// SPDX-License-Identifier: MIT
import { readFileSync } from 'node:fs'

/**
 * A rule proved in Rattle, asked by place: `file` is what formal/lut-core.sh wrote down of the proved program, its answer to every question there
 * is. A question is a number and then facts. A fact that is neither true nor false is not known, and that is a question of its own (2).
 */
export function provedTable(file: string): (first: number, facts: readonly unknown[]) => number | undefined {
  let said: Uint8Array | undefined
  return (first, facts) => {
    said ??= readFileSync(file)
    return said[facts.reduce<number>((at, fact) => at * 3 + (fact === true ? 1 : fact === false ? 0 : 2), first)]
  }
}
