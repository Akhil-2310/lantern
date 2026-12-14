import { BrowserProvider, Contract, type Eip1193Provider, type JsonRpcSigner } from "ethers";
import deployment from "../contracts/deployment.json";

export const SEPOLIA_CHAIN_ID = 11155111n;
export const LANTERN_ADDRESS: string = import.meta.env.VITE_LANTERN_ADDRESS || deployment.lantern.address;
export const FAUCET_ADDRESS: string = import.meta.env.VITE_FAUCET_ADDRESS || deployment.faucet.address;
/** Zama's confidential test USDC (cUSDCMock) on Sepolia. */
export const TOKEN_ADDRESS: string = import.meta.env.VITE_TOKEN_ADDRESS || deployment.token.address;
export const LANTERN_ABI = deployment.lantern.abi;
export const FAUCET_ABI = deployment.faucet.abi;
export const TOKEN_ABI = deployment.token.abi;
export const DEPLOYED = !!LANTERN_ADDRESS;

declare global {
  interface Window {
    ethereum?: Eip1193Provider & { on?: (e: string, cb: (...a: unknown[]) => void) => void };
  }
}

export type Wallet = {
  eip1193: Eip1193Provider;
  provider: BrowserProvider;
  signer: JsonRpcSigner;
  address: string;
  lantern: Contract;
  token: Contract;
  faucet: Contract;
};

export async function connectWallet(): Promise<Wallet> {
  const eip1193 = window.ethereum;
  if (!eip1193) throw new Error("No browser wallet found. Install MetaMask (or another EVM wallet) to play.");
  await eip1193.request({ method: "eth_requestAccounts" });
  await ensureSepolia(eip1193);
  const provider = new BrowserProvider(eip1193);
  const signer = await provider.getSigner();
  const address = await signer.getAddress();
  return {
    eip1193,
    provider,
    signer,
    address,
    lantern: new Contract(LANTERN_ADDRESS, LANTERN_ABI, signer),
    token: new Contract(TOKEN_ADDRESS, TOKEN_ABI, signer),
    faucet: new Contract(FAUCET_ADDRESS, FAUCET_ABI, signer),
  };
}

async function ensureSepolia(eip1193: Eip1193Provider) {
  const hex = (await eip1193.request({ method: "eth_chainId" })) as string;
  if (BigInt(hex) === SEPOLIA_CHAIN_ID) return;
  try {
    await eip1193.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0xaa36a7" }] });
  } catch {
    throw new Error("Please switch your wallet to the Sepolia test network.");
  }
}

export function shortAddr(a?: string) {
  return a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "";
}

/** cUSDC has 6 decimals. */
export function formatUsdc(v: bigint) {
  const whole = v / 1_000_000n;
  const frac = Number(v % 1_000_000n) / 1_000_000;
  return frac ? (Number(whole) + frac).toFixed(2) : whole.toString();
}

/** Turn an ethers / wallet error into one readable line. */
export function errorText(e: unknown): string {
  const err = e as { shortMessage?: string; reason?: string; message?: string; info?: { error?: { message?: string } } };
  const raw = err?.reason || err?.shortMessage || err?.info?.error?.message || err?.message || String(e);
  if (/user rejected|denied/i.test(raw)) return "You cancelled the request in your wallet.";
  if (/CoolingDown/i.test(raw)) return "The faucet is cooling down for your address (one claim every 12 hours).";
  return raw.length > 220 ? raw.slice(0, 220) + "…" : raw;
}
