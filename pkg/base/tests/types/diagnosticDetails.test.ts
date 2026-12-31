/** Texts of a DiagnosticInfo (OPC 10000-4 §7.12). */
import { describe, expect, it } from 'vitest'

import { ResponseHeader, ServiceFault } from '../../src/schema/types'
import type { MsgBase } from '../../src/secureChannel/messages/msgBase'
import { SecureChannelContext } from '../../src/secureChannel/secureChannelContext'
import { SecureChannelFacade } from '../../src/secureChannel/secureChannelFacade'
import { ServiceError } from '../../src/secureChannel/serviceError'
import { ChannelSecurity } from '../../src/security/channelSecurity'
import { resolveDiagnosticInfo } from '../../src/types/diagnosticDetails'
import { DiagnosticInfo } from '../../src/types/diagnosticInfo'
import { StatusCode } from '../../src/types/statusCode'

describe('resolveDiagnosticInfo()', () => {
  const strings = ['urn:vendor', 'E42', 'en', 'The tank is empty']

  it('looks up the texts, also those of nested information', () => {
    const info = new DiagnosticInfo({
      namespaceUri: 0,
      symbolicId: 1,
      locale: 2,
      localizedText: 3,
      innerDiagnosticInfo: new DiagnosticInfo({ additionalInfo: 'pump 7', innerStatusCode: StatusCode.BadTimeout }),
    })
    expect(resolveDiagnosticInfo(info, strings)).toEqual({
      namespaceUri: 'urn:vendor',
      symbolicId: 'E42',
      locale: 'en',
      localizedText: 'The tank is empty',
      additionalInfo: undefined,
      innerStatusCode: undefined,
      inner: expect.objectContaining({ additionalInfo: 'pump 7', innerStatusCode: StatusCode.BadTimeout }) as unknown,
    })
  })

  it.each([
    ['there is no information', undefined, strings],
    ['the information is null', null, strings],
    ['the information is empty', new DiagnosticInfo(), strings],
    ['the index means that there is no text', new DiagnosticInfo({ localizedText: -1 }), strings],
    ['the index is not in the table', new DiagnosticInfo({ localizedText: 4 }), strings],
    ['there is no table', new DiagnosticInfo({ localizedText: 0 }), undefined],
  ])('returns undefined if %s', (_, info, table) => {
    expect(resolveDiagnosticInfo(info, table)).toBeUndefined()
  })
})

it('a ServiceError has the texts of the ServiceFault', async () => {
  const fault = new ServiceFault()
  fault.responseHeader = Object.assign(new ResponseHeader(), {
    serviceResult: StatusCode.BadNothingToDo,
    serviceDiagnostics: new DiagnosticInfo({ localizedText: 0 }),
    stringTable: ['Nothing to do'],
  })
  const incoming = new TransformStream<MsgBase, MsgBase>()
  const outgoing = new TransformStream<MsgBase, MsgBase>()
  const responses = incoming.writable.getWriter()
  void outgoing.readable.pipeTo(new WritableStream({
    write: async ({ sequenceHeader }: MsgBase) => {
      await responses.write({ header: { msgType: 0 }, sequenceHeader, body: fault } as unknown as MsgBase)
    },
  }))
  const context = new SecureChannelContext('opc.wss://localhost:4840', ChannelSecurity.none)
  const facade = new SecureChannelFacade(context, incoming, outgoing, 1000)

  const error: unknown = await facade.renewSecurityToken().catch((reason: unknown) => reason)

  expect(error).toBeInstanceOf(ServiceError)
  expect(error).toMatchObject({
    statusCode: StatusCode.BadNothingToDo, diagnostics: { localizedText: 'Nothing to do' },
  })
})
