// Board rules mirrored from Lantern.sol (kept in sync with the contract constants).
export const SIZE = 8;
export const RUNNER_SPEED = 2;
export const SCAN_RANGE = 2;
export const MAX_ROUNDS = 15;
export const STAKE = 50;
export const FLARE_COST = 20;
export const SCAN_COST = 10;
export const NO_SCAN = 255;
export const HQ: Pos[] = [
  { x: 3, y: 4 },
  { x: 4, y: 3 },
];

export type Pos = { x: number; y: number };

export const Phase = { None: 0, Open: 1, RunnerPlace: 2, HunterTurn: 3, RunnerTurn: 4, Finished: 5 } as const;
export const EndReason = { None: 0, Escaped: 1, Caught: 2, OutOfTime: 3, Timeout: 4, Cancelled: 5 } as const;

export const DISTRICTS = [
  { name: "Docks", color: "#3b82f6" },
  { name: "Uptown", color: "#a855f7" },
  { name: "Market", color: "#f59e0b" },
  { name: "Old Town", color: "#10b981" },
];

export const END_TEXT: Record<number, string> = {
  [EndReason.Escaped]: "The Runner slipped out of the city with the loot.",
  [EndReason.Caught]: "An agent cornered the Runner.",
  [EndReason.OutOfTime]: "Dawn broke: the city locked down and the Runner ran out of time.",
  [EndReason.Timeout]: "A player ran out the clock.",
  [EndReason.Cancelled]: "The game was cancelled before anyone joined.",
};

export const isBuilding = (p: Pos) => p.x % 2 === 1 && p.y % 2 === 1;
export const inBounds = (p: Pos) => p.x >= 0 && p.y >= 0 && p.x < SIZE && p.y < SIZE;
export const isStreet = (p: Pos) => inBounds(p) && !isBuilding(p);
export const dist = (a: Pos, b: Pos) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
export const districtOf = (p: Pos) => (p.x >= 4 ? 1 : 0) + (p.y >= 4 ? 2 : 0);
export const same = (a?: Pos | null, b?: Pos | null) => !!a && !!b && a.x === b.x && a.y === b.y;
export const cellName = (p: Pos) => `${"ABCDEFGH"[p.x]}${p.y + 1}`;

export type GameState = {
  id: bigint;
  runner: string;
  hunter: string;
  creator: string;
  phase: number;
  round: number;
  deadline: number;
  agents: [Pos, Pos];
  runnerRevealPending: boolean;
  hunterRevealPending: boolean;
  lastSighted: boolean;
  lastDistrict: number;
  lastSightingRound: number;
  winner: string;
  endReason: number;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function parseGame(id: bigint, v: any): GameState {
  return {
    id,
    runner: v.runner,
    hunter: v.hunter,
    creator: v.creator,
    phase: Number(v.phase),
    round: Number(v.round),
    deadline: Number(v.deadline),
    agents: [
      { x: Number(v.ax[0]), y: Number(v.ay[0]) },
      { x: Number(v.ax[1]), y: Number(v.ay[1]) },
    ],
    runnerRevealPending: v.runnerRevealPending,
    hunterRevealPending: v.hunterRevealPending,
    lastSighted: v.lastSighted,
    lastDistrict: Number(v.lastDistrict),
    lastSightingRound: Number(v.lastSightingRound),
    winner: v.winner,
    endReason: Number(v.endReason),
  };
}

/**
 * Hunter's deduction aid: cells where the Runner could be, given every public clue so far.
 * Starts from all streets far enough from HQ, grows by the Runner's speed each round, is cut down
 * by negative scans, and is narrowed to the district of a sighting (flares make that a bluff risk,
 * so sightings only narrow the set when the Hunter chooses to trust them).
 */
export function possibleCells(
  rounds: number,
  clues: { round: number; kind: "sighting" | "scanNo" | "scanYes"; district?: number; at?: Pos }[],
  agentsByRound: Record<number, [Pos, Pos]>,
  trustSightings: boolean,
): Set<string> {
  const key = (p: Pos) => `${p.x},${p.y}`;
  let set = new Set<string>();
  for (let x = 0; x < SIZE; x++)
    for (let y = 0; y < SIZE; y++) {
      const p = { x, y };
      if (isStreet(p) && HQ.every((h) => dist(p, h) >= 3)) set.add(key(p));
    }
  for (let r = 1; r <= rounds; r++) {
    // Runner moved during round r (from round 1 on).
    const grown = new Set<string>();
    for (const k of set) {
      const [x, y] = k.split(",").map(Number);
      for (let dx = -RUNNER_SPEED; dx <= RUNNER_SPEED; dx++)
        for (let dy = -RUNNER_SPEED; dy <= RUNNER_SPEED; dy++) {
          const p = { x: x + dx, y: y + dy };
          if (isStreet(p)) grown.add(key(p));
        }
    }
    set = r === 1 ? set : grown;
    const agents = agentsByRound[r];
    for (const c of clues.filter((c) => c.round === r)) {
      if (c.kind === "sighting" && trustSightings && c.district !== undefined) {
        set = new Set([...set].filter((k) => districtOf(toPos(k)) === c.district));
      }
      if (c.kind === "scanNo" && c.at) set = new Set([...set].filter((k) => dist(toPos(k), c.at!) > SCAN_RANGE));
      if (c.kind === "scanYes" && c.at) set = new Set([...set].filter((k) => dist(toPos(k), c.at!) <= SCAN_RANGE));
    }
    if (agents) set = new Set([...set].filter((k) => !agents.some((a) => key(a) === k)));
  }
  return set;
}

export const toPos = (k: string): Pos => {
  const [x, y] = k.split(",").map(Number);
  return { x, y };
};
