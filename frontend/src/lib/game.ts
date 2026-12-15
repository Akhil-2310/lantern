// Lantern rules, mirrored from contracts/Lantern.sol. Used by the 3D city, the deduction aid,
// the on-chain game screen and the offline practice engine.

export const SIZE = 7;
export const MAX_ROUNDS = 10;
export const SPEED = 2;
export const CARRY_SPEED = 1;
export const SIGHT = 2;
export const DECOYS = 2;
export const DECOY_ROUNDS = 3;
export const STAKE = 1; // cUSDC
export const UNSEEN = 255;

export const Act = { None: 0, Scan: 1, Tackle: 2, Decoy: 3 } as const;
export type ActId = (typeof Act)[keyof typeof Act];
export const ACTIONS: { id: ActId; name: string; icon: string; blurb: string }[] = [
  { id: Act.None, name: "Sneak", icon: "👣", blurb: "Just move. Quiet and simple." },
  { id: Act.Scan, name: "Scan", icon: "📡", blurb: "Learn exactly how many steps away your rival is (a decoy can lie)." },
  { id: Act.Tackle, name: "Tackle", icon: "💥", blurb: "If your rival ends within 1 cell, roll dice. Win: steal the treasure or send them home." },
  { id: Act.Decoy, name: "Decoy", icon: "🎭", blurb: "Leave a fake trace here: for 3 rounds scans and the beacon point to it. 2 per game." },
];

export const Phase = { None: 0, Open: 1, Playing: 2, Finished: 3 } as const;
export const EndReason = { None: 0, Extracted: 1, Draw: 2, Forfeit: 3, Cancelled: 4 } as const;

export type Pos = { x: number; y: number };
export type Crew = 0 | 1;

export const HOME: [Pos, Pos] = [
  { x: 0, y: 6 },
  { x: 6, y: 0 },
];
/** The 5 cells where the treasure can be buried, a plus around the shrine: D3, C4, D4, E4, D5 (Lantern.treasureSpot). */
export const SPOTS: Pos[] = [3, 2, 3, 4, 3].map((x, i) => ({ x, y: [2, 3, 3, 3, 4][i] }));
/** The old shrine in the middle of the forest. */
export const SHRINE: Pos = { x: 3, y: 3 };
export const TURN_SECONDS = 90;

export const CREWS = [
  { name: "Red Fox", color: "#ff4d5e", soft: "#ffe3e6", home: "Hollow camp" },
  { name: "Blue Jay", color: "#2f6bff", soft: "#e1e9ff", home: "Pinewood camp" },
] as const;

export const DISTRICTS = [
  { name: "Lakeside", color: "#14a3b8" },
  { name: "Pinewood", color: "#2e9e5b" },
  { name: "Mossy Hollow", color: "#c48a1a" },
  { name: "Ridge", color: "#b0563a" },
];

export const key = (p: Pos) => `${p.x},${p.y}`;
export const toPos = (k: string): Pos => {
  const [x, y] = k.split(",").map(Number);
  return { x, y };
};
export const same = (a?: Pos | null, b?: Pos | null) => !!a && !!b && a.x === b.x && a.y === b.y;
export const inBounds = (p: Pos) => p.x >= 0 && p.y >= 0 && p.x < SIZE && p.y < SIZE;
/** Thickets: both coordinates odd, except the shrine in the middle, which is open ground. */
export const isBuilding = (p: Pos) => p.x % 2 === 1 && p.y % 2 === 1 && !(p.x === 3 && p.y === 3);
export const isStreet = (p: Pos) => inBounds(p) && !isBuilding(p);
export const dist = (a: Pos, b: Pos) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
export const districtOf = (p: Pos) => (p.x >> 2) | ((p.y >> 2) << 1);
export const isSpot = (p: Pos) => SPOTS.some((c) => same(c, p));
export const cellName = (p: Pos) => `${"ABCDEFG"[p.x]}${p.y + 1}`;

let _streets: Pos[] | null = null;
export function streets(): Pos[] {
  if (!_streets) {
    _streets = [];
    for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) if (isStreet({ x, y })) _streets.push({ x, y });
  }
  return _streets;
}

/** Cells a crew can move to this round (staying put included). */
export function reachable(from: Pos, speed: number): Pos[] {
  return streets().filter((p) => dist(p, from) <= speed);
}

// ------------------------------------------------------------------ deduction

/** What a crew knows about one possible treasure spot (indexed like SPOTS). */
export type SpotState = "possible" | "ruled" | "dug" | "found";

/**
 * Map markers for the 5 spots from a crew's own reports: still possible, ruled out by a distance
 * reading, dug and found empty, or where you dug up the treasure. With `treasure` (the replay), shows
 * the real spot.
 */
export function spotStates(reports: { pos: Pos; near: number; chest: number }[], treasure?: Pos | null): SpotState[] {
  if (treasure) return SPOTS.map((p) => (same(p, treasure) ? "found" : "ruled"));
  const dug = reports.filter((r) => r.chest === 1).map((r) => r.pos);
  const found = reports.find((r) => r.chest === 2)?.pos;
  const left = possibleSpots(reports, dug);
  return SPOTS.map((p) =>
    found ? (same(p, found) ? "found" : dug.some((d) => same(d, p)) ? "dug" : "ruled") : dug.some((d) => same(d, p)) ? "dug" : left.some((l) => same(l, p)) ? "possible" : "ruled",
  );
}

/**
 * Treasure finder: the spots still possible given every distance reading a crew has had
 * (each report says how far you stand from the buried treasure), minus holes already dug empty.
 */
export function possibleSpots(readings: { pos: Pos; near: number }[], dugEmpty: Pos[] = []): Pos[] {
  return SPOTS.filter((s) => readings.every((r) => dist(r.pos, s) === r.near) && !dugEmpty.some((d) => same(d, s)));
}

/** What a crew learned at the end of one round, from its own report plus the public outcome. */
export type RoundIntel = {
  round: number;
  myPos: Pos; // where I ended the round
  seen: Pos | null; // rival's exact cell, if within SIGHT
  scan: number | null; // my distance to the rival from my scan (null if I did not scan)
  beacon: number | null; // public beacon: 0..3 district of the carrier, 4 = still buried, null = none
  rivalCarrying: boolean | null; // true only if I saw them carrying
  iCarried: boolean; // I held the treasure at the end of the round (then the beacon points at me)
  sentHome?: boolean; // the rival lost a tackle to me while not carrying
};

/**
 * Deduction aid: every cell where the rival could be, given everything this crew has learned.
 * The rival starts at its hideout and moves up to 2 cells a round. Not being seen means it is more
 * than 2 cells away. A scan puts it on the ring at that distance, a beacon in a district, unless the
 * player chooses not to trust them (a decoy fakes both).
 */
export function possibleRival(rival: Crew, intel: RoundIntel[], trustSignals: boolean): Set<string> {
  let set = new Set([key(HOME[rival])]);
  for (const i of [...intel].sort((a, b) => a.round - b.round)) {
    if (i.sentHome) {
      set = new Set([key(HOME[rival])]);
    } else {
      const grown = new Set<string>();
      for (const k of set) for (const p of reachable(toPos(k), SPEED)) grown.add(key(p));
      set = grown;
    }
    if (i.seen) {
      set = new Set([key(i.seen)]);
      continue;
    }
    set = new Set([...set].filter((k) => dist(toPos(k), i.myPos) > SIGHT));
    if (trustSignals && i.scan !== null) set = new Set([...set].filter((k) => dist(toPos(k), i.myPos) === i.scan));
    // If the treasure is out and I am not carrying it, the beacon points at the rival.
    if (trustSignals && i.beacon !== null && i.beacon < 4 && !i.iCarried)
      set = new Set([...set].filter((k) => districtOf(toPos(k)) === i.beacon));
    if (set.size === 0) set = new Set(streets().filter((p) => dist(p, i.myPos) > SIGHT).map(key));
  }
  return set;
}

// ------------------------------------------------------------------ on-chain game view

export type GameState = {
  id: bigint;
  crews: [string, string];
  phase: number;
  round: number;
  deadline: number;
  sealed: [boolean, boolean];
  strikes: [number, number];
  revealPending: boolean;
  lastBeacon: number;
  lastBeaconRound: number;
  winner: string;
  endReason: number;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function parseGame(id: bigint, v: any): GameState {
  return {
    id,
    crews: [v.crew0, v.crew1],
    phase: Number(v.phase),
    round: Number(v.round),
    deadline: Number(v.deadline),
    sealed: [v.sealed0, v.sealed1],
    strikes: [Number(v.strikes0), Number(v.strikes1)],
    revealPending: v.revealPending,
    lastBeacon: Number(v.lastBeacon),
    lastBeaconRound: Number(v.lastBeaconRound),
    winner: v.winner,
    endReason: Number(v.endReason),
  };
}

/** Beacon value from the contract (1..4 district + 1, 5 still buried) to a map district (0..3, 4 = buried). */
export const beaconDistrict = (b: number) => (b >= 1 && b <= 5 ? b - 1 : null);
