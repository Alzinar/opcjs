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
    private endpointUrls: readonly string[],
  ) {
    this.logger = getLogger('services.DiscoveryService')
  }

  /** Updates the endpoint URLs after the listeners have bound to OS-assigned ports. */
  updateEndpointUrls(urls: readonly string[]): void {
    this.endpointUrls = urls
  }

  /**
   * Returns the endpoints this server exposes.
   *
   * If the client asks for certain `profileUris`, it only gets the endpoints with one of these
   * transports. `localeIds` is ignored, as there are no locale-specific variations.
   *
   * @see OPC UA Part 4 §5.4.4
   */
  async getEndpoints(request: GetEndpointsRequest): Promise<GetEndpointsResponse> {
    const requestHandle = request.requestHeader?.requestHandle ?? 0

    this.logger.debug('GetEndpoints request received')

    const response = new GetEndpointsResponse()
    response.responseHeader = makeResponseHeader(requestHandle)
    const endpoints = await makeEndpointDescriptions(this.config, this.endpointUrls)
    const profileUris = request.profileUris ?? []
    response.endpoints =
      profileUris.length === 0
        ? endpoints
        : endpoints.filter(({ transportProfileUri }) => profileUris.includes(transportProfileUri))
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
    response.servers = [makeApplicationDescription(this.config, this.endpointUrls)]
    return response
  }
}
