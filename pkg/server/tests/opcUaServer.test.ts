import { BuildInfo, ExtensionObject, NodeId } from 'opcjs-base'
import { describe, it, expect } from 'vitest'

import { AddressSpace } from '../src/addressSpace/addressSpace.js'
import { ConfigurationServer, type ServerOptions } from '../src/configuration/configurationServer.js'
import { OpcUaServer } from '../src/opcUaServer.js'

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

  describe('BuildInfo', () => {
    const readBuildInfo = async (options: ServerOptions): Promise<BuildInfo> => {
      const server = new OpcUaServer({ port: 0, ...options })
      const addressSpace = new AddressSpace()
      server.addressSpace = addressSpace
      await server.start()
      try {
        const value = addressSpace.read(NodeId.newNumeric(0, 2260), 13).value?.value
        return (value as ExtensionObject).data as BuildInfo
      } finally {
        await server.stop()
      }
    }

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
