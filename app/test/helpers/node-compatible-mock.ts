import { onTestCleanup, type TestCleanupContext } from './temp'

type AnyFunction = (...args: any[]) => any

type NodeCompatibleCall<T extends AnyFunction> = Parameters<T> & {
  readonly arguments: Parameters<T>
  readonly result: ReturnType<T>
}

/** Transitional dual-shape API used while assisted-commit tests are converted. */
export type NodeCompatibleMock<T extends AnyFunction> = T & {
  readonly mock: {
    readonly calls: Array<NodeCompatibleCall<T>>
    readonly results: Array<{ readonly value: ReturnType<T> }>
    callCount(): number
    mockImplementation(implementation: T): NodeCompatibleMock<T>
    mockImplementationOnce(implementation: T): NodeCompatibleMock<T>
    resetCalls(): void
    restore(): void
  }
  mockImplementation(implementation: T): NodeCompatibleMock<T>
  mockImplementationOnce(implementation: T): NodeCompatibleMock<T>
  mockClear(): NodeCompatibleMock<T>
  mockRestore(): NodeCompatibleMock<T>
}

function createMock<T extends AnyFunction>(
  initial: T,
  restore: () => void
): NodeCompatibleMock<T> {
  let implementation: T = initial
  const once = new Map<number, T>()
  const calls: Array<
    Parameters<T> & {
      readonly arguments: Parameters<T>
      result: ReturnType<T> | undefined
      value: ReturnType<T> | undefined
      error: unknown
      readonly this: unknown
    }
  > = []
  const mocked = function (this: unknown, ...args: Parameters<T>) {
    const index = calls.length
    const run = once.get(index) ?? implementation
    once.delete(index)
    const call = Object.assign([...args], {
      arguments: args,
      result: undefined as ReturnType<T> | undefined,
      value: undefined as ReturnType<T> | undefined,
      error: undefined as unknown,
      this: this,
    }) as unknown as Parameters<T> & {
      readonly arguments: Parameters<T>
      result: ReturnType<T> | undefined
      value: ReturnType<T> | undefined
      error: unknown
      readonly this: unknown
    }
    // Like node:test, a call is recorded once it has run: inside the
    // implementation, `callCount()` does not yet include the current call.
    try {
      const result = run.apply(this, args)
      call.result = result
      call.value = result
      calls.push(call)
      return result
    } catch (error) {
      call.error = error
      calls.push(call)
      throw error
    }
  } as NodeCompatibleMock<T>

  const mockApi = {
    mockImplementation: (next: T) => {
      implementation = next
      return mocked
    },
    mockImplementationOnce: (next: T, onCall?: number) => {
      once.set(onCall ?? calls.length, next)
      return mocked
    },
    mockClear: () => {
      calls.length = 0
      return mocked
    },
    mockRestore: () => {
      restore()
      return mocked
    },
  }
  Object.assign(mocked, mockApi)
  Object.defineProperty(mocked, 'mock', {
    value: {
      calls,
      results: calls,
      callCount: () => calls.length,
      mockImplementation: (next: T) => {
        implementation = next
      },
      mockImplementationOnce: (next: T, onCall?: number) => {
        once.set(onCall ?? calls.length, next)
      },
      resetCalls: () => {
        calls.length = 0
      },
      restore,
    },
  })
  return mocked
}

/** Create a standalone legacy-shaped mock. */
export function nodeCompatibleFn<T extends AnyFunction>(): NodeCompatibleMock<T>
export function nodeCompatibleFn<T extends AnyFunction>(
  implementation: T
): NodeCompatibleMock<T>
export function nodeCompatibleFn<T extends AnyFunction>(implementation?: T) {
  return createMock((implementation ?? (() => undefined)) as T, () => {})
}

type ObjectMethod<T, K> = K extends keyof T
  ? T[K] extends AnyFunction
    ? T[K]
    : AnyFunction
  : AnyFunction

/**
 * Replace a method while preserving the legacy mock call shape. The
 * implementation is deliberately loose here; the returned mock keeps the
 * object method's type so legacy call assertions remain type-checked.
 */
export function nodeCompatibleMethod<
  T extends object,
  K extends keyof T & string,
>(
  t: TestCleanupContext,
  object: T,
  method: K,
  implementation?: AnyFunction
): NodeCompatibleMock<ObjectMethod<T, K>> {
  const descriptorOwner = (() => {
    let owner: object | null = object
    while (owner !== null && !Object.hasOwn(owner, method)) {
      owner = Object.getPrototypeOf(owner)
    }
    return owner
  })()
  const descriptor =
    descriptorOwner === null
      ? undefined
      : Object.getOwnPropertyDescriptor(descriptorOwner, method)
  const hadOwn = Object.hasOwn(object, method)
  const original = (object as any)[method] as AnyFunction
  const restore = () => {
    if (hadOwn && descriptor !== undefined) {
      Object.defineProperty(object, method, descriptor)
    } else {
      delete (object as any)[method]
    }
  }
  const mocked = createMock(
    (implementation ?? original) as ObjectMethod<T, K>,
    restore
  )
  Object.defineProperty(object, method, {
    configurable: true,
    enumerable: descriptor?.enumerable ?? true,
    writable: true,
    value: mocked,
  })
  onTestCleanup(t, () => {
    restore()
  })
  return mocked
}
