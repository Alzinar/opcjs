import { BuiltInType, DataValue, StatusCode, Variant } from 'opcjs-base'

/**
 * Whether `variant` contains a DiagnosticInfo, directly or in a nested Variant or DataValue.
 *
 * A Variant must not contain one, because a DiagnosticInfo only has a meaning together with the string
 * table of the response header.
 *
 * @see OPC UA Part 6 §5.1.9
 */
export function containsDiagnosticInfo(variant: Variant | undefined): boolean {
  switch (variant?.type) {
    case BuiltInType.DiagnosticInfo:
      return true
    case BuiltInType.Variant:
    case BuiltInType.DataValue: {
      const elements: unknown[] = Array.isArray(variant.value) ? variant.value : [variant.value]
      return elements.some(element =>
        containsDiagnosticInfo(element instanceof DataValue ? element.value : (element as Variant | undefined)),
      )
    }
    default:
      return false
  }
}

/**
 * Replaces a value that contains a DiagnosticInfo by `Bad_EncodingError`, and returns any other `dv` unchanged.
 *
 * Clients cannot decode such a value, and would lose all other results of the same response with it.
 *
 * Shared by {@link AttributeService.read} (Read service) and `MonitoredItem.sample` (data-change sampling).
 */
export function refuseDiagnosticInfo(dv: DataValue): DataValue {
  return containsDiagnosticInfo(dv.value) ? new DataValue(undefined, StatusCode.BadEncodingError) : dv
}
