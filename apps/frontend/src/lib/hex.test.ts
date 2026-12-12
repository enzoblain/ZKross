import { describe, expect, it } from 'vitest'

import { bytesToHex, hex32, hexToBytes } from './hex'

describe('hex encodings', () => {
  it('pads a field element to 32 bytes, from a bigint, a number or a hex string', () => {
    expect(hex32(0n)).toBe(`0x${'00'.repeat(32)}`)
    expect(hex32(255)).toBe(`0x${'00'.repeat(31)}ff`)
    expect(hex32('0x0abc')).toBe(`0x${'00'.repeat(30)}0abc`)
  })

  it('round-trips bytes, with or without the 0x prefix', () => {
    const bytes = new Uint8Array([0, 1, 127, 128, 255])
    expect(bytesToHex(bytes)).toBe('0x00017f80ff')
    expect(hexToBytes('0x00017f80ff')).toEqual(bytes)
    expect(hexToBytes('00017F80FF')).toEqual(bytes)
    expect(hexToBytes('0x')).toEqual(new Uint8Array())
  })

  it('refuses a string that is not whole hex bytes', () => {
    expect(() => hexToBytes('0x123')).toThrow('Not a hex byte string')
    expect(() => hexToBytes('0xzz')).toThrow('Not a hex byte string')
  })
})
