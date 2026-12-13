// Copies contract ABIs (and Sepolia addresses, when deployed) into the frontend.
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const out = path.join(root, "frontend/src/contracts");
fs.mkdirSync(out, { recursive: true });

const abi = (name) => JSON.parse(fs.readFileSync(path.join(root, `artifacts/contracts/${name}.sol/${name}.json`), "utf8")).abi;
const addr = (name) => {
  const f = path.join(root, `deployments/sepolia/${name}.json`);
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")).address : "";
};

const deployBlock = (() => {
  const f = path.join(root, "deployments/sepolia/Lantern.json");
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")).receipt?.blockNumber ?? 0 : 0;
})();

const data = {
  deployBlock,
  lantern: { address: addr("Lantern"), abi: abi("Lantern") },
  token: { address: addr("LanternToken"), abi: abi("LanternToken") },
};
fs.writeFileSync(path.join(out, "deployment.json"), JSON.stringify(data, null, 2));
console.log(`Synced ABIs. Lantern=${data.lantern.address || "(not deployed)"} Token=${data.token.address || "(not deployed)"}`);
