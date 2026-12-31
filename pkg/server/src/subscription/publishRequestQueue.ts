import { NotificationMessage, PublishResponse, StatusCode } from 'opcjs-base'

import { makeResponseHeader } from '../services/responseHeader.js'

/** Publish requests that a Session can always queue, however few Subscriptions it has. */
const MIN_CAPACITY = 10

/** Publish requests that a Session can queue for each of its Subscriptions (OPC UA Part 4 §5.14.5.1). */
const REQUESTS_PER_SUBSCRIPTION = 2

/** A Publish request that has not been answered yet. */
export type PendingPublishRequest = {
  readonly requestHandle: number
  /** Secure channel of the request, the only one that can transport the response. */
  readonly channelId: number
  /** When the client stops waiting for the response, in milliseconds since the epoch. */
  readonly expiresAt: number
  /** Results of the acknowledgements in the request. */
  readonly acknowledgementResults: StatusCode[]
  readonly resolve: (response: PublishResponse) => void
}

/** A Subscription, as far as the queue has to know it. */
export type Publisher = {
  readonly priority: number
  /** Sends a message in response to `request`. */
  publish(request: PendingPublishRequest): void
}

/**
 * Brings the Publish requests of a Session together with its Subscriptions, which share them (OPC UA
 * Part 4 §5.14.1.2). Either requests wait for a Subscription that has something to send, or
 * Subscriptions wait for a request.
 */
export class PublishRequestQueue {
  /** Number of Subscriptions of the Session. */
  subscriptionCount = 0
  private readonly requests: PendingPublishRequest[] = []
  /** In the order in which they began to wait. */
  private readonly publishers = new Set<Publisher>()
  /** Messages about Subscriptions that have ended, which therefore cannot wait themselves. */
  private readonly statusChanges: PublishResponse[] = []

  /** Number of requests that can wait. */
  get capacity(): number {
    return Math.max(MIN_CAPACITY, REQUESTS_PER_SUBSCRIPTION * this.subscriptionCount)
  }

  /** Number of requests that wait for an answer. */
  get requestCount(): number {
    return this.requests.length
  }

  /** Whether the client has to be told about Subscriptions that have ended. */
  get hasStatusChanges(): boolean {
    return this.statusChanges.length > 0
  }

  /** Whether a request is waiting that can still be answered. */
  hasRequest(): boolean {
    return this.requests.some((request) => !isExpired(request))
  }

  /**
   * Uses a new request for whatever has been waiting for one, or lets it wait. If there are too many
   * then, the oldest one is answered with `Bad_TooManyPublishRequests` (OPC UA Part 4 §5.14.5.1).
   */
  add(request: PendingPublishRequest): void {
    const statusChange = this.statusChanges.shift()
    if (statusChange !== undefined) {
      answer(request, statusChange)
      return
    }
    const publisher = this.findNextPublisher()
    if (publisher !== undefined) {
      this.publishers.delete(publisher)
      publisher.publish(request)
      return
    }
    this.requests.push(request)
    while (this.requests.length > this.capacity) {
      this.answerAll(this.requests.splice(0, 1), StatusCode.BadTooManyPublishRequests)
    }
  }

  /** Removes the oldest request that can still be answered. Older ones get `Bad_Timeout` (§5.14.1.4). */
  take(): PendingPublishRequest | undefined {
    for (let request = this.requests.shift(); request !== undefined; request = this.requests.shift()) {
      if (!isExpired(request)) {
        return request
      }
      this.answerAll([request], StatusCode.BadTimeout)
    }
    return undefined
  }

  /** Lets `publisher` have one of the next requests. */
  wait(publisher: Publisher): void {
    this.publishers.add(publisher)
  }

  /** Reverts {@link wait}. */
  stopWaiting(publisher: Publisher): void {
    this.publishers.delete(publisher)
  }

  /** Sends the last message of a Subscription as soon as possible. */
  sendStatusChange(statusChange: PublishResponse): void {
    const request = this.take()
    if (request === undefined) {
      this.statusChanges.push(statusChange)
    } else {
      answer(request, statusChange)
    }
  }

  /** Gives up the requests of all channels that `isLost` applies to, as nobody would get a response. */
  discard(isLost: (channelId: number) => boolean): void {
    const lost = this.requests.filter((request) => isLost(request.channelId))
    const remaining = this.requests.filter((request) => !isLost(request.channelId))
    this.requests.splice(0, this.requests.length, ...remaining)
    this.answerAll(lost, StatusCode.BadSecureChannelClosed)
  }

  /** Answers all requests with `statusCode`. */
  drain(statusCode: StatusCode): void {
    this.answerAll(this.requests.splice(0), statusCode)
  }

  /** The Subscription with the highest priority; the one that has waited longest if there are several. */
  private findNextPublisher(): Publisher | undefined {
    let next: Publisher | undefined
    for (const publisher of this.publishers) {
      if (next === undefined || publisher.priority > next.priority) {
        next = publisher
      }
    }
    return next
  }

  private answerAll(requests: PendingPublishRequest[], statusCode: StatusCode): void {
    for (const request of requests) {
      answer(request, makePublishError(statusCode))
    }
  }
}

/** Sends `response` with everything that depends on the request. */
export function answer(request: PendingPublishRequest, response: PublishResponse): void {
  if (response.responseHeader !== undefined) {
    response.responseHeader.requestHandle = request.requestHandle
  }
  response.results = request.acknowledgementResults
  request.resolve(response)
}

/** Creates a response that only tells why there is no message. */
export function makePublishError(statusCode: StatusCode): PublishResponse {
  const response = new PublishResponse()
  response.responseHeader = makeResponseHeader(0, statusCode)
  response.subscriptionId = 0
  response.availableSequenceNumbers = []
  response.moreNotifications = false
  // The binary encoder needs a message even in this case.
  response.notificationMessage = makeEmptyMessage()
  response.results = []
  response.diagnosticInfos = []
  return response
}

/** Creates a message for responses that report an error instead. */
export function makeEmptyMessage(): NotificationMessage {
  const message = new NotificationMessage()
  message.sequenceNumber = 0
  message.publishTime = new Date()
  message.notificationData = []
  return message
}

function isExpired(request: PendingPublishRequest): boolean {
  return Date.now() > request.expiresAt
}
