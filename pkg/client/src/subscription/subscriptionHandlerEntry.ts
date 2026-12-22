import { NodeId, type Variant } from "opcjs-base";

/** Callback for batches of data-change notifications. */
export type ValueSubscriptionCallback = (data: { id: NodeId; value: unknown }[]) => void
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