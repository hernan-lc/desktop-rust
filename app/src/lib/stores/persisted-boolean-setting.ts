import { setBoolean } from '../local-storage'

/** Create a setter for boolean preferences backed by local storage. */
export function createPersistedBooleanSetting(emitUpdate: () => void) {
  return (
    key: string,
    value: boolean,
    assign: (value: boolean) => void,
    afterPersist?: () => void
  ): Promise<void> => {
    assign(value)
    setBoolean(key, value)
    afterPersist?.()
    emitUpdate()

    return Promise.resolve()
  }
}
