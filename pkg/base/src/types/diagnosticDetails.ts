import type { DiagnosticInfo } from './diagnosticInfo.js';
import type { StatusCode } from './statusCode.js';

/**
 * Diagnostic information with its texts, unlike a {@link DiagnosticInfo}, which only contains indexes
 * into the `stringTable` of the response header (OPC UA Part 4 §7.12).
 */
export type DiagnosticDetails = {
  /** Identifies a vendor-specific error in the namespace `namespaceUri`. */
  readonly symbolicId?: string;
  readonly namespaceUri?: string;
  /** Locale of `localizedText`, e.g. `en`. */
  readonly locale?: string;
  /** Description of the error for the user. */
  readonly localizedText?: string;
  /** Any other information of the server, for developers. */
  readonly additionalInfo?: string;
  /** StatusCode of an underlying system. */
  readonly innerStatusCode?: StatusCode;
  readonly inner?: DiagnosticDetails;
};

/**
 * Looks up the texts of a DiagnosticInfo.
 *
 * @param stringTable - `stringTable` of the header of the same response
 * @returns The texts, or undefined if there is no information
 */
export function resolveDiagnosticInfo(
  info: DiagnosticInfo | null | undefined,
  stringTable: readonly (string | null)[] | null | undefined,
): DiagnosticDetails | undefined {
  if (!info || info.isEmpty()) {
    return undefined;
  }
  // -1 means that there is no text.
  const getText = (index: number | undefined): string | undefined =>
    index === undefined ? undefined : (stringTable?.[index] ?? undefined);
  const details: DiagnosticDetails = {
    symbolicId: getText(info.symbolicId),
    namespaceUri: getText(info.namespaceUri),
    locale: getText(info.locale),
    localizedText: getText(info.localizedText),
    additionalInfo: info.additionalInfo ?? undefined,
    innerStatusCode: info.innerStatusCode,
    inner: resolveDiagnosticInfo(info.innerDiagnosticInfo, stringTable),
  };
  return Object.values(details).some((value) => value !== undefined) ? details : undefined;
}
