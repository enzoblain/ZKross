// The pool's events, as in contracts/ethereum/src/ShieldedPool.sol ("Events").
import { parseAbi } from 'viem'

export const poolEventsAbi = parseAbi([
  'struct BabyJubJubPoint { uint256 x; uint256 y; }',
  'struct GvkCiphertext { BabyJubJubPoint r; uint256 c1; uint256 c2; uint256 c3; }',
  'event NewCommitment(uint256 indexed commitment, uint32 index, bytes encryptedOutput, GvkCiphertext gvkCiphertext)',
  'event NewNullifier(uint256 indexed nullifier, bool hasGvkCiphertext, GvkCiphertext gvkCiphertext)',
  'event DepositPauseChanged(bool paused)',
  'event DepositPauseRepeated(bool paused)',
  'event AdminTransferProposed(address admin, address pendingAdmin)',
  'event AdminTransferCancelled(address admin, address pendingAdmin)',
  'event AdminTransferAccepted(address oldAdmin, address newAdmin)',
  'event BridgeOut(uint256 indexed bridgeMessage, uint32 outboxIndex, uint64 deadlineBucket, uint256 refundCommitment, GvkCiphertext refundCiphertext, GvkCiphertext bridgeCiphertext, bytes encryptedRefund, bytes encryptedBridgeMessage)',
  'event BridgeIn(uint256 indexed claimNullifier, uint256 remoteRoot)',
  'event RemoteRootPosted(uint256 indexed root)',
  'event BridgeFinalized(uint256 indexed bridgeMessage)',
  'event BridgeRefunded(uint256 indexed bridgeMessage, uint256 refundCommitment, uint32 index)',
  'event LiquidityAdded(address indexed from, uint256 amount)',
  'event RootPosterUpdated(address oldRootPoster, address newRootPoster)',
  'event AttesterUpdated(address oldAttester, address newAttester)',
])
