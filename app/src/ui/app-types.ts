import type { IAppState } from '../lib/app-state'
import type { Dispatcher } from './dispatcher'
import type { AppStore, GitHubUserStore, IssuesStore } from '../lib/stores'
import type { RepositoryStateCache } from '../lib/stores/repository-state-cache'
import type { AheadBehindStore } from '../lib/stores/ahead-behind-store'
import type { NotificationsDebugStore } from '../lib/stores/notifications-debug-store'

export interface IAppProps {
  readonly dispatcher: Dispatcher
  readonly repositoryStateManager: RepositoryStateCache
  readonly appStore: AppStore
  readonly issuesStore: IssuesStore
  readonly gitHubUserStore: GitHubUserStore
  readonly aheadBehindStore: AheadBehindStore
  readonly notificationsDebugStore: NotificationsDebugStore
  readonly startTime: number
}

/** The live props and state the extracted app actions read when invoked. */
export interface IAppActionHost {
  readonly props: IAppProps
  readonly state: IAppState
}
