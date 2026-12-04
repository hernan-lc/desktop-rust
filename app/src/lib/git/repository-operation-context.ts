/**
 * Synchronously visible operation context.
 *
 * Async propagation is deliberately absent in every realm: a webview cannot
 * track async resources, and ownership that survives awaits must be threaded
 * explicitly through operation scopes. The store is visible only inside the
 * synchronous portion of `run`, matching the webview shim exactly.
 */
export function createRepositoryOperationContext<T>() {
  let current: T | undefined

  const run = <TResult>(
    value: T | undefined,
    operation: () => TResult
  ): TResult => {
    const previous = current
    current = value
    try {
      return operation()
    } finally {
      current = previous
    }
  }

  return {
    getStore: () => current,
    supportsAsyncPropagation: false,
    run,
    exit: <TResult>(operation: () => TResult) => run(undefined, operation),
  }
}
