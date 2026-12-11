// A small worker pool for the ingesters' per-transaction lookups: a few
// requests in flight at once, without bursting past the public endpoints'
// rate limits.

/**
 * Calls `fn` on every item with at most `workers` calls in flight.
 * @returns the results, in the order of `items`
 * @throws the first error; calls already started still finish
 */
export async function mapConcurrent<T, R>(items: readonly T[], workers: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      results[i] = await fn(items[i]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(workers, items.length) }, worker))
  return results
}
