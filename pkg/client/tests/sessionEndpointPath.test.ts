/**
 * Unit tests for finding the endpoint of a new Session among the endpoints that the server returns
 * in CreateSessionResponse (OPC 10000-4 §5.7.2).
 */

import { describe, expect, it, vi } from 'vitest'

import {
  ChannelSecurity,
  CloseSessionResponse,
  CreateSessionRequest,
  CreateSessionResponse,
  EndpointDescription,
  type IOpcType,
  MessageSecurityModeEnum,
  NodeId,
  ResponseHeader,
  StatusCode,
} from 'opcjs-base'

import { ConfigurationClient } from '../src/configuration/configurationClient.js'
import { SECURITY_POLICY_NONE_URI } from '../src/securityConfiguration.js'
import { SessionService } from '../src/services/sessionService.js'

/** Creates a Session via `clientUrl` with a server that only offers `serverUrl`. */
async function createSession(clientUrl: string, serverUrl: string): Promise<string | null | undefined> {
  const responseHeader = new ResponseHeader()
  responseHeader.serviceResult = StatusCode.Good
  const channel = {
    getSecurityPolicy: () => SECURITY_POLICY_NONE_URI,
    getSecurity: () => ChannelSecurity.none,
    getSecurityMode: () => MessageSecurityModeEnum.None,
    getEndpointUrl: () => clientUrl,
    issueServiceRequest: vi.fn(async (request: IOpcType): Promise<IOpcType> => {
      if (!(request instanceof CreateSessionRequest)) {
        const closed = new CloseSessionResponse()
        closed.responseHeader = responseHeader
        return closed
      }
      const endpoint = new EndpointDescription()
      endpoint.endpointUrl = serverUrl
      endpoint.securityMode = MessageSecurityModeEnum.None
      endpoint.securityPolicyUri = SECURITY_POLICY_NONE_URI
      const response = new CreateSessionResponse()
      response.responseHeader = responseHeader
      response.sessionId = NodeId.newNumeric(1, 1)
      response.authenticationToken = NodeId.newNumeric(1, 2)
      response.serverEndpoints = [endpoint]
      return response
    }),
  }
  const configuration = ConfigurationClient.getSimple('TestClient', 'test')
  const service = new SessionService(NodeId.newTwoByte(0), channel, configuration)
  const { endpoint } = await service.createSession()
  return endpoint.endpointUrl
}

describe('SessionService.createSession', () => {
  it.each([
    ['only the server uses a trailing slash', 'opc.wss://host:1/Server', 'opc.wss://internal:2/Server/', 'opc.wss://host:1/Server/'],
    ['only the client uses a trailing slash', 'opc.wss://host:1/Server/', 'opc.wss://internal:2/Server', 'opc.wss://host:1/Server'],
    ['neither URL has a path', 'opc.wss://host:1', 'opc.wss://internal:2/', 'opc.wss://host:1/'],
  ])('finds the endpoint if %s', async (_name, clientUrl, serverUrl, expected) => {
    await expect(createSession(clientUrl, serverUrl)).resolves.toBe(expected)
  })

  it.each([
    ['another path', 'opc.wss://internal:2/Other/'],
    ['a longer path', 'opc.wss://internal:2/Server/Other'],
    ['a path in other case', 'opc.wss://internal:2/server/'],
  ])('does not accept an endpoint with %s', async (_name, serverUrl) => {
    await expect(createSession('opc.wss://host:1/Server', serverUrl))
      .rejects.toThrow('not found in CreateSessionResponse')
  })
})
