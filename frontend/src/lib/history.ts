// Reads a game's public round outcomes from events, in block-range chunks (public RPCs cap log
// ranges), and keeps each player's own decrypted reports in localStorage (the contract only keeps
// the latest report, so the history of what you learned lives in your browser).
import { Contract, JsonRpcProvider, type EventLog } from "ethers";
import deployment from "../contracts/deployment.json";
import { LANTERN_ABI, LANTERN_ADDRESS } from "./chain";
import type { Report } from "./engine";

const RPC = import.meta.env.VITE_SEPOLIA_RPC || "https://ethereum-sepolia-rpc.publicnode.com";
const DEPLOY_BLOCK = Number(import.meta.env.VITE_DEPLOY_BLOCK || (deployment as { deployBlock?: number }).deployBlock || 0);
const CHUNK = 9_000;

export const readProvider = new JsonRpcProvider(RPC, 11155111, { staticNetwork: true });
export const readLantern = new Contract(LANTERN_ADDRESS || "0x0000000000000000000000000000000000000001", LANTERN_ABI, readProvider);
// Event logs go to an RPC that allows wide block ranges: keyed RPCs on free plans often cap
// eth_getLogs to a handful of blocks (Alchemy's free tier allows 10).
const LOGS_RPC = import.meta.env.VITE_LOGS_RPC || "https://ethereum-sepolia-rpc.publicnode.com";
const logLantern = new Contract(readLantern.target, LANTERN_ABI, new JsonRpcProvider(LOGS_RPC, 11155111, { staticNetwork: true }));

export type Revealed = { round: number; status: number; beacon: number };

const cache = new Map<string, { toBlock: number; logs: EventLog[] }>();

/** Every verified round outcome published so far for `gameId`. */
export async function revealedRounds(gameId: bigint): Promise<Revealed[]> {
  const k = gameId.toString();
  const latest = await readProvider.getBlockNumber();
  const entry = cache.get(k) ?? { toBlock: Math.max(DEPLOY_BLOCK, latest - 50_000) - 1, logs: [] };
  for (let from = entry.toBlock + 1; from <= latest; from += CHUNK) {
    const to = Math.min(latest, from + CHUNK - 1);
    const logs = (await logLantern.queryFilter(logLantern.filters.RoundRevealed(gameId), from, to)) as EventLog[];
    entry.logs.push(...logs);
    entry.toBlock = to;
  }
  cache.set(k, entry);
  return entry.logs.map((l) => ({ round: Number(l.args.round), status: Number(l.args.status), beacon: Number(l.args.beacon) }));
}

// ------------------------------------------------------------------ private memory (this browser only)

type Memory = { reports: Record<number, Report>; actions: Record<number, number> };
const memKey = (gameId: bigint, who: string) => `lantern.v3.${LANTERN_ADDRESS}.${gameId}.${who.toLowerCase()}`;

export function loadMemory(gameId: bigint, who: string): Memory {
  try {
    return JSON.parse(localStorage.getItem(memKey(gameId, who)) || "") as Memory;
  } catch {
    return { reports: {}, actions: {} };
  }
}

export function saveMemory(gameId: bigint, who: string, m: Memory) {
  localStorage.setItem(memKey(gameId, who), JSON.stringify(m));
}
