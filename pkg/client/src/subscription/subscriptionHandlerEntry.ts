import { NodeId, type StatusCode, type Variant } from "opcjs-base";

/**
 * Callback for batches of data-change notifications.
 *
 * The `statusCode` tells whether the value can be used. Its lower 16 bits contain more information, e.g.
 * whether values before this one were lost: use `StatusCodeIs()` to compare it, and
 * `StatusCodeGetFlagBits()` to read them.
 */
export type ValueSubscriptionCallback = (data: { id: NodeId; value: unknown; statusCode: StatusCode }[]) => void
/** Callback for batches of event notifications. */
export type EventSubscriptionCallback = (events: { id: NodeId; eventFields: Variant[] }[]) => void

export class SubscriptionHandlerEntry{
    constructor(
        public subscriptionId:number,
        public handle: number, 
        public id:NodeId,
        public callback: ValueSubscriptionCallback | EventSubscriptionCallback,
        public isEvent = false,
    ){}
}