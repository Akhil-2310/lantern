import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { FhevmInstance } from "@zama-fhe/relayer-sdk/web";
import { CityMap } from "./components/CityMap";
import { GameScreen } from "./components/GameScreen";
import { Practice } from "./components/Practice";
import { HowToPlay } from "./components/HowToPlay";
import { DEPLOYED, FAUCET_ADDRESS, LANTERN_ADDRESS, TOKEN_ADDRESS, connectWallet, errorText, publicRpc, readFaucet, readToken, send, formatUsdc, shortAddr, type Wallet } from "./lib/chain";
import { getFhe, userDecrypt } from "./lib/fhe";
import { CREWS, MAX_ROUNDS, Phase, STAKE, parseGame, type GameState } from "./lib/game";
import { readLantern } from "./lib/history";
import { withRetry } from "./lib/retry";
import type { View3D } from "./game/City3D";

type Route = bigint | "practice" | null;

function useHashRoute(): [Route, (r: Route) => void] {
  const parse = (): Route => {
    if (window.location.hash === "#/practice") return "practice";
    const m = window.location.hash.match(/#\/game\/(\d+)/);
    return m ? BigInt(m[1]) : null;
  };
  const [route, setRoute] = useState<Route>(parse);
  useEffect(() => {
    const on = () => setRoute(parse());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return [route, (next) => (window.location.hash = next === null ? "" : next === "practice" ? "/practice" : `/game/${next}`)];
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
  const [route, setRoute] = useHashRoute();
  const [error, setError] = useState<string | null>(null);
  const [showRules, setShowRules] = useState(() => !localStorage.getItem("lantern.seenRules"));

  const [balance, setBalance] = useState<bigint | null>(null);
  const [operator, setOperator] = useState<boolean | null>(null);
  const [nextClaim, setNextClaim] = useState(0);
  const [eth, setEth] = useState<bigint | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const connect = useCallback(async () => {
    setError(null);
    try {
      const w = await connectWallet();
      setWallet(w);
      setFhe(await getFhe());
    } catch (e) {
      setError(errorText(e));
    }
  }, []);

  // Warm up the Zama SDK in the background so the first move doesn't wait for it.
  useEffect(() => {
    if (DEPLOYED) getFhe().then(setFhe, () => {});
  }, []);

  useEffect(() => {
    window.ethereum?.on?.("accountsChanged", () => window.location.reload());
    window.ethereum?.on?.("chainChanged", () => window.location.reload());
  }, []);

  const loadAccount = useCallback(async () => {
    if (!wallet || !DEPLOYED) return;
    setOperator(await readToken.isOperator(wallet.address, LANTERN_ADDRESS));
    setNextClaim(Number(await readFaucet.nextClaimAt(wallet.address)));
    setEth(await publicRpc.getBalance(wallet.address));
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
      const h: string = await readToken.confidentialBalanceOf(wallet.address);
      const r = await withRetry(() => userDecrypt(fhe, wallet.signer, [{ handle: h, contract: TOKEN_ADDRESS }], [LANTERN_ADDRESS, TOKEN_ADDRESS]));
      setBalance(BigInt(r[h] ?? 0));
    });

  const claim = () =>
    task("Minting and wrapping 100 cUSDC", async () => {
      if (!wallet) return;
      await send(wallet.faucet, "claim");
      await loadAccount();
      setBalance(null);
    });

  const approve = () =>
    task("Letting Lantern move your stake", async () => {
      if (!wallet) return;
      const until = Math.floor(Date.now() / 1000) + 30 * 24 * 3600;
      await send(wallet.token, "setOperator", LANTERN_ADDRESS, until);
      await loadAccount();
    });

  const account: Account = { balance, operator, nextClaim, busy, reveal, claim, approve };
  const cooling = nextClaim * 1000 > Date.now();

  return (
    <div className="app">
      <header className="topbar">
        <a className="brand" href="#" onClick={() => setRoute(null)}>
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
      {wallet && eth !== null && eth < 20_000_000_000_000_000n && route !== "practice" && (
        <div className="banner warn">
          This wallet has {(Number(eth) / 1e18).toFixed(4)} Sepolia ETH. Each move needs up to 15M gas reserved: get about 0.05 ETH from a{" "}
          <a href="https://cloud.google.com/application/web3/faucet/ethereum/sepolia" target="_blank" rel="noreferrer">
            Sepolia faucet
          </a>
          , then reload.
        </div>
      )}
      {!DEPLOYED && route !== "practice" && (
        <div className="banner warn">Contracts aren't deployed to Sepolia yet, so onchain games are off. Practice mode works right now.</div>
      )}

      <main>
        {route === "practice" ? (
          <Practice onExit={() => setRoute(null)} />
        ) : route !== null ? (
          <GameScreen gameId={route} wallet={wallet} fhe={fhe} onBack={() => setRoute(null)} />
        ) : (
          <Lobby
            wallet={wallet}
            account={account}
            onConnect={connect}
            onOpen={setRoute}
            onPractice={() => setRoute("practice")}
            onRules={() => setShowRules(true)}
            setError={setError}
          />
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
  onPractice,
  onRules,
  setError,
}: {
  wallet: Wallet | null;
  account: Account;
  onConnect: () => void;
  onOpen: (id: bigint) => void;
  onPractice: () => void;
  onRules: () => void;
  setError: (e: string | null) => void;
}) {
  const [games, setGames] = useState<GameState[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [joinId, setJoinId] = useState("");
  const attract = useMemo<View3D>(() => ({ mode: "attract", units: [] }), []);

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

  const create = () =>
    run("create", async () => {
      const rc = await send(wallet!.lantern, "createGame");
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
      await send(wallet!.lantern, "joinGame", id);
      onOpen(id);
    });

  const me = wallet?.address.toLowerCase();
  const open = games.filter((g) => g.phase === Phase.Open && g.crews[0].toLowerCase() !== me);
  const mine = games.filter((g) => me && (g.crews[0].toLowerCase() === me || g.crews[1].toLowerCase() === me));
  const live = games.filter((g) => g.phase === Phase.Playing && !mine.includes(g));
  const ready = !!wallet && account.operator === true;
  const funded = account.balance === null ? null : account.balance >= BigInt(STAKE) * 1_000_000n;
  const cooling = account.nextClaim * 1000 > Date.now();

  return (
    <div className="lobby">
      <section className="hero">
        <div className="hero-copy">
          <div className="kicker">An encrypted treasure hunt on Zama FHE</div>
          <h1>
            Find the treasure.
            <br />
            <span className="hl-pink">Get home unseen.</span>
          </h1>
          <p className="lead">
            Two crews, <b className="t-red">Red Fox</b> and <b className="t-blue">Blue Jay</b>, sneak through a city at night. Four chests wait
            around the Vault, but only one holds the treasure, and only the crew that opens it knows.
          </p>
          <p className="lead small">
            Every position, move, chest and dice roll is <b>encrypted onchain</b>. You see your rival only when they come close. Bluff, tackle,
            drop decoys, and carry the loot home. This game couldn't exist on a transparent chain.
          </p>
          <div className="hero-cta">
            <button className="btn primary big" onClick={onPractice}>
              ▶ Play now vs AI
            </button>
            {!wallet ? (
              <button className="btn big" onClick={onConnect}>
                Connect wallet
              </button>
            ) : (
              <a className="btn big" href="#play" onClick={(e) => (e.preventDefault(), document.getElementById("play")?.scrollIntoView({ behavior: "smooth" }))}>
                Play onchain
              </a>
            )}
            <button className="ghost-btn" onClick={onRules}>
              How it works
            </button>
          </div>
          <div className="hero-stats">
            <div>
              <b>7×7</b>
              <span>city grid</span>
            </div>
            <div>
              <b>{MAX_ROUNDS}</b>
              <span>rounds to nightfall</span>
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
            crew={0}
            title="Start an onchain game"
            lines={["You play Red Fox, from the Market hideout", "Positions, moves and chests are encrypted", "Seal orders each round, both crews at once", `Stake ${STAKE} cUSDC, winner takes the pot`]}
            cta="Create game"
            disabled={!ready || !!busy}
            loading={busy === "create"}
            onClick={create}
          />
          <RoleCard
            crew={1}
            title="Practice vs AI"
            lines={["Same city, same rules", "A fair AI that only knows what it sees", "No wallet, no gas, instant", "Learn the tricks before you stake"]}
            cta="Play practice"
            disabled={false}
            loading={false}
            onClick={onPractice}
          />
        </div>

        <div className="lists">
          <div className="card">
            <h3>Open games</h3>
            {open.length === 0 && <p className="muted">No open games right now. Create one and share the link, or warm up in practice.</p>}
            {open.map((g) => (
              <div key={g.id.toString()} className="game-row">
                <span className="gid">#{g.id.toString()}</span>
                <span className="pill crew-1">Blue Jay seat open</span>
                <span className="muted grow">by {shortAddr(g.crews[0])}</span>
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
          <Tile icon="📍" title="Both positions" text="Encrypted every round. If they were public, you'd just walk to your rival and tackle them, and fog of war would be fake." />
          <Tile icon="📦" title="The real chest" text="Picked by onchain randomness. Nobody can read it, and opening a chest only tells you. Empty-handed bluffs are real." />
          <Tile icon="🔒" title="Sealed orders" text="Move and action are encrypted in your browser. Moving second gives no advantage: nobody can see what was played." />
          <Tile icon="🎲" title="Tackle dice" text="Rolled with FHE randomness inside the contract. Only the two crews see the result, and the replay proves every roll." />
          <Tile icon="🎭" title="Decoys & scans" text="A decoy fakes your district on scans and the beacon. Both read exactly like the truth, so the bluff only works with FHE." />
          <Tile icon="🧾" title="Stakes" text="Paid in Zama's confidential cUSDC (ERC-7984). Balances and pot amounts stay hidden." />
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

function RoleCard(p: { crew: 0 | 1; title: string; lines: string[]; cta: string; disabled: boolean; loading: boolean; onClick: () => void }) {
  return (
    <div className={`role-card crew-${p.crew}`}>
      <div className="role-art">{p.crew === 0 ? "🦊" : "🤖"}</div>
      <h3>{p.title}</h3>
      <ul>
        {p.lines.map((l) => (
          <li key={l}>{l}</li>
        ))}
      </ul>
      <button className={`btn big ${p.crew === 0 ? "primary" : ""}`} disabled={p.disabled} onClick={p.onClick}>
        {p.loading ? "Confirm in wallet…" : p.cta}
      </button>
    </div>
  );
}

function GameRow({ g, me, onOpen }: { g: GameState; me?: string; onOpen: (id: bigint) => void }) {
  const status =
    g.phase === Phase.Open
      ? "Waiting for opponent"
      : g.phase === Phase.Finished
        ? g.winner.toLowerCase() === me
          ? "You won 🏆"
          : "Finished"
        : `Round ${g.round}/${MAX_ROUNDS}`;
  const crew = g.crews[0].toLowerCase() === me ? 0 : g.crews[1].toLowerCase() === me ? 1 : null;
  return (
    <button className="game-row link-row" onClick={() => onOpen(g.id)}>
      <span className="gid">#{g.id.toString()}</span>
      {crew !== null && <span className={`pill crew-${crew}`}>{CREWS[crew].name}</span>}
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
