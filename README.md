# Lantern

**An encrypted treasure hunt on the Zama Protocol.** Two crews sneak through a city at night. Four chests
wait around the Vault, but only one holds the treasure, and only the crew that opens it knows. Find it,
carry it home, and don't get tackled on the way.

Every position, move, chest, dice roll and stake is encrypted onchain with Zama FHE. The contract plays the
game on ciphertexts; each player can decrypt only their own report. This game cannot exist on a
transparent chain: with public state there is no fog, no bluff and no hidden treasure.

- **Network:** Sepolia
- **Game contract:** [`0x9273fb1635BA7DD000D1A58Eb55Cfa92906de5b0`](https://sepolia.etherscan.io/address/0x9273fb1635BA7DD000D1A58Eb55Cfa92906de5b0)
- **cUSDC faucet:** [`0x72366B5A30Ef2053C03892f396942Ea7610EbB27`](https://sepolia.etherscan.io/address/0x72366B5A30Ef2053C03892f396942Ea7610EbB27)
- **Stakes:** Zama's confidential test USDC (ERC-7984), [`0x7c5BF43B851c1dff1a4feE8dB225b87f2C223639`](https://sepolia.etherscan.io/address/0x7c5BF43B851c1dff1a4feE8dB225b87f2C223639), from [Zama's Sepolia address list](https://github.com/zama-ai/protocol-apps/blob/main/docs/addresses/testnet/sepolia.md)

## How to play

| | |
|---|---|
| **City** | 7×7 grid of streets and blocks, four districts: Docks, Uptown, Market, Old Town. |
| **Crews** | Red Fox starts at the Market hideout (A7), Blue Jay at the Uptown hideout (G1). |
| **Chests** | Four chests around the Vault. One holds the treasure, chosen by onchain FHE randomness. |
| **Rounds** | Both crews seal a move (up to 2 cells) and one action at the same time. When both have sealed, the round resolves. |
| **Sight** | You see your rival only within 2 cells. |
| **Carrying** | The carrier moves 1 cell per round. Reach your own hideout with the treasure to win. |
| **Beacon** | Every second round the treasure's district is made public (or "still in the vault"). |
| **End** | Extraction wins the 2 cUSDC pot. After 10 rounds with no extraction it's a draw and stakes are refunded. Each crew has 3 minutes per move; a missed deadline is a "hold" and a strike, two strikes forfeit. |

**Actions** (one per round, encrypted like the move, so your rival never knows which you played):

- **Sneak:** just move.
- **Scan:** privately learn your rival's district.
- **Tackle:** if your rival ends within 1 cell, both roll a d6 with onchain randomness. A strictly higher tackler roll wins: steal the treasure, or send a non-carrier back to their hideout.
- **Decoy** (2 per game): for 3 rounds, scans and the beacon report a fake district for you.

**Practice mode** plays the same rules offline against an AI, with no wallet. The AI only uses
information a real player would have (its own report and the public beacon).

## Confidentiality design

| Value | Who can read it | Why it must be hidden |
|---|---|---|
| Both crews' positions | Only that crew (and the rival, within 2 cells) | With public positions you'd walk straight to your rival; no fog of war. |
| Move and action each round | Nobody | Simultaneous orders. Seeing the rival's order would let you dodge every tackle. |
| Which chest is real | Nobody until it's opened; then only the opener | Opening an empty chest and walking home is a bluff. Public, there's no hunt. |
| Who carries the treasure | Only the carrier (and a rival in sight) | Hides the target of every chase. The beacon leaks only a district. |
| Scan results | Only the scanner | Private intel. A decoy makes a scan lie, which only works if nobody can check it. |
| Tackle dice | The two crews | Rolled inside the contract with FHE randomness; nobody can pre-compute or front-run them. |
| Stakes and balances | Each owner | Paid in ERC-7984 cUSDC. |

What is public: the round number, whether each crew has sealed, the even-round beacon district, and
whether the game ended. These are published with public decryption and a Zama KMS proof that the
contract checks (`FHE.checkSignatures`).

## Fairness and verifiability

- The real chest uses `FHE.randEuint8(4)` at join time; tackle dice use `FHE.randEuint8()` reduced to 1–6. Nobody, including the deployer, can see or bias them.
- Orders cannot be illegal: an out-of-range or blocked move becomes "hold" in FHE (`FHE.select`), so an invalid order leaks nothing via a revert.
- When the game ends the contract marks every hidden value publicly decryptable. **Lift the fog** decrypts both routes, every roll, every treasure holder and the real chest, and `verifyReplay` checks the KMS signatures onchain. Anyone can replay the game and confirm it was played by the rules.

## Architecture

```
frontend (React + Three.js)         Zama relayer SDK (WASM)          Sepolia
 ├ 3D city, practice AI     ──►  encrypt orders (euint8 x, y, act)  ──►  Lantern.sol
 ├ private report           ◄──  user decryption (EIP-712 session)  ◄──   ├ positions, chests, dice: FHE
 └ round outcome / replay   ◄──  public decryption + KMS proof      ──►    └ checkSignatures, payouts
                                                                        cUSDC (ERC-7984) + LanternFaucet
```

- [`contracts/Lantern.sol`](contracts/Lantern.sol): the game. One `sealOrders` transaction per crew per round; the second seal resolves the round. The heaviest round uses about 9.5M of the 20M HCU per-transaction budget.
- [`contracts/LanternFaucet.sol`](contracts/LanternFaucet.sol): mints test USDC and wraps it into confidential cUSDC for the caller, once every 12 hours.
- [`frontend/src/game/City3D.ts`](frontend/src/game/City3D.ts): the procedural 3D city (no asset files).
- [`frontend/src/lib/engine.ts`](frontend/src/lib/engine.ts): a plaintext mirror of the contract rules, used by practice mode and its AI.

## Run it

```bash
npm install && (cd frontend && npm install)
npm test                         # contract tests on Zama's FHEVM mock
cd frontend && npm run dev       # http://localhost:5173
```

The frontend reads chain state from a public Sepolia RPC. To use your own, put it in `frontend/.env.local` (gitignored):

```bash
VITE_SEPOLIA_RPC=https://eth-sepolia.g.alchemy.com/v2/<your-key>   # reads, gas estimates, receipts, FHE SDK
VITE_LOGS_RPC=https://ethereum-sepolia-rpc.publicnode.com          # optional: event logs need wide block ranges
```

Deploy your own copy:

```bash
npx hardhat vars set PRIVATE_KEY
npm run deploy:sepolia           # deploys and writes addresses into the frontend
npx hardhat run --network sepolia scripts/play-sepolia.ts   # plays a full game onchain
GAME=<id> npx hardhat run --network sepolia scripts/bot-sepolia.ts   # a Blue Jay bot to play against
```

A full onchain round takes about 25–30 seconds on Sepolia (encrypt, seal, resolve, public decrypt,
private report). A seal that resolves the round uses about 12M gas, so the app always sends seals
with a 15M gas limit; keep about 0.05 Sepolia ETH in the wallet.

## Tests

`npm test` runs 23 tests against the FHEVM mock: full games with client-side encryption, user and
public decryption with proofs, stakes in a local ERC7984ERC20Wrapper, chests, tackles, decoys, beacons,
timeouts and forfeits, privacy (a rival cannot decrypt your report), replay verification, and HCU
budgets for every transaction type.
