// Copies contract ABIs (and Sepolia addresses, when deployed) into the frontend.
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const out = path.join(root, "frontend/src/contracts");
fs.mkdirSync(out, { recursive: true });

/** Zama's confidential test USDC on Sepolia. */
const SEPOLIA_CUSDC = "0x7c5BF43B851c1dff1a4feE8dB225b87f2C223639";

const abi = (file, name = file) =>
  JSON.parse(fs.readFileSync(path.join(root, `artifacts/contracts/${file}.sol/${name}.json`), "utf8")).abi;
const deployment = (name) => {
  const f = path.join(root, `deployments/sepolia/${name}.json`);
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null;
};

const lantern = deployment("Lantern");
const faucet = deployment("LanternFaucet");
const data = {
  deployBlock: lantern?.receipt?.blockNumber ?? 0,
  lantern: { address: lantern?.address ?? "", abi: abi("Lantern") },
  faucet: { address: faucet?.address ?? "", abi: abi("LanternFaucet") },
  // Same interface as Zama's cUSDCMock (OpenZeppelin ERC7984ERC20Wrapper).
  token: { address: SEPOLIA_CUSDC, abi: abi("mocks/MockConfidentialUSDC", "MockConfidentialUSDC") },
};
fs.writeFileSync(path.join(out, "deployment.json"), JSON.stringify(data, null, 2));
console.log(`Synced ABIs. Lantern=${data.lantern.address || "(not deployed)"} Faucet=${data.faucet.address || "(not deployed)"} cUSDC=${data.token.address}`);
