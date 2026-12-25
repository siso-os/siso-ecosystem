import { availableParallelism } from 'node:os'

/** Like Promise.all over items.map(run), with at most `limit` jobs in flight. Results keep the input order. */
export async function mapBounded<T, R>(items: readonly T[], run: (item: T, index: number) => Promise<R>,
  limit = Math.max(2, availableParallelism())): Promise<R[]> {
  const results: R[] = []
  const queue = items.entries()
  const worker = async (): Promise<void> => {
    for (const [index, item] of queue) results[index] = await run(item, index)
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}
