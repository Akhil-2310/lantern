// Reads a game's public event history in block-range chunks (public RPCs cap log ranges).
import { Contract, JsonRpcProvider, type EventLog } from "ethers";
import deployment from "../contracts/deployment.json";
import { LANTERN_ABI, LANTERN_ADDRESS } from "./chain";
import type { Pos } from "./game";

const RPC = import.meta.env.VITE_SEPOLIA_RPC || "https://ethereum-sepolia-rpc.publicnode.com";
const DEPLOY_BLOCK = Number(import.meta.env.VITE_DEPLOY_BLOCK || (deployment as { deployBlock?: number }).deployBlock || 0);
const CHUNK = 9_000;

export const readProvider = new JsonRpcProvider(RPC, 11155111, { staticNetwork: true });
export const readLantern = new Contract(LANTERN_ADDRESS, LANTERN_ABI, readProvider);

export type History = {
  sightings: { round: number; sighted: boolean; district: number }[];
  hunterMoves: { round: number; agents: [Pos, Pos]; scanAgent: number }[];
  scans: { round: number; agent: number; handle: string }[];
};

const cache = new Map<string, { toBlock: number; logs: EventLog[] }>();

async function logsFor(gameId: bigint): Promise<EventLog[]> {
  const key = gameId.toString();
  const latest = await readProvider.getBlockNumber();
  const entry = cache.get(key) ?? { toBlock: Math.max(DEPLOY_BLOCK, latest - 50_000) - 1, logs: [] };
  const filters = [
    readLantern.filters.Sighting(gameId),
    readLantern.filters.HunterMoved(gameId),
    readLantern.filters.ScanResult(gameId),
  ];
  for (let from = entry.toBlock + 1; from <= latest; from += CHUNK) {
    const to = Math.min(latest, from + CHUNK - 1);
    for (const f of filters) {
      const logs = (await readLantern.queryFilter(f, from, to)) as EventLog[];
      entry.logs.push(...logs);
    }
    entry.toBlock = to;
  }
  cache.set(key, entry);
  return entry.logs;
}

export async function loadHistory(gameId: bigint): Promise<History> {
  const logs = await logsFor(gameId);
  const h: History = { sightings: [], hunterMoves: [], scans: [] };
  for (const l of logs) {
    const a = l.args;
    if (l.eventName === "Sighting") h.sightings.push({ round: Number(a.round), sighted: a.sighted, district: Number(a.district) });
    if (l.eventName === "HunterMoved")
      h.hunterMoves.push({
        round: Number(a.round),
        agents: [
          { x: Number(a.ax[0]), y: Number(a.ay[0]) },
          { x: Number(a.ax[1]), y: Number(a.ay[1]) },
        ],
        scanAgent: Number(a.scanAgent),
      });
    if (l.eventName === "ScanResult") h.scans.push({ round: Number(a.round), agent: Number(a.agent), handle: a.inRange });
  }
  return h;
}
