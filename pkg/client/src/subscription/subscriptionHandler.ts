import {
    CallMethodRequest,
    ChannelClosedError,
    DataChangeNotification,
    DEFAULT_REQUEST_TIMEOUT_MS,
    EventNotificationList,
    ExpandedNodeId,
    getLogger,
    MAX_TIMER_DELAY_MS,
    NodeId,
    NotificationMessage,
    PublishResponse,
    ServiceError,
    StatusChangeNotification,
    StatusCode,
    StatusCodeToString,
    SubscriptionAcknowledgement,
    TransferResult,
    Variant,
    uaUint32,
} from 'opcjs-base'

import {
    getStatusCode, isConnectionLost, isOutcomeUnknown, isServerHalted, isTemporary, needsNewConnection, toUnknownOutcome,
} from '../failures.js'
import type { NamespaceTable } from '../namespaceTable.js'
import { callApplication } from '../recoveryFailure.js'
import type { MethodService } from '../services/methodService.js'
import { MonitoredItemService } from '../services/monitoredItemService'
import { SubscriptionService } from '../services/subscriptionService'
import type { Subscription } from './subscription.js'
import type { EventSubscriptionOptions, SubscriptionOptions } from './subscriptionOptions.js'
import { getMissedCount, getNextSequenceNumber } from './sequenceNumber.js'
import { SubscriptionRecord } from './subscriptionRecord.js'
import { SubscriptionHandlerEntry, type EventSubscriptionCallback, type ValueSubscriptionCallback } from './subscriptionHandlerEntry.js'

// OPC UA Part 4, §5.14 — Subscriptions and Monitored Items

/** Node type IDs for notification payloads (OPC UA Part 4, §7.21) */
const NODE_ID_DATA_CHANGE_NOTIFICATION = 811
const NODE_ID_STATUS_CHANGE_NOTIFICATION = 818
const NODE_ID_EVENT_NOTIFICATION_LIST = 914
const NODE_ID_EVENT_NOTIFICATION_LIST_BINARY = 916

/**
 * Default number of `Publish` requests kept outstanding on the server at all times
 * (Subscription Client Publish Multiple conformance unit — OPC UA Part 4, §5.13.5).
 */
const DEFAULT_PUBLISH_PIPELINE_DEPTH = 2

const SESSION_REPLACED_MESSAGE =
    'The server did not keep the Session of the client, and did not transfer its subscriptions to the new one'
const NOT_RESTORED_MESSAGE = 'The server has lost subscriptions, and the client could not create them again'

export class SubscriptionHandler {
    private logger = getLogger('SubscriptionHandler')
    /** The subscriptions that the server has, by their current id. */
    private subscriptions = new Map<number, SubscriptionRecord>()
    /** Those that the server has lost, and that the client will create again. */
    private readonly lostSubscriptions = new Set<SubscriptionRecord>()
    /** Service that {@link restoreSubscriptions} is working with, as long as it does. */
    private restoringService?: SubscriptionService
    /**
     * Longest time (ms) between two responses to Publish requests, for each subscription: after
     * `maxKeepAliveCount` publishing intervals without a notification, the server has to send a
     * keep-alive message (OPC UA Part 4, §5.14.1.1).
     */
    private keepAliveIntervals = new Map<number, number>()
    /** Sequence number that the next message of each subscription must have. */
    private expectedSequenceNumbers = new Map<number, number>()
    /** Whether messages may have been lost together with a connection. */
    private hasToRepublish = false
    /** Whether the subscriptions may still belong to a previous Session. */
    private hasToTransfer = false
    /** Settles, without an error, when {@link transferSubscriptions} has ended. */
    private transfer?: Promise<void>
    /** Expires if the server does not answer Publish requests any more, see {@link watchPublishing}. */
    private watchdog?: ReturnType<typeof setTimeout>
    private nextHandle = 0
    /** What the application has got for each subscription. */
    private readonly handles = new WeakMap<SubscriptionRecord, Subscription>()
    private isRunning = false
    /**
     * Acknowledgements for notifications received but not yet confirmed to the server.
     * Drained (and cleared) by the next outgoing Publish request, regardless of which
     * pipeline worker sends it — Publish is a per-Session service, not per-Subscription
     * (Subscription Client Multiple conformance unit).
     */
    private acknowledgementQueue: SubscriptionAcknowledgement[] = []
    /**
     * Incremented every time the publish pipeline (re)starts. Pipeline workers capture
     * their starting generation and stop looping once it no longer matches, so stale
     * workers from a previous run (e.g. before a `stop()` + `restartPublishLoop()` cycle)
     * cannot resurrect and duplicate the pipeline.
     */
    private generation = 0
    /** Number of workers of the current generation, i.e. of Publish requests under way. */
    private workerCount = 0

    /**
     * Optional callback invoked when the server announces a shutdown via a
     * `StatusChangeNotification` with status `BadShutdown` or `BadServerHalted`
     * (OPC UA Part 4, §5.13.6.2 — Session Client Detect Shutdown).
     *
     * Assign this before calling `subscribe()`.  The client sets it automatically
     * in `initServices()` to trigger a reconnect.
     */
    onShutdown?: () => void

    /**
     * Optional callback invoked when a Publish request fails, but may succeed on a new
     * connection, e.g. because the channel was closed.
     *
     * When fired the publish loop has already stopped.  The client sets this
     * automatically in `initServices()` to trigger a reconnect and loop restart.
     */
    onPublishError?: () => void

    /**
     * Optional callback invoked when the server does not report anything for subscriptions any
     * more, and the client could not create them again and has forgotten them.
     */
    onSubscriptionsLost?: (subscriptionIds: number[], error: Error) => void

    /** Optional callback invoked when the client has created a lost subscription again. */
    onSubscriptionRestored?: (subscription: Subscription) => void

    /**
     * Returns the current namespaces of the server, after it has read them for the current Session.
     * Without it, NodeIds are expected to stay the same.
     */
    getNamespaceTable?: () => Promise<NamespaceTable | undefined>

    /** Returns true when at least one subscription is active and the publish loop is running. */
    hasActiveSubscription(): boolean {
        return this.isRunning && this.subscriptions.size > 0
    }

    /** Whether a running subscription makes the server send something at least every `intervalMs`. */
    reportsWithin(intervalMs: number): boolean {
        return this.hasActiveSubscription() && this.getShortestKeepAliveInterval() <= intervalMs
    }

    /** Returns true when there are subscriptions, even if they have to be restored first. */
    hasEntries(): boolean {
        return this.subscriptions.size > 0 || this.lostSubscriptions.size > 0
    }

    /**
     * Stops the publish pipeline and detaches the reconnect callbacks.
     *
     * Call this during an explicit `Client.disconnect()`, before tearing down the
     * channel: closing the channel now rejects any in-flight Publish request, and
     * without this the resulting `onPublishError` would trigger an unwanted
     * auto-reconnect right after the application asked to disconnect.
     */
    stop(): void {
        this.clear()
        this.onShutdown = undefined
        this.onPublishError = undefined
        this.onSubscriptionsLost = undefined
        this.onSubscriptionRestored = undefined
    }

    /**
     * To be called when the server does not have subscriptions any more. Publish requests for them
     * would only fail. The client creates them again if possible, otherwise the application is told.
     *
     * @param error - Reason for the application.
     * @param isRestorable - Decides which of them the client creates again.
     */
    private handleLostSubscriptions(
        ids: number[],
        error: Error,
        isRestorable: (record: SubscriptionRecord) => boolean = () => true,
    ): void {
        const givenUp: number[] = []
        for (const id of ids) {
            const record = this.subscriptions.get(id)
            if (record === undefined) continue
            this.removeSubscription(id)
            if (record.isRestorable && isRestorable(record)) {
                this.logger.warn(`Subscription ${id} is lost and will be created again: ${error}`)
                this.lostSubscriptions.add(record)
            } else {
                givenUp.push(id)
            }
        }
        if (givenUp.length > 0) this.onSubscriptionsLost?.(givenUp, error)
    }

    /**
     * Gives up all subscriptions because the server refuses to report anything for them. It would do
     * so on a new connection as well, and the client would reconnect forever.
     */
    private abandonSubscriptions(error: Error): void {
        const ids = [...this.subscriptions.keys()]
        this.handleLostSubscriptions(ids, error, () => false)
        // Otherwise the server would keep them, and their notifications, until their lifetime ends.
        this.subscriptionService.deleteSubscriptions(ids).catch((cleanupError: unknown) => {
            this.logger.debug(`Failed to delete subscriptions ${ids.join(', ')}: ${cleanupError}`)
        })
    }

    private clear(): void {
        this.isRunning = false
        this.generation++
        this.subscriptions.clear()
        this.lostSubscriptions.clear()
        this.keepAliveIntervals.clear()
        this.expectedSequenceNumbers.clear()
        this.hasToRepublish = false
        this.hasToTransfer = false
        clearTimeout(this.watchdog)
        this.acknowledgementQueue = []
    }

    /**
     * Replaces the underlying OPC UA service instances after a channel/session reconnect.
     * Call this when the secure channel has been re-established but the subscription
     * entries (callbacks, node IDs, server-side IDs) should be preserved.
     */
    updateServices(subscriptionService: SubscriptionService, monitoredItemService: MonitoredItemService, methodService?: MethodService): void {
        this.subscriptionService = subscriptionService
        this.monitoredItemService = monitoredItemService
        this.methodService = methodService
        this.hasToRepublish = this.subscriptions.size > 0
    }

    /**
     * To be called when the client has a new Session because the server did not know the previous one
     * any more. The subscriptions may have outlived it, so {@link restartPublishLoop} transfers them
     * to the new one (OPC UA Part 4, §6.7).
     */
    handleSessionReplaced(): void {
        if (this.subscriptions.size === 0) return
        this.hasToTransfer = true
        // Requests that are still under way belong to the previous Session.
        this.isRunning = false
        this.generation++
        clearTimeout(this.watchdog)
    }

    /**
     * Restarts the publish pipeline if there are entries and it is not already running.
     * Call this after `updateServices()` to resume notifications on a re-established channel
     * where the server-side subscriptions are still alive. It first transfers them to the current
     * Session if necessary, and requests the messages that were lost with the previous channel. It also
     * creates the subscriptions again that the server has lost.
     */
    restartPublishLoop(): void {
        void this.restoreSubscriptions()
        if (this.isRunning || this.subscriptions.size === 0) return
        this.isRunning = true
        if (this.hasToTransfer || this.hasToRepublish) {
            void this.resumePublishing(++this.generation)
        } else {
            this.startPublishPipeline()
        }
    }

    /**
     * Requests lost messages before any new ones, which could otherwise make the server discard them
     * (OPC UA Part 4, §6.7).
     */
    private async resumePublishing(myGeneration: number): Promise<void> {
        if (this.hasToTransfer) {
            this.transfer = this.transferSubscriptions(myGeneration)
            await this.transfer
            if (this.generation !== myGeneration || !this.isRunning) return
        }
        for (const subscriptionId of [...this.subscriptions.keys()]) {
            try {
                await this.republishLostMessages(subscriptionId, myGeneration)
            } catch (error) {
                if (this.generation !== myGeneration) return
                if (isConnectionLost(error) || isTemporary(error)) {
                    this.stopPublishing(error as Error)
                    return
                }
                this.handleRepublishError(subscriptionId, error as Error)
            }
            // The loop may have been stopped, or restarted for another subscription in the meantime.
            if (this.generation !== myGeneration) return
        }
        this.hasToRepublish = false
        this.startPublishPipeline()
    }

    /**
     * Moves all subscriptions to the current Session. Those that the server refuses to move are lost.
     * If the connection is lost, the next one starts all over.
     */
    private async transferSubscriptions(myGeneration: number): Promise<void> {
        const ids = [...this.subscriptions.keys()]
        let results: TransferResult[]
        try {
            results = await this.subscriptionService.transferSubscriptions(ids)
        } catch (error) {
            if (this.generation !== myGeneration) return
            if (isConnectionLost(error) || isTemporary(error)) {
                this.stopPublishing(error as Error)
            } else {
                this.handleLostSubscriptions(ids, new Error(SESSION_REPLACED_MESSAGE, { cause: error }))
                void this.restoreSubscriptions()
            }
            return
        }
        if (this.generation !== myGeneration) return

        this.hasToTransfer = false
        const lost: number[] = []
        let reason: ServiceError | undefined
        ids.forEach((id, index) => {
            const result = results[index] as TransferResult | undefined
            if (result?.statusCode === StatusCode.Good) {
                this.acknowledgeReceivedMessages(id, result.availableSequenceNumbers ?? [])
            } else if (result?.statusCode !== StatusCode.BadNothingToDo && this.subscriptions.has(id)) {
                // BadNothingToDo: the subscription belongs to the current Session already.
                const status = result ? StatusCodeToString(result.statusCode) : 'missing operation result'
                reason ??= new ServiceError(`TransferSubscriptions failed for ${id}: ${status}`, result?.statusCode)
                lost.push(id)
            }
        })
        if (lost.length === 0) return
        this.handleLostSubscriptions(lost, new Error(SESSION_REPLACED_MESSAGE, { cause: reason }))
        void this.restoreSubscriptions()
    }

    /**
     * Creates the lost subscriptions again, one after the other. If the connection is lost meanwhile,
     * {@link restartPublishLoop} continues on the next one.
     */
    private async restoreSubscriptions(): Promise<void> {
        const service = this.subscriptionService
        if (this.lostSubscriptions.size === 0 || this.restoringService === service) return
        this.restoringService = service
        const isCurrent = () => this.subscriptionService === service
        const givenUp: number[] = []
        let reason: unknown

        const namespaceTable = await this.getNamespaceTable?.()
        while (isCurrent()) {
            const [record] = this.lostSubscriptions
            if (record === undefined) break
            const previousId = record.subscriptionId
            try {
                await this.restoreSubscription(record, namespaceTable)
            } catch (error) {
                // The subscription was deleted, or another run takes care of it.
                if (!isCurrent() || !this.lostSubscriptions.has(record)) continue
                if (isConnectionLost(error) || isTemporary(error) || isOutcomeUnknown(error)) {
                    this.stopPublishing(error as Error)
                    break
                }
                this.lostSubscriptions.delete(record)
                givenUp.push(previousId)
                reason ??= error
            }
        }
        if (isCurrent()) this.restoringService = undefined
        if (givenUp.length > 0) {
            this.onSubscriptionsLost?.(givenUp, new Error(NOT_RESTORED_MESSAGE, { cause: reason }))
        }
    }

    private async restoreSubscription(
        record: SubscriptionRecord,
        namespaceTable: NamespaceTable | undefined,
    ): Promise<void> {
        const previousId = record.subscriptionId
        const { ids, missing } = await record.renewNodeIds(namespaceTable)
        if (record.unfinishedId !== undefined) {
            const { unfinishedId } = record
            record.unfinishedId = undefined
            await this.subscriptionService.deleteSubscriptions([unfinishedId]).catch((error: unknown) => {
                this.logger.debug(`Subscription ${unfinishedId} does not exist any more: ${error}`)
            })
        }
        await this.createOnServer(record, ids, () => this.lostSubscriptions.delete(record))
        record.failedItems = [...missing, ...record.failedItems]
        this.logger.info(`Subscription ${previousId} was created again with the id ${record.subscriptionId}`)
        this.restartPublishLoop()
        this.watchPublishing()
        callApplication('onSubscriptionRestored', () => this.onSubscriptionRestored?.(this.getHandle(record)))
    }

    /**
     * Acknowledges the messages the server still has although the client has received them. The
     * acknowledgements may have been lost with the previous Session.
     */
    private acknowledgeReceivedMessages(subscriptionId: number, availableSequenceNumbers: number[]): void {
        const expected = this.getExpectedSequenceNumber(subscriptionId)
        this.acknowledgementQueue = this.acknowledgementQueue.filter(ack => ack.subscriptionId !== subscriptionId)
        for (const sequenceNumber of availableSequenceNumbers) {
            if (sequenceNumber !== expected && getMissedCount(expected, sequenceNumber) === 0) {
                this.acknowledge(subscriptionId, sequenceNumber)
            }
        }
    }

    /** Lets the next Publish request acknowledge a message. */
    private acknowledge(subscriptionId: number, sequenceNumber: number): void {
        const ack = new SubscriptionAcknowledgement()
        ack.subscriptionId = subscriptionId
        ack.sequenceNumber = sequenceNumber
        this.acknowledgementQueue.push(ack)
    }

    /** Requests one message after the other, until the server has no more of them. */
    private async republishLostMessages(subscriptionId: number, myGeneration: number): Promise<void> {
        while (this.generation === myGeneration && this.subscriptions.has(subscriptionId)) {
            const sequenceNumber = this.getExpectedSequenceNumber(subscriptionId)
            const message = await this.subscriptionService.republish(subscriptionId, sequenceNumber)
            if (this.generation !== myGeneration) return
            if (message.sequenceNumber !== sequenceNumber) {
                throw new Error(`The server sent message ${message.sequenceNumber} instead of ${sequenceNumber}`)
            }
            this.logger.info(`Received lost message ${sequenceNumber} of subscription ${subscriptionId}`)
            this.handleMessage(subscriptionId, message, [sequenceNumber])
        }
    }

    private handleRepublishError(subscriptionId: number, error: Error): void {
        const statusCode = getStatusCode(error)
        if (statusCode === StatusCode.BadSubscriptionIdInvalid) {
            this.handleLostSubscriptions([subscriptionId], error)
            void this.restoreSubscriptions()
        } else if (statusCode !== StatusCode.BadMessageNotAvailable) {
            // Publishing works without it. The server need not support the service.
            this.logger.warn(`Lost messages of subscription ${subscriptionId} cannot be requested: ${error}`)
        }
    }

    private getExpectedSequenceNumber(subscriptionId: number): number {
        return this.expectedSequenceNumbers.get(subscriptionId) ?? 1
    }

    /**
     * Creates a Subscription and MonitoredItems for `ids` (OPC UA Part 4, §5.13.2 / §5.14).
     *
     * Can be called more than once: each call creates an independent Subscription (its
     * own server-assigned `subscriptionId`, `publishingInterval`, and `priority`) rather
     * than throwing (Subscription Client Multiple conformance unit). All Subscriptions
     * created on this handler share the single Publish pipeline started on the first call.
     *
     * @returns The new subscription handle.
     */
    async subscribe(
        ids: NodeId[],
        callback: ValueSubscriptionCallback,
        options?: SubscriptionOptions
    ): Promise<Subscription> {
        return this.createSubscription(false, ids, callback, options)
    }

    /** Creates an independent subscription for EventNotifier monitored items. */
    async subscribeEvent(ids: NodeId[], callback: EventSubscriptionCallback, options?: EventSubscriptionOptions): Promise<Subscription> {
        if (!ids.length) throw new Error('Cannot subscribe to events without EventNotifier NodeIds')
        return this.createSubscription(true, ids, callback, options)
    }

    private async createSubscription(
        isEvent: boolean,
        ids: NodeId[],
        callback: ValueSubscriptionCallback | EventSubscriptionCallback,
        options?: EventSubscriptionOptions,
    ): Promise<Subscription> {
        const namespaceTable = this.getNamespaceTable?.() ?? Promise.resolve(undefined)
        const record = new SubscriptionRecord({ isEvent, ids: [...ids], callback, options, namespaceTable })
        await this.createOnServer(record, ids)
        record.isRestorable = true
        this.restartPublishLoop()
        this.watchPublishing()
        return this.getHandle(record)
    }

    /**
     * Creates a subscription and its items.
     *
     * @param claim - Called as soon as the subscription exists; returns whether it is still wanted.
     */
    private async createOnServer(record: SubscriptionRecord, ids: NodeId[], claim = () => true): Promise<void> {
        const { subscriptionService, monitoredItemService } = this
        const { isEvent, callback, options } = record.request
        const response = await subscriptionService.createSubscription(options)
        const { subscriptionId } = response
        const deleteAgain = async (): Promise<void> => {
            try {
                await subscriptionService.deleteSubscriptions([subscriptionId])
            } catch (cleanupError) {
                record.unfinishedId = subscriptionId
                this.logger.warn(`Failed to clean up subscription ${subscriptionId}: ${cleanupError}`)
            }
        }
        // With another service, there is another Session, for which the client starts again.
        if (this.subscriptionService !== subscriptionService || !claim()) {
            await deleteAgain()
            throw new Error(`Subscription ${subscriptionId} is not needed any more`)
        }

        const entries = ids.map(id => new SubscriptionHandlerEntry(
            subscriptionId, this.nextHandle++, id, callback, isEvent,
        ))
        record.setCreated(response, entries)
        this.register(record)
        try {
            if (isEvent) {
                await monitoredItemService.createEventMonitoredItems(subscriptionId, entries, options)
            } else {
                record.failedItems = await monitoredItemService.createMonitoredItems(subscriptionId, entries, options)
            }
        } catch (error) {
            if (this.isActive(record)) {
                this.removeSubscription(subscriptionId)
                if (record.isRestorable) this.lostSubscriptions.add(record)
            }
            await deleteAgain()
            // Whatever proves that no monitored items were created does not apply to the subscription.
            // The server may still have it, so nobody may repeat both requests on a new connection.
            throw needsNewConnection(error) ? toUnknownOutcome(error as Error) : error
        }
    }

    private register(record: SubscriptionRecord): void {
        this.subscriptions.set(record.subscriptionId, record)
        this.keepAliveIntervals.set(
            record.subscriptionId, record.revisedPublishingInterval * record.revisedMaxKeepAliveCount,
        )
    }

    /** The server may reuse the id after deletion, so it is not enough to look for that. */
    private isActive(record: SubscriptionRecord): boolean {
        return this.subscriptions.get(record.subscriptionId) === record
    }

    /** Returns the same handle for a subscription, also after it was created again. */
    private getHandle(record: SubscriptionRecord): Subscription {
        let handle = this.handles.get(record)
        if (handle === undefined) {
            handle = this.makeHandle(record)
            this.handles.set(record, handle)
        }
        return handle
    }

    private makeHandle(record: SubscriptionRecord): Subscription {
        let deletion: Promise<void> | undefined
        return Object.freeze<Subscription>({
            get subscriptionId() { return record.subscriptionId },
            get revisedPublishingInterval() { return record.revisedPublishingInterval },
            get revisedLifetimeCount() { return record.revisedLifetimeCount },
            get revisedMaxKeepAliveCount() { return record.revisedMaxKeepAliveCount },
            get failedItems() { return record.failedItems },
            conditionRefresh: async () => {
                if (!this.isActive(record)) throw new Error('Subscription is no longer active')
                if (!this.methodService) throw new Error('ConditionRefresh is unavailable')
                const request = new CallMethodRequest()
                request.objectId = NodeId.newNumeric(0, 2782)
                request.methodId = NodeId.newNumeric(0, 3875)
                request.inputArguments = [Variant.newFrom(uaUint32(record.subscriptionId))]
                const [result] = await this.methodService.call([request])
                if (!result || result.statusCode !== StatusCode.Good) {
                    const reason = result ? StatusCodeToString(result.statusCode) : 'missing operation result'
                    throw new Error(`ConditionRefresh failed: ${reason}`)
                }
            },
            delete: async () => {
                // Nobody wants to have it back, even if the server does not answer.
                record.isRestorable = false
                // Until then, the server would refuse the current Session to delete it.
                if (this.hasToTransfer) await this.transfer
                if (deletion) return deletion
                if (this.lostSubscriptions.delete(record) || !this.isActive(record)) return
                const { subscriptionId } = record
                this.removeSubscription(subscriptionId)
                deletion = this.subscriptionService.deleteSubscriptions([subscriptionId])
                try {
                    await deletion
                } catch (error) {
                    if (!this.subscriptions.has(subscriptionId)) {
                        this.register(record)
                        this.restartPublishLoop()
                    }
                    throw error
                } finally {
                    deletion = undefined
                }
            },
        })
    }

    private removeSubscription(subscriptionId: number): void {
        this.subscriptions.delete(subscriptionId)
        this.keepAliveIntervals.delete(subscriptionId)
        this.expectedSequenceNumbers.delete(subscriptionId)
        this.acknowledgementQueue = this.acknowledgementQueue.filter(ack => ack.subscriptionId !== subscriptionId)
        if (this.subscriptions.size === 0) {
            this.isRunning = false
            this.generation++
            this.hasToRepublish = false
            this.hasToTransfer = false
        }
        this.watchPublishing()
    }

    private getShortestKeepAliveInterval(): number {
        return Math.min(...this.keepAliveIntervals.values())
    }

    /**
     * Restarts the time the server has for its next answer to a Publish request. These requests have
     * no timeout, because the server answers them only when there is something to report. It sends
     * at least the keep-alive messages, though, so without them the connection is considered lost
     * (OPC UA Part 4, §5.14.1.1 and §6.7).
     */
    private watchPublishing(): void {
        clearTimeout(this.watchdog)
        const limit = this.getShortestKeepAliveInterval() + this.requestTimeoutMs
        // Neither is there a limit without a request timeout, nor for intervals no timer can wait for.
        if (!this.isRunning || this.requestTimeoutMs === 0 || !(limit <= MAX_TIMER_DELAY_MS)) return

        this.watchdog = setTimeout(() => {
            this.logger.error(`No answer to a Publish request within ${limit} ms, stopping publish loop`)
            this.isRunning = false
            this.generation++
            this.onPublishError?.()
        }, limit)
    }

    /**
     * Launches `publishPipelineDepth` concurrent long-poll workers so the server always
     * has multiple outstanding `Publish` requests to answer (Subscription Client Publish
     * Multiple conformance unit — OPC UA Part 4, §5.13.5).
     */
    private startPublishPipeline(): void {
        const myGeneration = ++this.generation
        this.workerCount = this.publishPipelineDepth
        this.watchPublishing()
        for (let i = 0; i < this.publishPipelineDepth; i++) {
            void this.runPublishWorker(myGeneration)
        }
    }

    /**
     * One pipeline slot: repeatedly issues a `Publish` request and, as soon as the
     * response arrives, immediately issues the next one — without waiting on the other
     * concurrently-running workers — until the handler is stopped or superseded by a
     * newer generation (see `startPublishPipeline`).
     */
    private async runPublishWorker(myGeneration: number): Promise<void> {
        while (this.isRunning && this.generation === myGeneration) {
            // Drain any acknowledgements accumulated by this or other workers so they are
            // sent exactly once, on whichever Publish request goes out next.
            const acknowledgements = this.acknowledgementQueue.splice(0, this.acknowledgementQueue.length)

            let response: PublishResponse
            try {
                response = await this.subscriptionService.publish(acknowledgements)
            } catch (error) {
                if (isConnectionLost(error)) {
                    this.returnAcknowledgements(acknowledgements)
                }
                // Only the first worker to observe the failure reports it; guard against
                // duplicate onPublishError calls when multiple pipeline slots fail together.
                if (!this.isRunning || this.generation !== myGeneration) return
                this.handlePublishError(error as Error, acknowledgements)
                return
            }

            if (!this.isRunning || this.generation !== myGeneration) return
            this.watchPublishing()
            this.handlePublishResponse(response)
        }
    }

    /** Lets the next Publish request send acknowledgements that the server may not have received. */
    private returnAcknowledgements(acknowledgements: SubscriptionAcknowledgement[]): void {
        this.acknowledgementQueue.unshift(
            ...acknowledgements.filter(({ subscriptionId }) => this.subscriptions.has(subscriptionId)),
        )
    }

    /** Decides how to go on after a worker of the current generation has ended with `error`. */
    private handlePublishError(error: Error, acknowledgements: SubscriptionAcknowledgement[]): void {
        const statusCode = getStatusCode(error)
        if (statusCode === StatusCode.BadTooManyPublishRequests && this.workerCount > 1) {
            // The server accepts fewer requests at a time. The client must not send another one
            // before it has answered one of the others (OPC UA Part 4, §5.14.5.3).
            this.workerCount--
            this.returnAcknowledgements(acknowledgements)
            this.logger.info(`Continuing with ${this.workerCount} Publish requests at a time`)
            return
        }
        if (statusCode === StatusCode.BadNoSubscription) {
            // If the server loses them at once each time, creating them again would never end.
            this.handleLostSubscriptions([...this.subscriptions.keys()], error, record => record.hasReceivedMessage)
            void this.restoreSubscriptions()
            return
        }
        if (!isConnectionLost(error) && !isTemporary(error)) {
            this.abandonSubscriptions(error)
            return
        }
        this.stopPublishing(error)
    }

    /** Stops the loop until there is a new connection. */
    private stopPublishing(error: Error): void {
        // A closed channel isn't a real failure — it's expected on disconnect or
        // reconnect, so it doesn't warrant an error-level log, unless an error closed it.
        if (error instanceof ChannelClosedError && error.cause === undefined) {
            this.logger.debug(`Publish loop stopped: ${error.message}`)
        } else {
            this.logger.error(`Publish failed, stopping publish loop: ${error}`)
        }
        this.isRunning = false
        clearTimeout(this.watchdog)
        this.onPublishError?.()
    }

    // https://reference.opcfoundation.org/Core/Part4/v105/docs/5.14.5
    private handlePublishResponse(response: PublishResponse): void {
        const { subscriptionId, availableSequenceNumbers, notificationMessage } = response
        if (!this.subscriptions.has(subscriptionId) || !notificationMessage) return
        const { sequenceNumber } = notificationMessage
        const missedCount = getMissedCount(this.getExpectedSequenceNumber(subscriptionId), sequenceNumber)
        if (missedCount > 0) {
            this.logger.warn(`${missedCount} message(s) of subscription ${subscriptionId} before ${sequenceNumber} are lost`)
        }
        this.handleMessage(subscriptionId, notificationMessage, availableSequenceNumbers)
    }

    /** Delivers a message to the application, and prepares its acknowledgement. */
    private handleMessage(
        subscriptionId: number,
        notificationMessage: NotificationMessage,
        availableSequenceNumbers: number[] | undefined,
    ): void {
        const record = this.subscriptions.get(subscriptionId)
        if (!record) return
        const { entries } = record
        const notificationDatas = notificationMessage.notificationData ?? []
        const seqNumber = notificationMessage.sequenceNumber

        // Per spec: only acknowledge sequence numbers that are in availableSequenceNumbers
        // and only for real notification messages (not keep-alive, which have empty notificationData).
        const isKeepAlive = notificationDatas.length === 0
        // A keep-alive message contains the number of the next message.
        this.expectedSequenceNumbers.set(subscriptionId, isKeepAlive ? seqNumber : getNextSequenceNumber(seqNumber))

        if (!isKeepAlive) {
            // Acknowledge only if the server still lists this sequence number as available.
            const isAvailable = !availableSequenceNumbers || availableSequenceNumbers.includes(seqNumber)
            if (isAvailable) {
                this.acknowledge(subscriptionId, seqNumber)
            }
        }

        // Dispatch notifications to registered callbacks, routed to the entries of the
        // Subscription this PublishResponse belongs to (Subscription Client Multiple).
        for (const notificationData of notificationDatas) {
            const decodedData = notificationData.data
            const rawTypeId = notificationData.typeId
            const typeNodeId = rawTypeId instanceof ExpandedNodeId ? rawTypeId.nodeId : rawTypeId

            if (typeNodeId.namespace === 0 && typeNodeId.identifier === NODE_ID_DATA_CHANGE_NOTIFICATION) {
                const dataChangeNotification = decodedData as DataChangeNotification
                for (const item of dataChangeNotification.monitoredItems) {
                    const entry = entries.find(e => !e.isEvent && e.handle === item.clientHandle)
                    if (entry) {
                        const callback = entry.callback as ValueSubscriptionCallback
                        try {
                            const { value, statusCode = StatusCode.Good } = item.value
                            callback([{ id: entry.id, value: value?.value, statusCode }])
                        } catch (error) {
                            this.logger.error(`Subscription callback failed: ${error}`)
                        }
                    }
                }
            } else if (typeNodeId.namespace === 0 && (
                typeNodeId.identifier === NODE_ID_EVENT_NOTIFICATION_LIST ||
                typeNodeId.identifier === NODE_ID_EVENT_NOTIFICATION_LIST_BINARY
            )) {
                const events = []
                for (const item of (decodedData as EventNotificationList).events) {
                    const entry = entries.find(e => e.isEvent && e.handle === item.clientHandle)
                    if (entry) events.push({ id: entry.id, eventFields: item.eventFields })
                }
                if (events.length) {
                    const callback = entries[0].callback as EventSubscriptionCallback
                    try {
                        callback(events)
                    } catch (error) {
                        this.logger.error(`Event subscription callback failed: ${error}`)
                    }
                }
            } else if (typeNodeId.namespace === 0 && typeNodeId.identifier === NODE_ID_STATUS_CHANGE_NOTIFICATION) {
                // The server notifies us the subscription state has changed (e.g. expired, closed, shutdown).
                const statusChange = decodedData as StatusChangeNotification
                this.logger.warn(
                    `Subscription ${subscriptionId} status changed: 0x${statusChange.status?.toString(16).toUpperCase()}`,
                )
                const error = new ServiceError(
                    `The server ended subscription ${subscriptionId}: ${StatusCodeToString(statusChange.status)}`,
                    statusChange.status,
                )
                // With any other status, somebody has ended it on purpose, or it belongs to another Session.
                this.handleLostSubscriptions([subscriptionId], error, ({ hasReceivedMessage }) =>
                    isServerHalted(error) || (statusChange.status === StatusCode.BadTimeout && hasReceivedMessage))
                // OPC UA Part 4, §5.13.6.2: BadShutdown / BadServerHalted indicates the server is
                // shutting down.  Notify the client so it can schedule a reconnect.
                const status = statusChange.status
                if (
                    status === StatusCode.BadShutdown ||
                    status === StatusCode.BadServerHalted
                ) {
                    this.logger.warn('Server shutdown announced via StatusChangeNotification — triggering reconnect.')
                    // The subscriptions are restored after that.
                    this.onShutdown?.()
                } else {
                    void this.restoreSubscriptions()
                }
                return
            } else {
                this.logger.warn(
                    `Notification data type ${typeNodeId.namespace}:${typeNodeId.identifier} is not supported.`,
                )
            }
        }
        record.hasReceivedMessage = true
    }

    constructor(
        private subscriptionService: SubscriptionService,
        private monitoredItemService: MonitoredItemService,
        private readonly publishPipelineDepth: number = DEFAULT_PUBLISH_PIPELINE_DEPTH,
        private methodService?: MethodService,
        private readonly requestTimeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
    ) {}
}