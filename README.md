# Lantern

**An encrypted treasure hunt on the Zama Protocol.** Two crews sneak through a forest at night. Onchain
randomness buries one treasure at the old shrine or right next to it. Each round your private report tells you
how far away it is, and nobody else knows. Dig it up, carry it back to camp, and don't get tackled on the way.

Every position, move, the treasure's spot, every dice roll and every stake is encrypted onchain with Zama FHE. The contract plays the
game on ciphertexts; each player can decrypt only their own report. This game cannot exist on a
transparent chain: with public state there is no fog, no bluff and no hidden treasure.

- **Live demo:** [lantern-chi-gray.vercel.app](https://lantern-chi-gray.vercel.app/)
- **Demo video:** [youtu.be/zAig58fF1GU](https://youtu.be/zAig58fF1GU)
- **Network:** Sepolia

### Contract addresses (Sepolia)

| Contract | Address | What it does |
|---|---|---|
| Lantern (game) | [`0x51ee23bD1c7a46cD7A3A93B7C1E9f90B437d396E`](https://sepolia.etherscan.io/address/0x51ee23bD1c7a46cD7A3A93B7C1E9f90B437d396E) | Games, encrypted state, rounds, payouts and the verified replay |
| LanternFaucet | [`0x72366B5A30Ef2053C03892f396942Ea7610EbB27`](https://sepolia.etherscan.io/address/0x72366B5A30Ef2053C03892f396942Ea7610EbB27) | Mints test USDC, wraps it into cUSDC and sends it to you (once every 12 hours) |
| cUSDC (ERC-7984) | [`0x7c5BF43B851c1dff1a4feE8dB225b87f2C223639`](https://sepolia.etherscan.io/address/0x7c5BF43B851c1dff1a4feE8dB225b87f2C223639) | Zama's confidential test USDC, used for the 1 cUSDC stakes ([Zama's Sepolia address list](https://github.com/zama-ai/protocol-apps/blob/main/docs/addresses/testnet/sepolia.md)) |

## How to play

| | |
|---|---|
| **Forest** | 7×7 grid of trails and thickets, four districts: Lakeside, Pinewood, Mossy Hollow, Ridge. |
| **Crews** | Red Fox camps in Mossy Hollow (A7), Blue Jay in Pinewood (G1). |
| **Treasure** | Buried on one of 5 cells in a plus around the shrine (D3, C4, D4, E4, D5), picked by onchain FHE randomness. Each camp is 3 steps from three spots and 4 from two, so neither crew starts closer. The shrine is open ground; thickets are not. |
| **Lantern** | Every round your private report gives your distance to the treasure. The map shows the ring it could be on and fades spots your readings rule out. Stand on the spot to dig it up. |
| **Rounds** | 90 seconds. Both crews seal a move (up to 2 cells) and one action at the same time. When both have sealed, the round resolves. |
| **Sight** | You see your rival only within 2 cells. |
| **Carrying** | The carrier moves 1 cell per round. Reach your own camp with the treasure to win. |
| **Beacon** | Every second round the treasure's district is made public (or "still buried"). |
| **End** | Bringing it home wins the 2 cUSDC pot. After 10 rounds with no winner it's a draw and stakes are refunded. A crew that misses the 90-second clock holds still and takes a strike; two strikes forfeit. |

### Actions

One action per round, encrypted like the move, so your rival never knows which one you played.

| Key | Action | What it does | Who learns the result |
|---|---|---|---|
| 1 | **Sneak** | Just move, up to 2 cells (1 while carrying the treasure). | — |
| 2 | **Scan** | Learn exactly how many steps away your rival is. | Only you |
| 3 | **Tackle** | If your rival ends within 1 cell, both roll an encrypted d6. A strictly higher tackler roll wins: steal the treasure, or send a non-carrier back to their camp. | Both crews see what it did; the rolls themselves are revealed after the game |
| 4 | **Decoy** | Leave a fake trace on your cell. For 3 rounds, scans measure the distance to it and the beacon points to its district. 2 per game. | Nobody can tell it from the real thing |

Digging needs no action: end your move on the treasure's cell and you dig it up.

**Keyboard:** WASD or arrow keys steer your move (Q E Z C for diagonals), 1–4 pick the action, Enter seals, Space stays put, Esc clears the plan.

**Practice mode** plays the same rules offline against an AI, with no wallet. The AI only uses
information a real player would have (its own report and the public beacon).

## Confidentiality design

| Value | Who can read it | Why it must be hidden |
|---|---|---|
| Both crews' positions | Only that crew (and the rival, within 2 cells) | With public positions you'd walk straight to your rival; no fog of war. |
| Move and action each round | Nobody | Simultaneous orders. Seeing the rival's order would let you dodge every tackle. |
| Where the treasure is buried | Nobody. Each crew learns only its own distance to it | Public, the hunt is a footrace. Private readings mean each crew triangulates on its own, and a rival can't tell how close you are. |
| What you dug | Only the digger | Digging an empty hole tells you the rival has it; nobody else learns that you know. |
| Who carries the treasure | Only the carrier (and a rival in sight) | Hides the target of every chase. The beacon leaks only a district. |
| Scan results | Only the scanner | Private intel. A decoy makes a scan lie, which only works if nobody can check it. |
| Tackle dice | The two crews | Rolled inside the contract with FHE randomness; nobody can pre-compute or front-run them. |
| Stakes and balances | Each owner | Paid in ERC-7984 cUSDC. |

What is public: the round number, whether each crew has sealed, the even-round beacon district, and
whether the game ended. These are published with public decryption and a Zama KMS proof that the
contract checks (`FHE.checkSignatures`).

## Fairness and verifiability

- The treasure's spot uses `FHE.randEuint16()` reduced mod 5 at join time (each spot within 1/65536 of exactly 1 in 5); tackle dice use `FHE.randEuint8()` reduced to 1–6. Nobody, including the deployer, can see or bias them.
- Orders cannot be illegal: an out-of-range or blocked move becomes "hold" in FHE (`FHE.select`), so an invalid order leaks nothing via a revert.
- When the game ends the contract marks every hidden value publicly decryptable. **Lift the fog** decrypts both routes, every roll, every treasure holder and the treasure's spot, and `verifyReplay` checks the KMS signatures onchain. Anyone can replay the game and confirm it was played by the rules.

## Architecture

```
frontend (React + Three.js)         Zama relayer SDK (WASM)          Sepolia
 ├ 3D forest, practice AI   ──►  encrypt orders (euint8 x, y, act)  ──►  Lantern.sol
 ├ private report           ◄──  user decryption (EIP-712 session)  ◄──   ├ positions, treasure, dice: FHE
 └ round outcome / replay   ◄──  public decryption + KMS proof      ──►    └ checkSignatures, payouts
                                                                        cUSDC (ERC-7984) + LanternFaucet
```

- [`contracts/Lantern.sol`](contracts/Lantern.sol): the game. One `sealOrders` transaction per crew per round; the second seal resolves the round. The heaviest round uses about 11.8M of the 20M HCU per-transaction budget.
- [`contracts/LanternFaucet.sol`](contracts/LanternFaucet.sol): mints test USDC and wraps it into confidential cUSDC for the caller, once every 12 hours.
- [`frontend/src/game/City3D.ts`](frontend/src/game/City3D.ts): the procedural 3D forest (no asset files).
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
VITE_WALLETCONNECT_PROJECT_ID=...                                   # optional: adds WalletConnect (phone wallets) to the RainbowKit picker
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
with a 16M gas limit; keep about 0.05 Sepolia ETH in the wallet.

## Deploying the frontend (Vercel)

Import the repo in Vercel and set **Root Directory** to `frontend`; [`frontend/vercel.json`](frontend/vercel.json)
sets the build and the two headers the Zama SDK needs (`Cross-Origin-Opener-Policy: same-origin`,
`Cross-Origin-Embedder-Policy: require-corp`). Contract addresses ship in
`frontend/src/contracts/deployment.json`. Optional environment variables: `VITE_SEPOLIA_RPC`,
`VITE_LOGS_RPC`, `VITE_WALLETCONNECT_PROJECT_ID` (see above). Routes use the URL hash, so no rewrites
are needed.

## Tests

`npm test` runs 24 tests against the FHEVM mock: full games with client-side encryption, user and
public decryption with proofs, stakes in a local ERC7984ERC20Wrapper, the buried treasure and distance
readings, digging, tackles, decoys, beacons,
timeouts and forfeits, privacy (a rival cannot decrypt your report), replay verification, and HCU
budgets for every transaction type.

## Disclaimer

This project is not audited, endorsed or operated by Zama. Use at your own risk.
