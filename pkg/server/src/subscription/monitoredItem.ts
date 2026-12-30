import {
  type NodeId,
  DataValue,
  MonitoredItemNotification,
  MonitoringModeEnum,
  StatusCode,
  type TimestampsToReturnEnum,
} from 'opcjs-base'

import type { IAddressSpace } from '../addressSpace/iAddressSpace.js'
import { refuseDiagnosticInfo } from '../services/diagnosticInfoValue.js'
import { applyIndexRange } from '../services/indexRangeUtil.js'
import { applyTimestamps } from '../services/timestamps.js'
import { DataChangeDetector } from './dataChangeDetector.js'

/** The semantics (engineering unit, definition, ...) of the variable changed (OPC UA Part 4 §7.38.1, bit 14). */
const SEMANTICS_CHANGED_BIT = 0x4000
/** Values were lost because the queue was full: InfoType `DataValue` with the Overflow bit (§7.38.1, Table 177). */
const OVERFLOW_BITS = 0x0480

/**
 * Upper bound on `revisedQueueSize` (Base Info Server Capabilities
 * MaxMonitoredItemsQueueSize CU). Mirrored by the
 * `ServerCapabilities/MaxMonitoredItemsQueueSize` address-space node so
 * clients can discover the limit.
 */
export const MAX_MONITORED_ITEMS_QUEUE_SIZE = 100

/** Shortest sampling interval, also readable as `ServerCapabilities/MinSupportedSampleRate`. */
export const MIN_SAMPLING_INTERVAL_MS = 50
const MAX_SAMPLING_INTERVAL_MS = 3_600_000

/**
 * Returns the sampling interval for the requested one. It is not shorter, unless the requested one
 * exceeds the maximum (OPC UA Part 4 §7.21).
 *
 * @param requested - 0 requests the shortest one, and a negative number the publishing interval.
 */
export function reviseSamplingInterval(requested: number, publishingInterval: number): number {
  // Written this way to treat NaN like a negative number.
  if (!(requested >= 0)) {
    return publishingInterval
  }
  return Math.min(MAX_SAMPLING_INTERVAL_MS, Math.max(MIN_SAMPLING_INTERVAL_MS, Math.ceil(requested)))
}

/** Parameters of a {@link MonitoredItem} that ModifyMonitoredItems replaces. */
export type MonitoredItemSettings = {
  /** Identifies the item in the notifications for the client. */
  readonly clientHandle: number
  /** Revised sampling interval in milliseconds, see {@link reviseSamplingInterval}. */
  readonly samplingInterval: number
  /** Revised number of values that can be queued. */
  readonly queueSize: number
  /** Whether the oldest value is lost if the queue is full, instead of the newest one in it. */
  readonly discardOldest: boolean
  readonly timestampsToReturn: TimestampsToReturnEnum
  /** Decides which samples are reported; every change of the value or its status by default. */
  readonly detector?: DataChangeDetector
}

/** Parameters used to construct a {@link MonitoredItem}. */
export type MonitoredItemArgs = MonitoredItemSettings & {
  readonly nodeId: NodeId
  readonly attributeId: number
  readonly monitoringMode: MonitoringModeEnum
  /** `IndexRange` (Part 4 §7.27) selecting a subset of the sampled value, or `undefined` for the whole value. */
  readonly indexRange?: string
}

type Sample = { readonly dataValue: DataValue; readonly time: Date }

/**
 * Monitored item that samples an Attribute, belonging to a {@link Subscription}, which determines
 * the time of the samples.
 *
 * If a sample differs from the previous one, as defined by the filter of the client
 * ({@link DataChangeDetector}), it is queued for the next message.
 *
 * @see OPC UA Part 4 §5.13 Monitored Items Service Set
 */
export class MonitoredItem {
  readonly nodeId: NodeId
  readonly attributeId: number
  private readonly indexRange?: string
  private settings: MonitoredItemSettings
  private mode: MonitoringModeEnum
  /** Last value that was queued, for the detection of changes and {@link repeatLastValue}. */
  private lastSample?: Sample
  private readonly queue: Sample[] = []
  /** Number of values at the start of the queue that are reported although the mode is `Sampling`. */
  private releasedCount = 0
  /** Set by {@link markSemanticsChanged}; consumed by the next {@link sample}. */
  private semanticsChangedPending = false

  constructor(
    public readonly monitoredItemId: number,
    { nodeId, attributeId, indexRange, monitoringMode, ...settings }: MonitoredItemArgs,
    /** Reads with the permissions of the user, which may change. */
    private readonly addressSpace: Pick<IAddressSpace, 'read'>,
    /** Called for each value that is lost because the queue is full. */
    private readonly onOverflow?: () => void,
  ) {
    this.nodeId = nodeId
    this.attributeId = attributeId
    this.indexRange = indexRange
    this.mode = monitoringMode
    this.settings = settings
  }

  get revisedSamplingInterval(): number {
    return this.settings.samplingInterval
  }

  get revisedQueueSize(): number {
    return this.settings.queueSize
  }

  get monitoringMode(): MonitoringModeEnum {
    return this.mode
  }

  /** `Disabled` also discards all queued values, and lets the first sample after it be reported (§5.13.1.3). */
  set monitoringMode(mode: MonitoringModeEnum) {
    this.mode = mode
    this.releasedCount = 0
    if (mode === MonitoringModeEnum.Disabled) {
      this.queue.length = 0
      this.lastSample = undefined
      this.semanticsChangedPending = false
    }
  }

  /** Replaces the settings. Values that do not fit into the queue any more are discarded. */
  modify(settings: MonitoredItemSettings): void {
    this.settings = settings
    this.discardExcess()
  }

  /**
   * Marks that a semantic property of the monitored Variable changed; the
   * next sampled value will have the `SemanticsChanged` StatusCode bit set
   * and will be reported even if the value itself is unchanged (Part 4 §7.38.1).
   */
  markSemanticsChanged(): void {
    this.semanticsChangedPending = this.mode !== MonitoringModeEnum.Disabled
  }

  /** Samples the Attribute unless the item is disabled. Returns whether the value was queued. */
  sample(): boolean {
    if (this.mode === MonitoringModeEnum.Disabled) {
      return false
    }
    const dataValue = refuseDiagnosticInfo(
      applyIndexRange(this.addressSpace.read(this.nodeId, this.attributeId), this.indexRange),
    )
    const { detector = DataChangeDetector.default } = this.settings
    if (!this.semanticsChangedPending && !detector.hasChanged(this.lastSample?.dataValue, dataValue)) {
      return false
    }
    const time = new Date()
    this.lastSample = { dataValue, time }
    this.queue.push({
      dataValue: this.semanticsChangedPending ? addStatusBits(dataValue, SEMANTICS_CHANGED_BIT) : dataValue,
      time,
    })
    this.semanticsChangedPending = false
    this.discardExcess()
    return true
  }

  /** Lets the values in the queue be reported although the mode is `Sampling` (triggering, §5.13.1.6). */
  release(): void {
    this.releasedCount = this.queue.length
  }

  /**
   * Queues the last value again, unless there is a value to report anyway. For clients that take over
   * the Subscription and need the current values (`TransferSubscriptions`, §5.14.7.2).
   */
  repeatLastValue(): void {
    if (this.mode === MonitoringModeEnum.Reporting && this.queue.length === 0 && this.lastSample !== undefined) {
      this.queue.push(this.lastSample)
    }
  }

  /** Whether there are values to report. */
  hasPendingNotifications(): boolean {
    return this.reportableCount > 0
  }

  /** Removes up to `maxCount` of the oldest values from the queue, and returns them for the client. */
  takeNotifications(maxCount: number): MonitoredItemNotification[] {
    const taken = this.queue.splice(0, Math.min(maxCount, this.reportableCount))
    this.releasedCount = Math.max(0, this.releasedCount - taken.length)
    return taken.map(({ dataValue, time }) => {
      const notification = new MonitoredItemNotification()
      notification.clientHandle = this.settings.clientHandle
      notification.value = applyTimestamps(dataValue, this.settings.timestampsToReturn, time)
      return notification
    })
  }

  private get reportableCount(): number {
    return this.mode === MonitoringModeEnum.Reporting ? this.queue.length : this.releasedCount
  }

  /**
   * Discards values until the queue has its size: either the oldest one, or the one before the
   * newest, which takes its place. The value after it tells the client about the loss (§5.13.1.5).
   */
  private discardExcess(): void {
    const { queueSize, discardOldest } = this.settings
    while (this.queue.length > queueSize) {
      // The policy does not matter for a queue with one value, which always contains the newest one.
      const index = discardOldest || queueSize === 1 ? 0 : this.queue.length - 2
      const [{ dataValue: lost }] = this.queue.splice(index, 1)
      if (index < this.releasedCount) {
        this.releasedCount--
      }
      if (queueSize > 1) {
        this.onOverflow?.()
      }
      const semanticsChanged = (lost.statusCode ?? StatusCode.Good) & SEMANTICS_CHANGED_BIT
      const next = this.queue[index]
      this.queue[index] = {
        ...next,
        dataValue: addStatusBits(next.dataValue, semanticsChanged | (queueSize > 1 ? OVERFLOW_BITS : 0)),
      }
    }
  }
}

function addStatusBits(dataValue: DataValue, bits: number): DataValue {
  if (bits === 0) {
    return dataValue
  }
  return new DataValue(
    dataValue.value,
    // Bitwise operators return signed numbers.
    ((dataValue.statusCode ?? StatusCode.Good) | bits) >>> 0,
    dataValue.sourceTimestamp,
    dataValue.serverTimestamp,
    dataValue.sourcePicoseconds,
    dataValue.serverPicoseconds,
  )
}
