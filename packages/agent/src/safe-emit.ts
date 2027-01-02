/** Call a listener. What it throws, or rejects with later, is ignored. */
export function safeEmit<TArgs extends unknown[]>(
  listener: ((...args: TArgs) => void) | undefined,
  ...args: TArgs
): void {
  try {
    const result = listener?.(...args) as unknown;
    if (result !== undefined) {
      // An async listener is still best-effort: observe its rejection so it
      // cannot surface as an unhandled rejection. Promise.resolve adopts
      // promises from other realms, which instanceof would miss.
      void Promise.resolve(result).catch(() => undefined);
    }
  } catch {
    // Intentionally swallowed.
  }
}
