import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import { Lantern, LanternFaucet, MockConfidentialUSDC } from "../types";

/**
 * Lantern test suite (runs against Zama's FHEVM mock).
 *
 * The tests play real games: both players' orders are encrypted client-side, every round's
 * outcome is published through public decryption with KMS proofs, and stakes move in a local
 * stand-in for Zama's Sepolia cUSDC (an ERC7984ERC20Wrapper). The debugger is used only as a test
 * oracle to read values hidden from both players (cache positions).
 */

const U = 1_000_000n; // 1 cUSDC
const NO_SCAN = 255;
const Phase = { None: 0, Open: 1, RunnerPlace: 2, HunterTurn: 3, RunnerTurn: 4, Finished: 5 };
const EndReason = { None: 0, Escaped: 1, Caught: 2, OutOfTime: 3, Timeout: 4, Cancelled: 5 };
const HCU_GLOBAL_LIMIT = 20_000_000;
const HCU_DEPTH_LIMIT = 5_000_000;

type Pos = { x: number; y: number };
const isStreet = (p: Pos) => p.x >= 0 && p.y >= 0 && p.x < 8 && p.y < 8 && !(p.x % 2 === 1 && p.y % 2 === 1);
const dist = (a: Pos, b: Pos) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));

describe("Lantern", function () {
  let runner: HardhatEthersSigner;
  let hunter: HardhatEthersSigner;
  let outsider: HardhatEthersSigner;
  let token: MockConfidentialUSDC;
  let faucet: LanternFaucet;
  let game: Lantern;
  let gameAddr: string;
  let tokenAddr: string;

  before(async function () {
    [, runner, hunter, outsider] = await ethers.getSigners();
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
    for (const s of [runner, hunter, outsider]) {
      await (await faucet.connect(s).claim()).wait();
      await (await token.connect(s).setOperator(gameAddr, until)).wait();
    }
  });

  // ------------------------------------------------------------------ helpers

  async function balanceOf(s: HardhatEthersSigner) {
    const h = await token.confidentialBalanceOf(s.address);
    return fhevm.userDecryptEuint(FhevmType.euint64, h, tokenAddr, s);
  }

  async function startGame(start: Pos = { x: 0, y: 0 }) {
    await (await game.connect(runner).createGame(true)).wait();
    const id = await game.gameCount();
    await (await game.connect(hunter).joinGame(id)).wait();
    const enc = await fhevm.createEncryptedInput(gameAddr, runner.address).add8(start.x).add8(start.y).encrypt();
    await (await game.connect(runner).placeRunner(id, enc.handles[0], enc.handles[1], enc.inputProof)).wait();
    return id;
  }

  /** Public decryption of the last round's outcome, as any client would fetch it from the relayer. */
  async function roundReveal(id: bigint) {
    const g = await game.getGame(id);
    if (!g.revealPending) {
      return {
        clear: "0x",
        proof: "0x",
        units: [
          { x: Number(g.ax[0]), y: Number(g.ay[0]) },
          { x: Number(g.ax[1]), y: Number(g.ay[1]) },
        ] as [Pos, Pos],
        sighted: false,
        district: 0,
        status: 0,
      };
    }
    const h = await game.getPendingHandles(id);
    const r = await fhevm.publicDecrypt([...h]);
    const v = h.map((k) => r.clearValues[k]);
    return {
      clear: r.abiEncodedClearValues,
      proof: r.decryptionProof,
      units: [
        { x: Number(v[3]), y: Number(v[4]) },
        { x: Number(v[5]), y: Number(v[6]) },
      ] as [Pos, Pos],
      sighted: v[0] as boolean,
      district: Number(v[1]),
      status: Number(v[2]),
    };
  }

  /** Hunter commits encrypted orders. Default: both units hold. */
  async function hunterMove(id: bigint, orders?: [Pos, Pos], scan = NO_SCAN) {
    const rev = await roundReveal(id);
    const o = orders ?? rev.units;
    const enc = await fhevm
      .createEncryptedInput(gameAddr, hunter.address)
      .add8(o[0].x)
      .add8(o[1].x)
      .add8(o[0].y)
      .add8(o[1].y)
      .add8(scan)
      .encrypt();
    const tx = await game
      .connect(hunter)
      .hunterMove(
        id,
        [enc.handles[0], enc.handles[1]],
        [enc.handles[2], enc.handles[3]],
        enc.handles[4],
        enc.inputProof,
        rev.clear,
        rev.proof,
      );
    return tx.wait();
  }

  /** Runner commits an encrypted move, which resolves the round. */
  async function runnerMove(id: bigint, to: Pos, flare = false, flareDistrict = 0) {
    const enc = await fhevm
      .createEncryptedInput(gameAddr, runner.address)
      .add8(to.x)
      .add8(to.y)
      .addBool(flare)
      .add8(flareDistrict)
      .encrypt();
    const tx = await game
      .connect(runner)
      .runnerMove(id, enc.handles[0], enc.handles[1], enc.handles[2], enc.handles[3], enc.inputProof);
    return tx.wait();
  }

  /** Play one full round. */
  async function round(id: bigint, run: Pos, orders?: [Pos, Pos], scan = NO_SCAN) {
    await hunterMove(id, orders, scan);
    return runnerMove(id, run);
  }

  async function revealNow(id: bigint) {
    const rev = await roundReveal(id);
    await (await game.connect(outsider).revealRound(id, rev.clear, rev.proof)).wait();
    return rev;
  }

  async function runnerView(id: bigint) {
    const [x, y, found, hint, ex, ey] = await game.getRunnerHandles(id);
    const d = (h: string) => fhevm.userDecryptEuint(FhevmType.euint8, h, gameAddr, runner).then(Number);
    return { x: await d(x), y: await d(y), found: await d(found), hint: await d(hint), exit: { x: await d(ex), y: await d(ey) } };
  }

  /** Test oracle only: the hidden cache positions (nobody can decrypt these during a real game). */
  async function oracleCaches(id: bigint): Promise<Pos[]> {
    const r = await game.getReplayHandles(id);
    const out: Pos[] = [];
    for (let i = 0; i < 3; i++) {
      out.push({
        x: Number(await fhevm.debugger.decryptEuint(FhevmType.euint8, r.cacheX[i])),
        y: Number(await fhevm.debugger.decryptEuint(FhevmType.euint8, r.cacheY[i])),
      });
    }
    return out;
  }

  /** Greedy step of at most 2 cells toward `target`, staying on streets and off `avoid` cells. */
  function stepToward(from: Pos, target: Pos, avoid: Pos[]): Pos {
    let best = from;
    for (let dx = -2; dx <= 2; dx++) {
      for (let dy = -2; dy <= 2; dy++) {
        const p = { x: from.x + dx, y: from.y + dy };
        if (!isStreet(p) || avoid.some((a) => a.x === p.x && a.y === p.y)) continue;
        if (dist(p, target) < dist(best, target)) best = p;
      }
    }
    return best;
  }

  // ------------------------------------------------------------------ lobby, stakes & faucet

  describe("lobby", function () {
    it("creates and joins a game, staking 10 cUSDC from each player", async function () {
      const id = await startGame();
      const g = await game.getGame(id);
      expect(g.runner).to.eq(runner.address);
      expect(g.hunter).to.eq(hunter.address);
      expect(g.phase).to.eq(Phase.HunterTurn);
      expect(g.round).to.eq(1);
      expect(await balanceOf(runner)).to.eq(90n * U);
      expect(await balanceOf(hunter)).to.eq(90n * U);
    });

    it("lets the creator pick the Hunter role", async function () {
      await (await game.connect(hunter).createGame(false)).wait();
      await (await game.connect(runner).joinGame(1n)).wait();
      const g = await game.getGame(1n);
      expect(g.hunter).to.eq(hunter.address);
      expect(g.runner).to.eq(runner.address);
    });

    it("rejects joining your own game and joining a full game", async function () {
      await (await game.connect(runner).createGame(true)).wait();
      await expect(game.connect(runner).joinGame(1n)).to.be.revertedWithCustomError(game, "CannotJoinOwnGame");
      await (await game.connect(hunter).joinGame(1n)).wait();
      await expect(game.connect(outsider).joinGame(1n)).to.be.revertedWithCustomError(game, "WrongPhase");
    });

    it("refunds the stake when an open game is cancelled", async function () {
      await (await game.connect(runner).createGame(true)).wait();
      expect(await balanceOf(runner)).to.eq(90n * U);
      await (await game.connect(runner).cancelGame(1n)).wait();
      expect(await balanceOf(runner)).to.eq(100n * U);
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
    it("lets the Runner decrypt their own position and exit, and nothing else", async function () {
      const id = await startGame({ x: 0, y: 6 });
      const v = await runnerView(id);
      expect(v).to.include({ x: 0, y: 6 });
      expect(isStreet(v.exit)).to.eq(true);

      const [x] = await game.getRunnerHandles(id);
      await expect(fhevm.userDecryptEuint(FhevmType.euint8, x, gameAddr, hunter)).to.be.rejected;
      await expect(fhevm.publicDecrypt([x])).to.be.rejected;
    });

    it("keeps the Hunter's committed orders secret from the Runner", async function () {
      const id = await startGame();
      await hunterMove(id, [
        { x: 2, y: 4 },
        { x: 4, y: 2 },
      ]);
      const [ox] = await game.getOrderHandles(id);
      expect(Number(await fhevm.userDecryptEuint(FhevmType.euint8, ox, gameAddr, hunter))).to.eq(2);
      await expect(fhevm.userDecryptEuint(FhevmType.euint8, ox, gameAddr, runner)).to.be.rejected;
      await expect(fhevm.publicDecrypt([ox])).to.be.rejected;
    });

    it("places caches and the exit on streets using onchain randomness", async function () {
      for (let i = 0; i < 3; i++) {
        const id = await startGame();
        for (const c of await oracleCaches(id)) {
          expect(isStreet(c)).to.eq(true);
          expect([`3,4`, `4,3`]).to.not.include(`${c.x},${c.y}`);
        }
      }
    });

    it("silently replaces an invalid start (too close to the units) with (0, 0)", async function () {
      const id = await startGame({ x: 3, y: 2 });
      expect(await runnerView(id)).to.include({ x: 0, y: 0 });
    });

    it("keeps the Runner in place on an illegal move instead of reverting", async function () {
      const id = await startGame({ x: 0, y: 0 });
      await round(id, { x: 4, y: 0 }); // too far
      expect(await runnerView(id)).to.include({ x: 0, y: 0 });
      await round(id, { x: 1, y: 1 }); // building
      expect(await runnerView(id)).to.include({ x: 0, y: 0 });
      await round(id, { x: 2, y: 2 }); // legal
      expect(await runnerView(id)).to.include({ x: 2, y: 2 });
    });

    it("a cache on the start cell is looted at placement", async function () {
      for (let i = 0; i < 4; i++) {
        await (await game.connect(runner).createGame(true)).wait();
        const id = await game.gameCount();
        await (await game.connect(hunter).joinGame(id)).wait();
        const c = (await oracleCaches(id)).find((p) => dist(p, { x: 3, y: 4 }) >= 3 && dist(p, { x: 4, y: 3 }) >= 3);
        if (!c) continue;
        const enc = await fhevm.createEncryptedInput(gameAddr, runner.address).add8(c.x).add8(c.y).encrypt();
        await (await game.connect(runner).placeRunner(id, enc.handles[0], enc.handles[1], enc.inputProof)).wait();
        expect((await runnerView(id)).found).to.be.greaterThanOrEqual(1);
        return;
      }
    });

    it("gives the Runner a hint equal to the distance to the nearest cache", async function () {
      const id = await startGame({ x: 0, y: 0 });
      const caches = await oracleCaches(id);
      const expected = Math.min(...caches.map((c) => dist(c, { x: 0, y: 0 })));
      expect((await runnerView(id)).hint).to.eq(expected);
    });
  });

  // ------------------------------------------------------------------ simultaneous rounds

  describe("simultaneous rounds", function () {
    it("moves units only when the round resolves, then reveals them with a proof", async function () {
      const id = await startGame();
      await hunterMove(id, [
        { x: 2, y: 4 },
        { x: 4, y: 2 },
      ]);
      let g = await game.getGame(id);
      expect([g.ax[0], g.ay[0]]).to.deep.eq([3n, 4n]); // nothing moved yet
      await runnerMove(id, { x: 0, y: 0 });
      const rev = await revealNow(id);
      expect(rev.units).to.deep.eq([
        { x: 2, y: 4 },
        { x: 4, y: 2 },
      ]);
      g = await game.getGame(id);
      expect([g.ax[0], g.ay[0], g.ax[1], g.ay[1]]).to.deep.eq([2n, 4n, 4n, 2n]);
      expect(g.round).to.eq(2);
    });

    it("an illegal unit order means the unit holds", async function () {
      const id = await startGame();
      await hunterMove(id, [
        { x: 3, y: 3 }, // building
        { x: 6, y: 3 }, // too far
      ]);
      await runnerMove(id, { x: 0, y: 0 });
      expect((await revealNow(id)).units).to.deep.eq([
        { x: 3, y: 4 },
        { x: 4, y: 3 },
      ]);
    });

    it("a unit ending on the Runner's new cell makes the capture", async function () {
      const id = await startGame({ x: 0, y: 0 });
      await round(id, { x: 2, y: 2 }, [
        { x: 2, y: 3 },
        { x: 4, y: 3 },
      ]);
      await round(id, { x: 2, y: 2 }, [
        { x: 2, y: 2 },
        { x: 4, y: 3 },
      ]);
      const rev = await revealNow(id);
      expect(rev.status).to.eq(2);
      const g = await game.getGame(id);
      expect(g.winner).to.eq(hunter.address);
      expect(g.endReason).to.eq(EndReason.Caught);
      expect(await balanceOf(hunter)).to.eq(110n * U);
    });

    it("the Runner and a unit swapping cells is a capture", async function () {
      const id = await startGame({ x: 0, y: 0 });
      await round(id, { x: 2, y: 2 }, [
        { x: 2, y: 3 },
        { x: 4, y: 3 },
      ]);
      await round(id, { x: 2, y: 3 }, [
        { x: 2, y: 2 },
        { x: 4, y: 3 },
      ]);
      expect((await revealNow(id)).status).to.eq(2);
    });

    it("the Runner dodges a unit that steps onto the cell they just left", async function () {
      const id = await startGame({ x: 0, y: 0 });
      await round(id, { x: 2, y: 2 }, [
        { x: 2, y: 3 },
        { x: 4, y: 3 },
      ]);
      await round(id, { x: 0, y: 2 }, [
        { x: 2, y: 2 },
        { x: 4, y: 3 },
      ]);
      expect((await revealNow(id)).status).to.eq(0);
      expect((await game.getGame(id)).phase).to.eq(Phase.HunterTurn);
    });

    it("enforces turn order", async function () {
      const id = await startGame();
      await expect(runnerMove(id, { x: 0, y: 0 })).to.be.revertedWithCustomError(game, "WrongPhase");
      const enc = await fhevm.createEncryptedInput(gameAddr, runner.address).add8(3).add8(4).add8(4).add8(3).add8(255).encrypt();
      await expect(
        game
          .connect(runner)
          .hunterMove(id, [enc.handles[0], enc.handles[1]], [enc.handles[2], enc.handles[3]], enc.handles[4], enc.inputProof, "0x", "0x"),
      ).to.be.revertedWithCustomError(game, "NotYourTurn");
    });
  });

  // ------------------------------------------------------------------ flares, alarms, scans

  describe("signals", function () {
    it("a paid flare publishes a sighting in the chosen district", async function () {
      const id = await startGame({ x: 0, y: 0 });
      await hunterMove(id);
      await runnerMove(id, { x: 0, y: 0 }, true, 3);
      const rev = await roundReveal(id);
      expect(rev.sighted).to.eq(true);
      expect(rev.district).to.eq(3);
      expect(await balanceOf(runner)).to.eq(88n * U);

      await hunterMove(id);
      const g = await game.getGame(id);
      expect(g.lastSighted).to.eq(true);
      expect(g.lastDistrict).to.eq(3);
    });

    it("a flare without enough cUSDC does nothing and costs nothing", async function () {
      const id = await startGame({ x: 0, y: 0 });
      const enc = await fhevm.createEncryptedInput(tokenAddr, runner.address).add64(90n * U).encrypt();
      await (
        await token
          .connect(runner)
          ["confidentialTransfer(address,bytes32,bytes)"](outsider.address, enc.handles[0], enc.inputProof)
      ).wait();
      expect(await balanceOf(runner)).to.eq(0n);

      // From (0,0) the real district is always 0 (Docks), so a sighting in district 3 could only be the flare.
      for (let i = 0; i < 4; i++) {
        await hunterMove(id);
        await runnerMove(id, { x: 0, y: 0 }, true, 3);
        const rev = await roundReveal(id);
        if (rev.sighted) expect(rev.district).to.eq(0);
      }
    });

    it("never leaks the real district when there is no sighting", async function () {
      const id = await startGame({ x: 6, y: 6 }); // Old Town = district 3
      for (let i = 0; i < 6; i++) {
        await round(id, { x: 6, y: 6 });
        const rev = await roundReveal(id);
        expect(rev.district).to.eq(rev.sighted ? 3 : 0);
      }
    });

    it("answers an encrypted scan for the Hunter only, from the unit's new cell, for 1 cUSDC", async function () {
      const id = await startGame({ x: 0, y: 6 });
      // Unit 0 steps to (2,5): 2 cells from the Runner.
      await round(id, { x: 0, y: 6 }, [
        { x: 2, y: 5 },
        { x: 4, y: 3 },
      ], 0);
      const ev = (await game.queryFilter(game.filters.ScanResult(id)))[0];
      expect(await fhevm.userDecryptEbool(ev.args.inRange, gameAddr, hunter)).to.eq(true);
      await expect(fhevm.userDecryptEbool(ev.args.inRange, gameAddr, runner)).to.be.rejected;
      expect(await balanceOf(hunter)).to.eq(89n * U);

      await round(id, { x: 0, y: 6 }, undefined, 1); // unit 1 is far away
      const ev2 = (await game.queryFilter(game.filters.ScanResult(id)))[1];
      expect(await fhevm.userDecryptEbool(ev2.args.inRange, gameAddr, hunter)).to.eq(false);

      await round(id, { x: 0, y: 6 }); // no scan: always false, no charge
      const ev3 = (await game.queryFilter(game.filters.ScanResult(id)))[2];
      expect(await fhevm.userDecryptEbool(ev3.args.inRange, gameAddr, hunter)).to.eq(false);
      expect(await balanceOf(hunter)).to.eq(88n * U);
    });
  });

  // ------------------------------------------------------------------ endings

  describe("endings", function () {
    it("Runner wins by looting 2 caches and reaching the exit", async function () {
      const id = await startGame({ x: 0, y: 0 });
      const caches = await oracleCaches(id);
      const exit = (await runnerView(id)).exit;
      const units: Pos[] = [
        { x: 3, y: 4 },
        { x: 4, y: 3 },
      ];

      let pos: Pos = { x: 0, y: 0 };
      const remaining = [...caches];
      const targets: Pos[] = [];
      for (let k = 0; k < 2; k++) {
        remaining.sort((a, b) => dist(pos, a) - dist(pos, b));
        targets.push(remaining.shift()!);
        pos = targets[targets.length - 1];
      }
      targets.push(exit);

      pos = { x: 0, y: 0 };
      for (const t of targets) {
        while (pos.x !== t.x || pos.y !== t.y) {
          if ((await game.getGame(id)).phase === BigInt(Phase.Finished)) break;
          await hunterMove(id); // units hold position
          if ((await game.getGame(id)).phase === BigInt(Phase.Finished)) break;
          pos = stepToward(pos, t, units);
          await runnerMove(id, pos);
        }
      }
      if ((await game.getGame(id)).phase !== BigInt(Phase.Finished)) await revealNow(id);
      const g = await game.getGame(id);
      expect(g.winner).to.eq(runner.address);
      expect(g.endReason).to.eq(EndReason.Escaped);
      expect(await balanceOf(runner)).to.eq(110n * U);
    });

    it("Hunter wins when the Runner runs out of rounds", async function () {
      const id = await startGame({ x: 0, y: 0 });
      for (let r = 0; r < 15; r++) await round(id, { x: 0, y: 0 });
      await hunterMove(id); // publishing round 15 ends the game
      const g = await game.getGame(id);
      expect(g.phase).to.eq(Phase.Finished);
      expect(g.winner).to.eq(hunter.address);
      expect(g.endReason).to.eq(EndReason.OutOfTime);
    });

    it("awards the game to the other player after a timeout", async function () {
      const id = await startGame();
      await expect(game.claimTimeout(id)).to.be.revertedWithCustomError(game, "DeadlineNotReached");
      await time.increase(11 * 60);
      await (await game.connect(runner).claimTimeout(id)).wait();
      const g = await game.getGame(id);
      expect(g.winner).to.eq(runner.address);
      expect(g.endReason).to.eq(EndReason.Timeout);
    });

    it("requires the pending round to be revealed before a Hunter timeout", async function () {
      const id = await startGame({ x: 0, y: 0 });
      await round(id, { x: 2, y: 0 });
      await time.increase(11 * 60);
      await expect(game.connect(runner).claimTimeout(id)).to.be.revertedWithCustomError(game, "RevealFirst");
      await revealNow(id);
      await (await game.connect(runner).claimTimeout(id)).wait();
      expect((await game.getGame(id)).winner).to.eq(runner.address);
    });

    it("rejects a forged reveal", async function () {
      const id = await startGame();
      await round(id, { x: 0, y: 0 });
      const rev = await roundReveal(id);
      const forged = ethers.AbiCoder.defaultAbiCoder().encode(
        ["bool", "uint8", "uint8", "uint8", "uint8", "uint8", "uint8"],
        [false, 0, 1, 3, 4, 4, 3], // fake "escaped"
      );
      await expect(game.connect(hunter).revealRound(id, forged, rev.proof)).to.be.reverted;
    });
  });

  // ------------------------------------------------------------------ replay

  describe("replay", function () {
    it("lifts the fog at the end and the replay verifies against KMS signatures", async function () {
      const id = await startGame({ x: 0, y: 0 });
      await round(id, { x: 2, y: 0 });
      await hunterMove(id);
      await runnerMove(id, { x: 2, y: 2 });
      await revealNow(id);
      await time.increase(11 * 60);
      await (await game.claimTimeout(id)).wait();

      const r = await game.getReplayHandles(id);
      const handles = [...r.trailX, ...r.trailY];
      const dec = await fhevm.publicDecrypt(handles);
      const xs = r.trailX.map((h) => Number(dec.clearValues[h]));
      const ys = r.trailY.map((h) => Number(dec.clearValues[h]));
      expect(xs).to.deep.eq([0, 2, 2]);
      expect(ys).to.deep.eq([0, 0, 2]);
      expect(await game.verifyReplay(handles, dec.abiEncodedClearValues, dec.decryptionProof)).to.eq(true);

      const caches = await fhevm.publicDecrypt([...r.cacheX, ...r.cacheY, r.exitX, r.exitY]);
      expect(Object.keys(caches.clearValues).length).to.eq(8);
    });
  });

  // ------------------------------------------------------------------ cost

  describe("cost", function () {
    it("keeps every transaction under the per-transaction HCU limits", async function () {
      await (await game.connect(runner).createGame(true)).wait();
      const join = await (await game.connect(hunter).joinGame(1n)).wait();
      const enc = await fhevm.createEncryptedInput(gameAddr, runner.address).add8(0).add8(0).encrypt();
      const place = await (await game.connect(runner).placeRunner(1n, enc.handles[0], enc.handles[1], enc.inputProof)).wait();
      const hunt = await hunterMove(1n, undefined, 0);
      const run = await runnerMove(1n, { x: 2, y: 0 }, true, 1);
      const hunt2 = await hunterMove(1n, undefined, 1); // includes the verified reveal

      for (const [name, rc] of [
        ["joinGame", join],
        ["placeRunner", place],
        ["hunterMove+scan", hunt],
        ["runnerMove+flare (resolves round)", run],
        ["hunterMove+reveal+scan", hunt2],
      ] as const) {
        const hcu = fhevm.computeTransactionHCU(rc!);
        console.log(`      ${name}: HCU ${hcu.globalHCU.toLocaleString()} (depth ${hcu.maxHCUDepth.toLocaleString()}), gas ${rc!.gasUsed.toLocaleString()}`);
        expect(hcu.globalHCU).to.be.lessThan(HCU_GLOBAL_LIMIT);
        expect(hcu.maxHCUDepth).to.be.lessThan(HCU_DEPTH_LIMIT);
      }
    });
  });
});
