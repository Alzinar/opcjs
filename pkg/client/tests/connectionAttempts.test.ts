/** When the client repeats a connection attempt, and when it gives up. */
import { StatusCode } from 'opcjs-base'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  ConnectionAttempts,
  HELLO_RETRY_DELAY_MS,
  MAX_HELLO_REJECTIONS,
} from '../src/connectionAttempts.js'
import { HelloRejectedError } from '../src/helloRejectedError.js'

const rejection = new HelloRejectedError('rejected', StatusCode.BadTcpEndpointUrlInvalid)
const reject = () => Promise.reject(rejection)
const loseConnection = () => Promise.reject(new Error('network'))
const connect = async () => 'connected'

/** Runs `outcomes` one after the other, as far as they are needed. */
function sequence(...outcomes: (() => Promise<string>)[]) {
  return vi.fn(() => (outcomes.shift() ?? connect)())
}

function times(count: number, outcome: () => Promise<string>) {
  return Array.from({ length: count }, () => outcome)
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('ConnectionAttempts', () => {
  it('repeats a rejected attempt after a delay', async () => {
    const attempt = sequence(reject)
    const result = new ConnectionAttempts().run(attempt)

    await vi.advanceTimersByTimeAsync(HELLO_RETRY_DELAY_MS - 1)
    expect(attempt).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)

    expect(await result).toBe('connected')
    expect(attempt).toHaveBeenCalledTimes(2)
  })

  it('gives up after 10 rejected attempts in total, with the status code of the server', async () => {
    const attempts = new ConnectionAttempts()
    const attempt = sequence(...times(20, reject))
    const result = expect(attempts.run(attempt)).rejects.toMatchObject({
      name: 'HelloRejectedError',
      message: expect.stringContaining('10 times'),
      statusCode: StatusCode.BadTcpEndpointUrlInvalid,
    })

    await vi.runAllTimersAsync()

    await result
    expect(MAX_HELLO_REJECTIONS).toBe(10)
    expect(attempt).toHaveBeenCalledTimes(10)
    expect(attempts.stopReason).toBeInstanceOf(HelloRejectedError)
    // Later attempts fail at once.
    await expect(attempts.run(attempt)).rejects.toBe(attempts.stopReason)
    expect(attempt).toHaveBeenCalledTimes(10)
  })

  it('counts from the start again after a successful connection', async () => {
    const attempts = new ConnectionAttempts()
    const attempt = sequence(...times(9, reject), connect, ...times(9, reject), connect)

    for (let run = 0; run < 2; run++) {
      const result = attempts.run(attempt)
      await vi.runAllTimersAsync()
      expect(await result).toBe('connected')
    }

    expect(attempts.stopReason).toBeUndefined()
  })

  it('neither repeats nor counts an attempt that failed for another reason', async () => {
    const attempts = new ConnectionAttempts()
    const attempt = sequence(...times(9, reject), loseConnection, reject)

    const first = expect(attempts.run(attempt)).rejects.toThrow('network')
    await vi.runAllTimersAsync()
    await first
    expect(attempt).toHaveBeenCalledTimes(10)
    expect(attempts.stopReason).toBeUndefined()

    // The rejections before the network failure still count.
    await expect(attempts.run(attempt)).rejects.toBeInstanceOf(HelloRejectedError)
    expect(attempt).toHaveBeenCalledTimes(11)
  })

  it('limits the attempts of all concurrent runs together', async () => {
    const attempts = new ConnectionAttempts()
    const attempt = sequence(...times(30, reject))
    const results = Promise.allSettled([1, 2, 3].map(() => attempts.run(attempt)))

    await vi.runAllTimersAsync()

    expect((await results).map(({ status }) => status)).toEqual(times(3, connect).map(() => 'rejected'))
    expect(attempt).toHaveBeenCalledTimes(10)
  })

  it('ends a run that waits when it is stopped, without leaving a timer', async () => {
    const attempts = new ConnectionAttempts()
    const attempt = sequence(...times(5, reject))
    const result = expect(attempts.run(attempt)).rejects.toThrow('stopped')
    await vi.advanceTimersByTimeAsync(HELLO_RETRY_DELAY_MS / 2)

    attempts.stop(new Error('stopped'))

    expect(vi.getTimerCount()).toBe(0)
    await result
    expect(attempt).toHaveBeenCalledTimes(1)
  })

  describe('waitFor()', () => {
    const neverEnds = () => new Promise<string>(() => undefined)

    it('returns the result of the operation', async () => {
      expect(await new ConnectionAttempts().waitFor(connect(), 1000)).toBe('connected')
      await expect(new ConnectionAttempts().waitFor(loseConnection())).rejects.toThrow('network')
      expect(vi.getTimerCount()).toBe(0)
    })

    it.each([
      ['before', true],
      ['after', false],
    ])('ends when the time after stop() is over (stopped %s the call)', async (_name, before) => {
      const attempts = new ConnectionAttempts()
      const onEnd = vi.fn()
      if (before) attempts.stop(new Error('stopped'))
      const waiting = attempts.waitFor(neverEnds(), 1000).catch(onEnd)
      if (!before) {
        await vi.advanceTimersByTimeAsync(5000)
        attempts.stop(new Error('stopped'))
      }

      await vi.advanceTimersByTimeAsync(999)
      expect(onEnd).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)

      await waiting
      expect(onEnd).toHaveBeenCalledWith(attempts.stopReason)
      expect(vi.getTimerCount()).toBe(0)
    })

    it('lets the operation finish within that time', async () => {
      const attempts = new ConnectionAttempts()
      const operation = new Promise<string>((resolve) => setTimeout(() => resolve('done'), 500))
      const result = attempts.waitFor(operation, 1000)
      attempts.stop(new Error('stopped'))

      await vi.advanceTimersByTimeAsync(500)

      expect(await result).toBe('done')
      expect(vi.getTimerCount()).toBe(0)
    })

    it.each([
      ['before the call', ['abort']],
      ['during the call', ['', 'abort']],
      ['in the time after stop()', ['stop', 'abort']],
    ])('ends at once after abort() %s', async (_name, [before, during]) => {
      const attempts = new ConnectionAttempts()
      const reason = new Error('aborted')
      if (before === 'abort') attempts.abort(reason)
      if (before === 'stop') attempts.stop(new Error('stopped'))
      const waiting = expect(attempts.waitFor(neverEnds(), 1000)).rejects.toBe(reason)
      if (during === 'abort') attempts.abort(reason)

      await waiting
      expect(vi.getTimerCount()).toBe(0)
    })
  })

  it('tells listeners about abort(), but not about stop()', () => {
    const attempts = new ConnectionAttempts()
    const [listener, removedListener, lateListener] = [vi.fn(), vi.fn(), vi.fn()]
    attempts.onAbort(listener)
    attempts.onAbort(removedListener)()

    attempts.stop(new Error('stopped'))
    expect(listener).not.toHaveBeenCalled()
    attempts.abort(new Error('aborted'))
    attempts.abort(new Error('aborted'))
    attempts.onAbort(lateListener)

    expect(listener).toHaveBeenCalledTimes(1)
    expect(removedListener).not.toHaveBeenCalled()
    expect(lateListener).toHaveBeenCalledTimes(1)
  })
})
