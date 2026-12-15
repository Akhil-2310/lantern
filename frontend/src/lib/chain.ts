import { BrowserProvider, Contract, Interface, JsonRpcProvider, type Eip1193Provider, type JsonRpcSigner } from "ethers";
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

/**
 * All reads go through a public Sepolia RPC. Wallet RPCs (MetaMask's) are rate-limited and often
 * fail calls with "missing revert data"; the wallet is only used to sign.
 */
export const publicRpc = new JsonRpcProvider(
  import.meta.env.VITE_SEPOLIA_RPC || "https://ethereum-sepolia-rpc.publicnode.com",
  11155111,
  { staticNetwork: true },
);
export const readToken = new Contract(TOKEN_ADDRESS, TOKEN_ABI, publicRpc);
export const readFaucet = new Contract(FAUCET_ADDRESS, FAUCET_ABI, publicRpc);


export type Wallet = {
  eip1193: Eip1193Provider;
  provider: BrowserProvider;
  signer: JsonRpcSigner;
  address: string;
  lantern: Contract;
  token: Contract;
  faucet: Contract;
};

/** Wrap a connected wallet's EIP-1193 provider (from RainbowKit, or `window.ethereum`) for ethers. */
export async function connectWallet(eip1193: Eip1193Provider | undefined = (window as { ethereum?: Eip1193Provider }).ethereum): Promise<Wallet> {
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

const IFACES = [new Interface(LANTERN_ABI), new Interface(FAUCET_ABI), new Interface(TOKEN_ABI)];

const FRIENDLY: Record<string, string> = {
  CoolingDown: "You already claimed cUSDC. The faucet gives each address 100 cUSDC every 12 hours.",
  ERC7984UnauthorizedSpender: "Lantern isn't allowed to take your stake yet. Click “Allow” in step 3 first.",
  WrongPhase: "This game isn't in the right state for that (it may have started or ended already).",
  NotAPlayer: "This wallet isn't one of the two crews in this game.",
  AlreadySealed: "You've already sealed your orders this round.",
  CannotJoinOwnGame: "You can't join your own game. Open it from a second wallet.",
  DeadlineNotReached: "The move deadline hasn't passed yet.",
  DeadlinePassed: "The move deadline passed. Use “move on” to continue the game.",
  NothingToReveal: "There's no round result waiting to be published.",
};

/** Find raw revert data anywhere in an ethers / EIP-1193 error. */
function revertData(e: unknown): string | null {
  const seen = new Set<unknown>();
  const walk = (v: unknown): string | null => {
    if (!v || typeof v !== "object" || seen.has(v)) return null;
    seen.add(v);
    const d = (v as { data?: unknown }).data;
    if (typeof d === "string" && /^0x[0-9a-f]{8}/i.test(d)) return d;
    for (const k of ["data", "error", "info", "cause", "payload"]) {
      const r = walk((v as Record<string, unknown>)[k]);
      if (r) return r;
    }
    return null;
  };
  return walk(e);
}

/** Turn an ethers / wallet error into one readable line. */
export function errorText(e: unknown): string {
  const err = e as { shortMessage?: string; reason?: string; message?: string; info?: { error?: { message?: string } } };
  const raw = err?.reason || err?.shortMessage || err?.info?.error?.message || err?.message || String(e);
  if (raw === WALLET_RPC_DOWN) return raw;
  if (/user rejected|denied/i.test(raw)) return "You cancelled the request in your wallet.";
  if (isRateLimit(e))
    return "Your wallet's Sepolia RPC is rate-limiting requests (HTTP 429), so the transaction wasn't sent. Wait a few seconds and try again, or switch your wallet to another Sepolia RPC such as https://ethereum-sepolia-rpc.publicnode.com.";
  if (/insufficient funds/i.test(raw + (err?.message ?? ""))) return "Your wallet doesn't have enough Sepolia ETH for gas. Get some from a Sepolia faucet.";
  const data = revertData(e);
  if (data) {
    for (const i of IFACES) {
      try {
        const parsed = i.parseError(data);
        if (parsed) return FRIENDLY[parsed.name] ?? `The contract refused this (${parsed.name}).`;
      } catch {
        /* not this contract's error */
      }
    }
  }
  console.error("Lantern transaction error", e);
  return raw.length > 220 ? raw.slice(0, 220) + "…" : raw;
}

/**
 * Simulate a transaction before asking the wallet to sign it, so a revert shows its real reason
 * instead of the wallet's generic "execution reverted".
 */
export async function send(c: Contract, method: string, ...args: unknown[]) {
  // Simulate on a public RPC: wallet RPCs often strip revert data ("missing revert data").
  const from = await (c.runner as JsonRpcSigner).getAddress();
  const sim = new Contract(await c.getAddress(), c.interface, publicRpc);
  await sim.getFunction(method).staticCall(...args, { from });
  // A seal (or timeout claim) that resolves the round runs the whole round in FHE (~12M gas).
  // Whether yours resolves depends on whether the rival's seal lands first, which can change
  // between the wallet's gas estimate and inclusion, so always leave room for the heavy path.
  // Estimate here too, so the wallet doesn't have to (its RPC is what fails).
  const est: bigint = await sim.getFunction(method).estimateGas(...args, { from });
  const gasLimit = RESOLVING.has(method) ? 16_000_000n : (est * 13n) / 10n;
  // Fees from the public RPC too, and send "unchecked": ethers' normal send polls the wallet's RPC
  // (eth_blockNumber, eth_getTransactionByHash) after signing, and wallet RPCs such as the default
  // Sepolia endpoint in some wallets rate-limit with HTTP 429. We wait for the receipt ourselves.
  const fee = await publicRpc.getFeeData();
  const tip = fee.maxPriorityFeePerGas ?? 1_000_000n;
  const base = (await publicRpc.getBlock("latest"))?.baseFeePerGas ?? 1_000_000_000n;
  const signer = c.runner as JsonRpcSigner;
  const hash = await withRetry(() =>
    signer.sendUncheckedTransaction({
      to: sim.target as string,
      data: c.interface.encodeFunctionData(method, args),
      gasLimit,
      maxPriorityFeePerGas: tip,
      maxFeePerGas: base * 2n + tip,
      type: 2,
    }),
  );
  const rc = await publicRpc.waitForTransaction(hash, 1, 300_000);
  if (!rc || rc.status !== 1) throw new Error("The transaction failed onchain. Try again in a moment.");
  return rc;
}

const RESOLVING = new Set(["sealOrders", "claimTimeout"]);

const isRateLimit = (e: unknown) => /\b429\b|rate.?limit|too many requests/i.test(JSON.stringify(e, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) ?? "");

/**
 * Retry a wallet request that failed because the wallet's own RPC rate-limited it (HTTP 429).
 * The request failed before anything was broadcast, so retrying is safe. The user may see the
 * wallet's confirmation again.
 */
async function withRetry<T>(f: () => Promise<T>, tries = 3): Promise<T> {
  for (let i = 0; ; i++) {
    const started = Date.now();
    try {
      return await f();
    } catch (e) {
      // Some wallets (Rabby, for one) report their own RPC failing, e.g. HTTP 429 on eth_gasPrice,
      // as "user rejected". A rejection faster than anyone could click is that, not the player.
      const instantReject = isRejection(e) && Date.now() - started < 1500;
      if (!isRateLimit(e) && !instantReject) throw e;
      if (i + 1 >= tries) throw instantReject ? new Error(WALLET_RPC_DOWN) : e;
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    }
  }
}

const isRejection = (e: unknown) => (e as { code?: unknown })?.code === "ACTION_REJECTED" || /\b4001\b|user rejected/i.test(String((e as Error)?.message ?? e));

const WALLET_RPC_DOWN =
  "Your wallet refused the request before showing it, which usually means its own Sepolia RPC is rate-limited (HTTP 429). " +
  "In your wallet's network settings, set Sepolia's RPC to https://ethereum-sepolia-rpc.publicnode.com, then try again.";
