import {
    CallMethodRequest,
    DataChangeNotification,
    EventNotificationList,
    ExpandedNodeId,
    getLogger,
    NodeId,
    StatusChangeNotification,
    StatusCode,
    StatusCodeToString,
    SubscriptionAcknowledgement,
    Variant,
    uaUint32,
    type CreateSubscriptionResponse,
} from 'opcjs-base'

import { MethodService } from '../services/methodService.js'
import { MonitoredItemService } from '../services/monitoredItemService.js'
import { SubscriptionService } from '../services/subscriptionService.js'
import type { Subscription } from './subscription.js'
import {
    type EventSubscriptionCallback,
    SubscriptionHandlerEntry,
    type ValueSubscriptionCallback,
} from './subscriptionHandlerEntry.js'
import type { EventSubscriptionOptions, SubscriptionOptions } from './subscriptionOptions.js'

// OPC UA Part 4, §5.14 — Subscriptions and Monitored Items
const NODE_ID_DATA_CHANGE_NOTIFICATION = 811
const NODE_ID_STATUS_CHANGE_NOTIFICATION = 818
const NODE_ID_EVENT_NOTIFICATION_LIST = 914
const NODE_ID_EVENT_NOTIFICATION_LIST_BINARY = 916
const CONDITION_TYPE_NODE_ID = NodeId.newNumeric(0, 2782)
const CONDITION_REFRESH_METHOD_ID = NodeId.newNumeric(0, 3875)

type ActiveSubscription = {
    response: CreateSubscriptionResponse
    isDeleting: boolean
    publishInFlight: boolean
    deletePromise?: Promise<void>
}

export class SubscriptionHandler {
    private logger = getLogger('SubscriptionHandler')
    private entries: SubscriptionHandlerEntry[] = []
    private nextHandle = 0
    private active?: ActiveSubscription
    private isCreatingSubscription = false
    private isDeletingSubscription = false

    onShutdown?: () => void

    /** Returns true when a subscription is active. */
    hasActiveSubscription(): boolean {
        return this.active !== undefined
    }

    /**
     * Creates a data-change subscription.
     */
    async subscribe(
        ids: NodeId[],
        callback: ValueSubscriptionCallback,
        options?: SubscriptionOptions,
    ): Promise<Subscription> {
        return this.createSubscription(false, ids, callback, options)
    }

    /**
     * Creates the single allowed subscription with EventNotifier monitored items.
     */
    async subscribeEvent(
        ids: NodeId[],
        callback: EventSubscriptionCallback,
        options?: EventSubscriptionOptions,
    ): Promise<Subscription> {
        if (ids.length === 0) {
            throw new Error('Cannot subscribe to events without EventNotifier NodeIds')
        }
        return this.createSubscription(true, ids, callback, options)
    }

    private async createSubscription(
        isEvent: boolean,
        ids: NodeId[],
        callback: ValueSubscriptionCallback | EventSubscriptionCallback,
        options?: SubscriptionOptions | EventSubscriptionOptions,
    ): Promise<Subscription> {
        if (this.active || this.isCreatingSubscription || this.isDeletingSubscription) {
            throw new Error('Subscribing more than once is not implemented')
        }

        this.isCreatingSubscription = true
        let response: CreateSubscriptionResponse | undefined
        try {
            response = await this.subscriptionService.createSubscription(options)
            const subscriptionId = response.subscriptionId
            const createdEntries = ids.map((id) => new SubscriptionHandlerEntry(
                subscriptionId,
                this.nextHandle++,
                id,
                callback,
                isEvent,
            ))
            this.entries = createdEntries

            try {
                if (isEvent) {
                    await this.monitoredItemService.createEventMonitoredItems(
                        subscriptionId,
                        createdEntries.map(({ id, handle }) => ({ id, handle })),
                        options,
                    )
                } else {
                    await this.monitoredItemService.createMonitoredItems(
                        subscriptionId,
                        createdEntries.map(({ id, handle }) => ({ id, handle })),
                        options,
                    )
                }
            } catch (error) {
                this.entries = []
                try {
                    await this.subscriptionService.deleteSubscriptions([subscriptionId])
                } catch (cleanupError) {
                    this.logger.warn(
                        `Failed to clean up subscription ${subscriptionId}: ${cleanupError}`,
                    )
                }
                throw error
            }

            const active = {
                response,
                isDeleting: false,
                publishInFlight: false,
            }
            this.active = active
            const publicSubscription = Object.freeze<Subscription>({
                subscriptionId,
                revisedPublishingInterval: response.revisedPublishingInterval,
                revisedLifetimeCount: response.revisedLifetimeCount,
                revisedMaxKeepAliveCount: response.revisedMaxKeepAliveCount,
                conditionRefresh: () => this.conditionRefresh(active),
                delete: () => this.deleteSubscription(active),
            })
            void this.publishLoop(active, [])
            return publicSubscription
        } finally {
            this.isCreatingSubscription = false
        }
    }

    private async conditionRefresh(active: ActiveSubscription): Promise<void> {
        this.assertActive(active)
        if (!this.methodService) {
            throw new Error('ConditionRefresh is unavailable')
        }

        const request = new CallMethodRequest()
        request.objectId = CONDITION_TYPE_NODE_ID
        request.methodId = CONDITION_REFRESH_METHOD_ID
        request.inputArguments = [Variant.newFrom(uaUint32(active.response.subscriptionId))]
        const responses = await this.methodService.call([request])
        const result = responses[0]
        if (result === undefined || result.statusCode !== StatusCode.Good) {
            const status = result?.statusCode
            throw new Error(
                `ConditionRefresh failed: ${
                    status === undefined ? 'missing operation result' : StatusCodeToString(status)
                }`,
            )
        }
    }

    private deleteSubscription(active: ActiveSubscription): Promise<void> {
        if (!this.isActive(active)) {
            return Promise.resolve()
        }
        if (active.deletePromise) {
            return active.deletePromise
        }

        active.isDeleting = true
        this.isDeletingSubscription = true
        const deletePromise = (async () => {
            try {
                await this.subscriptionService.deleteSubscriptions([
                    active.response.subscriptionId,
                ])
                if (this.isActive(active)) {
                    this.active = undefined
                    this.entries = []
                }
            } finally {
                active.isDeleting = false
                active.deletePromise = undefined
                this.isDeletingSubscription = false
                if (this.isActive(active) && !active.publishInFlight) {
                    void this.publishLoop(active, [])
                }
            }
        })()
        active.deletePromise = deletePromise
        return deletePromise
    }

    private assertActive(active: ActiveSubscription): void {
        if (!this.isActive(active)) {
            throw new Error('Subscription is no longer active')
        }
    }

    private isActive(active: ActiveSubscription): boolean {
        return this.active === active
    }

    private async publishLoop(
        active: ActiveSubscription,
        pendingAcknowledgements: SubscriptionAcknowledgement[],
    ): Promise<void> {
        if (!this.isActive(active) || active.publishInFlight || active.isDeleting) {
            return
        }

        active.publishInFlight = true
        let response
        try {
            response = await this.subscriptionService.publish(pendingAcknowledgements)
        } catch (error) {
            active.publishInFlight = false
            if (!this.isActive(active)) {
                return
            }
            if (active.isDeleting) {
                return
            }
            this.logger.error(`Publish failed, stopping publish loop: ${error}`)
            this.active = undefined
            this.entries = []
            return
        }
        active.publishInFlight = false

        if (!this.isActive(active)) {
            return
        }

        const {
            subscriptionId,
            availableSequenceNumbers,
            moreNotifications,
            notificationMessage,
        } = response
        if (subscriptionId !== active.response.subscriptionId) {
            this.logger.warn(
                `Ignoring PublishResponse for stale subscription ${subscriptionId}.`,
            )
            return
        }

        const notificationDatas = notificationMessage?.notificationData ?? []
        const seqNumber = notificationMessage?.sequenceNumber
        const nextAcknowledgements: SubscriptionAcknowledgement[] = []
        if (notificationDatas.length > 0 && seqNumber !== undefined) {
            const isAvailable = !availableSequenceNumbers
                || availableSequenceNumbers.includes(seqNumber)
            if (isAvailable) {
                const acknowledgement = new SubscriptionAcknowledgement()
                acknowledgement.subscriptionId = subscriptionId
                acknowledgement.sequenceNumber = seqNumber
                nextAcknowledgements.push(acknowledgement)
            }
        }

        for (const notificationData of notificationDatas) {
            const decodedData = notificationData.data
            const rawTypeId = notificationData.typeId
            const typeNodeId = rawTypeId instanceof ExpandedNodeId
                ? rawTypeId.nodeId
                : rawTypeId

            if (
                typeNodeId.namespace === 0
                && typeNodeId.identifier === NODE_ID_DATA_CHANGE_NOTIFICATION
            ) {
                const dataChangeNotification = decodedData as DataChangeNotification
                for (const item of dataChangeNotification.monitoredItems) {
                    const entry = this.entries.find((candidate) =>
                        candidate.subscriptionId === subscriptionId
                        && candidate.handle === item.clientHandle
                        && !candidate.isEvent,
                    )
                    if (entry) {
                        ;(entry.callback as ValueSubscriptionCallback)([
                            { id: entry.id, value: item.value.value?.value },
                        ])
                    }
                }
            } else if (
                typeNodeId.namespace === 0
                && (
                    typeNodeId.identifier === NODE_ID_EVENT_NOTIFICATION_LIST
                    || typeNodeId.identifier === NODE_ID_EVENT_NOTIFICATION_LIST_BINARY
                )
            ) {
                const eventNotificationList = decodedData as EventNotificationList
                const batches = new Map<
                    EventSubscriptionCallback,
                    { id: NodeId; eventFields: Variant[] }[]
                >()
                for (const item of eventNotificationList.events) {
                    const entry = this.entries.find((candidate) =>
                        candidate.subscriptionId === subscriptionId
                        && candidate.handle === item.clientHandle
                        && candidate.isEvent,
                    )
                    if (entry) {
                        const callback = entry.callback as EventSubscriptionCallback
                        const batch = batches.get(callback) ?? []
                        batch.push({ id: entry.id, eventFields: item.eventFields })
                        batches.set(callback, batch)
                    }
                }
                for (const [callback, events] of batches) {
                    try {
                        callback(events)
                    } catch (error) {
                        this.logger.error(`Event subscription callback failed: ${error}`)
                    }
                }
            } else if (
                typeNodeId.namespace === 0
                && typeNodeId.identifier === NODE_ID_STATUS_CHANGE_NOTIFICATION
            ) {
                const statusChange = decodedData as StatusChangeNotification
                this.logger.warn(
                    `Subscription ${subscriptionId} status changed: `
                    + `0x${statusChange.status?.toString(16).toUpperCase()}`,
                )
                this.active = undefined
                this.entries = []
                if (
                    statusChange.status === StatusCode.BadShutdown
                    || statusChange.status === StatusCode.BadServerHalted
                ) {
                    this.logger.warn(
                        'Server shutdown announced via StatusChangeNotification — '
                        + 'triggering reconnect.',
                    )
                    this.onShutdown?.()
                }
                return
            } else {
                this.logger.warn(
                    `Notification data type ${typeNodeId.namespace}:${typeNodeId.identifier} `
                    + 'is not supported.',
                )
            }
        }

        if (active.isDeleting) {
            return
        }
        if (moreNotifications) {
            void this.publishLoop(active, nextAcknowledgements)
        } else {
            setTimeout(
                () => void this.publishLoop(active, nextAcknowledgements),
                0,
            )
        }
    }

    constructor(
        private subscriptionService: SubscriptionService,
        private monitoredItemService: MonitoredItemService,
        private methodService?: MethodService,
    ) {}
}
