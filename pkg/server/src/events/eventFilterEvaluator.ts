import { EventFilterResult, StatusCode, Variant } from 'opcjs-base'
import type { EventFilter } from 'opcjs-base'

import type { IAddressSpace } from '../addressSpace/iAddressSpace.js'
import { compileEventField, type EventFieldReader } from './eventField.js'
import type { ServerEvent } from './serverEvent.js'
import { compileWhereClause, type EventPredicate } from './whereClause.js'

/** Decides which Events a monitored item reports, and with which fields. */
export class EventFilterEvaluator {
  private constructor(
    private readonly fields: readonly (EventFieldReader | undefined)[],
    private readonly predicate: EventPredicate,
  ) {}

  /**
   * Checks the filter of a client.
   *
   * @returns The results for the client, and the evaluator unless the filter is invalid: it needs a
   * valid where clause and at least one valid select clause (OPC UA Part 4 §7.22.3)
   */
  static create(
    addressSpace: IAddressSpace,
    filter: EventFilter,
  ): { result: EventFilterResult; evaluator?: EventFilterEvaluator } {
    const fields = (filter.selectClauses ?? []).map(clause => compileEventField(addressSpace, clause))
    const where = compileWhereClause(addressSpace, filter.whereClause)

    const result = new EventFilterResult()
    result.selectClauseResults = fields.map(field => (typeof field === 'function' ? StatusCode.Good : field))
    result.selectClauseDiagnosticInfos = []
    result.whereClauseResult = where.result

    const readers = fields.map(field => (typeof field === 'function' ? field : undefined))
    if (where.predicate === undefined || readers.every(reader => reader === undefined)) {
      return { result }
    }
    return { result, evaluator: new EventFilterEvaluator(readers, where.predicate) }
  }

  /** Whether the Event passes the where clause. */
  matches(event: ServerEvent): boolean {
    return this.predicate(event)
  }

  /** The values of the select clauses; null for those that are invalid or not in the Event. */
  selectFields(event: ServerEvent): Variant[] {
    return this.fields.map(read => read?.(event) ?? Variant.newNull())
  }
}
