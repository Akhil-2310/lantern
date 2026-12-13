import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import { Lantern, LanternToken } from "../types";

/**
 * Lantern test suite (runs against Zama's FHEVM mock).
 *
 * The tests play real games: the Runner's inputs are encrypted client-side, reveals go through
 * public decryption with KMS proofs, and the debugger is used only as a test oracle to read
 * values that are hidden from both players (cache and exit positions).
 */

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
  let token: LanternToken;
  let game: Lantern;
  let gameAddr: string;
  let tokenAddr: string;

  before(async function () {
    [, runner, hunter, outsider] = await ethers.getSigners();
  });

  beforeEach(async function () {
    if (!fhevm.isMock) this.skip();
    token = (await (await ethers.getContractFactory("LanternToken")).deploy()) as LanternToken;
    tokenAddr = await token.getAddress();
    game = (await (await ethers.getContractFactory("Lantern")).deploy(tokenAddr)) as Lantern;
    gameAddr = await game.getAddress();

    const until = Math.floor(Date.now() / 1000) + 365 * 24 * 3600;
    for (const s of [runner, hunter, outsider]) {
      await (await token.connect(s).faucet()).wait();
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

  async function caughtProof(id: bigint) {
    const g = await game.getGame(id);
    if (!g.hunterRevealPending) return { clear: "0x", proof: "0x" };
    const [, , , caught] = await game.getPendingHandles(id);
    const r = await fhevm.publicDecrypt([caught]);
    return { clear: r.abiEncodedClearValues, proof: r.decryptionProof };
  }

  async function runnerProof(id: bigint) {
    const g = await game.getGame(id);
    if (!g.runnerRevealPending) return { clear: "0x", proof: "0x" };
    const [sighted, district, status] = await game.getPendingHandles(id);
    const r = await fhevm.publicDecrypt([sighted, district, status]);
    return { clear: r.abiEncodedClearValues, proof: r.decryptionProof };
  }

  async function runnerMove(id: bigint, to: Pos, flare = false, flareDistrict = 0) {
    const enc = await fhevm
      .createEncryptedInput(gameAddr, runner.address)
      .add8(to.x)
      .add8(to.y)
      .addBool(flare)
      .add8(flareDistrict)
      .encrypt();
    const rev = await caughtProof(id);
    const tx = await game
      .connect(runner)
      .runnerMove(id, enc.handles[0], enc.handles[1], enc.handles[2], enc.handles[3], enc.inputProof, rev.clear, rev.proof);
    return tx.wait();
  }

  async function hunterMove(id: bigint, agents?: [Pos, Pos], scanAgent = NO_SCAN) {
    const g = await game.getGame(id);
    const a: [Pos, Pos] = agents ?? [
      { x: Number(g.ax[0]), y: Number(g.ay[0]) },
      { x: Number(g.ax[1]), y: Number(g.ay[1]) },
    ];
    const rev = await runnerProof(id);
    const tx = await game
      .connect(hunter)
      .hunterMove(id, [a[0].x, a[1].x], [a[0].y, a[1].y], scanAgent, rev.clear, rev.proof);
    return tx.wait();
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

  // ------------------------------------------------------------------ lobby & stakes

  describe("lobby", function () {
    it("creates and joins a game, staking 50 OIL from each player", async function () {
      const id = await startGame();
      const g = await game.getGame(id);
      expect(g.runner).to.eq(runner.address);
      expect(g.hunter).to.eq(hunter.address);
      expect(g.phase).to.eq(Phase.HunterTurn);
      expect(g.round).to.eq(1);
      expect(await balanceOf(runner)).to.eq(150n);
      expect(await balanceOf(hunter)).to.eq(150n);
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
      expect(await balanceOf(runner)).to.eq(150n);
      await (await game.connect(runner).cancelGame(1n)).wait();
      expect(await balanceOf(runner)).to.eq(200n);
      expect((await game.getGame(1n)).endReason).to.eq(EndReason.Cancelled);
    });

    it("only allows the faucet once", async function () {
      await expect(token.connect(runner).faucet()).to.be.revertedWithCustomError(token, "AlreadyClaimed");
    });
  });

  // ------------------------------------------------------------------ confidentiality

  describe("confidentiality", function () {
    it("lets the Runner decrypt their own position and exit, and nothing else", async function () {
      const id = await startGame({ x: 0, y: 6 });
      const v = await runnerView(id);
      expect(v).to.include({ x: 0, y: 6, found: 0 });
      expect(isStreet(v.exit)).to.eq(true);

      const [x] = await game.getRunnerHandles(id);
      await expect(fhevm.userDecryptEuint(FhevmType.euint8, x, gameAddr, hunter)).to.be.rejected;
      await expect(fhevm.publicDecrypt([x])).to.be.rejected;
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

    it("silently replaces an invalid start (too close to the agents) with (0, 0)", async function () {
      const id = await startGame({ x: 3, y: 2 });
      expect(await runnerView(id)).to.include({ x: 0, y: 0 });
    });

    it("keeps the Runner in place on an illegal move instead of reverting", async function () {
      const id = await startGame({ x: 0, y: 0 });
      await hunterMove(id);
      await runnerMove(id, { x: 4, y: 0 }); // too far
      expect(await runnerView(id)).to.include({ x: 0, y: 0 });
      await hunterMove(id);
      await runnerMove(id, { x: 1, y: 1 }); // building
      expect(await runnerView(id)).to.include({ x: 0, y: 0 });
      await hunterMove(id);
      await runnerMove(id, { x: 2, y: 2 }); // legal
      expect(await runnerView(id)).to.include({ x: 2, y: 2 });
    });

    it("gives the Runner a hint equal to the distance to the nearest cache", async function () {
      const id = await startGame({ x: 0, y: 0 });
      const caches = await oracleCaches(id);
      const expected = Math.min(...caches.map((c) => dist(c, { x: 0, y: 0 })));
      expect((await runnerView(id)).hint).to.eq(expected);
    });
  });

  // ------------------------------------------------------------------ flares, alarms, scans

  describe("signals", function () {
    it("a paid flare publishes a sighting in the chosen district", async function () {
      const id = await startGame({ x: 0, y: 0 });
      await hunterMove(id);
      await runnerMove(id, { x: 0, y: 0 }, true, 3);
      const [sighted, district] = await game.getPendingHandles(id);
      const r = await fhevm.publicDecrypt([sighted, district]);
      expect(r.clearValues[sighted]).to.eq(true);
      expect(r.clearValues[district]).to.eq(3n);
      expect(await balanceOf(runner)).to.eq(130n);

      await hunterMove(id);
      const g = await game.getGame(id);
      expect(g.lastSighted).to.eq(true);
      expect(g.lastDistrict).to.eq(3);
    });

    it("a flare without enough OIL does nothing and costs nothing", async function () {
      const id = await startGame({ x: 0, y: 0 });
      // Runner sends away all remaining OIL (150).
      const enc = await fhevm.createEncryptedInput(tokenAddr, runner.address).add64(150).encrypt();
      await (
        await token
          .connect(runner)
          ["confidentialTransfer(address,bytes32,bytes)"](outsider.address, enc.handles[0], enc.inputProof)
      ).wait();
      expect(await balanceOf(runner)).to.eq(0n);

      // Over several turns, a sighting in district 3 can only come from the flare, which must not fire.
      // From (0,0) the real district is always 0 (Docks).
      for (let i = 0; i < 4; i++) {
        await hunterMove(id);
        await runnerMove(id, { x: 0, y: 0 }, true, 3);
        const [sighted, district] = await game.getPendingHandles(id);
        const r = await fhevm.publicDecrypt([sighted, district]);
        if (r.clearValues[sighted]) expect(r.clearValues[district]).to.eq(0n);
      }
    });

    it("never leaks the real district when there is no sighting", async function () {
      const id = await startGame({ x: 6, y: 6 }); // Old Town = district 3
      for (let i = 0; i < 6; i++) {
        await hunterMove(id);
        await runnerMove(id, { x: 6, y: 6 });
        const [sighted, district] = await game.getPendingHandles(id);
        const r = await fhevm.publicDecrypt([sighted, district]);
        expect(r.clearValues[district]).to.eq(r.clearValues[sighted] ? 3n : 0n);
      }
    });

    it("answers a scan for the Hunter only, and charges 10 OIL", async function () {
      const id = await startGame({ x: 0, y: 6 });
      await hunterMove(id, [{ x: 2, y: 5 }, { x: 4, y: 3 }], 0); // agent 0 is 2 away
      const ev = (await game.queryFilter(game.filters.ScanResult(id)))[0];
      expect(await fhevm.userDecryptEbool(ev.args.inRange, gameAddr, hunter)).to.eq(true);
      await expect(fhevm.userDecryptEbool(ev.args.inRange, gameAddr, runner)).to.be.rejected;
      expect(await balanceOf(hunter)).to.eq(140n);

      await runnerMove(id, { x: 0, y: 6 });
      await hunterMove(id, [{ x: 2, y: 5 }, { x: 4, y: 3 }], 1); // agent 1 is far
      const ev2 = (await game.queryFilter(game.filters.ScanResult(id)))[1];
      expect(await fhevm.userDecryptEbool(ev2.args.inRange, gameAddr, hunter)).to.eq(false);
    });

    it("rejects illegal agent moves", async function () {
      const id = await startGame();
      await expect(hunterMove(id, [{ x: 3, y: 2 }, { x: 4, y: 3 }])).to.be.revertedWithCustomError(game, "InvalidAgentMove");
      await expect(hunterMove(id, [{ x: 3, y: 3 }, { x: 4, y: 3 }])).to.be.revertedWithCustomError(game, "InvalidAgentMove");
    });

    it("enforces turn order", async function () {
      const id = await startGame();
      await expect(runnerMove(id, { x: 0, y: 0 })).to.be.revertedWithCustomError(game, "WrongPhase");
      await expect(game.connect(runner).hunterMove(id, [3, 4], [4, 3], NO_SCAN, "0x", "0x")).to.be.revertedWithCustomError(
        game,
        "NotYourTurn",
      );
    });
  });

  // ------------------------------------------------------------------ endings

  describe("endings", function () {
    it("Hunter wins by landing an agent on the Runner, and takes the pot", async function () {
      const id = await startGame({ x: 0, y: 0 });
      const path: Pos[] = [
        { x: 2, y: 3 },
        { x: 1, y: 2 },
        { x: 0, y: 1 },
        { x: 0, y: 0 },
      ];
      for (const p of path) {
        await hunterMove(id, [p, { x: 4, y: 3 }]);
        const g = await game.getGame(id);
        if (g.phase === BigInt(Phase.Finished)) break;
        await runnerMove(id, { x: 0, y: 0 });
        const after = await game.getGame(id);
        if (after.phase === BigInt(Phase.Finished)) break;
      }
      // The capture is revealed by the next action carrying the proof.
      if ((await game.getGame(id)).phase !== BigInt(Phase.Finished)) {
        const rev = await caughtProof(id);
        await (await game.revealHunterTurn(id, rev.clear, rev.proof)).wait();
      }
      const g = await game.getGame(id);
      expect(g.phase).to.eq(Phase.Finished);
      expect(g.winner).to.eq(hunter.address);
      expect(g.endReason).to.eq(EndReason.Caught);
      expect(await balanceOf(hunter)).to.eq(250n);
    });

    it("Runner wins by looting 2 caches and reaching the exit", async function () {
      const id = await startGame({ x: 0, y: 0 });
      const caches = await oracleCaches(id);
      const exit = (await runnerView(id)).exit;
      const agents: Pos[] = [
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
          await hunterMove(id); // agents hold position
          if ((await game.getGame(id)).phase === BigInt(Phase.Finished)) break;
          pos = stepToward(pos, t, agents);
          await runnerMove(id, pos);
        }
      }
      const rev = await runnerProof(id);
      if ((await game.getGame(id)).phase !== BigInt(Phase.Finished)) {
        await (await game.connect(outsider).revealRunnerTurn(id, rev.clear, rev.proof)).wait();
      }
      const g = await game.getGame(id);
      expect(g.winner).to.eq(runner.address);
      expect(g.endReason).to.eq(EndReason.Escaped);
      expect(await balanceOf(runner)).to.eq(250n);
    });

    it("Hunter wins when the Runner runs out of rounds", async function () {
      const id = await startGame({ x: 0, y: 0 });
      for (let r = 0; r < 15; r++) {
        await hunterMove(id);
        if ((await game.getGame(id)).phase === BigInt(Phase.Finished)) break;
        await runnerMove(id, { x: 0, y: 0 });
      }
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

    it("rejects a forged reveal", async function () {
      const id = await startGame();
      await hunterMove(id);
      await runnerMove(id, { x: 0, y: 0 });
      const [sighted, district, status] = await game.getPendingHandles(id);
      const r = await fhevm.publicDecrypt([sighted, district, status]);
      const forged = ethers.AbiCoder.defaultAbiCoder().encode(["bool", "uint8", "uint8"], [false, 0, 1]); // fake "escaped"
      await expect(game.connect(hunter).revealRunnerTurn(id, forged, r.decryptionProof)).to.be.reverted;
    });
  });

  // ------------------------------------------------------------------ replay

  describe("replay", function () {
    it("lifts the fog at the end and the replay verifies against KMS signatures", async function () {
      const id = await startGame({ x: 0, y: 0 });
      const moves: Pos[] = [
        { x: 2, y: 0 },
        { x: 2, y: 2 },
      ];
      for (const m of moves) {
        await hunterMove(id);
        await runnerMove(id, m);
      }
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
      expect(Object.keys(caches.clearValues).length).to.be.greaterThan(0);
    });
  });

  // ------------------------------------------------------------------ cost

  describe("cost", function () {
    it("keeps every turn under the per-transaction HCU limits", async function () {
      await (await game.connect(runner).createGame(true)).wait();
      const join = await (await game.connect(hunter).joinGame(1n)).wait();
      const enc = await fhevm.createEncryptedInput(gameAddr, runner.address).add8(0).add8(0).encrypt();
      const place = await (await game.connect(runner).placeRunner(1n, enc.handles[0], enc.handles[1], enc.inputProof)).wait();
      const hunt = await hunterMove(1n, undefined, 0);
      const run = await runnerMove(1n, { x: 2, y: 0 }, true, 1);

      for (const [name, rc] of [
        ["joinGame", join],
        ["placeRunner", place],
        ["hunterMove+scan", hunt],
        ["runnerMove+flare", run],
      ] as const) {
        const hcu = fhevm.computeTransactionHCU(rc!);
        console.log(`      ${name}: HCU ${hcu.globalHCU.toLocaleString()} (depth ${hcu.maxHCUDepth.toLocaleString()}), gas ${rc!.gasUsed.toLocaleString()}`);
        expect(hcu.globalHCU).to.be.lessThan(HCU_GLOBAL_LIMIT);
        expect(hcu.maxHCUDepth).to.be.lessThan(HCU_DEPTH_LIMIT);
      }
    });
  });
});
