import { DiagnosticInfo, ExtensionObject, ResponseHeader, ServiceFault, StatusCode } from 'opcjs-base'

/**
 * Builds a minimal {@link ResponseHeader} that echoes `requestHandle`.
 *
 * Used by all service response constructors to avoid repeating the same
 * boilerplate for every response.
 *
 * @param requestHandle - value from the incoming `RequestHeader.requestHandle`
 * @param statusCode - response status; defaults to {@link StatusCode.Good}
 */
export function makeResponseHeader(
  requestHandle: number,
  statusCode: StatusCode = StatusCode.Good,
): ResponseHeader {
  const header = new ResponseHeader()
  header.timestamp = new Date()
  header.requestHandle = requestHandle
  header.serviceResult = statusCode
  header.serviceDiagnostics = new DiagnosticInfo()
  header.stringTable = []
  header.additionalHeader = ExtensionObject.newEmpty()
  return header
}

/**
 * Builds the response to a request that failed as a whole. It replaces the response of the
 * service (OPC UA Part 4 §5.3 and §7.34).
 *
 * @param requestHandle - value from the incoming `RequestHeader.requestHandle`
 * @param statusCode - why the service failed
 * @param message - explanation for clients that ask for diagnostics
 */
export function makeServiceFault(requestHandle: number, statusCode: StatusCode, message?: string): ServiceFault {
  const fault = new ServiceFault()
  fault.responseHeader = makeResponseHeader(requestHandle, statusCode)
  fault.responseHeader.serviceDiagnostics = new DiagnosticInfo({ additionalInfo: message })
  return fault
}
