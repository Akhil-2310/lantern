/**
 * End-to-end check on Sepolia: plays one full Lantern game against the deployed contracts.
 *
 *   npx hardhat run --network sepolia scripts/play-sepolia.ts
 *
 * Crew 0 is the deployer (PRIVATE_KEY). Crew 1 is a fresh throwaway wallet funded with a little
 * Sepolia ETH by the deployer. Both claim cUSDC from the faucet, approve the game, and stake.
 * Crew 0 follows the distance-to-treasure readings in its private, user-decrypted report, digs the
 * treasure up and carries it home; crew 1 holds at its camp. Every round's outcome goes through public
 * decryption with KMS proofs, and the finished game's replay is verified onchain.
 */
import { FhevmType } from "@fhevm/hardhat-plugin";
import { deployments, ethers, fhevm } from "hardhat";
import type { Signer } from "ethers";

const CUSDC = "0x7c5BF43B851c1dff1a4feE8dB225b87f2C223639";
// Sepolia's base fee is ~0.001 gwei; cap fees so a nearly empty test wallet can still send.
const FEES = { maxFeePerGas: 20_000_000n, maxPriorityFeePerGas: 1_000_000n };
type Pos = { x: number; y: number };
const HOME: [Pos, Pos] = [
  { x: 0, y: 6 },
  { x: 6, y: 0 },
];
const SPOTS: Pos[] = [3, 2, 3, 4, 3].map((x, i) => ({ x, y: [2, 3, 3, 3, 4][i] }));
const dist = (a: Pos, b: Pos) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
const isStreet = (p: Pos) =>
  p.x >= 0 && p.y >= 0 && p.x < 7 && p.y < 7 && (!(p.x % 2 === 1 && p.y % 2 === 1) || (p.x === 3 && p.y === 3));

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

const t0 = Date.now();
const log = (...a: unknown[]) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(4)}s]`, ...a);

async function retry<T>(fn: () => Promise<T>, label: string, tries = 8): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries) throw e;
      log(`  ${label} not ready (${(e as Error).message.slice(0, 80)}), retry ${i}`);
      await new Promise((r) => setTimeout(r, 5000 * i));
    }
  }
}

/** Public RPCs are load-balanced and can serve a block behind: wait until a read catches up. */
async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, label: string): Promise<T> {
  for (let i = 0; i < 30; i++) {
    const v = await read();
    if (ok(v)) return v;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function main() {
  await fhevm.initializeCLIApi();
  const [p0] = await ethers.getSigners();
  const addr = (await deployments.get("Lantern")).address;
  const faucetAddr = (await deployments.get("LanternFaucet")).address;
  const game = await ethers.getContractAt("Lantern", addr);
  const faucet = await ethers.getContractAt("LanternFaucet", faucetAddr);
  const token = await ethers.getContractAt("MockConfidentialUSDC", CUSDC);

  // Crew 1: reuse a saved throwaway wallet (CREW1_KEY_FILE) or make a fresh one funded by crew 0.
  const fs = require("fs");
  const keyFile = process.env.CREW1_KEY_FILE;
  const w1 = (keyFile && fs.existsSync(keyFile) ? new ethers.Wallet(fs.readFileSync(keyFile, "utf8").trim()) : ethers.Wallet.createRandom()).connect(ethers.provider);
  if (keyFile && !fs.existsSync(keyFile)) fs.writeFileSync(keyFile, w1.privateKey); // to recover leftover test ETH
  log("crew 0:", p0.address, " crew 1 (throwaway):", w1.address);
  const fund = ethers.parseEther(process.env.FUND ?? "0.002");
  if ((await ethers.provider.getBalance(w1.address)) < fund)
    await (await p0.sendTransaction({ to: w1.address, value: fund, gasLimit: 300_000, ...FEES })).wait();
  const signers: [Signer, Signer] = [p0, w1];

  const expiry = Math.floor(Date.now() / 1000) + 30 * 24 * 3600;
  for (const [i, s] of signers.entries()) {
    const a = await s.getAddress();
    if (Number(await faucet.nextClaimAt(a)) <= Math.floor(Date.now() / 1000)) {
      await (await faucet.connect(s).claim(FEES)).wait();
      log(`crew ${i} claimed cUSDC from the faucet`);
    } else log(`crew ${i} faucet on cooldown (already has cUSDC)`);
    if (!(await token.isOperator(a, addr))) await (await token.connect(s).setOperator(addr, expiry, FEES)).wait();
  }

  // Tidy up open games this wallet left behind in earlier runs (refunds the stake).
  for (let i = 1n; i <= (await game.gameCount()); i++) {
    const g = await game.getGame(i);
    if (Number(g.phase) === 1 && g.crew0.toLowerCase() === p0.address.toLowerCase()) {
      await (await game.connect(p0).cancelGame(i, FEES)).wait();
      log(`cancelled leftover open game #${i}`);
    }
  }
  const created = await (await game.connect(p0).createGame(FEES)).wait();
  const ev = created!.logs.map((l) => game.interface.parseLog(l)).find((e) => e?.name === "GameCreated");
  const id: bigint = ev!.args.gameId;
  log(`created game #${id}`);
  await (await game.connect(w1).joinGame(id, FEES)).wait();
  await until(() => game.getGame(id), (v) => Number(v.phase) === 2, "game to start");
  log(`crew 1 joined: stakes in, treasure buried by onchain randomness`);

  async function pending() {
    const g = await game.getGame(id);
    if (!g.revealPending) return { clear: "0x", proof: "0x", status: 0, beacon: 0 };
    const h = [...(await game.getPendingHandles(id))];
    const r = await retry(() => fhevm.publicDecrypt(h), "public decrypt");
    return { clear: r.abiEncodedClearValues, proof: r.decryptionProof, status: Number(r.clearValues[h[0]]), beacon: Number(r.clearValues[h[1]]) };
  }

  async function report(crew: number) {
    const h = await game.getReportHandles(id, crew);
    const s = signers[crew] as never;
    const x = Number(await retry(() => fhevm.userDecryptEuint(FhevmType.euint8, h[0], addr, s), "user decrypt"));
    const y = Number(await retry(() => fhevm.userDecryptEuint(FhevmType.euint8, h[1], addr, s), "user decrypt"));
    const carrying = await retry(() => fhevm.userDecryptEbool(h[2], addr, s), "user decrypt");
    const chest = Number(await retry(() => fhevm.userDecryptEuint(FhevmType.euint8, h[7], addr, s), "user decrypt"));
    const near = Number(await retry(() => fhevm.userDecryptEuint(FhevmType.euint8, h[12], addr, s), "user decrypt"));
    const scan = Number(await retry(() => fhevm.userDecryptEuint(FhevmType.euint8, h[6], addr, s), "user decrypt"));
    return { pos: { x, y }, carrying, chest, near, scan };
  }

  async function seal(crew: number, to: Pos, action = 0) {
    const s = signers[crew];
    const rev = await pending();
    const enc = await retry(
      async () => fhevm.createEncryptedInput(addr, await s.getAddress()).add8(to.x).add8(to.y).add8(action).encrypt(),
      "encrypt",
    );
    const tx = await game.connect(s).sealOrders(id, enc.handles[0], enc.handles[1], enc.handles[2], enc.inputProof, rev.clear, rev.proof, { gasLimit: 16_000_000, ...FEES });
    const rc = await tx.wait();
    return { rev, gas: rc!.gasUsed };
  }

  let me = HOME[0];
  let carrying = false;
  const start = await report(0);
  const readings = [{ pos: start.pos, near: start.near }];
  log(`crew 0 private report: the treasure is ${start.near} steps away`);
  for (let round = 1; round <= 10; round++) {
    const left = SPOTS.filter((sp) => readings.every((r) => dist(r.pos, sp) === r.near));
    const goal = carrying ? HOME[0] : left.reduce((a, b) => (dist(me, b) < dist(me, a) ? b : a));
    const to = stepToward(me, goal, carrying ? 1 : 2);
    const a = await seal(0, to, round === 1 ? 1 : 0); // scan in round 1
    if (a.rev.status) break;
    await until(() => game.getGame(id), (v) => v.sealed0 && !v.revealPending, "crew 0 seal");
    const b = await seal(1, HOME[1]);
    log(`round ${round}: crew 0 -> (${to.x},${to.y}); seal gas ${a.gas} / resolving seal gas ${b.gas}`);
    const g = await until(() => game.getGame(id), (v) => v.revealPending && Number(v.round) === round, "round to resolve");
    const out = await pending();
    log(`  public outcome: status=${out.status} beacon=${out.beacon} (revealPending=${g.revealPending})`);
    const r = await report(0);
    log(`  crew 0 private report: at (${r.pos.x},${r.pos.y}) carrying=${r.carrying} dig=${r.chest} near=${r.near}${r.scan ? ` scan: rival ${r.scan - 1} steps away` : ""}`);
    me = r.pos;
    readings.push({ pos: r.pos, near: r.near });
    carrying = r.carrying;
    if (out.status) {
      await (await game.connect(p0).revealRound(id, out.clear, out.proof, FEES)).wait();
      log(`  published the final outcome`);
      break;
    }
  }

  const g = await until(() => game.getGame(id), (v) => Number(v.phase) === 3, "game to finish").catch(() => game.getGame(id));
  log(`game over: phase=${g.phase} endReason=${g.endReason} winner=${g.winner}`);

  const r = await game.getReplayHandles(id);
  const all = [...new Set<string>([...r.x0, ...r.y0, ...r.x1, ...r.y1, ...r.rolls0, ...r.rolls1, ...r.holders, r.treasureX, r.treasureY])];
  // Decrypt in batches of 10: the relayer is much faster with small requests; each batch has its own proof.
  const chunks: string[][] = [];
  for (let i = 0; i < all.length; i += 10) chunks.push(all.slice(i, i + 10));
  const parts = await Promise.all(chunks.map((c) => retry(() => fhevm.publicDecrypt(c), "replay decrypt")));
  const values: Record<string, unknown> = Object.assign({}, ...parts.map((p) => p.clearValues));
  const trail = r.x0.map((h: string, i: number) => `(${values[h]},${values[r.y0[i]]})`).join(" ");
  log(`replay: crew 0 trail ${trail}; treasure buried at (${values[r.treasureX]},${values[r.treasureY]})`);
  const oks = await Promise.all(parts.map((p, i) => game.verifyReplay(chunks[i], p.abiEncodedClearValues, p.decryptionProof)));
  log(`replay verified onchain: ${oks.every(Boolean)}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
