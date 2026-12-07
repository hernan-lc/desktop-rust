/**
 * Disable application timer callbacks without breaking Node HTTP clients in
 * the shared jsdom global. Undici expects the timeout object it creates to
 * expose Node's `unref`/`ref` methods even when tests replace `setTimeout`.
 */
export function installNoopWindowTimeout(): void {
  window.setTimeout = (() => {
    const id = {
      ref: () => id,
      unref: () => id,
    }
    return id
  }) as unknown as typeof window.setTimeout
}
