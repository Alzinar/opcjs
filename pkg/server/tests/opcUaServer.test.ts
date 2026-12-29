import { BuildInfo, ExtensionObject, NodeId } from 'opcjs-base'
import { describe, it, expect } from 'vitest'

import { AddressSpace } from '../src/addressSpace/addressSpace.js'
import { AttributeId } from '../src/addressSpace/node.js'
import { ConfigurationServer, type ServerOptions } from '../src/configuration/configurationServer.js'
import { OpcUaServer } from '../src/opcUaServer.js'
import { makeEndpointDescriptions } from '../src/services/endpointDescriptions.js'

/** Starts a server with the options and returns the value of a variable of the standard namespace. */
async function readWhileRunning(options: ServerOptions, id: number): Promise<unknown> {
  const server = new OpcUaServer({ port: 0, ...options })
  const addressSpace = new AddressSpace()
  server.addressSpace = addressSpace
  await server.start()
  try {
    return addressSpace.read(NodeId.newNumeric(0, id), AttributeId.Value).value?.value
  } finally {
    await server.stop()
  }
}

describe('OpcUaServer', () => {
  it('accepts a plain ServerOptions bag and exposes applicationUri', () => {
    const server = new OpcUaServer({
      productName: 'TestServer',
      applicationUri: 'urn:test:opcua:server',
    })
    expect(server.applicationUri).toBe('urn:test:opcua:server')
    expect(server.isRunning).toBe(false)
  })

  it('accepts a ConfigurationServer instance directly', () => {
    const cfg = ConfigurationServer.getSimple('TestServer', 'acme')
    cfg.applicationUri = 'urn:acme:TestServer'
    const server = new OpcUaServer(cfg)
    expect(server.applicationUri).toBe('urn:acme:TestServer')
  })

  it('derives applicationUri from productName and company when omitted', () => {
    const server = new OpcUaServer({ productName: 'MyServer', company: 'myco' })
    expect(server.applicationUri).toBe('urn:myco:MyServer')
  })

  it('has its applicationUri as the first entry of ServerArray', async () => {
    expect(await readWhileRunning({ productName: 'MyServer', applicationUri: 'urn:my:server' }, 2254)).toEqual(['urn:my:server'])
    expect(await readWhileRunning({ productName: 'MyServer', company: 'myco' }, 2254)).toEqual(['urn:myco:MyServer'])
  })

  it('has its applicationUri as the URI of namespace 1', async () => {
    expect(await readWhileRunning({ productName: 'MyServer', applicationUri: 'urn:my:server' }, 2255))
      .toEqual(['http://opcfoundation.org/UA/', 'urn:my:server'])
  })

  it('tells its applicationUri and productUri in the endpoints', async () => {
    const configuration = ConfigurationServer.fromOptions({
      productName: 'MyServer', applicationUri: 'urn:my:server', productUri: 'urn:my:product',
    })
    const endpoints = await makeEndpointDescriptions(configuration, ['opc.tcp://localhost:4840/opcua'])
    expect(endpoints.length).toBeGreaterThan(0)
    for (const { server } of endpoints) {
      expect(server).toMatchObject({ applicationUri: 'urn:my:server', productUri: 'urn:my:product' })
    }
  })

  it('tells its limit of sessions in MaxSessions', async () => {
    expect(await readWhileRunning({ productName: 'MyServer', maxSessions: 7 }, 24095)).toBe(7)
  })

  describe('BuildInfo', () => {
    const readBuildInfo = async (options: ServerOptions): Promise<BuildInfo> =>
      (await readWhileRunning(options, 2260) as ExtensionObject).data as BuildInfo

    it('has the values of the options', async () => {
      const buildDate = new Date('2026-01-01T00:00:00Z')
      expect(await readBuildInfo({
        productName: 'MyServer', company: 'myco', productUri: 'urn:myco:product',
        softwareVersion: '1.2.3', buildNumber: '45', buildDate,
      })).toMatchObject({
        productName: 'MyServer', manufacturerName: 'myco', productUri: 'urn:myco:product',
        softwareVersion: '1.2.3', buildNumber: '45', buildDate,
      })
    })

    it('leaves empty what the options do not contain', async () => {
      expect(await readBuildInfo({ productName: 'MyServer' })).toMatchObject({
        productName: 'MyServer', manufacturerName: '', productUri: 'urn:opcua:MyServer:product',
        softwareVersion: '', buildNumber: '', buildDate: new Date('1601-01-01T00:00:00Z'),
      })
    })
  })

  it('reports isRunning only between start() and stop()', async () => {
    const server = new OpcUaServer({ productName: 'TestServer', company: 'test', port: 0 })
    await server.start()
    expect(server.isRunning).toBe(true)
    await server.stop()
    expect(server.isRunning).toBe(false)
  })
})
