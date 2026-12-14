// Offline practice engine: the same rules as contracts/Lantern.sol, run locally, plus a fair AI
// rival that only uses what a real player would know (its own report and the public beacon).
import {
  Act,
  CARRY_SPEED,
  SPOTS,
  DECOY_ROUNDS,
  DECOYS,
  HOME,
  MAX_ROUNDS,
  SIGHT,
  SPEED,
  UNSEEN,
  dist,
  districtOf,
  isStreet,
  key,
  possibleSpots,
  reachable,
  same,
  streets,
  type ActId,
  type Crew,
  type Pos,
} from "./game";

/** A crew's private report, as decrypted from the contract (`getReportHandles`). */
export type Report = {
  pos: Pos;
  carrying: boolean;
  see: Pos | null;
  seeCarrying: boolean;
  scan: number; // 0 none, else district + 1
  chest: number; // dig result: 0 nothing, 1 the spot was already dug empty, 2 you dug up the treasure
  tackle: number; // 0 none, 1 won, 2 lost
  myRoll: number;
  theirRoll: number;
  decoys: number;
  near: number; // how far you stand from the buried treasure
};

/** The public outcome of a round. status: 0 running, 1 crew 0 wins, 2 crew 1 wins, 3 draw. beacon: 0 none, 1..4 district + 1, 5 still buried. */
export type Outcome = { status: number; beacon: number };

export type Sim = {
  round: number;
  pos: [Pos, Pos];
  holder: 0 | 1 | 2;
  treasure: Pos;
  decoys: [number, number];
  decoyAt: [Pos, Pos];
  decoyTtl: [number, number];
  chest: [number, number];
  actions: [ActId, ActId];
  trail: [Pos[], Pos[]];
  log: { round: number; rolls: [number, number]; holder: number }[];
};

export function newSim(treasure: Pos = SPOTS[Math.floor(Math.random() * SPOTS.length)]): Sim {
  return {
    round: 1,
    pos: [{ ...HOME[0] }, { ...HOME[1] }],
    holder: 0,
    treasure,
    decoys: [DECOYS, DECOYS],
    decoyAt: [{ x: 0, y: 0 }, { x: 0, y: 0 }],
    decoyTtl: [0, 0],
    chest: [0, 0],
    actions: [Act.None, Act.None],
    trail: [[{ ...HOME[0] }], [{ ...HOME[1] }]],
    log: [],
  };
}

const d6 = () => 1 + Math.floor(Math.random() * 6);

/** One crew's sealed move, applied as `_move` does. */
function move(s: Sim, me: Crew, to: Pos, action: ActId) {
  const carrying = s.holder === me + 1;
  const speed = carrying ? CARRY_SPEED : SPEED;
  if (isStreet(to) && dist(to, s.pos[me]) <= speed) s.pos[me] = { ...to };
  const onSpot = same(s.pos[me], s.treasure);
  const takes = onSpot && s.holder === 0;
  if (takes) s.holder = (me + 1) as 1 | 2;
  s.chest[me] = takes ? 2 : onSpot ? 1 : 0;
  if (action === Act.Decoy && s.decoys[me] > 0) {
    s.decoys[me] -= 1;
    s.decoyAt[me] = { ...s.pos[me] };
    s.decoyTtl[me] = DECOY_ROUNDS;
  }
  s.actions[me] = action;
}

/** Both orders in: settle the round exactly as `_resolve` does. Returns both reports and the public outcome. */
export function playRound(s: Sim, orders: [{ to: Pos; action: ActId }, { to: Pos; action: ActId }]) {
  move(s, 0, orders[0].to, orders[0].action);
  move(s, 1, orders[1].to, orders[1].action);

  const t = [s.actions[0] === Act.Tackle, s.actions[1] === Act.Tackle];
  const contest = (t[0] || t[1]) && dist(s.pos[0], s.pos[1]) <= 1;
  const rolls: [number, number] = contest ? [d6(), d6()] : [0, 0];
  const win = [contest && t[0] && rolls[0] > rolls[1], contest && t[1] && rolls[1] > rolls[0]];
  for (const w of [0, 1] as Crew[]) {
    if (!win[w]) continue;
    const loser = (1 - w) as Crew;
    if (s.holder === loser + 1) s.holder = (w + 1) as 1 | 2;
    else s.pos[loser] = { ...HOME[loser] };
  }

  // Where each crew appears to scans and the beacon: its decoy's cell while one is live.
  const seemsAt = [0, 1].map((i) => (s.decoyTtl[i] > 0 ? s.decoyAt[i] : s.pos[i]));
  const signal = seemsAt.map(districtOf);
  const visible = dist(s.pos[0], s.pos[1]) <= SIGHT;
  const reports = ([0, 1] as Crew[]).map((me): Report => {
    const them = (1 - me) as Crew;
    return {
      pos: { ...s.pos[me] },
      carrying: s.holder === me + 1,
      see: visible ? { ...s.pos[them] } : null,
      seeCarrying: visible && s.holder === them + 1,
      scan: s.actions[me] === Act.Scan ? dist(s.pos[me], seemsAt[them]) + 1 : 0,
      chest: s.chest[me],
      tackle: win[me] ? 1 : win[them] ? 2 : 0,
      myRoll: rolls[me],
      theirRoll: rolls[them],
      decoys: s.decoys[me],
      near: dist(s.pos[me], s.treasure),
    };
  }) as [Report, Report];

  const out0 = s.holder === 1 && same(s.pos[0], HOME[0]);
  const out1 = s.holder === 2 && same(s.pos[1], HOME[1]);
  const status = out0 ? 1 : out1 ? 2 : s.round >= MAX_ROUNDS ? 3 : 0;
  const beacon = s.round % 2 === 0 ? (s.holder === 0 ? 5 : signal[s.holder - 1] + 1) : 0;

  for (const i of [0, 1]) if (s.decoyTtl[i] > 0) s.decoyTtl[i] -= 1;
  s.trail[0].push({ ...s.pos[0] });
  s.trail[1].push({ ...s.pos[1] });
  s.log.push({ round: s.round, rolls, holder: s.holder });
  const outcome: Outcome = { status, beacon };
  if (status === 0) s.round += 1;
  return { reports, outcome };
}

// ------------------------------------------------------------------ AI rival

/** Memory the AI keeps between rounds, built only from its own reports and public outcomes. */
export type Brain = {
  me: Crew;
  readings: { pos: Pos; near: number }[]; // every distance-to-treasure reading so far
  rivalSeen: { pos: Pos; round: number; carrying: boolean } | null;
  beacon: { district: number; round: number } | null; // 0..3, or 4 = still buried
  treasureOut: boolean; // the beacon said it was dug up, I hold it, or I found the hole empty
};

export const newBrain = (me: Crew): Brain => ({ me, readings: [], rivalSeen: null, beacon: null, treasureOut: false });

export function learn(b: Brain, r: Report, o: Outcome, round: number) {
  b.readings.push({ pos: r.pos, near: r.near });
  if (r.carrying || r.chest === 1) b.treasureOut = true;
  if (r.see) b.rivalSeen = { pos: r.see, round, carrying: r.seeCarrying };
  if (o.beacon) {
    b.beacon = { district: o.beacon - 1, round };
    if (o.beacon !== 5) b.treasureOut = true;
  }
}

/** Shortest-path distances (king moves on streets) from `to`. */
function field(to: Pos) {
  const d = new Map<string, number>([[key(to), 0]]);
  const q = [to];
  while (q.length) {
    const c = q.shift()!;
    for (const n of reachable(c, 1)) {
      if (d.has(key(n))) continue;
      d.set(key(n), d.get(key(c))! + 1);
      q.push(n);
    }
  }
  return d;
}

function stepToward(from: Pos, to: Pos, speed: number): Pos {
  const f = field(to);
  return reachable(from, speed).reduce((best, p) => ((f.get(key(p)) ?? 99) < (f.get(key(best)) ?? 99) ? p : best), from);
}

const districtCenter = (d: number): Pos => ({ x: d & 1 ? 5 : 1, y: d & 2 ? 4 : 2 });

export function decide(b: Brain, r: Report, round: number): { to: Pos; action: ActId } {
  const speed = r.carrying ? CARRY_SPEED : SPEED;
  const home = HOME[b.me];
  const seen = b.rivalSeen && round - b.rivalSeen.round <= 1 ? b.rivalSeen : null;

  // Carrying: head home. Drop a decoy once the beacon could give us away; shove anyone close.
  if (r.carrying) {
    const to = stepToward(r.pos, home, speed);
    if (seen && dist(seen.pos, to) <= 2) return { to, action: Act.Tackle };
    if (r.decoys > 0 && round % 2 === 1) return { to, action: Act.Decoy };
    return { to, action: Act.None };
  }

  // The rival has the treasure: hunt them down using sightings, then the beacon.
  if (b.treasureOut) {
    if (seen) {
      const to = stepToward(r.pos, seen.pos, speed);
      return { to, action: dist(to, seen.pos) <= 2 ? Act.Tackle : Act.Scan };
    }
    // Cut them off on the way to their hideout.
    const rivalHome = HOME[(1 - b.me) as Crew];
    const target = b.beacon && b.beacon.district < 4 ? districtCenter(b.beacon.district) : rivalHome;
    const guard = Math.random() < 0.5 ? target : stepToward(target, rivalHome, 2);
    return { to: stepToward(r.pos, isStreet(guard) ? guard : rivalHome, speed), action: Act.Scan };
  }

  // Treasure still buried: head for the nearest spot that fits every distance reading so far.
  const left = possibleSpots(b.readings);
  const goal = left.length
    ? left.reduce((a, z) => ((field(z).get(key(r.pos)) ?? 99) < (field(a).get(key(r.pos)) ?? 99) ? z : a))
    : streets()[Math.floor(Math.random() * streets().length)];
  const to = stepToward(r.pos, goal, speed);
  if (seen && dist(seen.pos, to) <= 1) return { to, action: Act.Tackle };
  return { to, action: round === 1 && Math.random() < 0.5 ? Act.Scan : Act.None };
}

export { UNSEEN };
