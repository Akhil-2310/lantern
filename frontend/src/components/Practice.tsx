// Offline practice: the full game against a fair AI, run by the local rules engine. No wallet,
// no transactions. Same screen, same rules as the onchain game.
import { useCallback, useRef, useState } from "react";
import type { CityFx } from "./CityMap";
import { Playfield, type FeedItem, type PlayModel, type Stage } from "./Playfield";
import { decide, learn, newBrain, newSim, playRound, type Outcome, type Report } from "../lib/engine";
import { CREWS, HOME, dist, spotStates, type ActId, type Crew, type Pos, type RoundIntel } from "../lib/game";
import { narrate } from "../lib/narrate";

const ME: Crew = 0;
const AI: Crew = 1;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const startReport = (crew: Crew, treasure: Pos): Report => ({
  pos: { ...HOME[crew] },
  carrying: false,
  see: null,
  seeCarrying: false,
  scan: 0,
  chest: 0,
  tackle: 0,
  myRoll: 0,
  theirRoll: 0,
  decoys: 2,
  near: dist(HOME[crew], treasure),
});

export function Practice({ onExit }: { onExit: () => void }) {
  const fx = useRef<CityFx | null>(null);
  const sim = useRef(newSim());
  const brain = useRef(newBrain(AI));
  const aiReport = useRef<Report>(startReport(AI, sim.current.treasure));

  const [report, setReport] = useState<Report>(() => startReport(ME, sim.current.treasure));
  const [history, setHistory] = useState<Report[]>(() => [startReport(ME, sim.current.treasure)]);
  const [reportRound, setReportRound] = useState(0);
  const [intel, setIntel] = useState<RoundIntel[]>([]);
  const [beacon, setBeacon] = useState<PlayModel["beacon"]>(null);
  const [feed, setFeed] = useState<FeedItem[]>([{ round: 1, icon: "🌲", text: "Night falls on the forest. One treasure is buried on the shrine or one of the four cells next to it. Your report tells you how far it is." }]);
  const [stage, setStage] = useState<Stage>({ kind: "plan" });
  const [round, setRound] = useState(1);
  const [replay, setReplay] = useState<PlayModel["replay"]>(null);

  const say = (items: FeedItem[]) => setFeed((f) => [...f, ...items]);

  const seal = useCallback(
    async (to: Pos, action: ActId) => {
      const r = sim.current.round;
      setStage({ kind: "busy", label: "Encrypting your orders…", detail: "In the real game this is an FHE ciphertext sent to Sepolia." });
      await sleep(550);
      setStage({ kind: "waiting", label: `${CREWS[AI].name} is planning…`, detail: "Their orders are sealed too. Neither of you can react to the other." });
      const aiOrder = decide(brain.current, aiReport.current, r);
      await sleep(900);
      setStage({ kind: "busy", label: "Resolving the round…", detail: "Moves, digs, tackles, scans and the beacon are computed on encrypted data." });
      const { reports, outcome } = playRound(sim.current, [
        { to, action },
        { to: aiOrder.to, action: aiOrder.action },
      ]);
      await sleep(500);
      const mine = reports[ME];
      aiReport.current = reports[AI];
      learn(brain.current, reports[AI], outcome, r);
      applyRound(r, mine, outcome, action, report);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [report],
  );

  function applyRound(r: number, mine: Report, o: Outcome, action: ActId, prev: Report) {
    const { feed: items, intel: i } = narrate({ round: r, me: ME, report: mine, prev, action, beacon: o.beacon, fx: fx.current });
    const f = fx.current;
    setHistory((h) => [...h, mine]);
    if (o.beacon) setBeacon({ district: o.beacon - 1, round: r });
    setIntel((xs) => [...xs, i]);
    setReport(mine);
    setReportRound(r);
    say(items);

    if (o.status) {
      const result = o.status === 3 ? "draw" : o.status === ME + 1 ? "win" : "loss";
      if (result !== "draw") setTimeout(() => f?.extract((o.status - 1) as Crew), 300);
      setStage({
        kind: "over",
        result,
        reason:
          result === "win"
            ? "You brought the treasure home. In a real game the cUSDC pot is yours."
            : result === "loss"
              ? `${CREWS[AI].name} got the treasure back to their camp.`
              : "Ten rounds passed without an extraction. Stakes are refunded.",
      });
      say([{ round: r, icon: result === "win" ? "🏆" : result === "loss" ? "🚨" : "🤝", text: result === "win" ? "Extraction! You win." : result === "loss" ? `${CREWS[AI].name} extracted.` : "Sundown. It's a draw.", tone: result === "win" ? "good" : "bad" }]);
    } else {
      setRound(r + 1);
      setStage({ kind: "plan" });
    }
  }

  const liftFog = () =>
    setReplay({
      trails: sim.current.trail,
      treasure: sim.current.treasure,
      rolls: sim.current.log.map((l) => l.rolls),
      holders: sim.current.log.map((l) => l.holder),
      verified: null,
      practice: true,
    });

  const restart = () => window.location.reload();

  const model: PlayModel = {
    me: ME,
    round,
    myPos: report.pos,
    carrying: report.carrying,
    decoys: report.decoys,
    report: reportRound ? report : null,
    reportRound,
    intel,
    spots: spotStates(history),
    near: report.carrying ? null : report.near,
    beacon,
    rivalName: CREWS[AI].name,
    stage,
    feed,
    rivalSealed: stage.kind === "plan" && round > 0,
    replay,
  };

  return (
    <div className="game">
      <div className="game-bar">
        <button className="btn small" onClick={onExit}>
          ← Lobby
        </button>
        <div className="title">
          <b>Practice run</b> <span className="muted">vs {CREWS[AI].name} (AI) · offline, no wallet needed</span>
        </div>
        {stage.kind === "over" && !replay && (
          <button className="btn small primary" onClick={liftFog}>
            🎞 Lift the fog
          </button>
        )}
        {stage.kind === "over" && (
          <button className="btn small" onClick={restart}>
            ↻ Play again
          </button>
        )}
      </div>
      <Playfield model={model} fx={fx} onSeal={seal} />
    </div>
  );
}
