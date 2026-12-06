import type { ChildProcess } from 'node:child_process'
import type { IBackendWebSocketState, IDom } from '../backend-websocket-harness'

export interface IStartedBackendWebSocketState extends IBackendWebSocketState {
  server: ChildProcess
  directory: string
  dom: IDom
}

export function startedBackendWebSocketState(
  state: IBackendWebSocketState
): IStartedBackendWebSocketState {
  const { server, directory, dom } = state
  if (!server || !directory || !dom)
    throw new Error('The integration bridge session has not started')
  return Object.assign(state, { server, directory, dom })
}
