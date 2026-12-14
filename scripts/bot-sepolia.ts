/**
 * A simple onchain opponent for demos: joins (or continues) a Lantern game on Sepolia as Blue Jay
 * with the PRIVATE_KEY wallet, and holds at its hideout every round, publishing each round's
 * outcome with its KMS proof. Lets one person play a full onchain game from the browser.
 *
 *   GAME=<id> npx hardhat run --network sepolia scripts/bot-sepolia.ts
 */
import { ethers, fhevm } from "hardhat";
const ID = BigInt(process.env.GAME!);
const L = "0x9273fb1635BA7DD000D1A58Eb55Cfa92906de5b0";
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
async function main() {
  await fhevm.initializeCLIApi();
  const [me] = await ethers.getSigners();
  const g0 = await ethers.getContractAt("Lantern", L);
  let g = await g0.getGame(ID);
  if (Number(g.phase) === 1) { await (await g0.joinGame(ID)).wait(); log("joined game", ID); }
  for (let i = 0; i < 400; i++) {
    g = await g0.getGame(ID);
    if (Number(g.phase) === 3) { log("game finished, reason", g.endReason); return; }
    const mineSealed = g.sealed1 && !g.revealPending;
    if (Number(g.phase) === 2 && !mineSealed) {
      let clear = "0x", proof = "0x";
      if (g.revealPending) {
        const h = [...(await g0.getPendingHandles(ID))];
        const r = await fhevm.publicDecrypt(h);
        clear = r.abiEncodedClearValues; proof = r.decryptionProof;
        log("round", g.round, "outcome status", r.clearValues[h[0]], "beacon", r.clearValues[h[1]]);
      }
      const enc = await fhevm.createEncryptedInput(L, me.address).add8(6).add8(0).add8(0).encrypt();
      try {
        await (await g0.sealOrders(ID, enc.handles[0], enc.handles[1], enc.handles[2], enc.inputProof, clear, proof, { gasLimit: 16_000_000 })).wait();
        log("Blue Jay sealed (hold at hideout)");
      } catch (e: any) { log("seal failed", e.shortMessage ?? e.message?.slice(0, 120)); }
    }
    await new Promise((r) => setTimeout(r, 6000));
  }
}
main();
