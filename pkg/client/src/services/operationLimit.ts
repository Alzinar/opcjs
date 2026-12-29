import {
  type ISecureChannel,
  NodeId,
  QualifiedName,
  ReadRequest,
  type ReadResponse,
  ReadValueId,
  ServiceError,
  StatusCode,
  TimestampsToReturnEnum,
} from 'opcjs-base'

import { getStatusCode, needsNewConnection } from '../failures.js'
import { AttrIdValue } from './attributeServiceAttributes.js'
import { ServiceBase } from './serviceBase.js'

/** NodeId of Server/ServerCapabilities/OperationLimits/MaxNodesPerRead. */
export const MAX_NODES_PER_READ_NODE_ID = NodeId.newNumeric(0, 11705)
/** NodeId of Server/ServerCapabilities/OperationLimits/MaxMonitoredItemsPerCall. */
export const MAX_MONITORED_ITEMS_PER_CALL_NODE_ID = NodeId.newNumeric(0, 11714)

/**
 * Splits requests so that none has more operations than the server accepts. It belongs to one
 * Session, as the server may have been restarted with other limits before the next one.
 */
export class OperationLimit extends ServiceBase {
  /** Unknown until it is needed for the first time. */
  private limit?: number

  /** @param nodeId - Property of `OperationLimits` with the limit (OPC UA Part 5 §6.3.11). */
  constructor(
    authToken: NodeId,
    secureChannel: ISecureChannel,
    private readonly nodeId: NodeId,
  ) {
    super(authToken, secureChannel)
  }

  /**
   * Returns the operations in the same order, divided into parts for one request each. An empty
   * list results in one empty part, so that the server decides about it.
   *
   * @param requestHandle - Handle of the request to split, so that cancelling it works meanwhile.
   */
  async split<T>(operations: T[], requestHandle?: number): Promise<T[][]> {
    // Every server accepts a single operation, so there is no need to ask for the limit.
    if (operations.length <= 1) return [operations]

    const limit = await this.getLimit(requestHandle)
    if (operations.length <= limit) return [operations]

    const parts: T[][] = []
    for (let start = 0; start < operations.length; start += limit) {
      parts.push(operations.slice(start, start + limit))
    }
    return parts
  }

  private async getLimit(requestHandle?: number): Promise<number> {
    if (this.limit !== undefined) return this.limit
    try {
      this.limit = await this.readLimit(requestHandle)
      return this.limit
    } catch (error) {
      const isRefused =
        error instanceof ServiceError &&
        !needsNewConnection(error) &&
        getStatusCode(error) !== StatusCode.BadRequestCancelledByClient
      if (!isRefused) throw error
      // The request itself may work nevertheless. The next one asks again.
      return Infinity
    }
  }

  /** Reads only one limit at a time, because the server may not accept more than one Node. */
  private async readLimit(requestHandle?: number): Promise<number> {
    const readValueId = new ReadValueId()
    readValueId.nodeId = this.nodeId
    readValueId.attributeId = AttrIdValue
    readValueId.indexRange = ''
    readValueId.dataEncoding = new QualifiedName(0, '')

    const request = new ReadRequest()
    request.requestHeader = this.createRequestHeader(0, requestHandle)
    request.maxAge = 0
    request.timestampsToReturn = TimestampsToReturnEnum.Neither
    request.nodesToRead = [readValueId]

    const response = (await this.secureChannel.issueServiceRequest(request)) as ReadResponse
    this.checkServiceResult(response.responseHeader?.serviceResult, 'ReadRequest')

    // The property is optional. Some servers report 0 if there is no limit.
    const limit: unknown = response.results?.[0]?.value?.value
    return typeof limit === 'number' && limit > 0 ? limit : Infinity
  }
}
