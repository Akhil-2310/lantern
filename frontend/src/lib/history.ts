// Reads a game's public event history in block-range chunks (public RPCs cap log ranges).
import { Contract, JsonRpcProvider, type EventLog } from "ethers";
import deployment from "../contracts/deployment.json";
import { LANTERN_ABI, LANTERN_ADDRESS } from "./chain";
import type { RoundOutcome } from "./game";

const RPC = import.meta.env.VITE_SEPOLIA_RPC || "https://ethereum-sepolia-rpc.publicnode.com";
const DEPLOY_BLOCK = Number(import.meta.env.VITE_DEPLOY_BLOCK || (deployment as { deployBlock?: number }).deployBlock || 0);
const CHUNK = 9_000;

export const readProvider = new JsonRpcProvider(RPC, 11155111, { staticNetwork: true });
export const readLantern = new Contract(LANTERN_ADDRESS || "0x0000000000000000000000000000000000000001", LANTERN_ABI, readProvider);

export type History = {
  /** Outcomes published onchain (RoundRevealed). The status is not in the event: rounds that end the game finish it. */
  rounds: RoundOutcome[];
  /** Scan answer handles per round (decryptable by the Hunter only). */
  scans: { round: number; handle: string }[];
};

const cache = new Map<string, { toBlock: number; logs: EventLog[] }>();

async function logsFor(gameId: bigint): Promise<EventLog[]> {
  const k = gameId.toString();
  const latest = await readProvider.getBlockNumber();
  const entry = cache.get(k) ?? { toBlock: Math.max(DEPLOY_BLOCK, latest - 50_000) - 1, logs: [] };
  const filters = [readLantern.filters.RoundRevealed(gameId), readLantern.filters.ScanResult(gameId)];
  for (let from = entry.toBlock + 1; from <= latest; from += CHUNK) {
    const to = Math.min(latest, from + CHUNK - 1);
    for (const f of filters) entry.logs.push(...((await readLantern.queryFilter(f, from, to)) as EventLog[]));
    entry.toBlock = to;
  }
  cache.set(k, entry);
  return entry.logs;
}

export async function loadHistory(gameId: bigint): Promise<History> {
  const logs = await logsFor(gameId);
  const h: History = { rounds: [], scans: [] };
  for (const l of logs) {
    const a = l.args;
    if (l.eventName === "RoundRevealed")
      h.rounds.push({
        round: Number(a.round),
        sighted: a.sighted,
        district: Number(a.district),
        status: 0,
        units: [
          { x: Number(a.ax[0]), y: Number(a.ay[0]) },
          { x: Number(a.ax[1]), y: Number(a.ay[1]) },
        ],
      });
    if (l.eventName === "ScanResult") h.scans.push({ round: Number(a.round), handle: a.inRange });
  }
  return h;
}

/** The Hunter's scan choice per round is encrypted onchain, so the Hunter's browser remembers it. */
export const scanMemory = {
  set(gameId: bigint, round: number, unit: number) {
    localStorage.setItem(`lantern:scan:${LANTERN_ADDRESS}:${gameId}:${round}`, String(unit));
  },
  get(gameId: bigint, round: number): number | null {
    const v = localStorage.getItem(`lantern:scan:${LANTERN_ADDRESS}:${gameId}:${round}`);
    return v === null ? null : Number(v);
  },
};

/** Orders the Hunter sealed this round, so their own screen can show them while the Runner moves. */
export const orderMemory = {
  set(gameId: bigint, round: number, orders: unknown) {
    localStorage.setItem(`lantern:orders:${LANTERN_ADDRESS}:${gameId}:${round}`, JSON.stringify(orders));
  },
  get<T>(gameId: bigint, round: number): T | null {
    const v = localStorage.getItem(`lantern:orders:${LANTERN_ADDRESS}:${gameId}:${round}`);
    return v ? (JSON.parse(v) as T) : null;
  },
};
