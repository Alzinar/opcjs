import { type CreateSubscriptionResponse, type NodeId, StatusCode } from 'opcjs-base'

import type { NamespaceTable } from '../namespaceTable.js'
import type { FailedItem } from './subscription.js'
import {
  type EventSubscriptionCallback, SubscriptionHandlerEntry, type ValueSubscriptionCallback,
} from './subscriptionHandlerEntry.js'
import type { EventSubscriptionOptions } from './subscriptionOptions.js'

/** What the application has subscribed to: everything the client needs to create the subscription again. */
export type SubscriptionRequest = {
  readonly isEvent: boolean
  readonly ids: readonly NodeId[]
  readonly callback: ValueSubscriptionCallback | EventSubscriptionCallback
  readonly options?: EventSubscriptionOptions
  /** Namespaces that the NodeIds refer to; undefined if they are not known. */
  readonly namespaceTable: Promise<NamespaceTable | undefined>
}

/** A subscription of the application. It stays the same if the client has to create it again on the server. */
export class SubscriptionRecord {
  entries: SubscriptionHandlerEntry[] = []
  failedItems: readonly FailedItem[] = []
  /** Whether the client may create it again, i.e. `subscribe()` was successful, and nobody wants to delete it. */
  isRestorable = false
  /** Whether the server has sent anything for it since it was created. */
  hasReceivedMessage = false
  /** Id of a subscription that the server may still have, although its creation was not finished. */
  unfinishedId?: number
  private response?: CreateSubscriptionResponse

  constructor(readonly request: SubscriptionRequest) {}

  /** To be called when the server has created the subscription. */
  setCreated(response: CreateSubscriptionResponse, entries: SubscriptionHandlerEntry[]): void {
    this.response = response
    this.entries = entries
    this.failedItems = []
    this.hasReceivedMessage = false
  }

  get subscriptionId(): number {
    return this.response?.subscriptionId ?? 0
  }

  get revisedPublishingInterval(): number {
    return this.response?.revisedPublishingInterval ?? 0
  }

  get revisedLifetimeCount(): number {
    return this.response?.revisedLifetimeCount ?? 0
  }

  get revisedMaxKeepAliveCount(): number {
    return this.response?.revisedMaxKeepAliveCount ?? 0
  }

  /**
   * Returns the NodeIds for the current namespaces of the server: after a restart, they may have other
   * indexes, and the original NodeIds would be those of other nodes (OPC UA Part 4 §5.7.1).
   *
   * @returns `missing` contains the nodes whose namespace does not exist any more.
   * @throws If there is nothing left to monitor, or the event filter may refer to other nodes now.
   */
  async renewNodeIds(newTable: NamespaceTable | undefined): Promise<{ ids: NodeId[]; missing: FailedItem[] }> {
    const { request } = this
    const oldTable = await request.namespaceTable
    if (oldTable === undefined || newTable === undefined || keepsIndexes(oldTable, newTable)) {
      return { ids: [...request.ids], missing: [] }
    }
    if (request.options?.eventFilter) {
      throw new Error('The namespaces of the server have changed, so its event filter may not be valid any more')
    }
    const isMissing = ({ namespace }: NodeId): boolean => {
      const uri = oldTable.getUri(namespace)
      return namespace !== 0 && (uri === undefined || newTable.getIndex(uri) === undefined)
    }
    const missing = request.ids.filter(isMissing).map(id => ({ id, statusCode: StatusCode.BadNodeIdUnknown }))
    if (missing.length === request.ids.length || (request.isEvent && missing.length > 0)) {
      throw new Error(`The namespace of ${missing[0].id.toString()} does not exist any more`)
    }
    return {
      ids: request.ids.filter(id => !isMissing(id)).map(id => oldTable.remapNodeId(id, newTable)),
      missing,
    }
  }
}

/** Whether all namespaces have the same index as before. There may be additional ones. */
function keepsIndexes(oldTable: NamespaceTable, newTable: NamespaceTable): boolean {
  return oldTable.getUris().every((uri, index) => newTable.getUri(index) === uri)
}
