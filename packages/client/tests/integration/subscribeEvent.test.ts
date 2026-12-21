import { afterEach, describe, expect, it } from 'vitest'

import { NodeId, Variant } from 'opcjs-base'

import { Client } from '../../src/client.js'
import { ConfigurationClient } from '../../src/configuration/configurationClient.js'
import { UserIdentity } from '../../src/userIdentity.js'

const ENDPOINT_URL =
  process.env.OPCUA_ENDPOINT_URL ?? 'wss://localhost:62542/Test/ReferenceServer/'
const EVENT_NOTIFIER_ID = NodeId.newNumeric(0, 2253)
const REFRESH_START_TYPE_ID = 2787
const REFRESH_END_TYPE_ID = 2788
const EVENT_TIMEOUT_MS = 10_000

type EventNotification = { id: NodeId; eventFields: Variant[] }

const clients: Client[] = []

const waitForRefreshEvents = () => {
  const events: EventNotification[] = []
  let resolveEvents: (events: EventNotification[]) => void = () => undefined

  const result = new Promise<EventNotification[]>((resolve) => {
    resolveEvents = resolve
  })

  const timeout = setTimeout(() => resolveEvents([]), EVENT_TIMEOUT_MS)
  const callback = (batch: EventNotification[]) => {
    events.push(...batch)
    const eventTypeIds = events.map((event) => {
      const typeId = event.eventFields[1]?.value
      return typeId instanceof NodeId && typeId.namespace === 0 ? typeId.identifier : undefined
    })
    const startIndex = eventTypeIds.indexOf(REFRESH_START_TYPE_ID)
    const endIndex = eventTypeIds.indexOf(REFRESH_END_TYPE_ID)
    if (startIndex >= 0 && endIndex > startIndex) {
      clearTimeout(timeout)
      resolveEvents(events.slice(startIndex, endIndex + 1))
    }
  }

  return { callback, result }
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.disconnect()))
})

describe('subscribeEvent', () => {
  it('receives ordered condition refresh events with default fields', async () => {
    const client = new Client(
      ENDPOINT_URL,
      ConfigurationClient.getSimple('OpcjsEventIntegrationTest', 'eos'),
      UserIdentity.newAnonymous(),
    )
    await client.connect()
    clients.push(client)

    const received = waitForRefreshEvents()
    const subscription = await client.subscribeEvent([EVENT_NOTIFIER_ID], received.callback, {
      requestedPublishingInterval: 100,
    })

    try {
      expect(subscription.subscriptionId).toEqual(expect.any(Number))
      expect(subscription.subscriptionId).toBeGreaterThan(0)

      await subscription.conditionRefresh()
      const events = await received.result

      expect(events.length, 'condition refresh did not complete within the event timeout').toBeGreaterThan(
        0,
      )
      const refreshEvents = events.filter((event) => {
        const typeId = event.eventFields[1]?.value
        return (
          typeId instanceof NodeId &&
          typeId.namespace === 0 &&
          [REFRESH_START_TYPE_ID, REFRESH_END_TYPE_ID].includes(typeId.identifier as number)
        )
      })
      expect(refreshEvents.map((event) => (event.eventFields[1].value as NodeId).identifier)).toEqual([
        REFRESH_START_TYPE_ID,
        REFRESH_END_TYPE_ID,
      ])

      for (const event of events) {
        expect(event.id).toEqual(EVENT_NOTIFIER_ID)
        expect(event.eventFields).toHaveLength(8)
        expect(event.eventFields.every((field) => field instanceof Variant)).toBe(true)
        expect(event.eventFields.map((field) => field.type)).toEqual([15, 17, 17, 12, 13, 13, 21, 5])
        expect(event.eventFields[0].value).toBeInstanceOf(Uint8Array)
        expect(event.eventFields[2].value).toBeInstanceOf(NodeId)
        expect(event.eventFields[3].value).toEqual(expect.stringMatching(/.+/))
        expect(event.eventFields[4].value).toBeInstanceOf(Date)
        expect(event.eventFields[5].value).toBeInstanceOf(Date)
        expect(event.eventFields[6].value).toHaveProperty('text', expect.any(String))
        expect(event.eventFields[7].value).toEqual(expect.any(Number))
      }
    } finally {
      await subscription.delete()
    }
  }, 15_000)
})
