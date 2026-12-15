// The play screen shared by on-chain games and offline practice: the 3D forest, the order panel,
// the private round report, tackle dice, the forest radio feed and the post-game replay.
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { CityMap, type CityFx } from "./CityMap";
import type { View3D } from "../game/City3D";
import type { Report } from "../lib/engine";
import {
  ACTIONS,
  Act,
  CARRY_SPEED,
  CREWS,
  DISTRICTS,
  MAX_ROUNDS,
  SPEED,
  cellName,
  possibleRival,
  reachable,
  same,
  type ActId,
  type Crew,
  type Pos,
  type RoundIntel,
  type SpotState,
  spotStates,
} from "../lib/game";

export type FeedItem = { round: number; icon: string; text: string; tone?: "good" | "bad" | "gold" | "info" };

export type Stage =
  | { kind: "plan" }
  | { kind: "busy"; label: string; detail?: string }
  | { kind: "waiting"; label: string; detail?: string }
  | { kind: "over"; result: "win" | "loss" | "draw"; reason: string }
  | { kind: "spectate"; label: string };

export type Replay = {
  trails: [Pos[], Pos[]];
  treasure: Pos;
  rolls: [number, number][];
  holders: number[];
  verified: boolean | null;
  practice?: boolean;
};

export type PlayModel = {
  me: Crew;
  round: number;
  myPos: Pos;
  carrying: boolean;
  decoys: number;
  report: Report | null;
  reportRound: number;
  intel: RoundIntel[];
  spots: SpotState[];
  near: number | null; // my distance to the buried treasure (null once it's dug up)
  beacon: { district: number; round: number } | null;
  rivalName: string;
  deadline?: number;
  stage: Stage;
  feed: FeedItem[];
  rivalSealed?: boolean;
  replay?: Replay | null;
  chainView?: { label: string; value: string }[];
};

type Props = {
  model: PlayModel;
  fx: RefObject<CityFx | null>;
  onSeal: (to: Pos, action: ActId) => void;
  side?: ReactNode;
  banner?: ReactNode;
};

export function Playfield({ model, fx, onSeal, side, banner }: Props) {
  const m = model;
  const rival = (1 - m.me) as Crew;
  const [target, setTarget] = useState<Pos | null>(null);
  const [action, setAction] = useState<ActId>(Act.None);
  const [hover, setHover] = useState<Pos | null>(null);
  const [trust, setTrust] = useState(true);
  const [showFog, setShowFog] = useState(true);
  // Crew intro card while your character drops into the forest at the start of a game.
  const [intro, setIntro] = useState(() => m.round <= 1 && !m.report && !m.replay && m.stage.kind !== "spectate" && m.stage.kind !== "over");
  useEffect(() => {
    if (!intro) return;
    const t = setTimeout(() => setIntro(false), 4200);
    return () => clearTimeout(t);
  }, [intro]);
  const [dice, setDice] = useState<{ mine: number; theirs: number; text: string; tone: string } | null>(null);
  const [step, setStep] = useState(0);
  const [chain, setChain] = useState(false);
  const now = useNow();

  // New round: reset the plan.
  useEffect(() => {
    setTarget(null);
    setAction(Act.None);
  }, [m.round]);

  // Tackle dice overlay when a new report has a contest.
  const lastDice = useRef(0);
  useEffect(() => {
    const r = m.report;
    if (!r || m.reportRound === lastDice.current || r.myRoll === 0) return;
    lastDice.current = m.reportRound;
    const text = r.tackle === 1 ? "You won the tackle!" : r.tackle === 2 ? "You lost the tackle" : r.myRoll === r.theirRoll ? "Tie: nothing happens" : "No winner";
    setDice({ mine: r.myRoll, theirs: r.theirRoll, text, tone: r.tackle === 1 ? "good" : r.tackle === 2 ? "bad" : "info" });
  }, [m.report, m.reportRound]);
  useEffect(() => {
    if (!dice) return;
    const t = setTimeout(() => setDice(null), 4200);
    return () => clearTimeout(t);
  }, [dice]);
  useEffect(() => {
    if (m.replay) setDice(null);
  }, [m.replay]);

  // Replay autoplay.
  const replayLen = m.replay ? Math.max(m.replay.trails[0].length, m.replay.trails[1].length) : 0;
  useEffect(() => {
    if (!m.replay) return;
    if (step >= replayLen - 1) return;
    const t = setTimeout(() => setStep((s) => s + 1), 1000);
    return () => clearTimeout(t);
  }, [m.replay, step, replayLen]);

  const planning = m.stage.kind === "plan";
  const speed = m.carrying ? CARRY_SPEED : SPEED;
  const targets = useMemo(() => (planning ? reachable(m.myPos, speed) : []), [planning, m.myPos, speed]);
  const possible = useMemo(() => possibleRival(rival, m.intel, trust), [rival, m.intel, trust]);
  const lastIntel = m.intel.length ? m.intel.reduce((a, b) => (a.round > b.round ? a : b)) : null;
  const seenNow = m.report?.see ?? null;
  const lastSeen = [...m.intel].sort((a, b) => b.round - a.round).find((i) => i.seen);

  const view = useMemo<View3D>(() => {
    if (m.replay) {
      const at = (c: Crew) => m.replay!.trails[c][Math.min(step, m.replay!.trails[c].length - 1)];
      const holder = step === 0 ? 0 : m.replay.holders[Math.min(step, m.replay.holders.length) - 1] ?? 0;
      return {
        mode: "replay",
        me: m.me,
        units: [0, 1].map((c) => ({ crew: c as Crew, pos: at(c as Crew), carrying: holder === c + 1, label: c === m.me ? "YOU" : CREWS[c].name.toUpperCase() })),
        spots: spotStates([], m.replay.treasure),
        trails: [0, 1].map((c) => ({ crew: c as Crew, path: m.replay!.trails[c].slice(0, step + 1) })),
        dusk: Math.min(1, step / MAX_ROUNDS),
      };
    }
    const spectating = m.stage.kind === "spectate";
    const units: View3D["units"] = spectating ? [] : [{ crew: m.me, pos: m.myPos, carrying: m.carrying, label: "YOU" }];
    if (seenNow) units.push({ crew: rival, pos: seenNow, carrying: m.report?.seeCarrying, label: m.rivalName.toUpperCase() });
    return {
      mode: "game",
      me: m.me,
      units,
      plan: planning ? target : null,
      targets,
      possible: showFog && !seenNow && !spectating && m.stage.kind !== "over" ? possible : undefined,
      lastSeen: !seenNow && lastSeen?.seen ? lastSeen.seen : null,
      spots: m.spots,
      near: m.near,
      beacon: m.beacon?.district ?? null,
      dusk: Math.min(1, (m.round - 1) / (MAX_ROUNDS - 1)),
    };
  }, [m, step, seenNow, rival, planning, target, targets, showFog, possible, lastSeen]);

  // Keyboard: arrows / WASD step the planned target one cell (Q E Z C for diagonals), 1–4 pick the
  // action, Enter seals, Space stays put. Steps can't leave the reachable cells.
  const keys = useRef({ planning, target, targets, action, myPos: m.myPos, decoys: m.decoys, onSeal });
  keys.current = { planning, target, targets, action, myPos: m.myPos, decoys: m.decoys, onSeal };
  useEffect(() => {
    const DIRS: Record<string, [number, number]> = {
      arrowup: [0, -1], w: [0, -1], arrowdown: [0, 1], s: [0, 1], arrowleft: [-1, 0], a: [-1, 0], arrowright: [1, 0], d: [1, 0],
      q: [-1, -1], e: [1, -1], z: [-1, 1], c: [1, 1],
    };
    const onKey = (ev: KeyboardEvent) => {
      const el = ev.target as HTMLElement | null;
      if (ev.metaKey || ev.ctrlKey || ev.altKey || (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
      const k = keys.current;
      if (!k.planning) return;
      const key = ev.key.toLowerCase();
      const dir = DIRS[key];
      if (dir) {
        ev.preventDefault();
        const from = k.target ?? k.myPos;
        // Step one cell; if that cell is a thicket, hop to the next reachable cell in the same direction.
        for (let n = 1; n <= 2; n++) {
          const p = { x: from.x + dir[0] * n, y: from.y + dir[1] * n };
          if (same(p, k.myPos)) return setTarget(null);
          if (k.targets.some((t) => same(t, p))) return setTarget(p);
        }
        return;
      }
      const idx = ["1", "2", "3", "4"].indexOf(key);
      if (idx >= 0 && ACTIONS[idx] && !(ACTIONS[idx].id === Act.Decoy && k.decoys === 0)) return setAction(ACTIONS[idx].id);
      if (key === "enter" && k.target) {
        ev.preventDefault();
        return k.onSeal(k.target, k.action);
      }
      if (key === " ") {
        ev.preventDefault();
        return k.onSeal(k.myPos, k.action);
      }
      if (key === "escape") setTarget(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const secondsLeft = m.deadline ? Math.floor(m.deadline - now / 1000) : null;
  const hoverInfo = hover ?? target;

  return (
    <div className="play-layout">
      <div className="stage">
        <CityMap ref={fx} view={view} onCell={(p) => setTarget(same(p, target) ? null : p)} onHover={setHover} />
        <div className="hud top">
          {m.stage.kind === "spectate" ? (
            <div className="chip">👁 Spectating</div>
          ) : (
            <div className={`chip crew-${m.me}`}>
              <i style={{ background: CREWS[m.me].color }} /> You are {CREWS[m.me].name}
            </div>
          )}
          {m.replay ? (
            <div className="chip">🎞 Replay · round {step}</div>
          ) : (
            <div className="chip rounds">
              {Array.from({ length: MAX_ROUNDS }, (_, i) => (
                <span key={i} className={i + 1 < m.round ? "done" : i + 1 === m.round ? "now" : ""} />
              ))}
              <b>
                Round {Math.max(1, Math.min(m.round, MAX_ROUNDS))}/{MAX_ROUNDS}
              </b>
            </div>
          )}
          {secondsLeft !== null && m.stage.kind !== "over" && !m.replay && (
            <div className={`chip ${secondsLeft < 20 ? "hot" : ""}`}>⏱ {secondsLeft > 0 ? `${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, "0")}` : "time's up"}</div>
          )}
          {m.carrying && !m.replay && <div className="chip gold">💰 You carry the treasure</div>}
        </div>
        <div className="hud bottom">
          {hoverInfo && planning && (
            <div className="chip">
              📍 {cellName(hoverInfo)} · {DISTRICTS[(hoverInfo.x >> 2) | ((hoverInfo.y >> 2) << 1)].name}
            </div>
          )}
          {!m.replay && (
            <>
              <label className="chip toggle">
                <input type="checkbox" checked={showFog} onChange={(e) => setShowFog(e.target.checked)} /> Where {m.rivalName} could be
              </label>
              <label className="chip toggle" title="A decoy fakes scans and the beacon. Untick to ignore them.">
                <input type="checkbox" checked={trust} onChange={(e) => setTrust(e.target.checked)} /> Trust scans & beacon
              </label>
            </>
          )}
          {m.chainView && (
            <button className="chip toggle" onClick={() => setChain((c) => !c)}>
              🔐 {chain ? "Hide" : "Show"} what the chain sees
            </button>
          )}
        </div>
        {chain && m.chainView && (
          <div className="chain-view">
            <h4>What everyone else sees onchain</h4>
            <p>Only ciphertext handles. Your browser holds the key to your own report.</p>
            {m.chainView.map((h) => (
              <div key={h.label} className="handle">
                <span>{h.label}</span>
                <code>{h.value}</code>
              </div>
            ))}
          </div>
        )}
        {dice && <DiceOverlay {...dice} me={m.me} />}
        {intro && (
          <div className={`spawn-card crew-${m.me}`} onClick={() => setIntro(false)}>
            <div className="spawn-avatar">{m.me === 0 ? "🦊" : "🐦"}</div>
            <div>
              <small>You are</small>
              <b style={{ color: CREWS[m.me].color }}>{CREWS[m.me].name}</b>
              <span>
                Your camp is in {m.me === 0 ? "Mossy Hollow" : "Pinewood"}. The treasure is buried on the shrine or right next to it (D3, C4, D4, E4, D5): your report tells you how far it is. Dig it up and bring it home.
              </span>
            </div>
          </div>
        )}
        {m.stage.kind === "over" && !m.replay && <EndStamp result={m.stage.result} reason={m.stage.reason} />}
        {banner}
      </div>

      <aside className="panel">
        {m.replay ? (
          <ReplayPanel replay={m.replay} step={step} setStep={setStep} me={m.me} />
        ) : (
          <>
            <StageCard
              stage={m.stage}
              target={target}
              action={action}
              setAction={setAction}
              decoys={m.decoys}
              carrying={m.carrying}
              myPos={m.myPos}
              rivalSealed={m.rivalSealed}
              rivalName={m.rivalName}
              onSeal={() => target && onSeal(target, action)}
              onStay={() => onSeal(m.myPos, action)}
            />
            <ReportCard report={m.report} round={m.reportRound} rivalName={m.rivalName} beacon={m.beacon} lastIntel={lastIntel} />
          </>
        )}
        {side}
        <Feed items={m.feed} />
      </aside>
    </div>
  );
}

// ------------------------------------------------------------------ panel pieces

function StageCard(p: {
  stage: Stage;
  target: Pos | null;
  action: ActId;
  setAction: (a: ActId) => void;
  decoys: number;
  carrying: boolean;
  myPos: Pos;
  rivalSealed?: boolean;
  rivalName: string;
  onSeal: () => void;
  onStay: () => void;
}) {
  const s = p.stage;
  if (s.kind === "busy" || s.kind === "waiting" || s.kind === "spectate") {
    return (
      <div className={`card stage-card ${s.kind}`}>
        <div className="spinner-row">
          {s.kind !== "spectate" && <span className="spinner" />}
          <b>{s.label}</b>
        </div>
        {"detail" in s && s.detail && <p className="muted">{s.detail}</p>}
      </div>
    );
  }
  if (s.kind === "over") {
    return (
      <div className={`card stage-card over ${s.result}`}>
        <h3>{s.result === "win" ? "🏆 You win!" : s.result === "loss" ? "You lost this one" : "🤝 Draw"}</h3>
        <p>{s.reason}</p>
      </div>
    );
  }
  return (
    <div className="card stage-card plan">
      <div className="plan-head">
        <h3>Plan your move</h3>
        {p.rivalSealed && <span className="pill sealed">🔒 {p.rivalName} has sealed</span>}
      </div>
      <p className="muted small">
        {p.target ? (
          <>
            Moving to <b>{cellName(p.target)}</b>. <kbd>Enter</kbd> seals, <kbd>Esc</kbd> cancels.
          </>
        ) : (
          <>
            Click a glowing cell, or steer with <kbd>WASD</kbd>/<kbd>arrows</kbd> (up to {p.carrying ? CARRY_SPEED : SPEED} away{p.carrying ? ": the treasure slows you down" : ""}).
          </>
        )}
      </p>
      <div className="actions">
        {ACTIONS.map((a) => {
          const off = a.id === Act.Decoy && p.decoys === 0;
          return (
            <button key={a.id} className={`action ${p.action === a.id ? "on" : ""}`} disabled={off} onClick={() => p.setAction(a.id)} title={a.blurb}>
              <span className="ai">{a.icon}</span>
              <b>{a.name}</b>
              <small>{a.id === Act.Decoy ? `${p.decoys} left` : a.blurb.split(".")[0]}</small>
              <kbd className="hotkey">{ACTIONS.indexOf(a) + 1}</kbd>
            </button>
          );
        })}
      </div>
      <p className="muted small blurb">{ACTIONS.find((a) => a.id === p.action)!.blurb}</p>
      <div className="row">
        <button className="btn primary big grow" disabled={!p.target} onClick={p.onSeal}>
          🔒 Seal orders
        </button>
        <button className="btn" onClick={p.onStay} title="Stay where you are this round">
          Stay put
        </button>
      </div>
      <p className="fine">Your target and action are encrypted in your browser. Nobody, including the chain, sees them.</p>
    </div>
  );
}

function ReportCard({
  report,
  round,
  rivalName,
  beacon,
  lastIntel,
}: {
  report: Report | null;
  round: number;
  rivalName: string;
  beacon: PlayModel["beacon"];
  lastIntel: RoundIntel | null;
}) {
  if (!report || round === 0) {
    return (
      <div className="card report">
        <h4>🔐 Your private report</h4>
        <p className="muted small">After each round you decrypt a report only you can read: how far the treasure is, digs, scans, sightings and dice.</p>
      </div>
    );
  }
  const lines: { icon: string; text: ReactNode; tone?: string }[] = [];
  if (report.chest === 2) lines.push({ icon: "💰", text: <b>You dug up the treasure! Get it back to camp.</b>, tone: "gold" });
  else if (report.chest === 1) lines.push({ icon: "🕳", text: <>Someone already dug here. <b>{rivalName} may have the treasure.</b></>, tone: "bad" });
  else if (!report.carrying)
    lines.push({
      icon: "🏮",
      text: report.near === 0 ? <b>The treasure is right under you.</b> : <>The treasure is <b>{report.near} {report.near === 1 ? "step" : "steps"}</b> away (on the gold ring).</>,
      tone: "gold",
    });
  if (report.scan) lines.push({ icon: "📡", text: <>Scan: {rivalName} is <b>{report.scan - 1} step{report.scan - 1 === 1 ? "" : "s"}</b> away</> });
  if (report.see) lines.push({ icon: "👀", text: <>{rivalName} spotted at <b>{cellName(report.see)}</b>{report.seeCarrying ? " carrying the treasure!" : ""}</>, tone: report.seeCarrying ? "bad" : undefined });
  else lines.push({ icon: "🌫", text: `${rivalName} is not within 2 steps.` });
  if (report.tackle === 1) lines.push({ icon: "💥", text: <b>You won the tackle ({report.myRoll} vs {report.theirRoll}).</b>, tone: "good" });
  if (report.tackle === 2) lines.push({ icon: "💥", text: <b>You were tackled ({report.myRoll} vs {report.theirRoll}).</b>, tone: "bad" });
  if (beacon && beacon.round === round)
    lines.push({ icon: "🔦", text: beacon.district === 4 ? "Beacon: the treasure is still buried." : <>Beacon: the treasure is in <b>{DISTRICTS[beacon.district].name}</b></>, tone: "gold" });
  return (
    <div className="card report">
      <h4>
        🔐 Your report · round {round} {lastIntel && lastIntel.round !== round ? "" : ""}
      </h4>
      {lines.map((l, i) => (
        <div key={i} className={`report-line ${l.tone ?? ""}`}>
          <span>{l.icon}</span>
          <div>{l.text}</div>
        </div>
      ))}
    </div>
  );
}

function Feed({ items }: { items: FeedItem[] }) {
  if (!items.length) return null;
  return (
    <div className="card feed">
      <h4>📻 Forest radio</h4>
      <div className="feed-list">
        {[...items].reverse().slice(0, 14).map((f, i) => (
          <div key={i} className={`feed-item ${f.tone ?? ""}`}>
            <span className="fr">R{f.round}</span>
            <span>{f.icon}</span>
            <span>{f.text}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function ReplayPanel({ replay, step, setStep, me }: { replay: Replay; step: number; setStep: (n: number) => void; me: Crew }) {
  const len = Math.max(replay.trails[0].length, replay.trails[1].length);
  const roll = step > 0 ? replay.rolls[step - 1] : null;
  const holder = step > 0 ? replay.holders[step - 1] : 0;
  return (
    <div className="card replay">
      <h3>🎞 The fog is lifted</h3>
      <p className="muted small">Every hidden move, the treasure's spot and every dice roll{replay.practice ? "." : ", decrypted publicly with Zama's KMS proofs."}</p>
      <div className={`verify ${replay.verified ? "ok" : replay.verified === false ? "bad" : ""}`}>
        {replay.practice
          ? "Practice replay from the local engine"
          : replay.verified === null
            ? "Checking proofs…"
            : replay.verified
              ? "✓ Proofs verified by the contract"
              : "✗ Proofs did not verify"}
      </div>
      <input type="range" min={0} max={len - 1} value={step} onChange={(e) => setStep(Number(e.target.value))} />
      <div className="replay-facts">
        <div>
          Round <b>{step}</b>
        </div>
        <div>
          Buried at: <b>{cellName(replay.treasure)}</b>
        </div>
        <div>
          Treasure: <b>{holder === 0 ? "still buried" : holder - 1 === me ? "with you" : `with ${CREWS[holder - 1].name}`}</b>
        </div>
        {roll && roll[0] > 0 && (
          <div>
            Tackle dice: <b>{roll[0]}</b> vs <b>{roll[1]}</b>
          </div>
        )}
      </div>
    </div>
  );
}

const PIPS: Record<number, number[]> = { 1: [4], 2: [0, 8], 3: [0, 4, 8], 4: [0, 2, 6, 8], 5: [0, 2, 4, 6, 8], 6: [0, 2, 3, 5, 6, 8] };

function Die({ value, color, delay }: { value: number; color: string; delay: number }) {
  const [shown, setShown] = useState(1);
  useEffect(() => {
    let n = 0;
    const t = setInterval(() => {
      n++;
      setShown(n > 9 ? value : 1 + Math.floor(Math.random() * 6));
      if (n > 9) clearInterval(t);
    }, 80 + delay);
    return () => clearInterval(t);
  }, [value, delay]);
  return (
    <div className="die" style={{ borderColor: color }}>
      {Array.from({ length: 9 }, (_, i) => (
        <span key={i} className={PIPS[shown]?.includes(i) ? "pip" : ""} style={{ background: PIPS[shown]?.includes(i) ? color : undefined }} />
      ))}
    </div>
  );
}

function DiceOverlay({ mine, theirs, text, tone, me }: { mine: number; theirs: number; text: string; tone: string; me: Crew }) {
  return (
    <div className={`dice-overlay ${tone}`}>
      <div className="dice-row">
        <div>
          <Die value={mine} color={CREWS[me].color} delay={0} />
          <small>You</small>
        </div>
        <b className="vs">VS</b>
        <div>
          <Die value={theirs} color={CREWS[1 - me].color} delay={15} />
          <small>Rival</small>
        </div>
      </div>
      <div className="dice-text">{text}</div>
      <small className="fine">Rolled with onchain randomness · verifiable in the replay</small>
    </div>
  );
}

function EndStamp({ result, reason }: { result: "win" | "loss" | "draw"; reason: string }) {
  return (
    <div className={`end-stamp ${result}`}>
      <b>{result === "win" ? "EXTRACTED!" : result === "loss" ? "OUTPLAYED" : "DRAW"}</b>
      <span>{reason}</span>
    </div>
  );
}

function useNow() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}
