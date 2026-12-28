const MAX_SEQUENCE_NUMBER = 0xffff_ffff

/** The number after `sequenceNumber`. It is never 0, and starts again at 1 (OPC UA Part 4, §5.14.1.1). */
export function getNextSequenceNumber(sequenceNumber: number): number {
  return sequenceNumber === MAX_SEQUENCE_NUMBER ? 1 : sequenceNumber + 1
}

/**
 * Number of messages between the `expected` and the `received` one, or 0 if the received one is not
 * newer than expected, e.g. because the server has sent it again.
 */
export function getMissedCount(expected: number, received: number): number {
  const distance = received >= expected ? received - expected : received - expected + MAX_SEQUENCE_NUMBER
  return distance <= MAX_SEQUENCE_NUMBER / 2 ? distance : 0
}
