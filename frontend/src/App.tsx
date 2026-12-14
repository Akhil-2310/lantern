import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { FhevmInstance } from "@zama-fhe/relayer-sdk/web";
import { CityMap } from "./components/CityMap";
import { GameScreen } from "./components/GameScreen";
import { HowToPlay } from "./components/HowToPlay";
import { DEPLOYED, FAUCET_ADDRESS, LANTERN_ADDRESS, TOKEN_ADDRESS, connectWallet, errorText, formatUsdc, shortAddr, type Wallet } from "./lib/chain";
import { getFhe, userDecrypt } from "./lib/fhe";
import { FLARE_COST, Phase, SCAN_COST, STAKE, parseGame, type GameState } from "./lib/game";
import { readLantern } from "./lib/history";
import { withRetry } from "./lib/retry";
import type { CityView } from "./game/CityScene";

const ZERO_ADDR = "0x0000000000000000000000000000000000000000";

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

type Account = {
  balance: bigint | null;
  operator: boolean | null;
  nextClaim: number;
  busy: string | null;
  reveal: () => void;
  claim: () => void;
  approve: () => void;
};

export default function App() {
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [fhe, setFhe] = useState<FhevmInstance | null>(null);
  const [gameId, setGameId] = useHashRoute();
  const [error, setError] = useState<string | null>(null);
  const [showRules, setShowRules] = useState(() => !localStorage.getItem("lantern.seenRules"));

  const [balance, setBalance] = useState<bigint | null>(null);
  const [operator, setOperator] = useState<boolean | null>(null);
  const [nextClaim, setNextClaim] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);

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

  const loadAccount = useCallback(async () => {
    if (!wallet || !DEPLOYED) return;
    setOperator(await wallet.token.isOperator(wallet.address, LANTERN_ADDRESS));
    setNextClaim(Number(await wallet.faucet.nextClaimAt(wallet.address)));
  }, [wallet]);
  useEffect(() => {
    loadAccount().catch((e) => setError(errorText(e)));
  }, [loadAccount]);

  async function task(label: string, fn: () => Promise<void>) {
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

  const reveal = () =>
    task("Decrypting your balance", async () => {
      if (!wallet || !fhe) return;
      const h: string = await wallet.token.confidentialBalanceOf(wallet.address);
      const r = await withRetry(() => userDecrypt(fhe, wallet.signer, [{ handle: h, contract: TOKEN_ADDRESS }], [LANTERN_ADDRESS, TOKEN_ADDRESS]));
      setBalance(BigInt(r[h] ?? 0));
    });

  const claim = () =>
    task("Minting and wrapping 100 cUSDC", async () => {
      if (!wallet) return;
      await (await wallet.faucet.claim()).wait();
      await loadAccount();
      setBalance(null);
    });

  const approve = () =>
    task("Letting Lantern move your stake", async () => {
      if (!wallet) return;
      const until = Math.floor(Date.now() / 1000) + 30 * 24 * 3600;
      await (await wallet.token.setOperator(LANTERN_ADDRESS, until)).wait();
      await loadAccount();
    });

  const account: Account = { balance, operator, nextClaim, busy, reveal, claim, approve };
  const cooling = nextClaim * 1000 > Date.now();

  return (
    <div className="app">
      <header className="topbar">
        <a className="brand" href="#" onClick={() => setGameId(null)}>
          <span className="logo">
            <span className="flame" />
          </span>
          LANTERN
        </a>
        <nav>
          <button className="ghost-btn" onClick={() => setShowRules(true)}>
            How to play
          </button>
          {wallet && (
            <button className="wallet-chip" onClick={reveal} disabled={!!busy || !fhe} title="Your balance is encrypted. Click to decrypt it locally.">
              <span className="coin">$</span>
              {balance === null ? "🔒 ••••" : formatUsdc(balance)} cUSDC
            </button>
          )}
          {wallet && DEPLOYED && (
            <button className="btn small amber" onClick={claim} disabled={!!busy || cooling}>
              {cooling ? "Faucet cooling" : "Get 100 cUSDC"}
            </button>
          )}
          {wallet ? (
            <span className="addr">
              <i className="live" />
              {shortAddr(wallet.address)}
            </span>
          ) : (
            <button className="btn primary" onClick={connect}>
              Connect wallet
            </button>
          )}
        </nav>
      </header>

      {busy && <div className="toast">⏳ {busy}…</div>}
      {error && (
        <div className="banner error" onClick={() => setError(null)}>
          {error}
        </div>
      )}
      {!DEPLOYED && <div className="banner warn">Contracts aren't deployed to Sepolia yet. Run `npm run deploy:sepolia` in the project root.</div>}

      <main>
        {gameId !== null ? (
          <GameScreen gameId={gameId} wallet={wallet} fhe={fhe} onBack={() => setGameId(null)} />
        ) : (
          <Lobby wallet={wallet} account={account} onConnect={connect} onOpen={setGameId} onRules={() => setShowRules(true)} setError={setError} />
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
        Built on the Zama Protocol · Sepolia testnet · stakes in Zama's confidential cUSDC (ERC-7984)
        {DEPLOYED && (
          <>
            {" · "}
            <a href={`https://sepolia.etherscan.io/address/${LANTERN_ADDRESS}`} target="_blank" rel="noreferrer">
              game contract
            </a>
            {" · "}
            <a href={`https://sepolia.etherscan.io/address/${FAUCET_ADDRESS}`} target="_blank" rel="noreferrer">
              faucet
            </a>
          </>
        )}
      </footer>
    </div>
  );
}

function Lobby({
  wallet,
  account,
  onConnect,
  onOpen,
  onRules,
  setError,
}: {
  wallet: Wallet | null;
  account: Account;
  onConnect: () => void;
  onOpen: (id: bigint) => void;
  onRules: () => void;
  setError: (e: string | null) => void;
}) {
  const [games, setGames] = useState<GameState[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [joinId, setJoinId] = useState("");
  const attract = useMemo<CityView>(() => ({ mode: "attract" }), []);

  const loadGames = useCallback(async () => {
    if (!DEPLOYED) return;
    const n = Number(await readLantern.gameCount());
    const ids = Array.from({ length: Math.min(n, 30) }, (_, i) => BigInt(n - i));
    setGames(await Promise.all(ids.map(async (id) => parseGame(id, await readLantern.getGame(id)))));
  }, []);

  useEffect(() => {
    loadGames().catch(() => {});
    const t = setInterval(() => loadGames().catch(() => {}), 8000);
    return () => clearInterval(t);
  }, [loadGames]);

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

  const create = (asRunner: boolean) =>
    run(asRunner ? "runner" : "hunter", async () => {
      const tx = await wallet!.lantern.createGame(asRunner);
      const rc = await tx.wait();
      for (const l of rc.logs) {
        try {
          const parsed = wallet!.lantern.interface.parseLog(l);
          if (parsed?.name === "GameCreated") return onOpen(parsed.args.gameId as bigint);
        } catch {
          /* not ours */
        }
      }
    });

  const join = (id: bigint) =>
    run(`join-${id}`, async () => {
      await (await wallet!.lantern.joinGame(id)).wait();
      onOpen(id);
    });

  const me = wallet?.address.toLowerCase();
  const open = games.filter((g) => g.phase === Phase.Open && g.creator.toLowerCase() !== me);
  const mine = games.filter((g) => me && (g.runner.toLowerCase() === me || g.hunter.toLowerCase() === me));
  const live = games.filter((g) => g.phase >= Phase.RunnerPlace && g.phase < Phase.Finished && !mine.includes(g));
  const ready = !!wallet && account.operator === true;
  const funded = account.balance === null ? null : account.balance >= BigInt(STAKE) * 1_000_000n;
  const cooling = account.nextClaim * 1000 > Date.now();

  return (
    <div className="lobby">
      <section className="hero">
        <div className="hero-copy">
          <div className="kicker">A confidential city chase on Zama FHE</div>
          <h1>
            Run the city.
            <br />
            <span className="hl-pink">Stay invisible.</span>
          </h1>
          <p className="lead">
            The <b className="t-runner">Runner</b> hides in the city with an <b>encrypted</b> position, raiding caches on the way to a secret
            exit. The <b className="t-hunter">Hunter</b> sends two police units after them, working only from alarms, scans and sightings that
            might be flares.
          </p>
          <p className="lead small">
            Both players move at once with sealed orders. Nobody can read the Runner's position: not the Hunter, not the validators, not us.
            This game couldn't exist on a transparent chain.
          </p>
          <div className="hero-cta">
            {!wallet ? (
              <button className="btn primary big" onClick={onConnect}>
                Connect wallet to play
              </button>
            ) : (
              <a className="btn primary big" href="#play" onClick={(e) => (e.preventDefault(), document.getElementById("play")?.scrollIntoView({ behavior: "smooth" }))}>
                Start a chase
              </a>
            )}
            <button className="btn big" onClick={onRules}>
              How it works
            </button>
          </div>
          <div className="hero-stats">
            <div>
              <b>8×8</b>
              <span>city blocks</span>
            </div>
            <div>
              <b>15</b>
              <span>rounds to sundown</span>
            </div>
            <div>
              <b>{STAKE}</b>
              <span>cUSDC stake</span>
            </div>
          </div>
        </div>
        <div className="hero-map">
          <CityMap view={attract} />
          <div className="hero-badge">
            <span className="dot" /> LIVE CITY
          </div>
        </div>
      </section>

      <section className="setup" id="play">
        <h2>Get ready in three steps</h2>
        <div className="steps">
          <Step n={1} done={!!wallet} title="Connect your wallet" text="MetaMask or any EVM wallet, on Sepolia.">
            {!wallet && (
              <button className="btn primary" onClick={onConnect}>
                Connect
              </button>
            )}
          </Step>
          <Step
            n={2}
            done={funded === true}
            title="Get test cUSDC"
            text="One click mints test USDC and wraps it into Zama's confidential cUSDC. Your balance is encrypted, and only you can read it."
          >
            {wallet && (
              <div className="row">
                <button className="btn amber" disabled={!!account.busy || cooling || !DEPLOYED} onClick={account.claim}>
                  {cooling ? "Claimed (12h cooldown)" : "Get 100 cUSDC"}
                </button>
                <button className="btn" disabled={!!account.busy} onClick={account.reveal}>
                  {account.balance === null ? "🔒 Decrypt balance" : `${formatUsdc(account.balance)} cUSDC`}
                </button>
              </div>
            )}
          </Step>
          <Step
            n={3}
            done={account.operator === true}
            title="Let Lantern take stakes"
            text="Lets the game contract move your stake and fees for 30 days. Amounts are never made public."
          >
            {wallet && account.operator === false && (
              <button className="btn primary" disabled={!!account.busy} onClick={account.approve}>
                Allow
              </button>
            )}
          </Step>
        </div>
      </section>

      <section className="play">
        <div className="choose">
          <RoleCard
            role="runner"
            title="Play the Runner"
            lines={["Your position is encrypted", "Move up to 2 blocks a round", "Loot 2 caches, reach the exit", `Flares fake sightings (${FLARE_COST} cUSDC)`]}
            cta="Create game as Runner"
            disabled={!ready || !!busy}
            loading={busy === "runner"}
            onClick={() => create(true)}
          />
          <RoleCard
            role="hunter"
            title="Play the Hunter"
            lines={["Two police units, 1 block each", "Sealed, encrypted orders", `Private scans (${SCAN_COST} cUSDC)`, "Land on the Runner to win"]}
            cta="Create game as Hunter"
            disabled={!ready || !!busy}
            loading={busy === "hunter"}
            onClick={() => create(false)}
          />
        </div>

        <div className="lists">
          <div className="card">
            <h3>Open chases</h3>
            {open.length === 0 && <p className="muted">No open games right now. Create one and share the link.</p>}
            {open.map((g) => (
              <div key={g.id.toString()} className="game-row">
                <span className="gid">#{g.id.toString()}</span>
                <span className={`pill ${g.runner === ZERO_ADDR ? "runner" : "hunter"}`}>{g.runner === ZERO_ADDR ? "Runner seat open" : "Hunter seat open"}</span>
                <span className="muted grow">by {shortAddr(g.creator)}</span>
                <button className="btn small primary" disabled={!ready || !!busy} onClick={() => join(g.id)}>
                  {busy === `join-${g.id}` ? "Joining…" : `Join · ${STAKE} cUSDC`}
                </button>
              </div>
            ))}
            <div className="join-id">
              <input placeholder="Game #" value={joinId} onChange={(e) => setJoinId(e.target.value.replace(/\D/g, ""))} />
              <button className="btn small" disabled={!joinId} onClick={() => onOpen(BigInt(joinId))}>
                Open
              </button>
            </div>
          </div>
          <div className="card">
            <h3>Your games</h3>
            {mine.length === 0 && <p className="muted">{wallet ? "You haven't played yet." : "Connect to see your games."}</p>}
            {mine.map((g) => (
              <GameRow key={g.id.toString()} g={g} me={me} onOpen={onOpen} />
            ))}
            {live.length > 0 && (
              <>
                <h4 className="sub">Live now (watch)</h4>
                {live.slice(0, 5).map((g) => (
                  <GameRow key={g.id.toString()} g={g} me={me} onOpen={onOpen} />
                ))}
              </>
            )}
          </div>
        </div>
      </section>

      <section className="secrets">
        <h2>What stays encrypted, and why it matters</h2>
        <div className="tiles">
          <Tile icon="🏃" title="Runner's position" text="Encrypted every round. If it were public, the Hunter would simply drive to it." />
          <Tile icon="🚓" title="Hunter's orders" text="Sealed until the round resolves, so the Runner can't dodge moves they can't see." />
          <Tile icon="💰" title="Caches & exit" text="Placed by onchain randomness. Nobody sees the caches, and only the Runner sees the exit." />
          <Tile icon="✦" title="Flares vs alarms" text="Both reveal a district, and nobody can tell which is which. The bluff only works because of FHE." />
          <Tile icon="📡" title="Scan results" text="Only the Hunter can decrypt them. The Runner never learns they were detected." />
          <Tile icon="🧾" title="Stakes & fees" text="Paid in confidential cUSDC (ERC-7984). Amounts and balances stay hidden." />
        </div>
      </section>
    </div>
  );
}

function Step({ n, done, title, text, children }: { n: number; done: boolean; title: string; text: string; children?: ReactNode }) {
  return (
    <div className={`step ${done ? "done" : ""}`}>
      <div className="step-n">{done ? "✓" : n}</div>
      <div className="step-body">
        <b>{title}</b>
        <p className="muted">{text}</p>
        {children}
      </div>
    </div>
  );
}

function RoleCard(p: { role: "runner" | "hunter"; title: string; lines: string[]; cta: string; disabled: boolean; loading: boolean; onClick: () => void }) {
  return (
    <div className={`role-card ${p.role}`}>
      <div className="role-art">{p.role === "runner" ? "🏃" : "🚓"}</div>
      <h3>{p.title}</h3>
      <ul>
        {p.lines.map((l) => (
          <li key={l}>{l}</li>
        ))}
      </ul>
      <button className={`btn big ${p.role}`} disabled={p.disabled} onClick={p.onClick}>
        {p.loading ? "Confirm in wallet…" : p.cta}
      </button>
      <div className="muted small">Stake {STAKE} cUSDC · winner takes the pot</div>
    </div>
  );
}

function GameRow({ g, me, onOpen }: { g: GameState; me?: string; onOpen: (id: bigint) => void }) {
  const status =
    g.phase === Phase.Open
      ? "Waiting for opponent"
      : g.phase === Phase.RunnerPlace
        ? "Runner is hiding"
        : g.phase === Phase.Finished
          ? g.winner.toLowerCase() === me
            ? "You won 🏆"
            : "Finished"
          : `Round ${g.round}/15`;
  const role = g.runner.toLowerCase() === me ? "runner" : g.hunter.toLowerCase() === me ? "hunter" : null;
  return (
    <button className="game-row link-row" onClick={() => onOpen(g.id)}>
      <span className="gid">#{g.id.toString()}</span>
      {role && <span className={`pill ${role}`}>{role === "runner" ? "Runner" : "Hunter"}</span>}
      <span className="muted grow">{status}</span>
      <span className="go">→</span>
    </button>
  );
}

function Tile({ icon, title, text }: { icon: string; title: string; text: string }) {
  return (
    <div className="tile">
      <div className="tile-icon">{icon}</div>
      <b>{title}</b>
      <p>{text}</p>
    </div>
  );
}
