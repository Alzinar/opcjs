import { DataValue, TimestampsToReturnEnum } from 'opcjs-base'

/** Whether the value is one that a client may request (OPC UA Part 4 §7.39). */
export function areTimestampsValid(timestampsToReturn: TimestampsToReturnEnum): boolean {
  return (
    timestampsToReturn !== TimestampsToReturnEnum.Invalid && TimestampsToReturnEnum[timestampsToReturn] !== undefined
  )
}

/**
 * Copies a `DataValue` with the timestamps that the client requested (OPC UA Part 4 §7.39).
 *
 * @param serverTimestamp - Time at which the server has read the value.
 */
export function applyTimestamps(
  { value, statusCode, sourceTimestamp, sourcePicoseconds }: DataValue,
  timestampsToReturn: TimestampsToReturnEnum,
  serverTimestamp: Date,
): DataValue {
  const isBoth = timestampsToReturn === TimestampsToReturnEnum.Both
  const hasSource = isBoth || timestampsToReturn === TimestampsToReturnEnum.Source
  const hasServer = isBoth || timestampsToReturn === TimestampsToReturnEnum.Server
  return new DataValue(
    value,
    statusCode,
    // The address space is responsible for it; never substitute the time of the server.
    hasSource ? sourceTimestamp : undefined,
    hasServer ? serverTimestamp : undefined,
    hasSource ? sourcePicoseconds : undefined,
  )
}
