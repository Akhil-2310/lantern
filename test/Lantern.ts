import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import { Lantern, LanternFaucet, MockConfidentialUSDC } from "../types";

/**
 * Lantern test suite (runs against Zama's FHEVM mock).
 *
 * The tests play real games: both crews' orders are encrypted client-side, each crew reads its
 * private report with user decryption, every round's public outcome goes through public decryption
 * with KMS proofs, and stakes move in a local stand-in for Zama's Sepolia cUSDC (an
 * ERC7984ERC20Wrapper). The debugger is used only as a test oracle, to read where the treasure is buried, which
 * is hidden from both players.
 */

const U = 1_000_000n; // 1 cUSDC
const Act = { None: 0, Scan: 1, Tackle: 2, Decoy: 3 };
const Phase = { None: 0, Open: 1, Playing: 2, Finished: 3 };
const EndReason = { None: 0, Extracted: 1, Draw: 2, Forfeit: 3, Cancelled: 4 };
const HCU_GLOBAL_LIMIT = 20_000_000;
const HCU_DEPTH_LIMIT = 5_000_000;
const UNSEEN = 255;

type Pos = { x: number; y: number };
const HOME: [Pos, Pos] = [
  { x: 0, y: 6 },
  { x: 6, y: 0 },
];
/** The 5 plus-shaped cells around the shrine where the treasure can be buried (Lantern.treasureSpot). */
const SPOTS: Pos[] = [3, 2, 3, 4, 3].map((x, i) => ({ x, y: [2, 3, 3, 3, 4][i] }));
const key = (p: Pos) => `${p.x},${p.y}`;
const isStreet = (p: Pos) =>
  p.x >= 0 && p.y >= 0 && p.x < 7 && p.y < 7 && (!(p.x % 2 === 1 && p.y % 2 === 1) || (p.x === 3 && p.y === 3));
const dist = (a: Pos, b: Pos) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
const district = (p: Pos) => (p.x >> 2) | ((p.y >> 2) << 1);

/** Best legal cell within `speed` of `from` on the way to `to` (BFS over king moves on streets). */
function stepToward(from: Pos, to: Pos, speed: number): Pos {
  const d = new Map<string, number>([[`${to.x},${to.y}`, 0]]);
  const q = [to];
  while (q.length) {
    const c = q.shift()!;
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++) {
        const n = { x: c.x + dx, y: c.y + dy };
        if (!isStreet(n) || d.has(`${n.x},${n.y}`)) continue;
        d.set(`${n.x},${n.y}`, d.get(`${c.x},${c.y}`)! + 1);
        q.push(n);
      }
  }
  let best = from;
  for (let x = from.x - speed; x <= from.x + speed; x++)
    for (let y = from.y - speed; y <= from.y + speed; y++) {
      const n = { x, y };
      if (isStreet(n) && d.get(`${x},${y}`)! < d.get(`${best.x},${best.y}`)!) best = n;
    }
  return best;
}

describe("Lantern", function () {
  let p0: HardhatEthersSigner;
  let p1: HardhatEthersSigner;
  let outsider: HardhatEthersSigner;
  let token: MockConfidentialUSDC;
  let faucet: LanternFaucet;
  let game: Lantern;
  let gameAddr: string;
  let tokenAddr: string;

  before(async function () {
    [, p0, p1, outsider] = await ethers.getSigners();
  });

  beforeEach(async function () {
    if (!fhevm.isMock) this.skip();
    const usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
    token = (await (await ethers.getContractFactory("MockConfidentialUSDC")).deploy(
      await usdc.getAddress(),
    )) as MockConfidentialUSDC;
    tokenAddr = await token.getAddress();
    faucet = (await (await ethers.getContractFactory("LanternFaucet")).deploy(
      await usdc.getAddress(),
      tokenAddr,
    )) as LanternFaucet;
    game = (await (await ethers.getContractFactory("Lantern")).deploy(tokenAddr)) as Lantern;
    gameAddr = await game.getAddress();

    const until = Math.floor(Date.now() / 1000) + 365 * 24 * 3600;
    for (const s of [p0, p1, outsider]) {
      await (await faucet.connect(s).claim()).wait();
      await (await token.connect(s).setOperator(gameAddr, until)).wait();
    }
  });

  // ------------------------------------------------------------------ helpers

  const signer = (crew: number) => (crew === 0 ? p0 : p1);

  async function balanceOf(s: HardhatEthersSigner) {
    const h = await token.confidentialBalanceOf(s.address);
    return fhevm.userDecryptEuint(FhevmType.euint64, h, tokenAddr, s);
  }

  async function startGame() {
    await (await game.connect(p0).createGame()).wait();
    const id = await game.gameCount();
    await (await game.connect(p1).joinGame(id)).wait();
    return id;
  }

  /** Public decryption of the last round's outcome, as any client fetches it from the relayer. */
  async function pending(id: bigint) {
    const g = await game.getGame(id);
    if (!g.revealPending) return { clear: "0x", proof: "0x", status: 0, beacon: 0 };
    const h = await game.getPendingHandles(id);
    const r = await fhevm.publicDecrypt([...h]);
    return {
      clear: r.abiEncodedClearValues,
      proof: r.decryptionProof,
      status: Number(r.clearValues[h[0]]),
      beacon: Number(r.clearValues[h[1]]),
    };
  }

  /** A crew seals an encrypted move and action (publishing the last round's outcome if needed). */
  async function seal(id: bigint, crew: number, to: Pos, action = Act.None) {
    const s = signer(crew);
    const rev = await pending(id);
    const enc = await fhevm.createEncryptedInput(gameAddr, s.address).add8(to.x).add8(to.y).add8(action).encrypt();
    const tx = await game
      .connect(s)
      .sealOrders(id, enc.handles[0], enc.handles[1], enc.handles[2], enc.inputProof, rev.clear, rev.proof);
    return tx.wait();
  }

  /** One full round: crew 0 seals, then crew 1 seals (which resolves it). */
  async function round(id: bigint, m0: Pos, m1: Pos, a0 = Act.None, a1 = Act.None) {
    await seal(id, 0, m0, a0);
    return seal(id, 1, m1, a1);
  }

  async function revealNow(id: bigint) {
    const rev = await pending(id);
    await (await game.revealRound(id, rev.clear, rev.proof)).wait();
    return rev;
  }

  /** A crew's private report, decrypted with its own key. */
  async function report(id: bigint, crew: number) {
    const s = signer(crew);
    const h = await game.getReportHandles(id, crew);
    const u8 = async (k: number) => Number(await fhevm.userDecryptEuint(FhevmType.euint8, h[k], gameAddr, s));
    const b = async (k: number) => fhevm.userDecryptEbool(h[k], gameAddr, s);
    return {
      pos: { x: await u8(0), y: await u8(1) },
      carrying: await b(2),
      see: { x: await u8(3), y: await u8(4) },
      seeCarrying: await b(5),
      scan: await u8(6),
      chest: await u8(7),
      tackle: await u8(8),
      myRoll: await u8(9),
      theirRoll: await u8(10),
      decoys: await u8(11),
      near: await u8(12),
    };
  }

  /** Test oracle only: where the treasure is buried. */
  async function treasure(id: bigint): Promise<Pos> {
    const r = await game.getReplayHandles(id);
    return {
      x: Number(await fhevm.debugger.decryptEuint(FhevmType.euint8, r.treasureX)),
      y: Number(await fhevm.debugger.decryptEuint(FhevmType.euint8, r.treasureY)),
    };
  }

  /** Walk crew 0 to the treasure and dig it up while crew 1 waits at home. Returns the spot. */
  async function grabTreasure(id: bigint) {
    const target = await treasure(id);
    let pos = HOME[0];
    while (pos.x !== target.x || pos.y !== target.y) {
      pos = stepToward(pos, target, 2);
      await round(id, pos, HOME[1]);
    }
    return target;
  }

  // ------------------------------------------------------------------ lobby, stakes & faucet

  describe("lobby", function () {
    it("creates and joins a game, staking 1 cUSDC from each crew", async function () {
      const id = await startGame();
      const g = await game.getGame(id);
      expect(g.crew0).to.eq(p0.address);
      expect(g.crew1).to.eq(p1.address);
      expect(g.phase).to.eq(Phase.Playing);
      expect(g.round).to.eq(1);
      expect(await balanceOf(p0)).to.eq(99n * U);
      expect(await balanceOf(p1)).to.eq(99n * U);
    });

    it("rejects joining your own game and joining a full game", async function () {
      await (await game.connect(p0).createGame()).wait();
      await expect(game.connect(p0).joinGame(1n)).to.be.revertedWithCustomError(game, "CannotJoinOwnGame");
      await (await game.connect(p1).joinGame(1n)).wait();
      await expect(game.connect(outsider).joinGame(1n)).to.be.revertedWithCustomError(game, "WrongPhase");
    });

    it("refunds the stake when an open game is cancelled", async function () {
      await (await game.connect(p0).createGame()).wait();
      expect(await balanceOf(p0)).to.eq(99n * U);
      await (await game.connect(p0).cancelGame(1n)).wait();
      expect(await balanceOf(p0)).to.eq(100n * U);
      expect((await game.getGame(1n)).endReason).to.eq(EndReason.Cancelled);
    });

    it("faucet wraps 100 cUSDC into an encrypted balance, with a 12 hour cooldown", async function () {
      expect(await balanceOf(outsider)).to.eq(100n * U);
      await expect(faucet.connect(outsider).claim()).to.be.revertedWithCustomError(faucet, "CoolingDown");
      await time.increase(12 * 3600 + 1);
      await (await faucet.connect(outsider).claim()).wait();
      expect(await balanceOf(outsider)).to.eq(200n * U);
    });
  });

  // ------------------------------------------------------------------ confidentiality

  describe("confidentiality", function () {
    it("each crew decrypts its own report, and nobody else can", async function () {
      const id = await startGame();
      const r0 = await report(id, 0);
      expect(r0.pos).to.deep.eq(HOME[0]);
      expect(r0.carrying).to.eq(false);
      expect(r0.decoys).to.eq(2);
      expect((await report(id, 1)).pos).to.deep.eq(HOME[1]);

      await round(id, { x: 0, y: 4 }, { x: 4, y: 0 }); // fresh handles (hideouts are public constants)
      const h0 = await game.getReportHandles(id, 0);
      await expect(fhevm.userDecryptEuint(FhevmType.euint8, h0[0], gameAddr, p1)).to.be.rejected;
      await expect(fhevm.userDecryptEuint(FhevmType.euint8, h0[0], gameAddr, outsider)).to.be.rejected;
      await expect(fhevm.publicDecrypt([h0[0]])).to.be.rejected;
    });

    it("buries the treasure at a random spot by the shrine, hidden from everyone", async function () {
      const seen = new Set<string>();
      for (let i = 0; i < 8; i++) {
        const id = await startGame();
        const t = await treasure(id);
        expect(SPOTS.map(key)).to.include(key(t));
        seen.add(key(t));
        const r = await game.getReplayHandles(id);
        for (const h of [r.treasureX, r.treasureY]) {
          await expect(fhevm.publicDecrypt([h])).to.be.rejected;
          await expect(fhevm.userDecryptEuint(FhevmType.euint8, h, gameAddr, p0)).to.be.rejected;
        }
      }
      expect(seen.size).to.be.greaterThan(1);
    });

    it("keeps a crew in place on an illegal move instead of reverting", async function () {
      const id = await startGame();
      await round(id, { x: 1, y: 5 }, { x: 6, y: 3 }); // a building, and too far
      expect((await report(id, 0)).pos).to.deep.eq(HOME[0]);
      expect((await report(id, 1)).pos).to.deep.eq(HOME[1]);
      await round(id, { x: 7, y: 6 }, { x: 4, y: 0 }); // off the map, and legal
      expect((await report(id, 0)).pos).to.deep.eq(HOME[0]);
      expect((await report(id, 1)).pos).to.deep.eq({ x: 4, y: 0 });
    });
  });

  // ------------------------------------------------------------------ rounds

  describe("rounds", function () {
    it("resolves only when both crews have sealed, then publishes the outcome with a proof", async function () {
      const id = await startGame();
      await seal(id, 0, { x: 0, y: 4 });
      let g = await game.getGame(id);
      expect(g.sealed0).to.eq(true);
      expect(g.revealPending).to.eq(false);
      await seal(id, 1, { x: 6, y: 2 });
      g = await game.getGame(id);
      expect(g.revealPending).to.eq(true);
      expect(g.sealed0).to.eq(false);

      const rev = await revealNow(id);
      expect(rev.status).to.eq(0);
      expect(rev.beacon).to.eq(0); // no beacon on odd rounds
      expect((await game.getGame(id)).round).to.eq(2);
    });

    it("rejects sealing twice, outsiders, and orders after the deadline", async function () {
      const id = await startGame();
      await seal(id, 0, HOME[0]);
      await expect(seal(id, 0, HOME[0])).to.be.revertedWithCustomError(game, "AlreadySealed");
      const enc = await fhevm.createEncryptedInput(gameAddr, outsider.address).add8(0).add8(0).add8(0).encrypt();
      await expect(
        game.connect(outsider).sealOrders(id, enc.handles[0], enc.handles[1], enc.handles[2], enc.inputProof, "0x", "0x"),
      ).to.be.revertedWithCustomError(game, "NotAPlayer");
      await time.increase(91);
      await expect(seal(id, 1, HOME[1])).to.be.revertedWithCustomError(game, "DeadlinePassed");
    });

    it("rejects a forged round outcome", async function () {
      const id = await startGame();
      await round(id, HOME[0], HOME[1]);
      const rev = await pending(id);
      const forged = ethers.AbiCoder.defaultAbiCoder().encode(["uint8", "uint8"], [1, 0]); // fake extraction
      await expect(game.revealRound(id, forged, rev.proof)).to.be.reverted;
    });

    it("lets a crew see the other's exact cell only within 2 cells", async function () {
      const id = await startGame();
      await round(id, { x: 0, y: 4 }, { x: 4, y: 0 });
      expect((await report(id, 0)).see).to.deep.eq({ x: UNSEEN, y: UNSEEN }); // 4 apart
      await round(id, { x: 2, y: 4 }, { x: 4, y: 2 });
      const r0 = await report(id, 0);
      expect(r0.see).to.deep.eq({ x: 4, y: 2 }); // 2 apart
      expect(r0.seeCarrying).to.eq((await report(id, 1)).carrying); // (4,2) may be the treasure's spot
      expect((await report(id, 1)).see).to.deep.eq({ x: 2, y: 4 });
    });
  });

  // ------------------------------------------------------------------ the buried treasure

  describe("treasure", function () {
    it("each private report says how far that crew is from the treasure", async function () {
      const id = await startGame();
      const t = await treasure(id);
      expect((await report(id, 0)).near).to.eq(dist(HOME[0], t));
      expect((await report(id, 1)).near).to.eq(dist(HOME[1], t));
      const a = stepToward(HOME[0], t, 2);
      await round(id, a, { x: 6, y: 2 });
      expect((await report(id, 0)).near).to.eq(dist(a, t));
      expect((await report(id, 1)).near).to.eq(dist({ x: 6, y: 2 }, t));
    });

    it("the shrine at D4 is open ground, but thickets still block", async function () {
      const id = await startGame();
      await round(id, { x: 2, y: 4 }, HOME[1]);
      await round(id, { x: 3, y: 3 }, HOME[1]);
      expect((await report(id, 0)).pos).to.deep.eq({ x: 3, y: 3 });
      await round(id, { x: 3, y: 5 }, HOME[1]); // D6 is a thicket: the move becomes a hold
      expect((await report(id, 0)).pos).to.deep.eq({ x: 3, y: 3 });
    });

    it("standing on the spot digs it up; the rival later finds only an empty hole", async function () {
      const id = await startGame();
      const t = await grabTreasure(id);
      const r = await report(id, 0);
      expect(r.chest).to.eq(2);
      expect(r.carrying).to.eq(true);
      expect(r.near).to.eq(0);
      expect((await report(id, 1)).carrying).to.eq(false);

      // Crew 0 heads home slowly; crew 1 goes to dig at the same spot.
      let a = t;
      let b = HOME[1];
      while (b.x !== t.x || b.y !== t.y) {
        a = stepToward(a, HOME[0], 1);
        b = stepToward(b, t, 2);
        await round(id, a, b);
      }
      const r1 = await report(id, 1);
      expect(r1.chest).to.eq(1);
      expect(r1.carrying).to.eq(false);
    });

    it("slows the carrier to 1 cell per round", async function () {
      const id = await startGame();
      const at = await grabTreasure(id);
      const tooFar = stepToward(at, HOME[0], 2);
      if (dist(tooFar, at) === 2) {
        await round(id, tooFar, HOME[1]);
        expect((await report(id, 0)).pos).to.deep.eq(at);
      }
      const ok = stepToward(at, HOME[0], 1);
      await round(id, ok, HOME[1]);
      expect((await report(id, 0)).pos).to.deep.eq(ok);
    });

    it("every second round, the beacon shows the treasure's district (5 while still buried)", async function () {
      const id = await startGame();
      await round(id, HOME[0], HOME[1]);
      await round(id, HOME[0], HOME[1]);
      expect((await pending(id)).beacon).to.eq(5);

      const at = await grabTreasure(id);
      // Wait at the spot until an even round resolves, then read the beacon.
      do await round(id, at, HOME[1]);
      while ((await game.getGame(id)).round % 2n !== 0n);
      expect((await pending(id)).beacon).to.eq(district(at) + 1);
    });
  });

  // ------------------------------------------------------------------ scans, decoys, tackles

  describe("intel and contact", function () {
    it("a scan privately returns your distance to the other crew", async function () {
      const id = await startGame();
      await round(id, HOME[0], { x: 4, y: 0 }, Act.Scan, Act.None);
      expect((await report(id, 0)).scan).to.eq(dist(HOME[0], { x: 4, y: 0 }) + 1);
      expect((await report(id, 1)).scan).to.eq(0);
    });

    it("a decoy makes scans measure the distance to where it was planted", async function () {
      const id = await startGame();
      // Crew 1 plants a decoy at its camp, then walks west while crew 0 heads north.
      await round(id, HOME[0], HOME[1], Act.None, Act.Decoy);
      await round(id, { x: 0, y: 4 }, { x: 4, y: 0 });
      await round(id, { x: 0, y: 2 }, { x: 2, y: 0 }, Act.Scan);
      expect(dist({ x: 0, y: 2 }, HOME[1])).to.not.eq(dist({ x: 0, y: 2 }, { x: 2, y: 0 }));
      expect((await report(id, 0)).scan).to.eq(dist({ x: 0, y: 2 }, HOME[1]) + 1);
      expect((await report(id, 1)).decoys).to.eq(1);
      // The decoy has burned out: scans tell the truth again.
      await round(id, { x: 0, y: 2 }, { x: 2, y: 0 }, Act.Scan);
      expect((await report(id, 0)).scan).to.eq(dist({ x: 0, y: 2 }, { x: 2, y: 0 }) + 1);
    });

    it("a tackle within 1 cell rolls two d6, and the winner takes the treasure", async function () {
      let decided = false;
      for (let attempt = 0; attempt < 6 && !decided; attempt++) {
        const id = await startGame();
        const at = await grabTreasure(id);
        // Crew 1 walks up next to the carrier, who stays put.
        let b = HOME[1];
        while (dist(b, at) > 1) {
          b = stepToward(b, at, 2);
          await round(id, at, b);
        }
        await round(id, at, b, Act.None, Act.Tackle);
        const r0 = await report(id, 0);
        const r1 = await report(id, 1);
        expect(r1.myRoll).to.be.within(1, 6);
        expect(r0.theirRoll).to.eq(r1.myRoll);
        expect(r0.myRoll).to.eq(r1.theirRoll);
        if (r1.myRoll > r1.theirRoll) {
          expect(r1.tackle).to.eq(1);
          expect(r0.tackle).to.eq(2);
          expect(r1.carrying).to.eq(true);
          expect(r0.carrying).to.eq(false);
          decided = true;
        } else {
          // Ties and lower rolls do nothing for the tackler; the defender did not tackle.
          expect(r1.tackle).to.eq(0);
          expect(r0.carrying).to.eq(true);
        }
      }
      expect(decided).to.eq(true);
    });

    it("tackling out of range starts no contest", async function () {
      const id = await startGame();
      await round(id, HOME[0], HOME[1], Act.Tackle, Act.Tackle);
      const r0 = await report(id, 0);
      expect(r0.tackle).to.eq(0);
      expect(r0.myRoll).to.eq(0);
    });
  });

  // ------------------------------------------------------------------ endings

  describe("endings", function () {
    it("bringing the treasure home wins the pot", async function () {
      const id = await startGame();
      let pos = await grabTreasure(id);
      while (pos.x !== HOME[0].x || pos.y !== HOME[0].y) {
        pos = stepToward(pos, HOME[0], 1);
        await round(id, pos, HOME[1]);
      }
      const rev = await revealNow(id);
      expect(rev.status).to.eq(1);
      const g = await game.getGame(id);
      expect(g.phase).to.eq(Phase.Finished);
      expect(g.winner).to.eq(p0.address);
      expect(g.endReason).to.eq(EndReason.Extracted);
      expect(await balanceOf(p0)).to.eq(101n * U);
      expect(await balanceOf(p1)).to.eq(99n * U);
    });

    it("is a draw after the last round, and both stakes are refunded", async function () {
      const id = await startGame();
      for (let r = 0; r < 10; r++) await round(id, HOME[0], HOME[1]);
      expect((await revealNow(id)).status).to.eq(3);
      const g = await game.getGame(id);
      expect(g.endReason).to.eq(EndReason.Draw);
      expect(await balanceOf(p0)).to.eq(100n * U);
      expect(await balanceOf(p1)).to.eq(100n * U);
    });

    it("a missed deadline is a strike and a hold; two strikes forfeit", async function () {
      const id = await startGame();
      await seal(id, 0, { x: 0, y: 4 });
      await expect(game.claimTimeout(id, "0x", "0x")).to.be.revertedWithCustomError(game, "DeadlineNotReached");
      await time.increase(91);
      await (await game.claimTimeout(id, "0x", "0x")).wait();
      let g = await game.getGame(id);
      expect(g.strikes1).to.eq(1);
      expect(g.phase).to.eq(Phase.Playing);
      expect((await report(id, 0)).pos).to.deep.eq({ x: 0, y: 4 });
      expect((await report(id, 1)).pos).to.deep.eq(HOME[1]);

      await seal(id, 0, { x: 0, y: 2 }); // publishes round 1 too
      await time.increase(91);
      await (await game.claimTimeout(id, "0x", "0x")).wait();
      g = await game.getGame(id);
      expect(g.phase).to.eq(Phase.Finished);
      expect(g.winner).to.eq(p0.address);
      expect(g.endReason).to.eq(EndReason.Forfeit);
      expect(await balanceOf(p0)).to.eq(101n * U);
    });
  });

  // ------------------------------------------------------------------ replay

  describe("replay", function () {
    it("lifts the fog at the end and the replay verifies against KMS signatures", async function () {
      const id = await startGame();
      await round(id, { x: 0, y: 4 }, { x: 6, y: 2 }, Act.Scan, Act.Decoy);
      await round(id, { x: 2, y: 4 }, { x: 4, y: 2 });
      for (let r = 0; r < 8; r++) await round(id, { x: 2, y: 4 }, { x: 4, y: 2 });
      await revealNow(id);
      expect((await game.getGame(id)).phase).to.eq(Phase.Finished);

      const r = await game.getReplayHandles(id);
      const handles = [
        ...new Set([...r.x0, ...r.y0, ...r.a0, ...r.x1, ...r.y1, ...r.a1, ...r.rolls0, ...r.holders, r.treasureX, r.treasureY]),
      ];
      const dec = await fhevm.publicDecrypt(handles);
      const n = (hs: readonly string[]) => hs.map((h) => Number(dec.clearValues[h]));
      expect(n(r.x0).slice(0, 3)).to.deep.eq([0, 0, 2]);
      expect(n(r.y0).slice(0, 3)).to.deep.eq([6, 4, 4]);
      expect(n(r.a0).slice(0, 2)).to.deep.eq([0, Act.Scan]);
      expect(n(r.a1).slice(0, 2)).to.deep.eq([0, Act.Decoy]);
      expect(n(r.x1)).to.have.length(11);
      const t = { x: Number(dec.clearValues[r.treasureX]), y: Number(dec.clearValues[r.treasureY]) };
      expect(SPOTS.map(key)).to.include(key(t));
      expect(await game.verifyReplay(handles, dec.abiEncodedClearValues, dec.decryptionProof)).to.eq(true);
    });
  });

  // ------------------------------------------------------------------ cost

  describe("cost", function () {
    it("keeps every transaction under the per-transaction HCU limits", async function () {
      await (await game.connect(p0).createGame()).wait();
      const join = await (await game.connect(p1).joinGame(1n)).wait();
      const first = await seal(1n, 0, { x: 2, y: 4 }, Act.Decoy);
      const resolve = await seal(1n, 1, { x: 4, y: 2 }, Act.Tackle);
      const revealAndSeal = await seal(1n, 0, { x: 2, y: 4 }, Act.Tackle);
      const resolve2 = await seal(1n, 1, { x: 3, y: 2 }, Act.Scan);

      for (const [name, rc] of [
        ["joinGame", join],
        ["sealOrders (first)", first],
        ["sealOrders (resolves round)", resolve],
        ["sealOrders (+ reveal)", revealAndSeal],
        ["sealOrders (resolves, contact)", resolve2],
      ] as const) {
        const hcu = fhevm.computeTransactionHCU(rc!);
        console.log(`      ${name}: HCU ${hcu.globalHCU.toLocaleString()} (depth ${hcu.maxHCUDepth.toLocaleString()}), gas ${rc!.gasUsed.toLocaleString()}`);
        expect(hcu.globalHCU).to.be.lessThan(HCU_GLOBAL_LIMIT);
        expect(hcu.maxHCUDepth).to.be.lessThan(HCU_DEPTH_LIMIT);
      }
    });
  });
});
