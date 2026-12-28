import {
  FindServersRequest,
  FindServersResponse,
  GetEndpointsRequest,
  GetEndpointsResponse,
  getLogger,
} from 'opcjs-base'
import type { ILogger } from 'opcjs-base'

import type { ConfigurationServer } from '../configuration/configurationServer.js'
import { makeApplicationDescription, makeEndpointDescriptions } from './endpointDescriptions.js'
import { makeResponseHeader } from './responseHeader.js'

/**
 * Handles discovery services (`GetEndpoints`, `FindServers`).
 *
 * These are session-less services that describe this server to connecting
 * clients.
 *
 * @see OPC UA Part 4 §5.4 Discovery Services
 */
export class DiscoveryService {
  private readonly logger: ILogger

  constructor(
    private readonly config: ConfigurationServer,
    private endpointUrl: string,
  ) {
    this.logger = getLogger('services.DiscoveryService')
  }

  /** Updates the endpoint URL after the listener has bound to an OS-assigned port. */
  updateEndpointUrl(url: string): void {
    this.endpointUrl = url
  }

  /**
   * Returns the endpoints this server exposes.
   *
   * `profileUris` and `localeIds` filter fields are ignored — there is only
   * one transport and no locale-specific variations.
   *
   * @see OPC UA Part 4 §5.4.4
   */
  async getEndpoints(request: GetEndpointsRequest): Promise<GetEndpointsResponse> {
    const requestHandle = request.requestHeader?.requestHandle ?? 0

    this.logger.debug('GetEndpoints request received')

    const response = new GetEndpointsResponse()
    response.responseHeader = makeResponseHeader(requestHandle)
    response.endpoints = await makeEndpointDescriptions(this.config, this.endpointUrl)
    return response
  }

  /**
   * Returns a self-description of this server.
   *
   * `serverUris` filter is ignored.
   *
   * @see OPC UA Part 4 §5.4.2
   */
  findServers(request: FindServersRequest): FindServersResponse {
    const requestHandle = request.requestHeader?.requestHandle ?? 0

    this.logger.debug('FindServers request received')

    const response = new FindServersResponse()
    response.responseHeader = makeResponseHeader(requestHandle)
    response.servers = [makeApplicationDescription(this.config, this.endpointUrl)]
    return response
  }
}
