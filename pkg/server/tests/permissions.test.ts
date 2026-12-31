/** Unit tests for Roles, permissions and access restrictions (OPC 10000-3 §4.9 and §5.2.9, OPC 10000-18 §4). */

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AccessRestrictionFlags,
  AnonymousIdentityToken,
  BrowseDescription,
  BrowseDirectionEnum,
  BrowseNextRequest,
  BrowsePath,
  BrowseRequest,
  BrowseResultMaskEnum,
  CallMethodRequest,
  CallRequest,
  type CallResponse,
  ChannelSecurity,
  CreateMonitoredItemsRequest,
  DataValue,
  EventFilter,
  ExtensionObject,
  findSecurityPolicy,
  type IdentityMappingRuleType,
  MessageSecurityModeEnum,
  MonitoredItemCreateRequest,
  MonitoringModeEnum,
  MonitoringParameters,
  NodeId,
  PermissionFlags,
  QualifiedName,
  ReadRequest,
  ReadValueId,
  RelativePath,
  RelativePathElement,
  RequestHeader,
  type RolePermission,
  type RolePermissionType,
  SECURITY_POLICY_BASIC256SHA256_URI,
  SimpleAttributeOperand,
  StatusCode,
  TimestampsToReturnEnum,
  TranslateBrowsePathsToNodeIdsRequest,
  uaInt32,
  Variant,
  WellKnownRoles,
  WriteRequest,
  WriteValue,
} from 'opcjs-base'

import { AddressSpace } from '../src/addressSpace/addressSpace.js'
import { AccessLevelFlags, AttributeId, EventNotifierFlags } from '../src/addressSpace/node.js'
import { DataTypeIds, MethodIds, ObjectIds, ObjectTypeIds, ReferenceTypeIds } from '../src/addressSpace/wellKnownIds.js'
import { ConfigurationServer } from '../src/configuration/configurationServer.js'
import { EventDispatcher } from '../src/events/eventDispatcher.js'
import type { RoleAssigner } from '../src/security/roleAssignment.js'
import { AttributeService } from '../src/services/attributeService.js'
import { MethodService } from '../src/services/methodService.js'
import { MonitoredItemService } from '../src/services/monitoredItemService.js'
import { ViewService } from '../src/services/viewService.js'
import type { Session } from '../src/sessions/session.js'
import { SessionManager } from '../src/sessions/sessionManager.js'
import { SubscriptionManager } from '../src/subscription/subscriptionManager.js'
import { makeOwner } from './subscriptionOwner.js'

const { Good, BadAttributeIdInvalid, BadNoMatch, BadNotReadable, BadNotSupported, BadNotWritable,
  BadSecurityModeInsufficient, BadUserAccessDenied } = StatusCode
const { Anonymous, AuthenticatedUser, Operator, SecurityAdmin, TrustedApplication } = WellKnownRoles
const { Browse, Call, Read, ReadRolePermissions, ReceiveEvents, Write } = PermissionFlags
const { ApplyRestrictionsToBrowse, EncryptionRequired, SigningRequired } = AccessRestrictionFlags

const ns0 = (id: number): NodeId => NodeId.newNumeric(0, id)
const id = (name: string): NodeId => NodeId.newString(2, name)
const allow = (roleId: NodeId, permissions: number): RolePermission => ({ roleId, permissions })

const folder = id('Folder')
const variable = id('Variable')
const method = id('Method')

function makeSecurity(mode: MessageSecurityModeEnum): ChannelSecurity {
  return Object.assign(Object.create(ChannelSecurity.prototype) as ChannelSecurity, {
    policy: findSecurityPolicy(SECURITY_POLICY_BASIC256SHA256_URI),
    mode,
  })
}
const signed = makeSecurity(MessageSecurityModeEnum.Sign)
const encrypted = makeSecurity(MessageSecurityModeEnum.SignAndEncrypt)

let nextToken = 1
function makeSession(roles: NodeId[] = [], security = ChannelSecurity.none): Session {
  return {
    ...makeOwner(ns0(nextToken++), { roles: [Anonymous, ...roles], security }),
    continuationPoints: new Map(),
    registeredNodes: new Set(),
  } as unknown as Session
}
const anonymous = makeSession()
const user = makeSession([AuthenticatedUser])
const operator = makeSession([AuthenticatedUser, Operator])

/** `Folder` with `Variable` and `Method` in namespace 2. */
function makeAddressSpace(): AddressSpace {
  const space = new AddressSpace()
  space.addNamespace('urn:test:machine')
  space.addObject(folder, 'Folder', undefined, undefined, EventNotifierFlags.SubscribeToEvents)
  space.addVariable(variable, 'Variable', ns0(DataTypeIds.Int32), Variant.newFrom(uaInt32(7)), -1, undefined,
    AccessLevelFlags.CurrentRead | AccessLevelFlags.CurrentWrite)
  space.addMethod(method, 'Method')
  space.implementMethod(method, { execute: () => undefined })
  space.addReference(ns0(ObjectIds.ObjectsFolder), ns0(ReferenceTypeIds.Organizes), folder)
  space.addReference(folder, ns0(ReferenceTypeIds.HasComponent), variable)
  space.addReference(folder, ns0(ReferenceTypeIds.HasComponent), method)
  return space
}

function read(space: AddressSpace, session: Session, nodeId: NodeId, attributeId: number = AttributeId.Value): DataValue {
  const request = new ReadRequest()
  request.requestHeader = new RequestHeader()
  request.nodesToRead = [Object.assign(new ReadValueId(), { nodeId, attributeId })]
  return new AttributeService(space).read(request, session).results[0]
}

function readStatus(...args: Parameters<typeof read>): StatusCode {
  return read(...args).statusCode ?? Good
}

function write(space: AddressSpace, session: Session, nodeId: NodeId): StatusCode {
  const request = new WriteRequest()
  request.requestHeader = new RequestHeader()
  request.nodesToWrite = [Object.assign(new WriteValue(), {
    nodeId, attributeId: AttributeId.Value, value: new DataValue(Variant.newFrom(uaInt32(8))),
  })]
  return new AttributeService(space).write(request, session).results[0]
}

function browse(space: AddressSpace, session: Session, nodeId: NodeId, maxReferences = 0) {
  const description = new BrowseDescription()
  description.nodeId = nodeId
  description.browseDirection = BrowseDirectionEnum.Forward
  description.resultMask = BrowseResultMaskEnum.All
  const request = new BrowseRequest()
  request.requestHeader = new RequestHeader()
  request.requestedMaxReferencesPerNode = maxReferences
  request.nodesToBrowse = [description]
  const [result] = new ViewService(space).browse(request, session).results
  return { statusCode: result.statusCode, names: result.references.map(({ browseName }) => browseName.name), result }
}

function translate(space: AddressSpace, session: Session, startingNode: NodeId, name: string): StatusCode {
  const element = Object.assign(new RelativePathElement(), {
    referenceTypeId: ns0(ReferenceTypeIds.HasComponent), isInverse: false, includeSubtypes: true,
    targetName: new QualifiedName(2, name),
  })
  const path = Object.assign(new BrowsePath(), {
    startingNode, relativePath: Object.assign(new RelativePath(), { elements: [element] }),
  })
  const request = new TranslateBrowsePathsToNodeIdsRequest()
  request.requestHeader = new RequestHeader()
  request.browsePaths = [path]
  return new ViewService(space).translateBrowsePathsToNodeIds(request, session).results[0].statusCode
}

async function call(
  space: AddressSpace, session: Session, objectId: NodeId, methodId: NodeId, inputArguments: Variant[] = [],
): Promise<StatusCode> {
  const request = new CallRequest()
  request.requestHeader = new RequestHeader()
  request.methodsToCall = [Object.assign(new CallMethodRequest(), { objectId, methodId, inputArguments })]
  return ((await new MethodService(space).call(request, session)) as CallResponse).results[0].statusCode
}

function getPermissions(value: DataValue): [string, number][] {
  return (value.value?.value as ExtensionObject[]).map(({ data }) => {
    const { roleId, permissions } = data as RolePermissionType
    return [roleId.toString(), permissions]
  })
}

describe('without any rules', () => {
  it('everything is allowed and nothing about permissions is published', async () => {
    const space = makeAddressSpace()
    expect(readStatus(space, anonymous, variable)).toBe(Good)
    expect(write(space, anonymous, variable)).toBe(Good)
    expect(await call(space, anonymous, folder, method)).toBe(Good)
    expect(browse(space, anonymous, folder).names).toEqual(['Variable', 'Method'])
    for (const attribute of ['RolePermissions', 'UserRolePermissions', 'AccessRestrictions'] as const) {
      expect(readStatus(space, anonymous, variable, AttributeId[attribute])).toBe(BadAttributeIdInvalid)
    }
    expect(space.getNode(ns0(ObjectIds.ServerCapabilities_RoleSet))).toBeUndefined()
    expect(space.getNode(ns0(ObjectIds.OPCUANamespaceMetadata_DefaultRolePermissions))).toBeUndefined()
  })
})

describe('the permissions of a node', () => {
  it('are those of all roles of the session together', () => {
    const space = makeAddressSpace()
    space.setRolePermissions(variable, [
      allow(Anonymous, Browse), allow(AuthenticatedUser, Read), allow(Operator, Write),
    ])
    expect([anonymous, user, operator].map(session => readStatus(space, session, variable)))
      .toEqual([BadUserAccessDenied, Good, Good])
    expect([anonymous, user, operator].map(session => write(space, session, variable)))
      .toEqual([BadUserAccessDenied, BadUserAccessDenied, Good])
    expect(read(space, user, variable).value?.value).toBe(8)
  })

  it('do not make a variable writable or readable whose access level forbids it', () => {
    const space = makeAddressSpace()
    space.addVariable(id('ReadOnly'), 'ReadOnly', ns0(DataTypeIds.Int32), Variant.newFrom(uaInt32(1)))
    space.addVariable(id('WriteOnly'), 'WriteOnly', ns0(DataTypeIds.Int32), Variant.newFrom(uaInt32(1)), -1, undefined,
      AccessLevelFlags.CurrentWrite)
    space.setRolePermissions(id('ReadOnly'), [allow(Anonymous, Browse | Read | Write)])
    expect(write(space, anonymous, id('ReadOnly'))).toBe(BadNotWritable)
    expect(readStatus(space, anonymous, id('WriteOnly'))).toBe(BadNotReadable)
    expect(write(space, anonymous, id('WriteOnly'))).toBe(Good)
  })

  it('decide about the attributes: Browse for most of them, ReadRolePermissions for RolePermissions', () => {
    const space = makeAddressSpace()
    space.setRolePermissions(variable, [allow(AuthenticatedUser, Browse), allow(SecurityAdmin, ReadRolePermissions)])
    const admin = makeSession([SecurityAdmin])
    expect(readStatus(space, anonymous, variable, AttributeId.DisplayName)).toBe(BadUserAccessDenied)
    expect(readStatus(space, user, variable, AttributeId.DisplayName)).toBe(Good)
    expect(readStatus(space, user, variable, AttributeId.RolePermissions)).toBe(BadUserAccessDenied)
    expect(getPermissions(read(space, admin, variable, AttributeId.RolePermissions))).toEqual([
      [AuthenticatedUser.toString(), Browse], [SecurityAdmin.toString(), ReadRolePermissions],
    ])
  })

  it('are visible to the session in UserRolePermissions, UserAccessLevel and UserExecutable', () => {
    const space = makeAddressSpace()
    space.setRolePermissions(variable, [allow(Anonymous, Browse | Read), allow(Operator, Write)])
    space.setRolePermissions(method, [allow(Anonymous, Browse), allow(Operator, Call)])
    const readBoth = (nodeId: NodeId, attributeId: number) =>
      [user, operator].map(session => read(space, session, nodeId, attributeId))

    expect(readBoth(variable, AttributeId.UserRolePermissions).map(getPermissions)).toEqual([
      [[Anonymous.toString(), Browse | Read], [AuthenticatedUser.toString(), 0]],
      [[Anonymous.toString(), Browse | Read], [AuthenticatedUser.toString(), 0], [Operator.toString(), Write]],
    ])
    expect(readBoth(variable, AttributeId.UserAccessLevel).map(({ value }) => value?.value)).toEqual([1, 3])
    expect(readBoth(variable, AttributeId.AccessLevel).map(({ value }) => value?.value)).toEqual([3, 3])
    expect(readBoth(method, AttributeId.UserExecutable).map(({ value }) => value?.value)).toEqual([false, true])
    expect(readBoth(method, AttributeId.Executable).map(({ value }) => value?.value)).toEqual([true, true])
  })

  it('give no access to anyone if no role has a permission, and are reverted by an empty array', () => {
    const space = makeAddressSpace()
    space.setRolePermissions(variable, [allow(Anonymous, 0)])
    expect(readStatus(space, operator, variable)).toBe(BadUserAccessDenied)
    space.setRolePermissions(variable, [])
    expect(readStatus(space, operator, variable)).toBe(Good)
    expect(readStatus(space, operator, variable, AttributeId.UserRolePermissions)).toBe(BadAttributeIdInvalid)
  })

  it('cannot be set for unknown nodes and namespaces', () => {
    const space = makeAddressSpace()
    expect(() => space.setRolePermissions(id('Unknown'), [])).toThrow('Unknown node')
    expect(() => space.setDefaultRolePermissions(3, [])).toThrow('Unknown namespace 3')
  })
})

describe('Call', () => {
  it('needs the permission for both the method and the object', async () => {
    const space = makeAddressSpace()
    space.setRolePermissions(method, [allow(Anonymous, Browse), allow(Operator, Call)])
    expect(await call(space, user, folder, method)).toBe(BadUserAccessDenied)
    expect(await call(space, operator, folder, method)).toBe(Good)
    space.setRolePermissions(folder, [allow(Anonymous, Browse)])
    expect(await call(space, operator, folder, method)).toBe(BadUserAccessDenied)
  })
})

describe('nodes that a session may not browse', () => {
  it('are left out by Browse and TranslateBrowsePathsToNodeIds, and cannot be browsed themselves', () => {
    const space = makeAddressSpace()
    space.setRolePermissions(variable, [allow(Operator, Browse)])
    expect(browse(space, user, folder).names).toEqual(['Method'])
    expect(browse(space, operator, folder).names).toEqual(['Variable', 'Method'])
    expect(translate(space, user, folder, 'Variable')).toBe(BadNoMatch)
    expect(translate(space, operator, folder, 'Variable')).toBe(Good)
    expect(browse(space, user, variable).statusCode).toBe(BadUserAccessDenied)
    expect(translate(space, user, variable, 'Any')).toBe(BadUserAccessDenied)
  })
})

describe('access restrictions', () => {
  const all = [makeSession(), makeSession([], signed), makeSession([], encrypted)]

  it('require a channel that signs or encrypts, but do not hide the node', () => {
    const space = makeAddressSpace()
    space.setAccessRestrictions(variable, SigningRequired)
    expect(all.map(session => readStatus(space, session, variable))).toEqual([BadSecurityModeInsufficient, Good, Good])
    space.setAccessRestrictions(variable, EncryptionRequired)
    expect(all.map(session => readStatus(space, session, variable)))
      .toEqual([BadSecurityModeInsufficient, BadSecurityModeInsufficient, Good])
    expect(write(space, all[1], variable)).toBe(BadSecurityModeInsufficient)
    expect(browse(space, all[0], folder).names).toContain('Variable')
    expect(read(space, all[0], variable, AttributeId.AccessRestrictions).value?.value).toBe(EncryptionRequired)
  })

  it('hide the node with ApplyRestrictionsToBrowse', () => {
    const space = makeAddressSpace()
    space.setAccessRestrictions(variable, EncryptionRequired | ApplyRestrictionsToBrowse)
    expect(all.map(session => browse(space, session, folder).names.includes('Variable'))).toEqual([false, false, true])
    expect(readStatus(space, all[0], variable, AttributeId.DisplayName)).toBe(BadSecurityModeInsufficient)
  })
})

describe('the defaults of a namespace', () => {
  const metadata = NodeId.newString(1, 'NamespaceMetadata.2')
  const property = (name: string) => NodeId.newString(1, `NamespaceMetadata.2.${name}`)

  it('apply to the nodes without own rules, and only to those of the namespace', () => {
    const space = makeAddressSpace()
    space.setDefaultRolePermissions(2, [allow(AuthenticatedUser, Browse | Read)])
    space.setDefaultAccessRestrictions(2, SigningRequired)
    space.setRolePermissions(folder, [allow(Anonymous, Browse)])
    space.setAccessRestrictions(folder, 0)
    const signedUser = makeSession([AuthenticatedUser], signed)
    expect(readStatus(space, user, variable)).toBe(BadSecurityModeInsufficient)
    expect(readStatus(space, makeSession([], signed), variable)).toBe(BadUserAccessDenied)
    expect(readStatus(space, signedUser, variable)).toBe(Good)
    expect(browse(space, anonymous, folder)).toMatchObject({ statusCode: Good, names: [] })
    expect(readStatus(space, anonymous, ns0(ObjectIds.Server_NamespaceArray))).toBe(Good)
  })

  it('are published in the metadata, with the permissions of the session for everyone', () => {
    const space = makeAddressSpace()
    space.setDefaultRolePermissions(2, [allow(Anonymous, Browse), allow(Operator, Read)])
    space.setDefaultAccessRestrictions(2, SigningRequired)
    expect(browse(space, anonymous, ns0(ObjectIds.Server_Namespaces)).names).toContain('urn:test:machine')
    expect(read(space, anonymous, property('NamespaceUri')).value?.value).toBe('urn:test:machine')
    expect(getPermissions(read(space, user, property('DefaultUserRolePermissions'))))
      .toEqual([[Anonymous.toString(), Browse], [AuthenticatedUser.toString(), 0]])
    expect(getPermissions(read(space, operator, property('DefaultUserRolePermissions'))))
      .toEqual([[Anonymous.toString(), Browse], [AuthenticatedUser.toString(), 0], [Operator.toString(), Read]])
    expect(read(space, user, property('DefaultAccessRestrictions')).value?.value).toBe(SigningRequired)
    expect(readStatus(space, operator, property('DefaultRolePermissions'))).toBe(BadUserAccessDenied)
    expect(browse(space, operator, metadata).names).not.toContain('DefaultRolePermissions')
    expect(getPermissions(read(space, makeSession([SecurityAdmin]), property('DefaultRolePermissions'))))
      .toHaveLength(2)
  })

  it('are open and published as soon as a node of the namespace has rules', () => {
    const space = makeAddressSpace()
    space.setRolePermissions(variable, [allow(Operator, Browse)])
    expect(getPermissions(read(space, anonymous, property('DefaultUserRolePermissions'))))
      .toEqual([[Anonymous.toString(), Browse | Read | Write | Call | ReceiveEvents]])
    expect(getPermissions(
      read(space, anonymous, ns0(ObjectIds.OPCUANamespaceMetadata_DefaultUserRolePermissions)),
    )).toHaveLength(1)
  })
})

describe('the RoleSet', () => {
  const roleSet = ns0(ObjectIds.ServerCapabilities_RoleSet)
  const admin = makeSession([SecurityAdmin], encrypted)

  it('shows the roles to everyone, but their configuration only to a SecurityAdmin with encryption', () => {
    const space = makeAddressSpace()
    space.addRole(id('Roles.Cleaner'), 'Cleaner')
    const names = [
      'Anonymous', 'AuthenticatedUser', 'TrustedApplication', 'Observer', 'Operator', 'Engineer', 'Supervisor',
      'ConfigureAdmin', 'SecurityAdmin',
    ]
    expect(browse(space, anonymous, ns0(ObjectIds.Server_ServerCapabilities)).names).toContain('RoleSet')
    expect(browse(space, anonymous, roleSet).names).toEqual(['RoleSetType', ...names, 'Cleaner'])
    expect(browse(space, admin, roleSet).names).toEqual(['RoleSetType', ...names, 'AddRole', 'RemoveRole', 'Cleaner'])
    for (const session of [anonymous, makeSession([SecurityAdmin]), makeSession([], encrypted)]) {
      expect(browse(space, session, Operator).names).toEqual(['RoleType'])
    }
    expect(browse(space, admin, Operator).names).toEqual(['RoleType', 'Identities', 'CustomConfiguration'])
    const getCriteria = (nodeId: NodeId) => (read(space, admin, nodeId).value?.value as ExtensionObject[])
      .map(({ data }) => (data as IdentityMappingRuleType).criteriaType)
    expect(getCriteria(ns0(16203))).toEqual([6])
    expect(getCriteria(ns0(16225))).toEqual([])
    expect(read(space, admin, ns0(24143)).value?.value).toBe(true)
  })

  it('cannot be changed', async () => {
    const space = makeAddressSpace()
    space.setRolePermissions(variable, [allow(Operator, Browse)])
    const args = [Variant.newFrom('New'), Variant.newFrom('')]
    const addRole = ns0(MethodIds.RoleSet_AddRole)
    expect(await call(space, admin, roleSet, addRole, args)).toBe(BadNotSupported)
    expect(await call(space, makeSession([], encrypted), roleSet, addRole, args)).toBe(BadUserAccessDenied)
    expect(await call(space, makeSession([SecurityAdmin]), roleSet, addRole, args)).toBe(BadSecurityModeInsufficient)
  })
})

describe('monitored items', () => {
  const managers: SubscriptionManager[] = []
  afterEach(() => managers.splice(0).forEach(manager => manager.disposeAll()))

  function subscribe(space: AddressSpace, session: Session, nodeId: NodeId, attributeId: number) {
    const manager = new SubscriptionManager(space)
    managers.push(manager)
    const subscription = manager.createSubscription({
      owner: session, requestedPublishingInterval: 1000, requestedMaxKeepAliveCount: 10, requestedLifetimeCount: 100,
      maxNotificationsPerPublish: 0, publishingEnabled: true, priority: 0,
    })
    const isEvent = attributeId === AttributeId.EventNotifier
    const select = Object.assign(new SimpleAttributeOperand(), {
      typeDefinitionId: ns0(ObjectTypeIds.BaseEventType), browsePath: [new QualifiedName(0, 'Severity')],
      attributeId: AttributeId.Value, indexRange: '',
    })
    const filter = Object.assign(new EventFilter(), { selectClauses: [select], whereClause: { elements: [] } })
    const request = new CreateMonitoredItemsRequest()
    request.requestHeader = new RequestHeader()
    request.subscriptionId = subscription.subscriptionId
    request.timestampsToReturn = TimestampsToReturnEnum.Neither
    request.itemsToCreate = [Object.assign(new MonitoredItemCreateRequest(), {
      itemToMonitor: Object.assign(new ReadValueId(), { nodeId, attributeId }),
      monitoringMode: MonitoringModeEnum.Reporting,
      requestedParameters: Object.assign(new MonitoringParameters(), {
        clientHandle: 1, samplingInterval: 100, queueSize: 10, discardOldest: true,
        filter: isEvent ? ExtensionObject.newBinary(filter) : ExtensionObject.newEmpty(),
      }),
    })]
    const [result] = new MonitoredItemService(manager).createMonitoredItems(request, session.authenticationToken).results
    return { manager, statusCode: result.statusCode, item: subscription.getMonitoredItem(result.monitoredItemId) }
  }

  it('report that a value cannot be read, and follow a change of the user', () => {
    const space = makeAddressSpace()
    space.setRolePermissions(variable, [allow(Anonymous, Browse), allow(Operator, Read)])
    const session = makeSession()
    const { statusCode, item } = subscribe(space, session, variable, AttributeId.Value)
    expect(statusCode).toBe(Good)
    const takeStatus = () => item?.takeNotifications(10).map(notification => ('value' in notification ? notification.value.statusCode : undefined))
    expect(takeStatus()).toEqual([BadUserAccessDenied])
    session.roles = [Anonymous, Operator]
    if (item && 'sample' in item) item.sample()
    expect(takeStatus()).toEqual([Good])
  })

  it('only receive events with the permission for both the type and the source', () => {
    const space = makeAddressSpace()
    const secretType = id('SecretEventType')
    space.addEventType(secretType, 'SecretEventType', ns0(ObjectTypeIds.BaseEventType))
    space.setRolePermissions(secretType, [allow(Operator, ReceiveEvents)])
    space.setRolePermissions(folder, [allow(AuthenticatedUser, ReceiveEvents)])
    const receive = (session: Session): unknown[] => {
      const { manager, item } = subscribe(space, session, ns0(ObjectIds.Server), AttributeId.EventNotifier)
      const dispatcher = new EventDispatcher(space, manager)
      dispatcher.raise({ message: '', severity: 1 })
      dispatcher.raise({ message: '', severity: 2, sourceNode: folder })
      dispatcher.raise({ message: '', severity: 3, eventType: secretType, sourceNode: folder })
      dispatcher.raise({ message: '', severity: 4, eventType: secretType })
      return item?.takeNotifications(10).map(event => ('eventFields' in event ? event.eventFields[0].value : undefined)) ?? []
    }
    expect(receive(anonymous)).toEqual([1])
    expect(receive(user)).toEqual([1, 2])
    expect(receive(operator)).toEqual([1, 2, 3, 4])
  })

  it('cannot be created for the events of a hidden object', () => {
    const space = makeAddressSpace()
    space.setRolePermissions(folder, [allow(Operator, Browse)])
    expect(subscribe(space, anonymous, folder, AttributeId.EventNotifier).statusCode).toBe(BadUserAccessDenied)
    expect(subscribe(space, operator, folder, AttributeId.EventNotifier).statusCode).toBe(Good)
  })
})

describe('the roles of a session', () => {
  const managers: SessionManager[] = []
  afterEach(() => managers.splice(0).forEach(manager => manager.closeAllSessions()))

  async function activate(assignRoles?: RoleAssigner, security = ChannelSecurity.none) {
    const config = ConfigurationServer.getSimple('test', 'test')
    config.assignRoles = assignRoles
    const manager = new SessionManager(config)
    managers.push(manager)
    const session = manager.createSession(1, 60_000, security, undefined, 'urn:test:client')
    expect(session.roles).toEqual([])
    const token = Object.assign(new AnonymousIdentityToken(), { policyId: 'anonymous' })
    const activateAgain = () =>
      manager.activateSession(session.authenticationToken, ExtensionObject.newBinary(token), 1, security)
    await activateAgain()
    return { session, activateAgain }
  }

  it('are Anonymous for everyone, TrustedApplication on secured channels, and those of the application', async () => {
    expect((await activate()).session.roles).toEqual([Anonymous])
    expect((await activate(undefined, signed)).session.roles).toEqual([Anonymous, TrustedApplication])
    expect((await activate(() => [Operator, Anonymous, NodeId.newNumeric(0, 15680)])).session.roles)
      .toEqual([Anonymous, Operator])
  })

  it('are assigned by a function that only gets a proven ApplicationUri', async () => {
    const assignRoles = vi.fn<RoleAssigner>(() => Promise.resolve([]))
    await activate(assignRoles)
    await activate(assignRoles, encrypted)
    expect(assignRoles.mock.calls).toEqual([
      [{ userName: undefined, applicationUri: undefined }],
      [{ userName: undefined, applicationUri: 'urn:test:client' }],
    ])
  })

  it('are determined again with every activation, which ends browsing with the previous ones', async () => {
    let roles = [Operator]
    const { session, activateAgain } = await activate(() => roles)
    const space = makeAddressSpace()
    space.setRolePermissions(variable, [allow(Operator, Browse)])
    const browseNext = (continuationPoint: Uint8Array | null): StatusCode => {
      const request = new BrowseNextRequest()
      request.requestHeader = new RequestHeader()
      request.continuationPoints = [continuationPoint]
      return new ViewService(space).browseNext(request, session).results[0].statusCode
    }
    const first = browse(space, session, folder, 1).result.continuationPoint
    await activateAgain()
    expect(browseNext(first)).toBe(Good)
    const second = browse(space, session, folder, 1).result.continuationPoint
    roles = []
    await activateAgain()
    expect(session.roles).toEqual([Anonymous])
    expect(browseNext(second)).toBe(StatusCode.BadContinuationPointInvalid)
  })

  it('prevent the activation if they cannot be determined', async () => {
    await expect(activate(() => { throw new Error('database down') })).rejects.toThrow('database down')
  })
})
