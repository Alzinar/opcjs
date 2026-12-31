import type { LocalizedText, NodeId, Variant } from 'opcjs-base'

/** State of the Condition that an Event reports, e.g. of an alarm (OPC UA Part 9 §5.5.2). */
export type ConditionState = {
  /** NodeId of the Condition. It does not have to exist in the address space. */
  readonly conditionId: NodeId
  /** Tells apart the Conditions of the same source. */
  readonly conditionName: string
  /** Identifies a previous state that still needs attention; undefined for the current state. */
  readonly branchId?: NodeId
  /**
   * Whether the state is of interest to clients that connect later. The server keeps the last Event of
   * the Condition while this is true, and sends it again on ConditionRefresh.
   */
  readonly isRetained: boolean
}

/**
 * An Event that the application raises. The server adds `EventId` and `ReceiveTime`.
 *
 * @see OPC UA Part 5 §6.4.2
 */
export type EventDescription = {
  readonly message: string | LocalizedText
  /** From 1 (information) to 1000 (catastrophic). */
  readonly severity: number
  /**
   * BaseEventType by default. Add your own types with `AddressSpace.addEventType()`. It has to be
   * ConditionType or a subtype of it if, and only if, there is a {@link condition}.
   */
  readonly eventType?: NodeId
  /** The Node that the Event comes from; the Server object by default. */
  readonly sourceNode?: NodeId
  /** Name of the source; the DisplayName of {@link sourceNode} by default. */
  readonly sourceName?: string
  /** When the Event happened; now by default. */
  readonly time?: Date
  readonly condition?: ConditionState
  /**
   * More fields of the type of the Event, by name. A name that is not in namespace 0 starts with the index
   * of its namespace, and one below another field with the name of that field: `{ '2:BatchId': …,
   * 'EnabledState/Id': … }`.
   */
  readonly fields?: Readonly<Record<string, Variant>>
}
