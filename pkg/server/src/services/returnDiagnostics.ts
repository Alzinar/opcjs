import { DiagnosticInfo, type IOpcType, type RequestHeader, type ResponseHeader, StatusCode } from 'opcjs-base'

import { isSecurityStatus } from '../diagnostics/securityStatus.js'

/** Bits of `returnDiagnostics` for the service; those for the operations follow (OPC UA Part 4 §7.32). */
const LOCALIZED_TEXT = 0x02
const ADDITIONAL_INFO = 0x04
const SERVICE_LEVEL_MASK = 0x1f
const OPERATION_LEVEL_SHIFT = 5

const SEVERITY_BITS = 0xc000_0000

/** OPC UA Part 4 §7.12 limits the length of localized texts. */
const MAX_TEXT_LENGTH = 256
const LOCALE = 'en'

/** Explains what a StatusCode means in this server, for operations without a more specific text. */
const DESCRIPTIONS: ReadonlyMap<StatusCode, string> = new Map([
  [StatusCode.BadNodeIdUnknown, 'The node does not exist in the address space of the server.'],
  [StatusCode.BadNodeIdInvalid, 'The NodeId is missing, or its node has the wrong NodeClass.'],
  [StatusCode.BadAttributeIdInvalid, 'The node does not have this attribute.'],
  [StatusCode.BadNotReadable, 'The AccessLevel of the variable does not contain CurrentRead.'],
  [StatusCode.BadNotWritable, 'The AccessLevel of the variable does not contain CurrentWrite, or it is another attribute than Value.'],
  [StatusCode.BadWriteNotSupported, 'The variable only accepts whole arrays, but the request has an IndexRange.'],
  [StatusCode.BadUserAccessDenied, 'The user does not have the permission for this operation.'],
  [StatusCode.BadSecurityModeInsufficient, 'The node requires a channel with more security.'],
  [StatusCode.BadTypeMismatch, 'The value does not have the expected data type.'],
  [StatusCode.BadIndexRangeInvalid, 'The syntax of the IndexRange is invalid.'],
  [StatusCode.BadIndexRangeNoData, 'There is no data within the IndexRange, or the value has another size.'],
  [StatusCode.BadEncodingError, 'The value cannot be sent, because it contains a DiagnosticInfo.'],
  [StatusCode.BadMethodInvalid, 'The object does not have this method.'],
  [StatusCode.BadNotExecutable, 'The method cannot be executed at the moment.'],
  [StatusCode.BadNotSupported, 'The server does not support this operation.'],
  [StatusCode.BadArgumentsMissing, 'The call has fewer input arguments than the method.'],
  [StatusCode.BadTooManyArguments, 'The call has more input arguments than the method.'],
  [StatusCode.BadInvalidArgument, 'At least one input argument is invalid.'],
  [StatusCode.BadInternalError, 'The operation failed unexpectedly. See the log of the server.'],
  [StatusCode.BadNoMatch, 'The browse path does not lead to a node.'],
  [StatusCode.BadContinuationPointInvalid, 'The continuation point is unknown, or was released.'],
  [StatusCode.BadReferenceTypeIdInvalid, 'The node is not a ReferenceType.'],
  [StatusCode.BadSubscriptionIdInvalid, 'The session does not have this subscription.'],
  [StatusCode.BadMonitoredItemIdInvalid, 'The subscription does not have this monitored item.'],
  [StatusCode.BadTooManyMonitoredItems, 'The limit for monitored items is reached.'],
  [StatusCode.BadTooManySubscriptions, 'The limit for subscriptions is reached.'],
  [StatusCode.BadSequenceNumberUnknown, 'The message is unknown, or was already acknowledged.'],
  [StatusCode.BadMessageNotAvailable, 'The message is unknown, was acknowledged, or is too old.'],
  [StatusCode.BadNoSubscription, 'The session does not have a subscription.'],
  [StatusCode.BadNothingToDo, 'There is nothing to do: the request does not contain any operation.'],
  [StatusCode.BadTooManyOperations, 'The request has more operations than the OperationLimits of the server allow.'],
  [StatusCode.BadServiceUnsupported, 'The server does not support this service.'],
  [StatusCode.BadTimeout, 'The timeout of the request was exceeded.'],
])

/** Response parameters that belong together: one DiagnosticInfo for each result. */
const RESULT_LISTS = [
  ['results', 'diagnosticInfos'],
  ['addResults', 'addDiagnosticInfos'],
  ['removeResults', 'removeDiagnosticInfos'],
  ['inputArgumentResults', 'inputArgumentDiagnosticInfos'],
] as const

type Lists = Partial<Record<(typeof RESULT_LISTS)[number][number], unknown[]>>

/**
 * Returns the diagnostics that the client asks for with `returnDiagnostics`, and removes all others from
 * the response (OPC UA Part 4 §7.32).
 *
 * Services can explain an error with the `additionalInfo` of a DiagnosticInfo. Otherwise, the text depends
 * on the StatusCode. It must not contain anything about security (§7.12).
 */
export function applyReturnDiagnostics(request: IOpcType, response: IOpcType): void {
  const mask = (request as { requestHeader?: RequestHeader }).requestHeader?.returnDiagnostics ?? 0
  const header = (response as { responseHeader?: ResponseHeader }).responseHeader
  if (header === undefined) {
    return
  }
  const strings: string[] = []
  const { serviceResult, serviceDiagnostics } = header
  // The reason why somebody could not log in, for example, must stay on the server.
  header.serviceDiagnostics = isSecurityStatus(serviceResult)
    ? new DiagnosticInfo()
    : makeDiagnosticInfo(serviceResult, serviceDiagnostics, mask & SERVICE_LEVEL_MASK, strings)
  applyToOperations(response as Lists, mask >>> OPERATION_LEVEL_SHIFT, strings)
  header.stringTable = strings
}

function applyToOperations(lists: Lists, mask: number, strings: string[]): void {
  for (const [resultsName, infosName] of RESULT_LISTS) {
    const results = lists[resultsName]
    if (results === undefined || results === null || !(infosName in lists)) {
      continue
    }
    const previous = lists[infosName] as DiagnosticInfo[] | undefined
    const infos = results.map((result, index) =>
      makeDiagnosticInfo(getStatusCode(result), previous?.[index], mask, strings))
    // The list is empty if there is no diagnostic information.
    lists[infosName] = infos.some(info => !info.isEmpty()) ? infos : []
    if (resultsName === 'results') {
      results.filter(result => typeof result === 'object' && result !== null)
        .forEach(result => applyToOperations(result as Lists, mask, strings))
    }
  }
}

function makeDiagnosticInfo(
  statusCode: StatusCode,
  info: DiagnosticInfo | undefined,
  mask: number,
  strings: string[],
): DiagnosticInfo {
  const text = info?.additionalInfo ?? DESCRIPTIONS.get(statusCode)
  if ((statusCode & SEVERITY_BITS) === 0 || text === undefined) {
    return new DiagnosticInfo()
  }
  const hasText = (mask & LOCALIZED_TEXT) !== 0
  return new DiagnosticInfo({
    locale: hasText ? getIndex(strings, LOCALE) : undefined,
    localizedText: hasText ? getIndex(strings, truncate(text)) : undefined,
    additionalInfo: (mask & ADDITIONAL_INFO) !== 0 ? text : undefined,
  })
}

/** Returns the index of a string in the table of the response, which contains it only once. */
function getIndex(strings: string[], text: string): number {
  const index = strings.indexOf(text)
  return index >= 0 ? index : strings.push(text) - 1
}

/** Shortens a text to the maximum number of UTF-8 bytes, without cutting a character. */
function truncate(text: string): string {
  let length = 0
  let result = ''
  for (const character of text) {
    length += new TextEncoder().encode(character).length
    if (length > MAX_TEXT_LENGTH) {
      break
    }
    result += character
  }
  return result
}

function getStatusCode(result: unknown): StatusCode {
  return typeof result === 'number'
    ? result
    : (result as { statusCode?: StatusCode } | undefined)?.statusCode ?? StatusCode.Good
}
