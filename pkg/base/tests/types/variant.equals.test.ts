import { describe, expect, it } from 'vitest'

import { uaDouble, uaInt64, uaUint64 } from '../../src/types/primitives.js'
import { Variant } from '../../src/types/variant.js'

describe('Variant.equals', () => {
  it('compares 64 bit integers', () => {
    const large = 2n ** 53n

    expect(Variant.newFrom(uaInt64(large)).equals(Variant.newFrom(uaInt64(large)))).toBe(true)
    expect(Variant.newFrom(uaInt64(large)).equals(Variant.newFrom(uaInt64(large + 1n)))).toBe(false)
    expect(Variant.newFrom([uaUint64(1n)]).equals(Variant.newFrom([uaUint64(1n)]))).toBe(true)
    expect(Variant.newFrom([uaUint64(1n)]).equals(Variant.newFrom([uaUint64(2n)]))).toBe(false)
  })

  it('tells NaN and the infinities apart', () => {
    const values = [NaN, Infinity, -Infinity]

    for (const a of values) {
      for (const b of values) {
        expect(Variant.newFrom(uaDouble(a)).equals(Variant.newFrom(uaDouble(b)))).toBe(Object.is(a, b))
      }
    }
  })
})
