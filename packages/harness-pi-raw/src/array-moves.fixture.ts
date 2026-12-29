const MOVING_METHODS = [
  'shift',
  'unshift',
  'splice',
  'slice',
  'reverse',
  'copyWithin',
] as const;

/**
 * Count the array items that `run` makes built-in methods move, taking the
 * worst case of one move per item for every call. Unlike a time limit, the
 * count is the same on every machine.
 */
export async function countArrayMoves(
  run: () => Promise<void>,
): Promise<number> {
  const prototype = Array.prototype as unknown as Record<
    string,
    (...args: unknown[]) => unknown
  >;
  const originals = MOVING_METHODS.map(name => [name, prototype[name]] as const);
  let moves = 0;
  for (const [name, original] of originals) {
    prototype[name] = function (this: unknown[], ...args) {
      moves += this.length;
      return original!.apply(this, args);
    };
  }
  try {
    await run();
  } finally {
    for (const [name, original] of originals) {
      prototype[name] = original!;
    }
  }
  return moves;
}
