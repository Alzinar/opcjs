/** Permissions of the user for a Node (OPC 10000-3 §5.2.9 to §5.2.11), and nodes that cannot be browsed. */
import {
  type BrowseDescription,
  BrowseNextRequest,
  BrowseNextResponse,
  BrowseRequest,
  BrowseResponse,
  BrowseResult,
  DataValue,
  ExpandedNodeId,
  ExtensionObject,
  NodeId,
  PermissionFlags,
  QualifiedName,
  ReadRequest,
  ReadResponse,
  ReferenceDescription,
  type RolePermission,
  RolePermissionType,
  StatusCode,
  uaByte,
  uaUint16,
  Variant,
  WellKnownRoles,
} from 'opcjs-base'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { Client } from '../src/client.js'
import { ConfigurationClient } from '../src/configuration/configurationClient.js'
import { UserIdentity } from '../src/userIdentity.js'
import { createSilentLoggerFactory, ENDPOINT_URL, FakeServer, withHeader } from './fakeServer.js'

const { Browse, Read, Write } = PermissionFlags
const { Anonymous, Operator } = WellKnownRoles
const { BadAttributeIdInvalid, BadNodeIdUnknown, BadSecurityModeInsufficient, BadUserAccessDenied } = StatusCode

const USER_ACCESS_LEVEL = 18
const USER_EXECUTABLE = 22
const ROLE_PERMISSIONS = 24
const USER_ROLE_PERMISSIONS = 25
const ACCESS_RESTRICTIONS = 26

const MACHINE_URI = 'urn:machine'
const nodeId = NodeId.newNumeric(1, 5)
const namespaces = NodeId.newNumeric(0, 11715)
const own = [{ roleId: Anonymous, permissions: Browse }, { roleId: Operator, permissions: Read }]

let server: FakeServer
let client: Client
/** Values by NodeId and Attribute; a number is a bad status. */
let values: Map<string, Variant | number>
/** Names of the referenced nodes by NodeId, or a bad status. */
let references: Map<string, [NodeId, string][] | number>

function setValue(id: NodeId, attributeId: number, value: Variant | number): void {
  values.set(`${id.toString()}/${attributeId}`, value)
}

function toVariant(rolePermissions: RolePermission[]): Variant {
  const { type } = Variant.newFrom([ExtensionObject.newEmpty()])
  return new Variant(type, rolePermissions.map(({ roleId, permissions }) =>
    ExtensionObject.newBinary(Object.assign(new RolePermissionType(), { roleId, permissions }))))
}

function browseOne({ nodeId: id }: BrowseDescription): BrowseResult {
  const found = references.get(id.toString()) ?? []
  const result = new BrowseResult()
  result.statusCode = typeof found === 'number' ? found : StatusCode.Good
  result.references = typeof found === 'number' ? [] : found.map(([target, name]) =>
    Object.assign(new ReferenceDescription(), {
      nodeId: new ExpandedNodeId(target), browseName: new QualifiedName(0, name),
    }))
  return result
}

/** Adds the metadata of a namespace, whose BrowseName need not be the URI. */
function addMetadata(id: number, name: string, uri: string, defaults: Record<string, Variant | number>): void {
  const metadata = NodeId.newNumeric(1, id)
  const properties = Object.entries({ NamespaceUri: Variant.newFrom(uri), ...defaults })
  const list = references.get(namespaces.toString()) as [NodeId, string][]
  list.push([metadata, name])
  references.set(metadata.toString(), properties.map(([property], index) => [NodeId.newNumeric(1, id + index + 1), property]))
  properties.forEach(([, value], index) => setValue(NodeId.newNumeric(1, id + index + 1), 13, value))
}

beforeEach(async () => {
  values = new Map()
  setValue(NodeId.newNumeric(0, 2255), 13, Variant.newFrom(['http://opcfoundation.org/UA/', MACHINE_URI]))
  references = new Map([[namespaces.toString(), []]])
  server = new FakeServer()
  server.onRead = async (request) => {
    const results = (request as ReadRequest).nodesToRead.map(({ nodeId: id, attributeId }) => {
      const value = values.get(`${id.toString()}/${attributeId}`) ?? BadAttributeIdInvalid
      return typeof value === 'number' ? new DataValue(undefined, value) : new DataValue(value)
    })
    return Object.assign(withHeader(new ReadResponse()), { results })
  }
  const handle = server.handle.bind(server)
  server.handle = async (request) => {
    if (request instanceof BrowseRequest) {
      return Object.assign(withHeader(new BrowseResponse()), { results: request.nodesToBrowse.map(browseOne) })
    }
    if (request instanceof BrowseNextRequest) {
      const result = Object.assign(new BrowseResult(), { statusCode: StatusCode.BadContinuationPointInvalid })
      return Object.assign(withHeader(new BrowseNextResponse()), { results: [result] })
    }
    return handle(request)
  }
  client = new Client(
    ENDPOINT_URL, ConfigurationClient.getSimple('test', 'test', createSilentLoggerFactory()), UserIdentity.newAnonymous(),
  )
  Object.assign(client, {
    openSessionChannel: async () => server.openConnection(),
    resolveCertificateStore: async () => ({ getOwn: async () => null }),
  })
  await client.connect()
})

afterEach(() => client.disconnect({ force: true }))

describe('getPermissions()', () => {
  it('returns the attributes of the node, without asking for those of the namespace', async () => {
    setValue(nodeId, USER_ROLE_PERMISSIONS, toVariant(own))
    setValue(nodeId, ROLE_PERMISSIONS, toVariant([...own, { roleId: Operator, permissions: Write }]))
    setValue(nodeId, ACCESS_RESTRICTIONS, Variant.newFrom(uaUint16(3)))
    setValue(nodeId, USER_ACCESS_LEVEL, Variant.newFrom(uaByte(1)))
    expect(await client.getPermissions(nodeId)).toEqual({
      userPermissions: Browse | Read,
      rolePermissions: [...own, { roleId: Operator, permissions: Write }],
      accessRestrictions: 3,
      userAccessLevel: 1,
      isUserExecutable: undefined,
    })
    expect(server.requests.some((request) => request instanceof BrowseRequest)).toBe(false)
  })

  it('returns the defaults of the namespace if the node has none', async () => {
    addMetadata(100, 'urn:other', 'urn:other', { DefaultUserRolePermissions: toVariant([]) })
    addMetadata(200, 'Machine', MACHINE_URI, {
      DefaultUserRolePermissions: toVariant(own),
      DefaultAccessRestrictions: Variant.newFrom(uaUint16(1)),
    })
    setValue(nodeId, USER_EXECUTABLE, Variant.newFrom(true))
    setValue(nodeId, USER_ROLE_PERMISSIONS, toVariant([]))
    expect(await client.getPermissions(nodeId)).toEqual({
      userPermissions: Browse | Read,
      rolePermissions: undefined,
      accessRestrictions: 1,
      userAccessLevel: undefined,
      isUserExecutable: true,
    })
  })

  it.each([BadUserAccessDenied, BadSecurityModeInsufficient])(
    'does not mix up hidden role permissions (%i) with those of the namespace',
    async (statusCode) => {
      addMetadata(200, MACHINE_URI, MACHINE_URI, { DefaultRolePermissions: toVariant(own) })
      setValue(nodeId, USER_ROLE_PERMISSIONS, toVariant(own))
      setValue(nodeId, ROLE_PERMISSIONS, statusCode)
      expect((await client.getPermissions(nodeId)).rolePermissions).toBeUndefined()
    },
  )

  it('returns nothing if the server does not publish permissions, instead of no permissions', async () => {
    expect(await client.getPermissions(nodeId)).toEqual({})
    references.set(namespaces.toString(), BadNodeIdUnknown)
    expect(await client.getPermissions(nodeId)).toEqual({})
  })

  it('takes empty defaults of the namespace for missing ones, but not a role without permissions', async () => {
    addMetadata(200, MACHINE_URI, MACHINE_URI, { DefaultUserRolePermissions: toVariant([]) })
    expect((await client.getPermissions(nodeId)).userPermissions).toBeUndefined()
    setValue(nodeId, USER_ROLE_PERMISSIONS, toVariant([{ roleId: Anonymous, permissions: 0 }]))
    expect((await client.getPermissions(nodeId)).userPermissions).toBe(0)
  })

  it.each([BadNodeIdUnknown, BadUserAccessDenied])('fails if the node is unknown or hidden (%i)', async (statusCode) => {
    for (const attributeId of [USER_ACCESS_LEVEL, USER_EXECUTABLE, ROLE_PERMISSIONS, USER_ROLE_PERMISSIONS, ACCESS_RESTRICTIONS]) {
      setValue(nodeId, attributeId, statusCode)
    }
    await expect(client.getPermissions(nodeId)).rejects.toMatchObject({ name: 'ServiceError', statusCode })
  })
})

describe('browse()', () => {
  const child = NodeId.newNumeric(1, 6)

  it('fails if the starting node cannot be browsed', async () => {
    references.set(nodeId.toString(), BadUserAccessDenied)
    await expect(client.browse(nodeId)).rejects.toMatchObject({ name: 'ServiceError', statusCode: BadUserAccessDenied })
  })

  it('only lists nodes that cannot be browsed below it', async () => {
    references.set(nodeId.toString(), [[child, 'Child'], [NodeId.newNumeric(1, 7), 'Last']])
    references.set(child.toString(), BadUserAccessDenied)
    const names = (await client.browse(nodeId, true)).map(({ browseName }) => browseName.name)
    expect(names).toEqual(['Child', 'Last'])
  })

  it('fails instead of returning an incomplete list', async () => {
    const handle = server.handle.bind(server)
    server.handle = async (request) => {
      const response = await handle(request)
      if (response instanceof BrowseResponse) response.results[0].continuationPoint = new Uint8Array([1])
      return response
    }
    await expect(client.browse(nodeId)).rejects.toMatchObject({ statusCode: StatusCode.BadContinuationPointInvalid })
  })
})
