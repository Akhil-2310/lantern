// An onchain game on Sepolia. Polls the contract, decrypts this player's private report with the
// relayer SDK, publishes each round's outcome with its KMS proof, seals encrypted orders, and
// lifts the fog into a verified replay when the game ends.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FhevmInstance } from "@zama-fhe/relayer-sdk/web";
import type { CityFx } from "./CityMap";
import { Playfield, type FeedItem, type PlayModel, type Replay, type Stage } from "./Playfield";
import type { ChestState } from "../game/City3D";
import { LANTERN_ADDRESS, TOKEN_ADDRESS, errorText, send, shortAddr, type Wallet } from "../lib/chain";
import type { Report } from "../lib/engine";
import { ZERO_HANDLE, publicDecrypt, userDecrypt } from "../lib/fhe";
import { CREWS, EndReason, HOME, Phase, UNSEEN, chestAt, parseGame, type ActId, type Crew, type GameState, type Pos, type RoundIntel } from "../lib/game";
import { loadMemory, readLantern, revealedRounds, saveMemory, type Revealed } from "../lib/history";
import { narrate } from "../lib/narrate";
import { withRetry } from "../lib/retry";

type Props = { gameId: bigint; wallet: Wallet | null; fhe: FhevmInstance | null; onBack: () => void };

const short = (h: string) => `${h.slice(0, 10)}…${h.slice(-6)}`;

export function GameScreen({ gameId, wallet, fhe, onBack }: Props) {
  const fx = useRef<CityFx | null>(null);
  const [game, setGame] = useState<GameState | null>(null);
  const [revealed, setRevealed] = useState<Revealed[]>([]);
  const [pending, setPending] = useState<{ round: number; status: number; beacon: number; clear: string; proof: string } | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  // The round this report describes, read at the same block as the report handles (-1: mid-round).
  const [reportOf, setReportOf] = useState(-1);
  const [handles, setHandles] = useState<string[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [busyDetail, setBusyDetail] = useState<string | undefined>();
  const [error, setError] = useState<string | null>(null);
  const [feed, setFeed] = useState<FeedItem[]>([]);
  const [replay, setReplay] = useState<Replay | null>(null);
  const [memVersion, setMemVersion] = useState(0);

  const me: Crew | null = useMemo(() => {
    if (!game || !wallet) return null;
    const a = wallet.address.toLowerCase();
    return game.crews[0].toLowerCase() === a ? 0 : game.crews[1].toLowerCase() === a ? 1 : null;
  }, [game, wallet]);

  // ---------------------------------------------------------------- polling

  const refresh = useCallback(async () => {
    const g = parseGame(gameId, await readLantern.getGame(gameId));
    setGame(g);
    setRevealed(await revealedRounds(gameId).catch(() => []));
    return g;
  }, [gameId]);

  useEffect(() => {
    refresh().catch((e) => setError(errorText(e)));
    const t = setInterval(() => refresh().catch(() => {}), 4000);
    return () => clearInterval(t);
  }, [refresh]);

  // Public outcome of the last resolved round: anyone can decrypt it, with a KMS proof.
  const pendingInFlight = useRef(0);
  useEffect(() => {
    if (!game || !fhe || !game.revealPending || pending?.round === game.round || pendingInFlight.current === game.round) return;
    const round = game.round;
    pendingInFlight.current = round;
    (async () => {
      const h: string[] = await readLantern.getPendingHandles(gameId);
      const r = await withRetry(() => publicDecrypt(fhe, [...h]));
      setPending({ round, status: Number(r.values[h[0]]), beacon: Number(r.values[h[1]]), clear: r.cleartexts, proof: r.proof });
    })()
      .catch(() => {})
      .finally(() => {
        if (pendingInFlight.current === round) pendingInFlight.current = 0;
      });
  }, [game, fhe, gameId, pending?.round]);

  // My private report: decrypt whenever its handles change.
  // A decrypt takes longer than one poll, so it must not be cancelled when the game state refreshes:
  // track the key in flight instead, and only drop results when the game or wallet changes.
  const handleKey = useRef("");
  const inFlight = useRef("");
  const epoch = useRef(0);
  useEffect(() => {
    epoch.current++;
    handleKey.current = "";
    inFlight.current = "";
  }, [gameId, wallet, me]);
  useEffect(() => {
    if (!game || !fhe || !wallet || me === null || game.phase < Phase.Playing) return;
    const myEpoch = epoch.current;
    const stale = () => epoch.current !== myEpoch;
    (async () => {
      // Read the handles and the game at one block, so we know which round the report describes
      // (public RPCs are load-balanced and two plain reads can hit different blocks).
      const block = await readLantern.runner!.provider!.getBlockNumber();
      const [hRaw, gRaw] = await Promise.all([
        readLantern.getReportHandles(gameId, me, { blockTag: block }),
        readLantern.getGame(gameId, { blockTag: block }),
      ]);
      const h: string[] = [...hRaw];
      const snap = parseGame(gameId, gRaw);
      const of = snap.sealed[me] && !snap.revealPending ? -1 : snap.revealPending || snap.phase === Phase.Finished ? snap.round : snap.round - 1;
      const k = `${h.join()}@${of}`;
      if (k === handleKey.current || k === inFlight.current || h[0] === ZERO_HANDLE) return;
      inFlight.current = k;
      setHandles(h);
      const r = await withRetry(() =>
        userDecrypt(fhe, wallet.signer, h.map((handle) => ({ handle, contract: LANTERN_ADDRESS })), [LANTERN_ADDRESS, TOKEN_ADDRESS]),
      );
      if (stale()) return;
      handleKey.current = k;
      if (inFlight.current === k) inFlight.current = "";
      const n = (i: number) => Number(r[h[i]] ?? 0);
      const b = (i: number) => r[h[i]] === true || r[h[i]] === 1n;
      const rep: Report = {
        pos: { x: n(0), y: n(1) },
        carrying: b(2),
        see: n(3) === UNSEEN ? null : { x: n(3), y: n(4) },
        seeCarrying: b(5),
        scan: n(6),
        chest: n(7),
        tackle: n(8),
        myRoll: n(9),
        theirRoll: n(10),
        decoys: n(11),
      };
      setReport(rep);
      setReportOf(of);
    })().catch((e) => {
      inFlight.current = "";
      if (!stale()) setError(errorText(e));
    });
  }, [game, fhe, wallet, me, gameId]);

  // ---------------------------------------------------------------- round history (this browser)

  const resolvedRound = game ? (game.revealPending || game.phase === Phase.Finished ? game.round : game.round - 1) : 0;
  const beaconOf = useCallback(
    (round: number) => (pending?.round === round ? pending.beacon : revealed.find((x) => x.round === round)?.beacon ?? 0),
    [pending, revealed],
  );

  // When a fresh report arrives for a newly resolved round (and I have not sealed the next one yet),
  // file it in memory and play its story on the map.
  useEffect(() => {
    if (!game || !wallet || me === null || !report || resolvedRound < 1 || reportOf !== resolvedRound) return;
    if (game.sealed[me] && !game.revealPending) return; // mid-round: my move is applied, the round is not
    const mem = loadMemory(gameId, wallet.address);
    if (mem.reports[resolvedRound]) return;
    if (game.revealPending && !pending) return; // wait for the beacon of this round
    mem.reports[resolvedRound] = report;
    saveMemory(gameId, wallet.address, mem);
    const prev = mem.reports[resolvedRound - 1] ?? { ...report, carrying: false, decoys: 2 };
    const { feed: items } = narrate({
      round: resolvedRound,
      me,
      report,
      prev,
      action: (mem.actions[resolvedRound] as ActId) ?? null,
      beacon: beaconOf(resolvedRound),
      fx: fx.current,
    });
    setFeed((f) => [...f, ...items]);
    setMemVersion((v) => v + 1);
  }, [game, wallet, me, report, reportOf, resolvedRound, gameId, pending, beaconOf]);

  const memory = useMemo(() => (wallet ? loadMemory(gameId, wallet.address) : { reports: {}, actions: {} }), [gameId, wallet, memVersion]); // eslint-disable-line react-hooks/exhaustive-deps

  const intel: RoundIntel[] = useMemo(() => {
    if (me === null) return [];
    return Object.entries(memory.reports)
      .map(([r, rep]) => {
        const round = Number(r);
        const prev = memory.reports[round - 1];
        const stole = rep.tackle === 1 && rep.carrying && !prev?.carrying;
        const b = beaconOf(round);
        return {
          round,
          myPos: rep.pos,
          seen: rep.see,
          scan: rep.scan ? rep.scan - 1 : null,
          beacon: b ? b - 1 : null,
          rivalCarrying: rep.seeCarrying,
          iCarried: rep.carrying,
          sentHome: rep.tackle === 1 && !stole,
        };
      })
      .sort((a, b) => a.round - b.round);
  }, [memory, me, beaconOf]);

  const chests: ChestState[] = useMemo(() => {
    const s: ChestState[] = ["closed", "closed", "closed", "closed"];
    for (const rep of Object.values(memory.reports)) {
      const c = chestAt(rep.pos);
      if (c >= 0 && rep.chest) s[c] = rep.chest === 2 ? "looted" : "empty";
    }
    return s;
  }, [memory]);

  const lastBeacon = useMemo(() => {
    const all = [...revealed.filter((r) => r.beacon), ...(pending?.beacon ? [{ round: pending.round, beacon: pending.beacon }] : [])];
    const last = all.sort((a, b) => b.round - a.round)[0];
    return last ? { district: last.beacon - 1, round: last.round } : null;
  }, [revealed, pending]);

  // ---------------------------------------------------------------- actions

  async function run(label: string, fn: () => Promise<void>) {
    setError(null);
    setBusy(label);
    setBusyDetail(undefined);
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  async function freshReveal() {
    if (!game?.revealPending) return { clear: "0x", proof: "0x" };
    if (pending?.round === game.round) return pending;
    const h: string[] = await readLantern.getPendingHandles(gameId);
    const r = await withRetry(() => publicDecrypt(fhe!, [...h]));
    return { clear: r.cleartexts, proof: r.proof };
  }

  const seal = (to: Pos, action: ActId) =>
    run("Encrypting your orders", async () => {
      if (!wallet || !fhe || !game || me === null) return;
      const rev = await freshReveal();
      const enc = await fhe.createEncryptedInput(LANTERN_ADDRESS, wallet.address).add8(to.x).add8(to.y).add8(action).encrypt();
      const round = game.revealPending ? game.round + 1 : game.round;
      const mem = loadMemory(gameId, wallet.address);
      mem.actions[round] = action;
      saveMemory(gameId, wallet.address, mem);
      setBusy("Confirm in your wallet");
      const args = [gameId, enc.handles[0], enc.handles[1], enc.handles[2], enc.inputProof, rev.clear, rev.proof];
      const sealing = send(wallet.lantern, "sealOrders", ...args);
      setBusy("Sealing your orders onchain");
      setBusyDetail("The coprocessor applies your encrypted move. Nobody can see where you went.");
      await sealing;
    });

  const publish = () =>
    run("Publishing the result", async () => {
      const rev = await freshReveal();
      await send(wallet!.lantern, "revealRound", gameId, rev.clear, rev.proof);
    });

  const claimTimeout = () =>
    run("Moving the game on", async () => {
      const rev = await freshReveal();
      await send(wallet!.lantern, "claimTimeout", gameId, rev.clear, rev.proof);
    });

  const join = () => run("Joining", async () => void (await send(wallet!.lantern, "joinGame", gameId)));
  const cancel = () => run("Cancelling", async () => void (await send(wallet!.lantern, "cancelGame", gameId)));

  const liftFog = () =>
    run("Lifting the fog", async () => {
      const r = await readLantern.getReplayHandles(gameId);
      const all: string[] = [...new Set<string>([...r.x0, ...r.y0, ...r.x1, ...r.y1, ...r.rolls0, ...r.rolls1, ...r.holders, r.realChest])];
      setBusyDetail("Public decryption of every hidden value, with Zama KMS signatures.");
      // The relayer handles small batches far faster than one big request, and each batch comes
      // with its own KMS proof, which the contract verifies separately.
      const chunks: string[][] = [];
      for (let i = 0; i < all.length; i += 10) chunks.push(all.slice(i, i + 10));
      const parts = await Promise.all(chunks.map((c) => withRetry(() => publicDecrypt(fhe!, c))));
      const values: Record<string, unknown> = Object.assign({}, ...parts.map((p) => p.values));
      const n = (h: string) => Number(values[h] ?? 0);
      const trail = (xs: string[], ys: string[]) => xs.map((x, i) => ({ x: n(x), y: n(ys[i]) }));
      const rp: Replay = {
        trails: [trail(r.x0, r.y0), trail(r.x1, r.y1)],
        realChest: n(r.realChest),
        rolls: (r.rolls0 as string[]).map((h, i) => [n(h), n(r.rolls1[i])] as [number, number]),
        holders: (r.holders as string[]).map(n),
        verified: null,
      };
      setReplay(rp);
      const oks: boolean[] = await Promise.all(parts.map((p, i) => readLantern.verifyReplay(chunks[i], p.cleartexts, p.proof)));
      setReplay({ ...rp, verified: oks.every(Boolean) });
    });

  // ---------------------------------------------------------------- view model

  if (!game) return <div className="loading-card">Loading game #{gameId.toString()}…</div>;
  if (game.phase === Phase.None) return <div className="loading-card">Game #{gameId.toString()} does not exist.</div>;

  const now = Math.floor(Date.now() / 1000);
  const crew: Crew = me ?? 0;
  const rival = (1 - crew) as Crew;
  const late = game.phase === Phase.Playing && now > game.deadline && !(game.sealed[0] && game.sealed[1]);
  const gameOverPending = !!pending && game.revealPending && pending.status !== 0;

  let stage: Stage;
  if (busy) stage = { kind: "busy", label: `${busy}…`, detail: busyDetail };
  else if (game.phase === Phase.Finished) {
    const won = game.winner.toLowerCase() === wallet?.address.toLowerCase();
    const reasons: Record<number, string> = {
      [EndReason.Extracted]: `${game.winner === game.crews[0] ? CREWS[0].name : CREWS[1].name} brought the treasure home and took the pot.`,
      [EndReason.Draw]: "Ten rounds without an extraction. Both stakes were refunded.",
      [EndReason.Forfeit]: "A crew missed two deadlines and forfeited.",
      [EndReason.Cancelled]: "This game was cancelled before anyone joined.",
    };
    stage =
      game.endReason === EndReason.Cancelled
        ? { kind: "spectate", label: "This game was cancelled before anyone joined. The stake was refunded." }
        : me === null
        ? { kind: "spectate", label: `Game over. ${reasons[game.endReason] ?? ""}` }
        : { kind: "over", result: game.endReason === EndReason.Draw ? "draw" : won ? "win" : "loss", reason: reasons[game.endReason] ?? "" };
  } else if (me === null) stage = { kind: "spectate", label: game.phase === Phase.Open ? "Waiting for a second crew" : "Spectating: positions are encrypted" };
  else if (game.phase === Phase.Open) stage = { kind: "waiting", label: "Waiting for an opponent to join…", detail: "Share this page's link. The game starts the moment they join." };
  else if (gameOverPending) stage = { kind: "waiting", label: "The game is decided!", detail: "Publish the result to settle the pot." };
  else if (game.revealPending && !pending) stage = { kind: "busy", label: "Decrypting the round's public outcome…" };
  else if (game.sealed[me] && !game.revealPending) stage = { kind: "waiting", label: `Waiting for ${CREWS[rival].name} to seal…`, detail: "The round resolves the moment both crews have sealed." };
  else if (!report || (resolvedRound >= 1 && !memory.reports[resolvedRound]))
    stage = { kind: "busy", label: "Decrypting your private report…", detail: "Sign once to let your browser read your own encrypted state." };
  else stage = { kind: "plan" };

  const myReportRound = resolvedRound >= 1 && memory.reports[resolvedRound] ? resolvedRound : 0;
  const model: PlayModel = {
    me: crew,
    round: Math.min(game.revealPending ? game.round + 1 : game.round, 10),
    myPos: report?.pos ?? HOME[crew],
    carrying: report?.carrying ?? false,
    decoys: report?.decoys ?? 2,
    report: myReportRound ? memory.reports[myReportRound] : null,
    reportRound: myReportRound,
    intel,
    chests,
    beacon: lastBeacon,
    rivalName: CREWS[rival].name,
    deadline: game.phase === Phase.Playing ? game.deadline : undefined,
    stage,
    feed,
    rivalSealed: game.sealed[rival] && !game.revealPending,
    replay,
    chainView: handles.length
      ? [
          { label: "Your x", value: short(handles[0]) },
          { label: "Your y", value: short(handles[1]) },
          { label: "Carrying?", value: short(handles[2]) },
          { label: "Rival sighting", value: short(handles[3]) },
          { label: "Scan", value: short(handles[6]) },
          { label: "Chest", value: short(handles[7]) },
          { label: "Tackle dice", value: short(handles[9]) },
        ]
      : undefined,
  };

  const crewLine = (c: Crew) => (
    <span className="crew-name">
      <i style={{ background: CREWS[c].color }} />
      {CREWS[c].name} {game.crews[c] !== "0x0000000000000000000000000000000000000000" ? shortAddr(game.crews[c]) : "· open seat"}
    </span>
  );

  return (
    <div className="game">
      <div className="game-bar">
        <button className="btn small" onClick={onBack}>
          ← Lobby
        </button>
        <div className="title">
          <b>Game #{gameId.toString()}</b> {crewLine(0)} <span className="muted">vs</span> {crewLine(1)}
        </div>
        {game.phase === Phase.Open && me === null && wallet && (
          <button className="btn small primary" disabled={!!busy} onClick={join}>
            Join as {CREWS[1].name} · 1 cUSDC
          </button>
        )}
        {game.phase === Phase.Open && me === 0 && (
          <button className="btn small" disabled={!!busy} onClick={cancel}>
            Cancel & refund
          </button>
        )}
        {gameOverPending && (
          <button className="btn small primary" disabled={!!busy} onClick={publish}>
            Publish result
          </button>
        )}
        {late && !busy && wallet && (
          <button className="btn small amber" onClick={claimTimeout} title="The crew that did not seal stays put and gets a strike. Two strikes forfeit.">
            ⏱ Deadline passed: move on
          </button>
        )}
        {game.phase === Phase.Finished && game.endReason !== EndReason.Cancelled && !replay && (
          <button className="btn small primary" disabled={!!busy || !fhe} onClick={liftFog} title={fhe ? "" : "Loading Zama's SDK…"}>
            🎞 {fhe ? "Lift the fog" : "Loading Zama SDK…"}
          </button>
        )}
      </div>
      {error && (
        <div className="banner error" onClick={() => setError(null)}>
          {error}
        </div>
      )}
      {!wallet && <div className="banner warn">Connect your wallet to play or decrypt your report.</div>}
      <Playfield model={model} fx={fx} onSeal={seal} />
    </div>
  );
}
