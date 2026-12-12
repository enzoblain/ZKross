import { expect, it } from 'vitest'

import { truncateAddress } from './utils'

it('shortens long addresses and hashes for display, and leaves short ones alone', () => {
  expect(truncateAddress('0x1234567890abcdef1234567890abcdef12345678')).toBe('0x1234…45678')
  expect(truncateAddress('GABCDEFGHIJKL')).toBe('GABCDEFGHIJKL')
})
