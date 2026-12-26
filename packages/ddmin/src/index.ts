/**
 * - `FAIL`: the candidate still reproduces the bug.
 * - `PASS`: the candidate ran and the bug did not appear.
 * - `UNRESOLVED`: no usable answer. Treated as "does not reproduce".
 */
export type Verdict = "FAIL" | "PASS" | "UNRESOLVED";

export type TestFn<T> = (candidate: readonly T[]) => Promise<Verdict>;

/**
 * Reduces `items` to a 1-minimal failing subsequence: removing any single
 * item from the result makes the failure disappear.
 *
 * The caller must ensure that `items` as a whole gives `FAIL`, that the empty
 * list does not, and that `test` is deterministic. None of this is checked.
 * Inputs of 0 or 1 items are returned without calling `test`.
 *
 * All candidates in a round are tested concurrently, so `test` must limit its
 * own concurrency if it needs to. If a verdict that the search depends on
 * rejects, `ddmin` rejects with the same error.
 */
export async function ddmin<T>(
  items: readonly T[],
  test: TestFn<T>,
): Promise<T[]> {
  let current = [...items];
  let n = 2;

  while (current.length >= 2) {
    const chunks = split(current, n);
    const failingChunk = await firstFailing(chunks, test);
    if (failingChunk) {
      current = failingChunk;
      n = 2;
      continue;
    }

    // With two chunks, each complement is the other chunk: already tested.
    if (n > 2) {
      const complements = chunks.map((_, i) => chunks.toSpliced(i, 1).flat(1) as T[]);
      const failingComplement = await firstFailing(complements, test);
      if (failingComplement) {
        current = failingComplement;
        n -= 1;
        continue;
      }
    }

    if (n >= current.length) break;
    n = Math.min(2 * n, current.length);
  }

  return current;
}

/** Splits into `n` contiguous, non-empty chunks. Requires `n <= items.length`. */
function split<T>(items: readonly T[], n: number): T[][] {
  return Array.from({ length: n }, (_, i) =>
    items.slice(
      Math.floor((i * items.length) / n),
      Math.floor(((i + 1) * items.length) / n),
    ),
  );
}

/**
 * Starts every candidate at once and returns the failing one with the lowest
 * index. Reading verdicts in index order keeps the search path independent of
 * which test finishes first, and returns as soon as the winner is certain.
 */
async function firstFailing<T>(
  candidates: readonly T[][],
  test: TestFn<T>,
): Promise<T[] | undefined> {
  const verdicts = candidates.map(async (candidate) => test(candidate));
  // A rejection above the winning index is never awaited below. Mark it as
  // handled so that it does not surface as an unhandled rejection.
  for (const verdict of verdicts) verdict.catch(() => {});

  for (const [i, verdict] of verdicts.entries()) {
    if ((await verdict) === "FAIL") return candidates[i];
  }
  return undefined;
}
