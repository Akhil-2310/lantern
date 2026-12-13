import { useCallback, useEffect, useMemo, useState } from "react";
import { Board, type CellMark } from "./Board";
import { LANTERN_ADDRESS, TOKEN_ADDRESS, errorText, type Wallet } from "../lib/chain";
import { publicDecrypt, userDecrypt, ZERO_HANDLE } from "../lib/fhe";
import {
  DISTRICTS,
  END_TEXT,
  EndReason,
  FLARE_COST,
  HQ,
  MAX_ROUNDS,
  NO_SCAN,
  Phase,
  RUNNER_SPEED,
  SCAN_COST,
  SCAN_RANGE,
  cellName,
  dist,
  isStreet,
  parseGame,
  possibleCells,
  same,
  type GameState,
  type Pos,
} from "../lib/game";
import { loadHistory, readLantern, type History } from "../lib/history";
import { withRetry } from "../lib/retry";
import type { FhevmInstance } from "@zama-fhe/relayer-sdk/web";

type Props = { gameId: bigint; wallet: Wallet | null; fhe: FhevmInstance | null; onBack: () => void };

type RunnerView = { pos: Pos; found: number; hint: number; exit: Pos };
type Replay = {
  trail: Pos[];
  flares: boolean[];
  alarms: boolean[];
  caches: Pos[];
  exit: Pos;
  verified: boolean;
};

const key = (p: Pos) => `${p.x},${p.y}`;

export function GameScreen({ gameId, wallet, fhe, onBack }: Props) {
  const [game, setGame] = useState<GameState | null>(null);
  const [history, setHistory] = useState<History>({ sightings: [], hunterMoves: [], scans: [] });
  const [runnerView, setRunnerView] = useState<RunnerView | null>(null);
  const [scanAnswers, setScanAnswers] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const [chainView, setChainView] = useState(false);
  const [handles, setHandles] = useState<string[]>([]);
  const [replay, setReplay] = useState<Replay | null>(null);
  const [replayStep, setReplayStep] = useState<number>(0);

  // Runner plan
  const [dest, setDest] = useState<Pos | null>(null);
  const [flare, setFlare] = useState(false);
  const [flareDistrict, setFlareDistrict] = useState(0);
  // Hunter plan
  const [planned, setPlanned] = useState<[Pos, Pos] | null>(null);
  const [activeAgent, setActiveAgent] = useState<0 | 1>(0);
  const [scanAgent, setScanAgent] = useState<number>(NO_SCAN);
  const [trustSightings, setTrustSightings] = useState(true);

  const me = wallet?.address.toLowerCase();
  const role: "runner" | "hunter" | "spectator" = !game
    ? "spectator"
    : game.runner.toLowerCase() === me
      ? "runner"
      : game.hunter.toLowerCase() === me
        ? "hunter"
        : "spectator";

  // ---------------------------------------------------------------- polling

  const refresh = useCallback(async () => {
    const g = parseGame(gameId, await readLantern.getGame(gameId));
    setGame(g);
    if (g.phase >= Phase.HunterTurn) setHistory(await loadHistory(gameId));
  }, [gameId]);

  useEffect(() => {
    refresh().catch((e) => setError(errorText(e)));
    const t = setInterval(() => refresh().catch(() => {}), 5000);
    const c = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => {
      clearInterval(t);
      clearInterval(c);
    };
  }, [refresh]);

  // Reset plans when the turn changes.
  useEffect(() => {
    setDest(null);
    setFlare(false);
    setPlanned(null);
    setScanAgent(NO_SCAN);
  }, [game?.phase, game?.round]);

  // ---------------------------------------------------------------- private views

  const decryptRunner = useCallback(async () => {
    if (!wallet || !fhe || !game || role !== "runner" || game.phase < Phase.RunnerPlace) return;
    const [x, y, found, hint, ex, ey] = (await readLantern.getRunnerHandles(gameId)) as string[];
    const pairs = [x, y, found, hint, ex, ey].map((h) => ({ handle: h, contract: LANTERN_ADDRESS }));
    const r = await withRetry(() => userDecrypt(fhe, wallet.signer, pairs, [LANTERN_ADDRESS, TOKEN_ADDRESS]));
    const n = (h: string) => (h === ZERO_HANDLE ? -1 : Number(r[h] ?? -1));
    setRunnerView({ pos: { x: n(x), y: n(y) }, found: Math.max(0, n(found)), hint: n(hint), exit: { x: n(ex), y: n(ey) } });
  }, [wallet, fhe, game, role, gameId]);

  const placed = !!game && game.phase >= Phase.HunterTurn;
  useEffect(() => {
    if (role === "runner" && game && game.phase !== Phase.Open) decryptRunner().catch((e) => setError(errorText(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [role, game?.round, game?.phase, placed]);

  useEffect(() => {
    if (role !== "hunter" || !wallet || !fhe) return;
    const missing = history.scans.filter((s) => scanAnswers[s.handle] === undefined);
    if (missing.length === 0) return;
    withRetry(() =>
      userDecrypt(
        fhe,
        wallet.signer,
        missing.map((s) => ({ handle: s.handle, contract: LANTERN_ADDRESS })),
        [LANTERN_ADDRESS, TOKEN_ADDRESS],
      ),
    )
      .then((r) => setScanAnswers((prev) => ({ ...prev, ...Object.fromEntries(missing.map((s) => [s.handle, !!r[s.handle]])) })))
      .catch((e) => setError(errorText(e)));
  }, [role, wallet, fhe, history.scans, scanAnswers]);

  useEffect(() => {
    if (!chainView) return;
    Promise.all([readLantern.getRunnerHandles(gameId), readLantern.getPendingHandles(gameId)]).then(([a, b]) =>
      setHandles([...(a as string[]), ...(b as string[])]),
    );
  }, [chainView, gameId, game?.round, game?.phase]);

  // ---------------------------------------------------------------- actions

  async function run(label: string, fn: () => Promise<void>) {
    setError(null);
    setBusy(label);
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  async function sendTx(label: string, txPromise: Promise<{ wait: () => Promise<unknown> }>) {
    setBusy(`${label}: confirm in your wallet…`);
    const tx = await txPromise;
    setBusy(`${label}: waiting for Sepolia…`);
    await tx.wait();
  }

  const placeRunner = () =>
    run("Encrypting your hideout", async () => {
      if (!wallet || !fhe || !dest) return;
      const enc = await fhe.createEncryptedInput(LANTERN_ADDRESS, wallet.address).add8(dest.x).add8(dest.y).encrypt();
      await sendTx("Hiding", wallet.lantern.placeRunner(gameId, enc.handles[0], enc.handles[1], enc.inputProof));
      setRunnerView(null);
    });

  async function hunterProof(): Promise<{ clear: string; proof: string; caught: boolean }> {
    if (!game?.hunterRevealPending || !fhe) return { clear: "0x", proof: "0x", caught: false };
    const [, , , caught] = (await readLantern.getPendingHandles(gameId)) as string[];
    setBusy("Fetching the KMS proof for the Hunter's last turn…");
    const r = await withRetry(() => publicDecrypt(fhe, [caught]));
    return { clear: r.cleartexts, proof: r.proof, caught: !!r.values[caught] };
  }

  async function runnerProof(): Promise<{ clear: string; proof: string; status: number }> {
    if (!game?.runnerRevealPending || !fhe) return { clear: "0x", proof: "0x", status: 0 };
    const [s, d, st] = (await readLantern.getPendingHandles(gameId)) as string[];
    setBusy("Fetching the KMS proof for the Runner's last turn…");
    const r = await withRetry(() => publicDecrypt(fhe, [s, d, st]));
    return { clear: r.cleartexts, proof: r.proof, status: Number(r.values[st]) };
  }

  const runnerMove = () =>
    run("Encrypting your move", async () => {
      if (!wallet || !fhe || !dest) return;
      const rev = await hunterProof();
      if (rev.caught) {
        await sendTx("Revealing", wallet.lantern.revealHunterTurn(gameId, rev.clear, rev.proof));
        return;
      }
      setBusy("Encrypting your move, flare and district…");
      const enc = await fhe
        .createEncryptedInput(LANTERN_ADDRESS, wallet.address)
        .add8(dest.x)
        .add8(dest.y)
        .addBool(flare)
        .add8(flareDistrict)
        .encrypt();
      await sendTx(
        "Moving",
        wallet.lantern.runnerMove(gameId, enc.handles[0], enc.handles[1], enc.handles[2], enc.handles[3], enc.inputProof, rev.clear, rev.proof),
      );
    });

  const hunterMove = () =>
    run("Moving agents", async () => {
      if (!wallet || !game) return;
      const rev = await runnerProof();
      if (rev.status !== 0) {
        await sendTx("Revealing", wallet.lantern.revealRunnerTurn(gameId, rev.clear, rev.proof));
        return;
      }
      const a = planned ?? game.agents;
      await sendTx("Moving agents", wallet.lantern.hunterMove(gameId, [a[0].x, a[1].x], [a[0].y, a[1].y], scanAgent, rev.clear, rev.proof));
    });

  const claimEscape = () =>
    run("Claiming the escape", async () => {
      if (!wallet) return;
      const rev = await runnerProof();
      await sendTx("Claiming", wallet.lantern.revealRunnerTurn(gameId, rev.clear, rev.proof));
    });

  const claimCapture = () =>
    run("Claiming the capture", async () => {
      if (!wallet) return;
      const rev = await hunterProof();
      await sendTx("Claiming", wallet.lantern.revealHunterTurn(gameId, rev.clear, rev.proof));
    });

  const claimTimeout = () => run("Claiming the timeout", async () => void (await sendTx("Claiming", wallet!.lantern.claimTimeout(gameId))));

  const liftFog = () =>
    run("Lifting the fog", async () => {
      if (!fhe) return;
      const r = await readLantern.getReplayHandles(gameId);
      const trailX = [...r.trailX] as string[];
      const trailY = [...r.trailY] as string[];
      const flares = [...r.flares] as string[];
      const alarms = [...r.alarms] as string[];
      const cx = [...r.cacheX] as string[];
      const cy = [...r.cacheY] as string[];
      const all = [...trailX, ...trailY, ...flares, ...alarms, ...cx, ...cy, r.exitX as string, r.exitY as string];
      setBusy("Decrypting the full history with the KMS…");
      const d = await withRetry(() => publicDecrypt(fhe, all));
      setBusy("Verifying the KMS signatures against the contract…");
      const verified: boolean = await readLantern.verifyReplay(all, d.cleartexts, d.proof);
      const num = (h: string) => Number(d.values[h]);
      setReplay({
        trail: trailX.map((h, i) => ({ x: num(h), y: num(trailY[i]) })),
        flares: flares.map((h) => !!d.values[h]),
        alarms: alarms.map((h) => !!d.values[h]),
        caches: cx.map((h, i) => ({ x: num(h), y: num(cy[i]) })),
        exit: { x: num(r.exitX), y: num(r.exitY) },
        verified,
      });
      setReplayStep(trailX.length - 1);
    });

  // ---------------------------------------------------------------- derived board

  const myTurn =
    !!game &&
    ((role === "runner" && (game.phase === Phase.RunnerPlace || game.phase === Phase.RunnerTurn)) ||
      (role === "hunter" && game.phase === Phase.HunterTurn));
  const secondsLeft = game ? game.deadline - now : 0;
  const opponentLate =
    !!game && secondsLeft < 0 && game.phase !== Phase.Finished && game.phase !== Phase.Open && role !== "spectator" && !myTurn;

  const latestSighting = useMemo(() => {
    const s = [...history.sightings].filter((x) => x.sighted).sort((a, b) => b.round - a.round)[0];
    return s ?? null;
  }, [history.sightings]);

  const agentsByRound = useMemo(() => {
    const m: Record<number, [Pos, Pos]> = {};
    for (const h of history.hunterMoves) m[h.round] = h.agents;
    return m;
  }, [history.hunterMoves]);

  const possible = useMemo(() => {
    if (role !== "hunter" || !game || game.phase < Phase.HunterTurn) return new Set<string>();
    const clues: Parameters<typeof possibleCells>[1] = [];
    for (const s of history.sightings) if (s.sighted) clues.push({ round: s.round, kind: "sighting", district: s.district });
    for (const s of history.scans) {
      const ans = scanAnswers[s.handle];
      const at = agentsByRound[s.round]?.[s.agent];
      if (ans !== undefined && at) clues.push({ round: s.round, kind: ans ? "scanYes" : "scanNo", at });
    }
    const rounds = game.phase === Phase.HunterTurn ? game.round : game.round - 1;
    return possibleCells(rounds, clues, agentsByRound, trustSightings);
  }, [role, game, history, scanAnswers, agentsByRound, trustSightings]);

  const marks: Record<string, CellMark> = {};
  const mark = (p: Pos, m: CellMark) => (marks[key(p)] = { ...marks[key(p)], ...m });

  if (game) {
    if (replay) {
      replay.trail.slice(0, replayStep + 1).forEach((p, i) =>
        mark(p, { trailStep: i, flare: replay.flares[i] && i > 0, alarm: replay.alarms[i] && i > 0 }),
      );
      mark(replay.trail[replayStep], { runner: true });
      replay.caches.forEach((c) => mark(c, { cache: "hidden" }));
      mark(replay.exit, { exit: true });
      game.agents.forEach((a, i) => mark(a, { agent: i as 0 | 1 }));
    } else if (role === "runner") {
      game.agents.forEach((a, i) => mark(a, { agent: i as 0 | 1 }));
      if (game.phase === Phase.RunnerPlace) {
        for (let x = 0; x < 8; x++)
          for (let y = 0; y < 8; y++) {
            const p = { x, y };
            if (isStreet(p) && HQ.every((h) => dist(p, h) >= 3)) mark(p, { reachable: true });
          }
      }
      if (runnerView && runnerView.pos.x >= 0) {
        mark(runnerView.pos, { runner: true });
        if (runnerView.exit.x >= 0) mark(runnerView.exit, { exit: true });
        if (runnerView.hint >= 1 && runnerView.hint < 15) {
          for (let x = 0; x < 8; x++)
            for (let y = 0; y < 8; y++) {
              const p = { x, y };
              if (isStreet(p) && dist(p, runnerView.pos) === runnerView.hint) mark(p, { hintRing: true });
            }
        }
        if (game.phase === Phase.RunnerTurn) {
          for (let x = 0; x < 8; x++)
            for (let y = 0; y < 8; y++) {
              const p = { x, y };
              if (isStreet(p) && dist(p, runnerView.pos) <= RUNNER_SPEED) mark(p, { reachable: true });
            }
        }
      }
      if (dest) mark(dest, { selected: true });
    } else {
      game.agents.forEach((a, i) => mark(a, { agent: i as 0 | 1 }));
      if (role === "hunter") {
        possible.forEach((k) => {
          const [x, y] = k.split(",").map(Number);
          mark({ x, y }, { possible: true });
        });
        if (game.phase === Phase.HunterTurn) {
          const base = game.agents[activeAgent];
          for (let dx = -1; dx <= 1; dx++)
            for (let dy = -1; dy <= 1; dy++) {
              const p = { x: base.x + dx, y: base.y + dy };
              if (isStreet(p)) mark(p, { reachable: true });
            }
        }
        if (planned) planned.forEach((p, i) => !same(p, game.agents[i]) && mark(p, { plannedAgent: i as 0 | 1 }));
        if (scanAgent !== NO_SCAN) {
          const c = (planned ?? game.agents)[scanAgent];
          for (let x = 0; x < 8; x++)
            for (let y = 0; y < 8; y++) if (dist({ x, y }, c) <= SCAN_RANGE) mark({ x, y }, { scanArea: "yes" });
        }
      }
    }
  }

  function onCell(p: Pos) {
    if (!game || !myTurn || busy) return;
    if (role === "runner") {
      if (game.phase === Phase.RunnerPlace && HQ.every((h) => dist(p, h) >= 3)) setDest(p);
      if (game.phase === Phase.RunnerTurn && runnerView && dist(p, runnerView.pos) <= RUNNER_SPEED) setDest(p);
    } else if (role === "hunter") {
      if (dist(p, game.agents[activeAgent]) > 1) return;
      const next: [Pos, Pos] = [...(planned ?? game.agents)] as [Pos, Pos];
      next[activeAgent] = p;
      setPlanned(next);
      if (activeAgent === 0) setActiveAgent(1);
    }
  }

  // ---------------------------------------------------------------- render

  if (!game) return <div className="panel">Loading game #{gameId.toString()}…</div>;
  if (game.phase === Phase.None) return <div className="panel">Game #{gameId.toString()} does not exist.</div>;

  const finished = game.phase === Phase.Finished;
  const iWon = finished && game.winner.toLowerCase() === me;
  const turnLabel =
    game.phase === Phase.Open
      ? "Waiting for an opponent to join"
      : game.phase === Phase.RunnerPlace
        ? "The Runner is choosing a hideout"
        : game.phase === Phase.HunterTurn
          ? "Hunter's turn"
          : game.phase === Phase.RunnerTurn
            ? "Runner's turn"
            : "Game over";

  return (
    <div className="game">
      <div className="game-top">
        <button className="link" onClick={onBack}>
          ← Lobby
        </button>
        <h2>
          Game #{gameId.toString()} <span className={`role ${role}`}>{role === "spectator" ? "Spectating" : `You are the ${role}`}</span>
        </h2>
        <div className="meta">
          <span>
            Round {Math.min(game.round, MAX_ROUNDS)}/{MAX_ROUNDS}
          </span>
          <span className={myTurn ? "turn mine" : "turn"}>{myTurn ? "Your move" : turnLabel}</span>
          {!finished && game.phase !== Phase.Open && (
            <span className={secondsLeft < 60 ? "clock low" : "clock"}>
              {secondsLeft > 0 ? `${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, "0")}` : "time's up"}
            </span>
          )}
        </div>
      </div>

      <div className="game-body">
        <div>
          {chainView ? (
            <ChainView game={game} handles={handles} />
          ) : (
            <Board
              marks={marks}
              fog={role === "hunter" || role === "spectator"}
              sightedDistrict={!replay && latestSighting && latestSighting.round >= game.round - 1 ? latestSighting.district : null}
              onCell={myTurn ? onCell : undefined}
              caption={boardCaption(role, game, runnerView, !!replay)}
            />
          )}
          <label className="toggle">
            <input type="checkbox" checked={chainView} onChange={(e) => setChainView(e.target.checked)} /> Show what the
            blockchain sees
          </label>
        </div>

        <aside className="side">
          {busy && <div className="busy">{busy}</div>}
          {error && (
            <div className="error" onClick={() => setError(null)}>
              {error}
            </div>
          )}

          {finished && (
            <div className={`panel result ${iWon ? "won" : ""}`}>
              <h3>{game.endReason === EndReason.Cancelled ? "Cancelled" : iWon ? "You won!" : role === "spectator" ? "Game over" : "You lost"}</h3>
              <p>{END_TEXT[game.endReason]}</p>
              {game.endReason !== EndReason.Cancelled && (
                <p className="small">The winner received the whole encrypted pot of OIL.</p>
              )}
              {game.endReason !== EndReason.Cancelled && !replay && (
                <button className="primary" disabled={!!busy || !fhe} onClick={liftFog}>
                  Lift the fog and verify the replay
                </button>
              )}
              {replay && (
                <div className="replay">
                  <p className={replay.verified ? "ok" : "bad"}>
                    {replay.verified ? "✓ Every value matches Zama's KMS signatures (checked by the contract)." : "✗ Verification failed"}
                  </p>
                  <input
                    type="range"
                    min={0}
                    max={replay.trail.length - 1}
                    value={replayStep}
                    onChange={(e) => setReplayStep(Number(e.target.value))}
                  />
                  <p className="small">
                    Step {replayStep}: Runner at {cellName(replay.trail[replayStep])}
                    {replayStep > 0 && replay.flares[replayStep] ? " · fired a flare ✦" : ""}
                    {replayStep > 0 && replay.alarms[replayStep] ? " · tripped an alarm !" : ""}
                  </p>
                  <p className="small">
                    ◇ caches at {replay.caches.map(cellName).join(", ")} · ⇲ exit at {cellName(replay.exit)}
                  </p>
                </div>
              )}
            </div>
          )}

          {game.phase === Phase.Open && (
            <div className="panel">
              <h3>Waiting for an opponent</h3>
              <p>Share this link so a friend can join as the {game.runner === "0x0000000000000000000000000000000000000000" ? "Runner" : "Hunter"}:</p>
              <code className="share">{window.location.href}</code>
              {game.creator.toLowerCase() === me && (
                <button disabled={!!busy} onClick={() => run("Cancelling", async () => void (await sendTx("Cancelling", wallet!.lantern.cancelGame(gameId))))}>
                  Cancel and refund my stake
                </button>
              )}
            </div>
          )}

          {role === "runner" && !finished && game.phase !== Phase.Open && (
            <RunnerPanel
              game={game}
              view={runnerView}
              dest={dest}
              flare={flare}
              setFlare={setFlare}
              flareDistrict={flareDistrict}
              setFlareDistrict={setFlareDistrict}
              busy={!!busy}
              onPlace={placeRunner}
              onMove={runnerMove}
              onClaimEscape={claimEscape}
            />
          )}

          {role === "hunter" && !finished && game.phase !== Phase.Open && (
            <HunterPanel
              game={game}
              planned={planned}
              activeAgent={activeAgent}
              setActiveAgent={setActiveAgent}
              scanAgent={scanAgent}
              setScanAgent={setScanAgent}
              resetPlan={() => setPlanned(null)}
              busy={!!busy}
              onMove={hunterMove}
              onClaimCapture={claimCapture}
              trustSightings={trustSightings}
              setTrustSightings={setTrustSightings}
              possibleCount={possible.size}
            />
          )}

          {opponentLate && (
            <div className="panel">
              <p>Your opponent ran out of time.</p>
              <button className="primary" disabled={!!busy} onClick={claimTimeout}>
                Claim the win
              </button>
            </div>
          )}

          <Log history={history} scanAnswers={scanAnswers} role={role} />
        </aside>
      </div>
    </div>
  );
}

function boardCaption(role: string, game: GameState, view: RunnerView | null, replaying: boolean) {
  if (replaying) return "The fog is lifted: this is the Runner's real trail, decrypted and verified.";
  if (role === "runner") {
    if (game.phase === Phase.RunnerPlace) return "Pick a hideout at least 3 blocks from police HQ. Only you will ever see it.";
    if (view && view.hint < 15 && view.hint > 0) return `A cache is exactly ${view.hint} block${view.hint > 1 ? "s" : ""} away: somewhere on the glowing ring.`;
    if (view && view.hint === 0) return "You're standing where a cache was.";
    return "Only you can see your position and the exit.";
  }
  if (role === "hunter") return "Shaded streets are where the Runner could be, given every clue you have.";
  return "Spectators see only what is public: two agents and the sightings.";
}

function RunnerPanel(p: {
  game: GameState;
  view: RunnerView | null;
  dest: Pos | null;
  flare: boolean;
  setFlare: (b: boolean) => void;
  flareDistrict: number;
  setFlareDistrict: (n: number) => void;
  busy: boolean;
  onPlace: () => void;
  onMove: () => void;
  onClaimEscape: () => void;
}) {
  const { game, view } = p;
  const canClaim = !!view && view.found >= 2 && view.exit.x === view.pos.x && view.exit.y === view.pos.y && game.runnerRevealPending;
  return (
    <div className="panel">
      <h3>Runner</h3>
      {view && (
        <ul className="stats">
          <li>
            Caches looted <b>{view.found}/2</b>
          </li>
          <li>
            Exit <b>{view.exit.x >= 0 ? cellName(view.exit) : "…"}</b> <span className="lock">only you</span>
          </li>
          <li>
            Nearest cache <b>{view.hint >= 15 ? "none left" : `${view.hint} blocks`}</b> <span className="lock">only you</span>
          </li>
        </ul>
      )}
      {game.phase === Phase.RunnerPlace && (
        <>
          <p>Click a glowing street to choose where you start.</p>
          <button className="primary" disabled={!p.dest || p.busy} onClick={p.onPlace}>
            {p.dest ? `Hide at ${cellName(p.dest)} (encrypted)` : "Pick a cell"}
          </button>
        </>
      )}
      {game.phase === Phase.RunnerTurn && (
        <>
          <p>Move up to {RUNNER_SPEED} blocks. Walking into an agent gets you caught.</p>
          <label className="check">
            <input type="checkbox" checked={p.flare} onChange={(e) => p.setFlare(e.target.checked)} /> Fire a flare ({FLARE_COST} OIL): fake a
            sighting in
            <select value={p.flareDistrict} onChange={(e) => p.setFlareDistrict(Number(e.target.value))} disabled={!p.flare}>
              {DISTRICTS.map((d, i) => (
                <option key={d.name} value={i}>
                  {d.name}
                </option>
              ))}
            </select>
          </label>
          <p className="small">
            Your move, your flare choice and its district are all encrypted. The Hunter can't tell a flare from a real alarm.
          </p>
          <button className="primary" disabled={!p.dest || p.busy} onClick={p.onMove}>
            {p.dest ? `Move to ${cellName(p.dest)}${p.flare ? " + flare" : ""}` : "Pick a destination"}
          </button>
        </>
      )}
      {game.phase === Phase.HunterTurn && <p>The Hunter is moving. Stay calm.</p>}
      {canClaim && (
        <button className="primary" disabled={p.busy} onClick={p.onClaimEscape}>
          Claim your escape now
        </button>
      )}
    </div>
  );
}

function HunterPanel(p: {
  game: GameState;
  planned: [Pos, Pos] | null;
  activeAgent: 0 | 1;
  setActiveAgent: (a: 0 | 1) => void;
  scanAgent: number;
  setScanAgent: (n: number) => void;
  resetPlan: () => void;
  busy: boolean;
  onMove: () => void;
  onClaimCapture: () => void;
  trustSightings: boolean;
  setTrustSightings: (b: boolean) => void;
  possibleCount: number;
}) {
  const { game } = p;
  const a = p.planned ?? game.agents;
  return (
    <div className="panel">
      <h3>Hunter</h3>
      <p className="small">
        The Runner could be on <b>{p.possibleCount}</b> streets.{" "}
        <label className="check inline">
          <input type="checkbox" checked={p.trustSightings} onChange={(e) => p.setTrustSightings(e.target.checked)} /> trust sightings
          (they might be flares)
        </label>
      </p>
      {game.phase === Phase.HunterTurn ? (
        <>
          <div className="agents">
            {[0, 1].map((i) => (
              <button key={i} className={p.activeAgent === i ? "agent-btn on" : "agent-btn"} onClick={() => p.setActiveAgent(i as 0 | 1)}>
                Agent {i === 0 ? "A" : "B"} → {cellName(a[i])}
              </button>
            ))}
            <button className="link" onClick={p.resetPlan}>
              reset
            </button>
          </div>
          <p className="small">Select an agent, then click a neighbouring street (or leave it in place).</p>
          <label className="check">
            Scan ({SCAN_COST} OIL):
            <select value={p.scanAgent} onChange={(e) => p.setScanAgent(Number(e.target.value))}>
              <option value={NO_SCAN}>no scan</option>
              <option value={0}>around Agent A</option>
              <option value={1}>around Agent B</option>
            </select>
          </label>
          <p className="small">A scan answers "is the Runner within {SCAN_RANGE} blocks?". Only you can decrypt the answer.</p>
          <button className="primary" disabled={p.busy} onClick={p.onMove}>
            Move agents{p.scanAgent !== NO_SCAN ? " + scan" : ""}
          </button>
        </>
      ) : (
        <p>The Runner is moving in the dark…</p>
      )}
      {game.phase === Phase.RunnerTurn && game.hunterRevealPending && (
        <button disabled={p.busy} onClick={p.onClaimCapture}>
          I think I caught them: reveal
        </button>
      )}
    </div>
  );
}

function Log({ history, scanAnswers, role }: { history: History; scanAnswers: Record<string, boolean>; role: string }) {
  const rows: { round: number; text: string; cls?: string }[] = [];
  for (const s of history.sightings)
    if (s.sighted) rows.push({ round: s.round, text: `Sighting reported in ${DISTRICTS[s.district].name} (alarm or flare?)`, cls: "sight" });
  for (const s of history.scans) {
    const ans = scanAnswers[s.handle];
    rows.push({
      round: s.round,
      text:
        role === "hunter"
          ? `Scan around Agent ${s.agent === 0 ? "A" : "B"}: ${ans === undefined ? "decrypting…" : ans ? "Runner within 2 blocks!" : "nothing"}`
          : `The Hunter scanned around Agent ${s.agent === 0 ? "A" : "B"} (result is private)`,
      cls: "scan",
    });
  }
  rows.sort((a, b) => b.round - a.round);
  return (
    <div className="panel log">
      <h3>Public log</h3>
      {rows.length === 0 ? <p className="small">Nothing has been reported yet.</p> : null}
      <ul>
        {rows.map((r, i) => (
          <li key={i} className={r.cls}>
            <span>R{r.round}</span> {r.text}
          </li>
        ))}
      </ul>
    </div>
  );
}

function ChainView({ game, handles }: { game: GameState; handles: string[] }) {
  const labels = ["runner x", "runner y", "caches found", "cache hint", "exit x", "exit y", "sighted?", "district", "status", "caught?"];
  return (
    <div className="chainview">
      <h3>What the blockchain sees</h3>
      <p className="small">
        Public: agents at {cellName(game.agents[0])} and {cellName(game.agents[1])}, round {game.round}. Everything else is an FHE ciphertext:
      </p>
      <table>
        <tbody>
          {labels.map((l, i) => (
            <tr key={l}>
              <td>{l}</td>
              <td>
                <code>{handles[i] ? `${handles[i].slice(0, 18)}…${handles[i].slice(-6)}` : "…"}</code>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="small">Nobody can read these, not even validators or the game's developer.</p>
    </div>
  );
}

