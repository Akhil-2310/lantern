// Thin wrapper around Zama's relayer SDK: encryption of player inputs, private (user) decryption of
// the player's own state, and public decryption (with KMS proof) of values the rules make public.
import { createInstance, initSDK, SepoliaConfig, type FhevmInstance } from "@zama-fhe/relayer-sdk/web";
import type { JsonRpcSigner } from "ethers";

const RPC = import.meta.env.VITE_SEPOLIA_RPC || "https://ethereum-sepolia-rpc.publicnode.com";
let instancePromise: Promise<FhevmInstance> | null = null;

/** Zama SDK instance. It needs no wallet, so the app starts it on page load (WASM + network keys). */
export function getFhe(): Promise<FhevmInstance> {
  if (!instancePromise) {
    instancePromise = (async () => {
      await initSDK();
      return createInstance({ ...SepoliaConfig, network: RPC });
    })();
    instancePromise.catch(() => (instancePromise = null));
  }
  return instancePromise;
}

export const ZERO_HANDLE = "0x" + "0".repeat(64);

// ------------------------------------------------------------------ user decryption

type Session = {
  user: string;
  contracts: string[];
  publicKey: string;
  privateKey: string;
  signature: string;
  start: number;
  days: number;
};
let session: Session | null = null;

/** One wallet signature per browser session authorises decrypting your own values for 1 day. */
async function getSession(fhe: FhevmInstance, signer: JsonRpcSigner, contracts: string[]): Promise<Session> {
  const user = await signer.getAddress();
  const key = contracts.map((c) => c.toLowerCase()).sort().join(",");
  if (session && session.user === user && session.contracts.map((c) => c.toLowerCase()).sort().join(",") === key) {
    return session;
  }
  const kp = fhe.generateKeypair();
  const start = Math.floor(Date.now() / 1000);
  const days = 1;
  const eip712 = fhe.createEIP712(kp.publicKey, contracts, start, days);
  const signature = await signer.signTypedData(
    eip712.domain as Record<string, unknown>,
    { UserDecryptRequestVerification: [...eip712.types.UserDecryptRequestVerification] },
    eip712.message as unknown as Record<string, unknown>,
  );
  session = { user, contracts, publicKey: kp.publicKey, privateKey: kp.privateKey, signature, start, days };
  return session;
}

export function hasDecryptSession(user?: string) {
  return !!session && (!user || session.user.toLowerCase() === user.toLowerCase());
}

/** Decrypt handles the connected player is allowed to read. Returns cleartexts keyed by handle. */
export async function userDecrypt(
  fhe: FhevmInstance,
  signer: JsonRpcSigner,
  pairs: { handle: string; contract: string }[],
  contracts: string[],
): Promise<Record<string, bigint | boolean>> {
  const live = pairs.filter((p) => p.handle !== ZERO_HANDLE);
  if (live.length === 0) return {};
  const s = await getSession(fhe, signer, contracts);
  const res = await fhe.userDecrypt(
    live.map((p) => ({ handle: p.handle, contractAddress: p.contract })),
    s.privateKey,
    s.publicKey,
    s.signature.replace("0x", ""),
    s.contracts,
    s.user,
    s.start,
    s.days,
  );
  return res as Record<string, bigint | boolean>;
}

// ------------------------------------------------------------------ public decryption

export async function publicDecrypt(fhe: FhevmInstance, handles: string[]) {
  const r = await fhe.publicDecrypt(handles);
  return {
    values: r.clearValues as Record<string, bigint | boolean | string>,
    cleartexts: r.abiEncodedClearValues as string,
    proof: r.decryptionProof as string,
  };
}
