// Board rules mirrored from Lantern.sol (kept in sync with the contract constants).
export const SIZE = 8;
export const RUNNER_SPEED = 2;
export const UNIT_SPEED = 1;
export const SCAN_RANGE = 2;
export const MAX_ROUNDS = 15;
export const STAKE = 10; // cUSDC
export const FLARE_COST = 2; // cUSDC
export const SCAN_COST = 1; // cUSDC
export const NO_SCAN = 255;
export const HQ: Pos[] = [
  { x: 3, y: 4 },
  { x: 4, y: 3 },
];

export type Pos = { x: number; y: number };

export const Phase = { None: 0, Open: 1, RunnerPlace: 2, HunterTurn: 3, RunnerTurn: 4, Finished: 5 } as const;
export const EndReason = { None: 0, Escaped: 1, Caught: 2, OutOfTime: 3, Timeout: 4, Cancelled: 5 } as const;
export const Status = { Running: 0, Escaped: 1, Caught: 2 } as const;

export const DISTRICTS = [
  { name: "Docks", color: "#1C9AA8" },
  { name: "Uptown", color: "#7A5CFA" },
  { name: "Market", color: "#F0A202" },
  { name: "Old Town", color: "#E2583E" },
];

export const END_TEXT: Record<number, string> = {
  [EndReason.Escaped]: "The Runner slipped out of the city with the loot.",
  [EndReason.Caught]: "A police unit boxed the Runner in. Busted.",
  [EndReason.OutOfTime]: "The sun went down and the city locked down. The Runner ran out of time.",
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
export const key = (p: Pos) => `${p.x},${p.y}`;
export const toPos = (k: string): Pos => {
  const [x, y] = k.split(",").map(Number);
  return { x, y };
};
export const streets = (): Pos[] => {
  const out: Pos[] = [];
  for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) if (isStreet({ x, y })) out.push({ x, y });
  return out;
};
export const validStart = (p: Pos) => isStreet(p) && HQ.every((h) => dist(p, h) >= 3);

export type GameState = {
  id: bigint;
  runner: string;
  hunter: string;
  creator: string;
  phase: number;
  round: number;
  deadline: number;
  units: [Pos, Pos];
  revealPending: boolean;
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
    units: [
      { x: Number(v.ax[0]), y: Number(v.ay[0]) },
      { x: Number(v.ax[1]), y: Number(v.ay[1]) },
    ],
    revealPending: v.revealPending,
    lastSighted: v.lastSighted,
    lastDistrict: Number(v.lastDistrict),
    lastSightingRound: Number(v.lastSightingRound),
    winner: v.winner,
    endReason: Number(v.endReason),
  };
}

/** The verified public outcome of one round. */
export type RoundOutcome = { round: number; sighted: boolean; district: number; status: number; units: [Pos, Pos] };

export type Clue = { round: number; kind: "scanYes" | "scanNo"; at: Pos };

/**
 * Hunter's deduction aid: the cells where the Runner could be, given every public clue.
 * Starts from every valid start cell, then for each resolved round: the Runner moved up to 2
 * cells, is not on a unit's cell (no capture was reported), matches the scan answer and, if the
 * Hunter trusts sightings, is in the sighted district (a flare can make that a lie).
 */
export function possibleCells(outcomes: RoundOutcome[], clues: Clue[], trustSightings: boolean): Set<string> {
  let set = new Set(streets().filter(validStart).map(key));
  for (const o of [...outcomes].sort((a, b) => a.round - b.round)) {
    const grown = new Set<string>();
    for (const k of set) {
      const c = toPos(k);
      for (let dx = -RUNNER_SPEED; dx <= RUNNER_SPEED; dx++)
        for (let dy = -RUNNER_SPEED; dy <= RUNNER_SPEED; dy++) {
          const p = { x: c.x + dx, y: c.y + dy };
          if (isStreet(p)) grown.add(key(p));
        }
    }
    set = new Set([...grown].filter((k) => !o.units.some((u) => key(u) === k)));
    if (o.sighted && trustSightings) set = new Set([...set].filter((k) => districtOf(toPos(k)) === o.district));
    for (const c of clues.filter((c) => c.round === o.round)) {
      set = new Set([...set].filter((k) => (dist(toPos(k), c.at) <= SCAN_RANGE) === (c.kind === "scanYes")));
    }
  }
  return set;
}
