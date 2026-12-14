import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FhevmInstance } from "@zama-fhe/relayer-sdk/web";
import { CityMap, type CityFx } from "./CityMap";
import type { CityView } from "../game/CityScene";
import { LANTERN_ADDRESS, TOKEN_ADDRESS, errorText, shortAddr, type Wallet } from "../lib/chain";
import { publicDecrypt, userDecrypt, ZERO_HANDLE } from "../lib/fhe";
import {
  DISTRICTS,
  END_TEXT,
  EndReason,
  FLARE_COST,
  MAX_ROUNDS,
  NO_SCAN,
  Phase,
  RUNNER_SPEED,
  SCAN_COST,
  STAKE,
  Status,
  cellName,
  dist,
  parseGame,
  possibleCells,
  same,
  streets,
  validStart,
  type Clue,
  type GameState,
  type Pos,
  type RoundOutcome,
} from "../lib/game";
import { loadHistory, orderMemory, readLantern, scanMemory, type History } from "../lib/history";
import { withRetry } from "../lib/retry";

type Props = { gameId: bigint; wallet: Wallet | null; fhe: FhevmInstance | null; onBack: () => void };
type Role = "runner" | "hunter" | "spectator";
type RunnerView = { pos: Pos; found: number; hint: number; exit: Pos };
type Replay = { trail: Pos[]; flares: boolean[]; alarms: boolean[]; caches: Pos[]; exit: Pos; verified: boolean };
type Busy = { title: string; step: string } | null;
type FeedItem = { round: number; icon: string; text: string; tone?: "good" | "bad" | "info" | "private" };
type Pending = RoundOutcome & { clear: string; proof: string };

const ZERO_ADDR = "0x0000000000000000000000000000000000000000";

/** The Runner's own flares, remembered locally so their screen can tell its bluffs from real alarms. */
const flareMemory = {
  set: (id: bigint, round: number, d: number | null) =>
    localStorage.setItem(`lantern:flare:${LANTERN_ADDRESS}:${id}:${round}`, d === null ? "" : String(d)),
  get: (id: bigint, round: number) => {
    const v = localStorage.getItem(`lantern:flare:${LANTERN_ADDRESS}:${id}:${round}`);
    return v ? Number(v) : null;
  },
};

export function GameScreen({ gameId, wallet, fhe, onBack }: Props) {
  const fx = useRef<CityFx>(null);
  const [game, setGame] = useState<GameState | null>(null);
  const [history, setHistory] = useState<History>({ rounds: [], scans: [] });
  const [pending, setPending] = useState<Pending | null>(null);
  const [runnerView, setRunnerView] = useState<RunnerView | null>(null);
  const [scanAnswers, setScanAnswers] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const [chainView, setChainView] = useState(false);
  const [handles, setHandles] = useState<{ label: string; handle: string; who: string }[]>([]);
  const [replay, setReplay] = useState<Replay | null>(null);
  const [replayStep, setReplayStep] = useState(0);

  // Runner plan
  const [dest, setDest] = useState<Pos | null>(null);
  const [flare, setFlare] = useState(false);
  const [flareDistrict, setFlareDistrict] = useState(0);
  // Hunter plan
  const [orders, setOrders] = useState<[Pos, Pos] | null>(null);
  const [activeUnit, setActiveUnit] = useState<0 | 1>(0);
  const [scan, setScan] = useState<number>(NO_SCAN);
  const [trust, setTrust] = useState(true);

  const me = wallet?.address.toLowerCase();
  const role: Role = !game ? "spectator" : game.runner.toLowerCase() === me ? "runner" : game.hunter.toLowerCase() === me ? "hunter" : "spectator";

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

  // Fetch the round outcome as soon as it is publicly decryptable, so both screens animate it
  // without waiting for the next transaction.
  useEffect(() => {
    if (!fhe || !game?.revealPending) {
      setPending(null);
      return;
    }
    let stop = false;
    (async () => {
      const h = (await readLantern.getPendingHandles(gameId)) as string[];
      const r = await withRetry(() => publicDecrypt(fhe, [...h]));
      if (stop) return;
      const n = (i: number) => Number(r.values[h[i]]);
      setPending({
        round: game.round,
        sighted: !!r.values[h[0]],
        district: n(1),
        status: n(2),
        units: [
          { x: n(3), y: n(4) },
          { x: n(5), y: n(6) },
        ],
        clear: r.cleartexts,
        proof: r.proof,
      });
    })().catch((e) => setError(errorText(e)));
    return () => {
      stop = true;
    };
  }, [fhe, game?.revealPending, game?.round, gameId]);

  // Reset plans when the turn changes.
  useEffect(() => {
    setDest(null);
    setFlare(false);
    setOrders(null);
    setScan(NO_SCAN);
    setActiveUnit(0);
  }, [game?.phase, game?.round]);

  // ---------------------------------------------------------------- private views

  const decryptRunner = useCallback(async () => {
    if (!wallet || !fhe || !game || role !== "runner") return;
    const hs = (await readLantern.getRunnerHandles(gameId)) as string[];
    const live = game.phase >= Phase.HunterTurn ? hs : [hs[4], hs[5]]; // before placement only the exit exists
    const r = await withRetry(() =>
      userDecrypt(fhe, wallet.signer, live.map((h) => ({ handle: h, contract: LANTERN_ADDRESS })), [LANTERN_ADDRESS, TOKEN_ADDRESS]),
    );
    const n = (h: string) => (h === ZERO_HANDLE || r[h] === undefined ? -1 : Number(r[h]));
    const [x, y, found, hint, ex, ey] = hs;
    const next = { pos: { x: n(x), y: n(y) }, found: Math.max(0, n(found)), hint: n(hint), exit: { x: n(ex), y: n(ey) } };
    if (game.phase < Phase.HunterTurn) next.pos = { x: -1, y: -1 };
    setRunnerView((prev) => {
      if (prev && prev.pos.x >= 0 && next.found > prev.found) setTimeout(() => fx.current?.loot(next.pos), 1200);
      return next;
    });
  }, [wallet, fhe, game, role, gameId]);

  useEffect(() => {
    if (role === "runner" && game && game.phase >= Phase.RunnerPlace) decryptRunner().catch((e) => setError(errorText(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [role, game?.round, game?.phase, game?.revealPending, !!fhe]);

  // Hunter: decrypt scan answers.
  useEffect(() => {
    if (role !== "hunter" || !wallet || !fhe) return;
    const missing = history.scans.filter((s) => scanAnswers[s.handle] === undefined && (scanMemory.get(gameId, s.round) ?? NO_SCAN) !== NO_SCAN);
    if (missing.length === 0) return;
    withRetry(() =>
      userDecrypt(fhe, wallet.signer, missing.map((s) => ({ handle: s.handle, contract: LANTERN_ADDRESS })), [LANTERN_ADDRESS, TOKEN_ADDRESS]),
    )
      .then((r) => setScanAnswers((prev) => ({ ...prev, ...Object.fromEntries(missing.map((s) => [s.handle, !!r[s.handle]])) })))
      .catch((e) => setError(errorText(e)));
  }, [role, wallet, fhe, history.scans, scanAnswers, gameId]);

  // ---------------------------------------------------------------- derived

  const outcomes = useMemo(() => {
    const list = [...history.rounds];
    if (pending && !list.some((o) => o.round === pending.round)) list.push(pending);
    return list.sort((a, b) => a.round - b.round);
  }, [history.rounds, pending]);

  const shownUnits: [Pos, Pos] | null = game ? (pending ? pending.units : game.units) : null;

  const clues = useMemo(() => {
    const out: Clue[] = [];
    for (const s of history.scans) {
      const unit = scanMemory.get(gameId, s.round);
      const ans = scanAnswers[s.handle];
      const o = outcomes.find((x) => x.round === s.round);
      if (unit === null || unit === NO_SCAN || ans === undefined || !o) continue;
      out.push({ round: s.round, kind: ans ? "scanYes" : "scanNo", at: o.units[unit] });
    }
    return out;
  }, [history.scans, scanAnswers, outcomes, gameId]);

  const possible = useMemo(() => {
    if (role === "runner" || !game || game.phase < Phase.HunterTurn || replay) return null;
    return possibleCells(outcomes, clues, trust);
  }, [role, game, outcomes, clues, trust, replay]);

  // Play each round's outcome once (sighting, scan sweep, capture or escape).
  const played = useRef<number>(-1);
  useEffect(() => {
    const last = outcomes[outcomes.length - 1];
    if (!last || last.round === played.current || !game) return;
    const firstLoad = played.current === -1;
    played.current = last.round;
    if (firstLoad && !pending) return; // don't replay an old round when the page opens
    const t = setTimeout(() => {
      if (last.sighted) {
        const mine = role === "runner" && flareMemory.get(gameId, last.round) === last.district;
        const name = DISTRICTS[last.district].name.toUpperCase();
        fx.current?.sighting(last.district, mine ? `YOUR FLARE · ${name}` : `SIGHTING · ${name}`);
      }
      if (role === "hunter") {
        const s = history.scans.find((x) => x.round === last.round);
        const unit = scanMemory.get(gameId, last.round);
        if (s && unit !== null && unit !== NO_SCAN) fx.current?.scan(last.units[unit], scanAnswers[s.handle] ?? null);
      }
      if (last.status === Status.Caught) fx.current?.captured(role === "runner" ? (runnerView?.pos ?? null) : null);
      if (last.status === Status.Escaped) fx.current?.escaped(role === "runner" ? (runnerView?.exit ?? null) : null);
    }, 1000);
    return () => clearTimeout(t);
  }, [outcomes, game, role, gameId, pending, history.scans, scanAnswers, runnerView]);

  // Big stamp when the game ends.
  const stamped = useRef(false);
  useEffect(() => {
    if (!game || game.phase !== Phase.Finished || stamped.current || game.endReason === EndReason.Cancelled) return;
    stamped.current = true;
    if (game.endReason === EndReason.OutOfTime) fx.current?.stamp("SUNDOWN", "#6a3fa0");
    if (game.endReason === EndReason.Timeout) fx.current?.stamp("TIME OUT", "#495057");
  }, [game]);

  // ---------------------------------------------------------------- actions

  async function run(title: string, fn: () => Promise<void>) {
    setError(null);
    setBusy({ title, step: "Preparing…" });
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  }
  const step = (title: string, s: string) => setBusy({ title, step: s });

  async function sendTx(title: string, txPromise: Promise<{ wait: () => Promise<unknown> }>) {
    step(title, "Confirm in your wallet");
    const tx = await txPromise;
    step(title, "Waiting for Sepolia to include it");
    await tx.wait();
  }

  async function revealArgs(title: string) {
    if (!game?.revealPending || !fhe) return { clear: "0x", proof: "0x", ends: false };
    step(title, "Fetching the KMS proof for last round");
    let p: { clear: string; proof: string; status: number } | null = pending;
    if (!p) {
      const h = (await readLantern.getPendingHandles(gameId)) as string[];
      const r = await withRetry(() => publicDecrypt(fhe, [...h]));
      p = { clear: r.cleartexts, proof: r.proof, status: Number(r.values[h[2]]) };
    }
    return { clear: p.clear, proof: p.proof, ends: p.status !== Status.Running || game.round >= MAX_ROUNDS };
  }

  const placeRunner = () =>
    run("Hiding", async () => {
      if (!wallet || !fhe || !dest) return;
      step("Hiding", "Encrypting your hideout in the browser");
      const enc = await fhe.createEncryptedInput(LANTERN_ADDRESS, wallet.address).add8(dest.x).add8(dest.y).encrypt();
      await sendTx("Hiding", wallet.lantern.placeRunner(gameId, enc.handles[0], enc.handles[1], enc.inputProof));
    });

  const runnerMove = () =>
    run("Moving", async () => {
      if (!wallet || !fhe || !dest || !game) return;
      step("Moving", "Encrypting your move and flare");
      const enc = await fhe
        .createEncryptedInput(LANTERN_ADDRESS, wallet.address)
        .add8(dest.x)
        .add8(dest.y)
        .addBool(flare)
        .add8(flareDistrict)
        .encrypt();
      flareMemory.set(gameId, game.round, flare ? flareDistrict : null);
      await sendTx("Moving", wallet.lantern.runnerMove(gameId, enc.handles[0], enc.handles[1], enc.handles[2], enc.handles[3], enc.inputProof));
      if (flare) fx.current?.flare(flareDistrict);
    });

  const hunterCommit = () =>
    run("Sealing orders", async () => {
      if (!wallet || !fhe || !game || !shownUnits) return;
      const rev = await revealArgs("Sealing orders");
      if (rev.ends) {
        await sendTx("Publishing the result", wallet.lantern.revealRound(gameId, rev.clear, rev.proof));
        return;
      }
      const o = orders ?? shownUnits;
      step("Sealing orders", "Encrypting both units' orders and your scan");
      const enc = await fhe
        .createEncryptedInput(LANTERN_ADDRESS, wallet.address)
        .add8(o[0].x)
        .add8(o[1].x)
        .add8(o[0].y)
        .add8(o[1].y)
        .add8(scan)
        .encrypt();
      const round = game.revealPending ? game.round + 1 : game.round;
      scanMemory.set(gameId, round, scan);
      orderMemory.set(gameId, round, o);
      await sendTx(
        "Sealing orders",
        wallet.lantern.hunterMove(gameId, [enc.handles[0], enc.handles[1]], [enc.handles[2], enc.handles[3]], enc.handles[4], enc.inputProof, rev.clear, rev.proof),
      );
    });

  const publishResult = () =>
    run("Settling", async () => {
      if (!wallet) return;
      const rev = await revealArgs("Settling");
      await sendTx("Settling", wallet.lantern.revealRound(gameId, rev.clear, rev.proof));
    });

  const claimTimeout = () =>
    run("Claiming the win", async () => {
      if (!wallet || !game) return;
      if (game.phase === Phase.HunterTurn && game.revealPending) {
        const rev = await revealArgs("Claiming the win");
        await sendTx("Publishing last round", wallet.lantern.revealRound(gameId, rev.clear, rev.proof));
        const g = parseGame(gameId, await readLantern.getGame(gameId));
        if (g.phase === Phase.Finished) return;
      }
      await sendTx("Claiming the win", wallet.lantern.claimTimeout(gameId));
    });

  const cancel = () => run("Cancelling", async () => void (await sendTx("Cancelling", wallet!.lantern.cancelGame(gameId))));

  const liftFog = () =>
    run("Lifting the fog", async () => {
      if (!fhe) return;
      const r = await readLantern.getReplayHandles(gameId);
      const trailX = [...r.trailX] as string[];
      const trailY = [...r.trailY] as string[];
      const flares = [...r.flares] as string[];
      const alarms = [...r.alarms] as string[];
      const cxs = [...r.cacheX] as string[];
      const cys = [...r.cacheY] as string[];
      const all = [...trailX, ...trailY, ...flares, ...alarms, ...cxs, ...cys, r.exitX as string, r.exitY as string];
      step("Lifting the fog", "Decrypting the whole history with Zama's KMS");
      const d = await withRetry(() => publicDecrypt(fhe, all));
      step("Lifting the fog", "Checking the KMS signatures in the contract");
      const verified: boolean = await readLantern.verifyReplay(all, d.cleartexts, d.proof);
      const num = (h: string) => Number(d.values[h]);
      setReplay({
        trail: trailX.map((h, i) => ({ x: num(h), y: num(trailY[i]) })),
        flares: flares.map((h) => !!d.values[h]),
        alarms: alarms.map((h) => !!d.values[h]),
        caches: cxs.map((h, i) => ({ x: num(h), y: num(cys[i]) })),
        exit: { x: num(r.exitX), y: num(r.exitY) },
        verified,
      });
      setReplayStep(0);
    });

  // Auto-play the replay.
  useEffect(() => {
    if (!replay || replayStep >= replay.trail.length - 1) return;
    const t = setTimeout(() => setReplayStep((s) => s + 1), 1100);
    return () => clearTimeout(t);
  }, [replay, replayStep]);

  // Chain view: the raw handles anyone can see onchain.
  useEffect(() => {
    if (!chainView || !game || game.phase < Phase.HunterTurn) return;
    (async () => {
      const r = (await readLantern.getRunnerHandles(gameId)) as string[];
      const o = (await readLantern.getOrderHandles(gameId)) as string[];
      const pot = (await readLantern.potHandle(gameId)) as string;
      setHandles([
        { label: "Runner x", handle: r[0], who: "Runner only" },
        { label: "Runner y", handle: r[1], who: "Runner only" },
        { label: "Caches looted", handle: r[2], who: "Runner only" },
        { label: "Distance to cache", handle: r[3], who: "Runner only" },
        { label: "Exit x", handle: r[4], who: "Runner only" },
        { label: "Exit y", handle: r[5], who: "Runner only" },
        { label: "Unit 1 order x", handle: o[0], who: "Hunter only" },
        { label: "Unit 1 order y", handle: o[1], who: "Hunter only" },
        { label: "Unit 2 order x", handle: o[2], who: "Hunter only" },
        { label: "Unit 2 order y", handle: o[3], who: "Hunter only" },
        { label: "Pot (cUSDC)", handle: pot, who: "Contract only" },
      ]);
    })().catch(() => {});
  }, [chainView, game, gameId]);

  // ---------------------------------------------------------------- city view

  const resultReady = !!game && !!pending && (pending.status !== Status.Running || game.round >= MAX_ROUNDS);
  const myTurn =
    !!game &&
    ((role === "runner" && (game.phase === Phase.RunnerPlace || game.phase === Phase.RunnerTurn)) || (role === "hunter" && game.phase === Phase.HunterTurn));
  const canAct = myTurn && !busy && !resultReady;

  const view: CityView = useMemo(() => {
    const v: CityView = { mode: "game", units: shownUnits, round: game?.round ?? 0 };
    if (!game) return v;
    if (replay) {
      v.trail = replay.trail.slice(0, replayStep + 1);
      v.runner = replay.trail[replayStep];
      v.caches = replay.caches.map((p) => ({ p }));
      v.exit = replay.exit;
      return v;
    }
    const last = outcomes.length ? outcomes[outcomes.length - 1] : null;
    v.sightedDistrict = last?.sighted ? last.district : null;

    if (role === "runner") {
      if (runnerView && runnerView.exit.x >= 0) v.exit = runnerView.exit;
      if (runnerView && runnerView.pos.x >= 0) {
        v.runner = runnerView.pos;
        v.hint = runnerView.hint;
      }
      if (game.phase === Phase.RunnerPlace) v.targets = streets().filter(validStart);
      if (game.phase === Phase.RunnerTurn && runnerView && runnerView.pos.x >= 0)
        v.targets = streets().filter((p) => dist(p, runnerView.pos) <= RUNNER_SPEED);
      v.runnerGhost = dest;
    } else {
      v.possible = possible;
      if (role === "hunter" && shownUnits) {
        if (game.phase === Phase.HunterTurn) {
          const o = orders ?? shownUnits;
          v.ghosts = o;
          v.activeUnit = activeUnit;
          v.targets = streets().filter((p) => dist(p, shownUnits[activeUnit]) <= 1);
          if (scan !== NO_SCAN) v.scanFrom = o[scan];
        } else if (game.phase === Phase.RunnerTurn) {
          v.ghosts = orderMemory.get<[Pos, Pos]>(gameId, game.round) ?? undefined;
        }
      }
    }
    v.selectable = canAct;
    return v;
  }, [game, replay, replayStep, outcomes, role, runnerView, dest, possible, shownUnits, orders, activeUnit, scan, canAct, gameId]);

  function onCell(p: Pos) {
    if (!game || !canAct) return;
    if (role === "runner") setDest(p);
    else if (role === "hunter" && shownUnits) {
      const next = [...(orders ?? shownUnits)] as [Pos, Pos];
      next[activeUnit] = p;
      setOrders(next);
      if (activeUnit === 0) setActiveUnit(1);
    }
  }

  // ---------------------------------------------------------------- feed

  const feed: FeedItem[] = useMemo(() => {
    const items: FeedItem[] = [];
    if (!game) return items;
    for (const o of outcomes) {
      items.push({ round: o.round, icon: "🚓", text: `Units moved to ${cellName(o.units[0])} and ${cellName(o.units[1])}.`, tone: "info" });
      if (o.sighted) {
        const own = role === "runner" && flareMemory.get(gameId, o.round) === o.district;
        items.push({
          round: o.round,
          icon: own ? "✦" : "🚨",
          text: own
            ? `Your flare lit up ${DISTRICTS[o.district].name}. The Hunter can't tell it from a real alarm.`
            : `Sighting in ${DISTRICTS[o.district].name}. A real alarm, or a flare?`,
          tone: own ? "private" : "bad",
        });
      } else items.push({ round: o.round, icon: "🌫", text: "Quiet round. No sighting.", tone: "info" });
      if (role === "hunter") {
        const s = history.scans.find((x) => x.round === o.round);
        const unit = scanMemory.get(gameId, o.round);
        if (s && unit !== null && unit !== NO_SCAN) {
          const a = scanAnswers[s.handle];
          items.push({
            round: o.round,
            icon: "📡",
            text:
              a === undefined
                ? `Scan from unit ${unit + 1}: decrypting…`
                : a
                  ? `Scan from unit ${unit + 1}: the Runner is within 2 blocks!`
                  : `Scan from unit ${unit + 1}: nothing within 2 blocks.`,
            tone: "private",
          });
        }
      }
      if (o.status === Status.Caught) items.push({ round: o.round, icon: "🚔", text: "A unit cornered the Runner!", tone: "bad" });
      if (o.status === Status.Escaped) items.push({ round: o.round, icon: "🏁", text: "The Runner reached the exit with the loot!", tone: "good" });
    }
    return items.reverse();
  }, [outcomes, game, role, gameId, history.scans, scanAnswers]);

  // ---------------------------------------------------------------- render

  if (!game) return <div className="loading-card">Loading game #{gameId.toString()}…</div>;
  if (game.phase === Phase.None) return <div className="loading-card">Game #{gameId.toString()} does not exist.</div>;

  const finished = game.phase === Phase.Finished;
  const iWon = finished && game.winner.toLowerCase() === me;
  const secondsLeft = game.deadline - now;
  const waitingOn = game.phase === Phase.RunnerPlace || game.phase === Phase.RunnerTurn ? "runner" : game.phase === Phase.HunterTurn ? "hunter" : null;
  const opponentLate = !finished && game.phase > Phase.Open && secondsLeft < 0 && role !== "spectator" && waitingOn !== role;

  return (
    <div className="game">
      <div className="game-main">
        <div className="map-frame">
          <CityMap ref={fx} view={view} onCell={onCell} />
          <div className="map-hud">
            <div className={`hud-chip role-${role}`}>{role === "spectator" ? "Spectating" : role === "runner" ? "You are the Runner" : "You are the Hunter"}</div>
            <div className="hud-chip">
              Round <b>{Math.max(1, Math.min(game.round, MAX_ROUNDS))}</b>/{MAX_ROUNDS}
            </div>
            {!finished && game.phase > Phase.Open && (
              <div className={`hud-chip ${secondsLeft < 60 ? "hot" : ""}`}>
                ⏱ {secondsLeft > 0 ? `${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, "0")}` : "time's up"}
              </div>
            )}
          </div>
          <RoundPips round={game.round} />
        </div>
        <div className="under-map">
          <Legend role={role} />
          <label className="switch">
            <input type="checkbox" checked={chainView} onChange={(e) => setChainView(e.target.checked)} />
            <span className="track" /> Show what the blockchain sees
          </label>
        </div>
        {chainView && <ChainView handles={handles} game={game} />}
      </div>

      <aside className="side">
        <div className="side-top">
          <button className="ghost-btn" onClick={onBack}>
            ← Lobby
          </button>
          <span className="game-id">Game #{gameId.toString()}</span>
        </div>

        <PlayersCard game={game} me={me} />
        {!finished && game.phase > Phase.Open && <RoundTracker game={game} pending={!!pending} />}

        {busy && (
          <div className="card busy">
            <div className="spinner" />
            <div>
              <b>{busy.title}</b>
              <div className="muted">{busy.step}</div>
            </div>
          </div>
        )}
        {error && (
          <div className="card error" onClick={() => setError(null)} title="Click to dismiss">
            {error}
          </div>
        )}

        {finished && (
          <div className={`card result ${iWon ? "won" : role === "spectator" ? "" : "lost"}`}>
            <div className="result-title">
              {game.endReason === EndReason.Cancelled ? "Cancelled" : iWon ? "You won!" : role === "spectator" ? "Game over" : "You lost"}
            </div>
            <p>{END_TEXT[game.endReason]}</p>
            {game.endReason !== EndReason.Cancelled && (
              <p className="muted">The winner took the encrypted pot: both {STAKE} cUSDC stakes plus every flare and scan fee.</p>
            )}
            {game.endReason !== EndReason.Cancelled && !replay && (
              <button className="btn primary big" disabled={!!busy || !fhe} onClick={liftFog}>
                Lift the fog: replay the Runner's route
              </button>
            )}
            {replay && (
              <div className="replay">
                <div className={replay.verified ? "verify ok" : "verify bad"}>
                  {replay.verified ? "✓ Verified: every value matches Zama's KMS signatures, checked by the contract." : "✗ Verification failed"}
                </div>
                <input type="range" min={0} max={replay.trail.length - 1} value={replayStep} onChange={(e) => setReplayStep(Number(e.target.value))} />
                <div className="muted">
                  {replayStep === 0 ? "Start" : `Round ${replayStep}`}: Runner at <b>{cellName(replay.trail[replayStep])}</b>
                  {replayStep > 0 && replay.flares[replayStep] ? " · fired a flare ✦" : ""}
                  {replayStep > 0 && replay.alarms[replayStep] ? " · tripped an alarm 🚨" : ""}
                </div>
                <div className="muted">
                  Caches: {replay.caches.map(cellName).join(", ")} · Exit: {cellName(replay.exit)}
                </div>
              </div>
            )}
          </div>
        )}

        {game.phase === Phase.Open && (
          <div className="card">
            <h3>Waiting for an opponent</h3>
            <p>
              Send this link to a friend. They'll join as the <b>{game.runner === ZERO_ADDR ? "Runner" : "Hunter"}</b> and stake {STAKE} cUSDC.
            </p>
            <div className="share">
              <code>{window.location.href}</code>
              <button className="btn small" onClick={() => navigator.clipboard.writeText(window.location.href)}>
                Copy
              </button>
            </div>
            {game.creator.toLowerCase() === me && (
              <button className="btn" disabled={!!busy} onClick={cancel}>
                Cancel and refund my stake
              </button>
            )}
          </div>
        )}

        {!finished && resultReady && (
          <div className="card highlight">
            <h3>{pending!.status === Status.Caught ? "🚔 Busted!" : pending!.status === Status.Escaped ? "🏁 The Runner escaped!" : "🌙 Sundown"}</h3>
            <p>The game is decided. Publish the verified result onchain to pay out the pot. Anyone can do this.</p>
            <button className="btn primary big" disabled={!!busy || !wallet} onClick={publishResult}>
              Settle the game
            </button>
          </div>
        )}

        {!finished && role === "runner" && game.phase === Phase.RunnerPlace && (
          <div className="card action">
            <div className="step-tag runner">Your move</div>
            <h3>Pick your hideout</h3>
            <p>Tap any highlighted street at least 3 blocks from police HQ. It's encrypted in your browser, so only you will ever see it.</p>
            {runnerView && runnerView.exit.x >= 0 && <p className="private-note">🔒 Your secret exit is at {cellName(runnerView.exit)}. The Hunter can't see it.</p>}
            <button className="btn runner big" disabled={!dest || !!busy} onClick={placeRunner}>
              {dest ? `Hide at ${cellName(dest)}` : "Choose a cell on the map"}
            </button>
          </div>
        )}

        {!finished && role === "runner" && game.phase >= Phase.HunterTurn && runnerView && runnerView.pos.x >= 0 && (
          <div className="card private">
            <div className="private-head">🔒 Only you can see this</div>
            <div className="stats">
              <Stat label="You're at" value={cellName(runnerView.pos)} />
              <Stat label="Caches" value={`${runnerView.found}/2`} />
              <Stat label="Nearest cache" value={runnerView.hint >= 15 ? "none left" : `${runnerView.hint} blocks`} />
              <Stat label="Exit" value={cellName(runnerView.exit)} />
            </div>
            <p className="muted">
              {runnerView.found >= 2 ? "You have the loot. Get to the exit!" : "The dashed amber ring marks every cell at the nearest cache's distance."}
            </p>
          </div>
        )}

        {!finished && role === "runner" && game.phase === Phase.RunnerTurn && (
          <div className="card action">
            <div className="step-tag runner">Your move · resolves the round</div>
            <h3>Make your run</h3>
            <p>The Hunter's orders are sealed, so you can't see them. Move up to {RUNNER_SPEED} blocks, then everyone moves at once.</p>
            <label className="check">
              <input type="checkbox" checked={flare} onChange={(e) => setFlare(e.target.checked)} />
              Fire a flare ({FLARE_COST} cUSDC) to fake a sighting
            </label>
            {flare && (
              <div className="districts">
                {DISTRICTS.map((d, i) => (
                  <button key={d.name} className={`district ${flareDistrict === i ? "on" : ""}`} style={{ ["--d" as string]: d.color }} onClick={() => setFlareDistrict(i)}>
                    {d.name}
                  </button>
                ))}
              </div>
            )}
            <button className="btn runner big" disabled={!dest || !!busy} onClick={runnerMove}>
              {dest ? (same(dest, runnerView?.pos) ? "Lie low here" : `Run to ${cellName(dest)}`) : "Choose a cell on the map"}
            </button>
          </div>
        )}

        {!finished && role === "hunter" && game.phase === Phase.HunterTurn && !resultReady && shownUnits && (
          <div className="card action">
            <div className="step-tag hunter">Your move · sealed</div>
            <h3>Seal your orders</h3>
            <p>Pick a unit, then tap where it goes (1 block, or its own cell to hold). Orders are encrypted, so the Runner moves blind.</p>
            <div className="units">
              {[0, 1].map((i) => (
                <button key={i} className={`unit ${activeUnit === i ? "on" : ""}`} onClick={() => setActiveUnit(i as 0 | 1)}>
                  <span className="unit-badge">{i + 1}</span>
                  {cellName(shownUnits[i])} → <b>{cellName((orders ?? shownUnits)[i])}</b>
                </button>
              ))}
            </div>
            <div className="scan-pick">
              <span>Scan ({SCAN_COST} cUSDC)</span>
              {[NO_SCAN, 0, 1].map((s) => (
                <button key={s} className={`chip ${scan === s ? "on" : ""}`} onClick={() => setScan(s)}>
                  {s === NO_SCAN ? "None" : `Unit ${s + 1}`}
                </button>
              ))}
            </div>
            <button className="btn hunter big" disabled={!!busy || (game.revealPending && !pending)} onClick={hunterCommit}>
              {game.revealPending && !pending ? "Reading last round…" : "Seal orders"}
            </button>
          </div>
        )}

        {!finished && role !== "spectator" && !myTurn && game.phase > Phase.Open && !resultReady && (
          <div className="card waiting">
            <div className="dots">
              <i />
              <i />
              <i />
            </div>
            <div>
              <b>
                {waitingOn === "hunter"
                  ? "The Hunter is sealing orders"
                  : game.phase === Phase.RunnerPlace
                    ? "The Runner is picking a hideout"
                    : "The Runner is on the move"}
              </b>
              <div className="muted">
                {role === "hunter" ? "Your orders are locked in. Nothing moves until the Runner commits too." : "Your position stays encrypted while you wait."}
              </div>
            </div>
          </div>
        )}

        {opponentLate && (
          <div className="card">
            <p>Your opponent ran out the clock.</p>
            <button className="btn primary" disabled={!!busy} onClick={claimTimeout}>
              Claim the win
            </button>
          </div>
        )}

        {role === "hunter" && !finished && game.phase >= Phase.HunterTurn && (
          <label className="check trust">
            <input type="checkbox" checked={trust} onChange={(e) => setTrust(e.target.checked)} />
            Trust sightings when shading where the Runner could be
          </label>
        )}

        {feed.length > 0 && (
          <div className="card feed">
            <h4>City radio</h4>
            <ul>
              {feed.map((f, i) => (
                <li key={i} className={f.tone}>
                  <span className="feed-icon">{f.icon}</span>
                  <span className="feed-round">R{f.round}</span>
                  <span>{f.text}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </aside>
    </div>
  );
}

// ------------------------------------------------------------------ small pieces

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="stat">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
    </div>
  );
}

function RoundPips({ round }: { round: number }) {
  return (
    <div className="pips" title="15 rounds until sundown">
      <span>{round >= 13 ? "🌙" : round >= 9 ? "🌇" : "☀️"}</span>
      {Array.from({ length: MAX_ROUNDS }, (_, i) => (
        <i key={i} className={i + 1 < round ? "done" : i + 1 === round ? "now" : ""} />
      ))}
    </div>
  );
}

function PlayersCard({ game, me }: { game: GameState; me?: string }) {
  const p = (a: string) => (a === ZERO_ADDR ? "waiting…" : a.toLowerCase() === me ? "You" : shortAddr(a));
  return (
    <div className="card players">
      <div className="player runner">
        <span className="avatar">🏃</span>
        <div>
          <div className="muted">Runner</div>
          <b>{p(game.runner)}</b>
        </div>
      </div>
      <div className="vs">VS</div>
      <div className="player hunter">
        <span className="avatar">🚓</span>
        <div>
          <div className="muted">Hunter</div>
          <b>{p(game.hunter)}</b>
        </div>
      </div>
    </div>
  );
}

function RoundTracker({ game, pending }: { game: GameState; pending: boolean }) {
  const stage = game.phase === Phase.RunnerPlace ? 0 : game.phase === Phase.HunterTurn ? (pending ? 3 : 1) : game.phase === Phase.RunnerTurn ? 2 : 3;
  const steps = ["Runner hides", "Hunter seals orders", "Runner moves", "Round revealed"];
  return (
    <div className="tracker">
      {steps.map((s, i) => (
        <div key={s} className={`tstep ${i < stage ? "done" : i === stage ? "now" : ""}`}>
          <i>{i < stage ? "✓" : i + 1}</i>
          <span>{s}</span>
        </div>
      ))}
    </div>
  );
}

function Legend({ role }: { role: Role }) {
  return (
    <div className="legend">
      <span>
        <i className="lg police" /> Police unit
      </span>
      {role === "runner" ? (
        <>
          <span>
            <i className="lg runner" /> You
          </span>
          <span>
            <i className="lg exit" /> Your exit
          </span>
          <span>
            <i className="lg hint" /> Cache distance
          </span>
        </>
      ) : (
        <span>
          <i className="lg possible" /> Runner could be here
        </span>
      )}
    </div>
  );
}

function ChainView({ handles, game }: { handles: { label: string; handle: string; who: string }[]; game: GameState }) {
  return (
    <div className="card chain">
      <h4>What everyone else sees onchain</h4>
      <p className="muted">
        These are FHE ciphertext handles. The contract computes on them, but only the listed party can decrypt each one. Police positions (
        {cellName(game.units[0])}, {cellName(game.units[1])}) become public after each round.
      </p>
      <table>
        <tbody>
          {handles.map((h) => (
            <tr key={h.label}>
              <td>🔒 {h.label}</td>
              <td>
                <code>{h.handle === ZERO_HANDLE ? "(none yet)" : `${h.handle.slice(0, 14)}…${h.handle.slice(-6)}`}</code>
              </td>
              <td className="muted">{h.who}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
