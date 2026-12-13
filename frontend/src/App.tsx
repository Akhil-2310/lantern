import { useCallback, useEffect, useState } from "react";
import type { FhevmInstance } from "@zama-fhe/relayer-sdk/web";
import { GameScreen } from "./components/GameScreen";
import { HowToPlay } from "./components/HowToPlay";
import { LANTERN_ADDRESS, TOKEN_ADDRESS, connectWallet, errorText, shortAddr, type Wallet } from "./lib/chain";
import { getFhe, userDecrypt } from "./lib/fhe";
import { FLARE_COST, Phase, SCAN_COST, STAKE, parseGame, type GameState } from "./lib/game";
import { readLantern } from "./lib/history";
import { withRetry } from "./lib/retry";

function useHashRoute(): [bigint | null, (id: bigint | null) => void] {
  const parse = () => {
    const m = window.location.hash.match(/#\/game\/(\d+)/);
    return m ? BigInt(m[1]) : null;
  };
  const [id, setId] = useState<bigint | null>(parse);
  useEffect(() => {
    const on = () => setId(parse());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return [id, (next) => (window.location.hash = next === null ? "" : `/game/${next}`)];
}

export default function App() {
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [fhe, setFhe] = useState<FhevmInstance | null>(null);
  const [gameId, setGameId] = useHashRoute();
  const [error, setError] = useState<string | null>(null);
  const [showRules, setShowRules] = useState(() => !localStorage.getItem("lantern.seenRules"));

  const connect = useCallback(async () => {
    setError(null);
    try {
      const w = await connectWallet();
      setWallet(w);
      setFhe(await getFhe(w.eip1193));
    } catch (e) {
      setError(errorText(e));
    }
  }, []);

  useEffect(() => {
    window.ethereum?.on?.("accountsChanged", () => window.location.reload());
    window.ethereum?.on?.("chainChanged", () => window.location.reload());
  }, []);

  const notDeployed = !LANTERN_ADDRESS || !TOKEN_ADDRESS;

  return (
    <div className="app">
      <header>
        <a className="brand" href="#" onClick={() => setGameId(null)}>
          <span className="flame" /> Lantern
        </a>
        <nav>
          <button className="link" onClick={() => setShowRules(true)}>
            How to play
          </button>
          {wallet ? <span className="addr">{shortAddr(wallet.address)}</span> : <button onClick={connect}>Connect wallet</button>}
        </nav>
      </header>

      {error && (
        <div className="error banner" onClick={() => setError(null)}>
          {error}
        </div>
      )}
      {notDeployed && <div className="error banner">Contracts are not deployed yet: run the Sepolia deploy, then `npm run sync`.</div>}

      <main>
        {gameId !== null ? (
          <GameScreen gameId={gameId} wallet={wallet} fhe={fhe} onBack={() => setGameId(null)} />
        ) : (
          <Lobby wallet={wallet} fhe={fhe} onConnect={connect} onOpen={setGameId} />
        )}
      </main>

      {showRules && (
        <HowToPlay
          onClose={() => {
            localStorage.setItem("lantern.seenRules", "1");
            setShowRules(false);
          }}
        />
      )}
      <footer>
        Built on the Zama Protocol (FHEVM) · Sepolia testnet ·{" "}
        <a href={`https://sepolia.etherscan.io/address/${LANTERN_ADDRESS}`} target="_blank" rel="noreferrer">
          contract
        </a>
      </footer>
    </div>
  );
}

function Lobby({
  wallet,
  fhe,
  onConnect,
  onOpen,
}: {
  wallet: Wallet | null;
  fhe: FhevmInstance | null;
  onConnect: () => void;
  onOpen: (id: bigint) => void;
}) {
  const [games, setGames] = useState<GameState[]>([]);
  const [balance, setBalance] = useState<bigint | null>(null);
  const [claimed, setClaimed] = useState<boolean | null>(null);
  const [operator, setOperator] = useState<boolean | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [joinId, setJoinId] = useState("");

  const loadGames = useCallback(async () => {
    const n = Number(await readLantern.gameCount());
    const ids = Array.from({ length: Math.min(n, 30) }, (_, i) => BigInt(n - i));
    const list = await Promise.all(ids.map(async (id) => parseGame(id, await readLantern.getGame(id))));
    setGames(list);
  }, []);

  const loadAccount = useCallback(async () => {
    if (!wallet) return;
    setClaimed(await wallet.token.claimed(wallet.address));
    setOperator(await wallet.token.isOperator(wallet.address, LANTERN_ADDRESS));
  }, [wallet]);

  useEffect(() => {
    loadGames().catch(() => {});
    const t = setInterval(() => loadGames().catch(() => {}), 8000);
    return () => clearInterval(t);
  }, [loadGames]);
  useEffect(() => {
    loadAccount().catch((e) => setError(errorText(e)));
  }, [loadAccount]);

  async function run(label: string, fn: () => Promise<void>) {
    setError(null);
    setBusy(label);
    try {
      await fn();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  const revealBalance = () =>
    run("Decrypting your balance…", async () => {
      if (!wallet || !fhe) return;
      const h: string = await wallet.token.confidentialBalanceOf(wallet.address);
      const r = await withRetry(() => userDecrypt(fhe, wallet.signer, [{ handle: h, contract: TOKEN_ADDRESS }], [LANTERN_ADDRESS, TOKEN_ADDRESS]));
      setBalance(BigInt(r[h] ?? 0));
    });

  const faucet = () =>
    run("Claiming 200 OIL…", async () => {
      await (await wallet!.token.faucet()).wait();
      await loadAccount();
      setBalance(null);
    });

  const approve = () =>
    run("Allowing Lantern to move your stake…", async () => {
      const until = Math.floor(Date.now() / 1000) + 30 * 24 * 3600;
      await (await wallet!.token.setOperator(LANTERN_ADDRESS, until)).wait();
      await loadAccount();
    });

  const create = (asRunner: boolean) =>
    run(`Creating a game as the ${asRunner ? "Runner" : "Hunter"}…`, async () => {
      const tx = await wallet!.lantern.createGame(asRunner);
      const rc = await tx.wait();
      const ev = rc.logs.map((l: unknown) => wallet!.lantern.interface.parseLog(l as never)).find((l: { name?: string } | null) => l?.name === "GameCreated");
      onOpen(ev.args.gameId as bigint);
    });

  const join = (id: bigint) =>
    run(`Joining game #${id}…`, async () => {
      await (await wallet!.lantern.joinGame(id)).wait();
      onOpen(id);
    });

  const ready = !!wallet && claimed !== false && operator === true;
  const me = wallet?.address.toLowerCase();
  const open = games.filter((g) => g.phase === Phase.Open && g.creator.toLowerCase() !== me);
  const mine = games.filter((g) => me && (g.runner.toLowerCase() === me || g.hunter.toLowerCase() === me));
  const live = games.filter((g) => g.phase >= Phase.RunnerPlace && g.phase < Phase.Finished);

  return (
    <div className="lobby">
      <section className="hero">
        <h1>
          A city chase where the Runner's trail is <em>encrypted onchain</em>.
        </h1>
        <p>
          One player is the <b>Runner</b>, hidden somewhere in a night-time city, hunting for caches before slipping out through a secret
          exit. The other is the <b>Hunter</b>, with two agents, scans and a stream of sightings that might be real or might be flares.
          The contract knows where the Runner is. Nobody else does.
        </p>
      </section>

      {busy && <div className="busy">{busy}</div>}
      {error && (
        <div className="error" onClick={() => setError(null)}>
          {error}
        </div>
      )}

      <section className="steps">
        <div className={`step ${wallet ? "done" : ""}`}>
          <span>1</span>
          <div>
            <h4>Connect a wallet on Sepolia</h4>
            {wallet ? <p>Connected as {shortAddr(wallet.address)}</p> : <button className="primary" onClick={onConnect}>Connect wallet</button>}
          </div>
        </div>
        <div className={`step ${claimed ? "done" : ""}`}>
          <span>2</span>
          <div>
            <h4>Get 200 OIL</h4>
            <p className="small">
              OIL is a confidential ERC-7984 token: your balance is encrypted. Stake {STAKE} per game; flares cost {FLARE_COST}, scans {SCAN_COST}.
            </p>
            {wallet && !claimed && (
              <button disabled={!!busy} onClick={faucet}>
                Claim from faucet
              </button>
            )}
            {wallet && claimed && (
              <p>
                Balance:{" "}
                {balance === null ? (
                  <button className="link" disabled={!!busy || !fhe} onClick={revealBalance}>
                    🔒 decrypt (only you can)
                  </button>
                ) : (
                  <b>{balance.toString()} OIL</b>
                )}
              </p>
            )}
          </div>
        </div>
        <div className={`step ${operator ? "done" : ""}`}>
          <span>3</span>
          <div>
            <h4>Let Lantern take stakes and fees</h4>
            <p className="small">Sets the game contract as an operator on your OIL for 30 days.</p>
            {wallet && operator === false && (
              <button disabled={!!busy} onClick={approve}>
                Allow
              </button>
            )}
          </div>
        </div>
      </section>

      <section className="play">
        <div className="panel">
          <h3>Start a game</h3>
          <div className="roles">
            <button className="role-card runner" disabled={!ready || !!busy} onClick={() => create(true)}>
              <b>Play the Runner</b>
              <span>Hide, loot 2 caches, reach the exit. Fire flares to mislead.</span>
            </button>
            <button className="role-card hunter" disabled={!ready || !!busy} onClick={() => create(false)}>
              <b>Play the Hunter</b>
              <span>Command two agents, scan and deduce. Corner the Runner.</span>
            </button>
          </div>
          <div className="join-id">
            <input placeholder="Game #" value={joinId} onChange={(e) => setJoinId(e.target.value.replace(/\D/g, ""))} />
            <button disabled={!joinId} onClick={() => onOpen(BigInt(joinId))}>
              Open
            </button>
          </div>
        </div>

        <div className="panel">
          <h3>Open games</h3>
          {open.length === 0 && <p className="small">No one is waiting. Start a game and share the link.</p>}
          <ul className="games">
            {open.map((g) => (
              <li key={g.id.toString()}>
                #{g.id.toString()} · {shortAddr(g.creator)} plays the {g.runner !== "0x0000000000000000000000000000000000000000" ? "Runner" : "Hunter"}
                <button disabled={!ready || !!busy} onClick={() => join(g.id)}>
                  Join as {g.runner !== "0x0000000000000000000000000000000000000000" ? "Hunter" : "Runner"}
                </button>
              </li>
            ))}
          </ul>
          {mine.length > 0 && (
            <>
              <h3>Your games</h3>
              <ul className="games">
                {mine.map((g) => (
                  <li key={g.id.toString()}>
                    #{g.id.toString()} · {g.phase === Phase.Finished ? "finished" : g.phase === Phase.Open ? "waiting" : `round ${g.round}`}
                    <button onClick={() => onOpen(g.id)}>Open</button>
                  </li>
                ))}
              </ul>
            </>
          )}
          {live.length > 0 && (
            <>
              <h3>Live now</h3>
              <ul className="games">
                {live.slice(0, 5).map((g) => (
                  <li key={g.id.toString()}>
                    #{g.id.toString()} · round {g.round}
                    <button onClick={() => onOpen(g.id)}>Watch</button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      </section>
    </div>
  );
}
