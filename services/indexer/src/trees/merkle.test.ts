import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'

import { REPO } from '../config.ts'
import { LEVELS, MerkleTree, rootFromPath, toHex } from './merkle.ts'
import { compress, VECTORS_FILE, ZERO } from './poseidon2.ts'

const vectors = JSON.parse(fs.readFileSync(VECTORS_FILE, 'utf8')) as {
  compress: { left: string; right: string; out: string }[]
  zero_hashes: string[]
  merkle: { levels: number; leaves: string[]; roots: string[]; empty_root: string }[]
}
const spec = JSON.parse(fs.readFileSync(path.join(REPO, 'contracts/ethereum/test/fixtures/spec_vectors.json'), 'utf8')) as {
  bridge_messages: { C: string; outbox_root_after_insert: string }[]
}

describe('Poseidon2 compress', () => {
  it("matches SPP's vectors", () => {
    assert.ok(vectors.compress.length > 0)
    for (const v of vectors.compress) assert.equal(toHex(compress(BigInt(v.left), BigInt(v.right))), v.out)
  })

  it("rebuilds SPP's zero hashes level by level", () => {
    for (let i = 1; i < ZERO.length; i++) assert.equal(compress(ZERO[i - 1]!, ZERO[i - 1]!), ZERO[i])
  })

  it('refuses inputs outside the field', () => {
    assert.throws(() => compress(2n ** 254n, 0n), /field element/)
  })
})

describe('MerkleTree', () => {
  it("gives SPP's roots after each two-leaf insertion", () => {
    for (const v of vectors.merkle) {
      const tree = new MerkleTree(v.levels)
      assert.equal(toHex(tree.root()), v.empty_root)
      v.leaves.forEach((leaf, i) => {
        tree.append(BigInt(leaf))
        if (i % 2 === 1) assert.equal(toHex(tree.root()), v.roots[(i - 1) / 2])
      })
      // Prefix roots are the roots the pool had after each insertion.
      v.roots.forEach((root, k) => assert.equal(toHex(tree.root(2 * (k + 1))), root))
    }
  })

  it('gives the docs/spec.md outbox roots for (C, 0) pairs at depth 20', () => {
    const tree = new MerkleTree(LEVELS)
    for (const v of spec.bridge_messages) {
      tree.append(BigInt(v.C))
      tree.append(0n)
      assert.equal(toHex(tree.root()), v.outbox_root_after_insert)
    }
  })

  it('gives paths that rebuild the root of every prefix', () => {
    const tree = new MerkleTree(5)
    for (let i = 0; i < 13; i++) tree.append(BigInt(1000 + i))
    for (let count = 1; count <= tree.size; count++) {
      const root = tree.root(count)
      for (let index = 0; index < count; index++) {
        const siblings = tree.path(index, count)
        assert.equal(siblings.length, 5)
        assert.equal(rootFromPath(tree.leaf(index), index, siblings), root)
      }
    }
  })

  it('matches a tree rebuilt from scratch for each prefix', () => {
    const big = new MerkleTree(4)
    for (let i = 0; i < 11; i++) big.append(BigInt(7 * i + 3))
    for (let count = 0; count <= 11; count++) {
      const small = new MerkleTree(4)
      for (let i = 0; i < count; i++) small.append(BigInt(7 * i + 3))
      assert.equal(big.root(count), small.root())
    }
  })

  it('refuses out-of-range indexes and counts', () => {
    const tree = new MerkleTree(3)
    tree.append(1n)
    tree.append(2n)
    assert.throws(() => tree.path(2), RangeError)
    assert.throws(() => tree.path(1, 1), RangeError)
    assert.throws(() => tree.root(3), RangeError)
    for (let i = 2; i < 8; i++) tree.append(BigInt(i + 1))
    assert.throws(() => tree.append(9n), /full/)
  })
})
