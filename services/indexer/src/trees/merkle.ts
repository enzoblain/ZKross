// An append-only copy of SPP's Merkle tree (`pool-core::merkle_with_history`,
// docs/spec.md A and B6): fixed depth, `compress` nodes, empty subtrees hashed from
// the "XLM" leaf. It keeps every complete node, so the root and the path of
// any prefix of the leaves (the tree as it was after `count` insertions) cost
// one hash per level instead of rehashing the leaves.
import { compress, ZERO } from './poseidon2.ts'

/** SPP's tree depth for the note tree and the outbox (`protocol.levels`, `OUTBOX_LEVELS`). */
export const LEVELS = 20

export class MerkleTree {
  /** `nodes[l][i]`: the node at height `l` covering leaves `i * 2^l` to `(i + 1) * 2^l - 1`, once all are present. */
  private readonly nodes: bigint[][]

  constructor(readonly levels = LEVELS) {
    if (levels < 1 || levels >= ZERO.length) throw new Error(`unsupported tree depth ${levels}`)
    this.nodes = Array.from({ length: levels + 1 }, () => [])
  }

  /** Number of leaves. */
  get size(): number {
    return this.nodes[0]!.length
  }

  /** The leaf at `index`. */
  leaf(index: number): bigint {
    const leaf = this.nodes[0]![index]
    if (leaf === undefined) throw new RangeError(`no leaf ${index}`)
    return leaf
  }

  /** The first `count` leaves (default: all). */
  leaves(count = this.size): bigint[] {
    return this.nodes[0]!.slice(0, count)
  }

  /**
   * Appends a leaf, hashing every node it completes.
   * @throws when the tree is full
   */
  append(leaf: bigint) {
    if (this.size >= 2 ** this.levels) throw new Error('Merkle tree is full')
    this.nodes[0]!.push(leaf)
    for (let l = 0; l < this.levels; l++) {
      const layer = this.nodes[l]!
      if (layer.length % 2 !== 0) break
      this.nodes[l + 1]!.push(compress(layer[layer.length - 2]!, layer[layer.length - 1]!))
    }
  }

  /** The root of the tree holding only the first `count` leaves (default: all), as the pool computed it then. */
  root(count = this.size): bigint {
    this.checkCount(count)
    return this.node(this.levels, 0, count, new Map())
  }

  /**
   * The Merkle path of leaf `index` in the tree of the first `count` leaves.
   * @returns the sibling at each height, leaf level first (`levels` values)
   * @throws RangeError when `index` is not below `count`
   */
  path(index: number, count = this.size): bigint[] {
    this.checkCount(count)
    if (!Number.isInteger(index) || index < 0 || index >= count) throw new RangeError(`no leaf ${index} among the first ${count}`)
    const memo = new Map<string, bigint>()
    return Array.from({ length: this.levels }, (_, l) => this.node(l, (index >> l) ^ 1, count, memo))
  }

  private checkCount(count: number) {
    if (!Number.isInteger(count) || count < 0 || count > this.size) throw new RangeError(`count ${count} is outside 0..${this.size}`)
  }

  /** Node `i` at height `l` of the tree of the first `count` leaves: stored, empty, or rebuilt along the one partial edge. */
  private node(l: number, i: number, count: number, memo: Map<string, bigint>): bigint {
    const start = i * 2 ** l
    const end = start + 2 ** l
    if (end <= count) return this.nodes[l]![i]!
    if (start >= count) return ZERO[l]!
    const key = `${l}:${i}`
    let value = memo.get(key)
    if (value === undefined) {
      value = compress(this.node(l - 1, 2 * i, count, memo), this.node(l - 1, 2 * i + 1, count, memo))
      memo.set(key, value)
    }
    return value
  }
}

/** Recomputes a root from a leaf and its path, as a verifier does. */
export function rootFromPath(leaf: bigint, index: number, siblings: bigint[]): bigint {
  let hash = leaf
  for (const [l, sibling] of siblings.entries()) hash = (index >> l) & 1 ? compress(sibling, hash) : compress(hash, sibling)
  return hash
}

/** A field element as the database and the API write it: `0x` and 64 lowercase hex digits. */
export const toHex = (x: bigint) => `0x${x.toString(16).padStart(64, '0')}`
