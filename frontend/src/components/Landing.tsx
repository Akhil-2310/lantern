// The landing page: what Lantern is, why it needs FHE, and the way into the game.
import { useMemo } from "react";
import { CityMap } from "./CityMap";
import type { View3D } from "../game/City3D";
import { STAKE, TURN_SECONDS } from "../lib/game";

type Props = { onPlay: () => void; onPractice: () => void; onRules: () => void };

export function Landing({ onPlay, onPractice, onRules }: Props) {
  const attract = useMemo<View3D>(() => ({ mode: "attract", units: [], shiftX: 0.2 }), []);
  return (
    <div className="landing">
      <section className="land-hero">
        <div className="land-city">
          <CityMap view={attract} />
        </div>
        <div className="land-hero-card">
          <div className="kicker">An encrypted treasure hunt · Zama FHE · Sepolia</div>
          <h1>
            Find the treasure.
            <br />
            <span className="hl-pink">Get home unseen.</span>
          </h1>
          <p className="lead">
            Two crews, <b className="t-red">Red Fox</b> and <b className="t-blue">Blue Jay</b>, sneak through a forest at night. One treasure is
            buried at the old shrine or right next to it. Your lantern tells you how close you are, and nobody else knows.
          </p>
          <div className="hero-cta">
            <button className="btn primary big" onClick={onPlay}>
              ▶ Play
            </button>
            <button className="btn big" onClick={onPractice}>
              Practice vs AI
            </button>
            <button className="ghost-btn" onClick={onRules}>
              Rules
            </button>
          </div>
          <div className="hero-stats">
            <div>
              <b>7×7</b>
              <span>forest grid</span>
            </div>
            <div>
              <b>{TURN_SECONDS}s</b>
              <span>per round</span>
            </div>
            <div>
              <b>{STAKE}</b>
              <span>cUSDC stake</span>
            </div>
          </div>
        </div>
        <div className="hero-badge">
          <span className="dot" /> LIVE FOREST
        </div>
      </section>

      <section className="land-band">
        <h2>How a round plays</h2>
        <div className="flow">
          <Beat n="1" icon="🗺️" title="Plan in the dark" text={`Pick a trail cell up to 2 steps away and one action: sneak, scan, tackle or drop a decoy. You have ${TURN_SECONDS} seconds, and you see your rival only within 2 steps.`} />
          <Beat n="2" icon="🔒" title="Seal your orders" text="Your browser encrypts the move with Zama FHE before it leaves. Both crews seal at the same time, so nobody can react to the other." />
          <Beat n="3" icon="⚙️" title="The forest resolves" text="The contract moves both crews on ciphertexts, digs where you stand, rolls tackle dice and checks for a win, without ever seeing a position." />
          <Beat n="4" icon="📜" title="Read your report" text="Only you can decrypt it: how many steps to the treasure, what you dug, who you saw, the dice. Every second round a beacon shows the treasure's district." />
        </div>
      </section>

      <section className="land-band alt">
        <h2>What stays encrypted, and why it matters</h2>
        <div className="tiles">
          <Tile icon="📍" title="Both positions" text="If they were public you'd walk straight to your rival and tackle them. The fog of war would be fake." />
          <Tile icon="🏮" title="The treasure's spot" text="Buried by onchain randomness. Each crew privately learns only its own distance to it. If the spot were public, the hunt would be a footrace." />
          <Tile icon="🔒" title="Sealed orders" text="Moves and actions stay encrypted. Sealing second gives no advantage, because nobody can see what was played." />
          <Tile icon="🎲" title="Tackle dice" text="Rolled with FHE randomness inside the contract. Only the two crews see them, and the replay proves every roll." />
          <Tile icon="🎭" title="Decoys & scans" text="A scan tells you exactly how far your rival is. A decoy leaves a fake trace that scans and the beacon point to, and it reads exactly like the truth. That bluff only works with FHE." />
          <Tile icon="🧾" title="Stakes" text="Paid in Zama's confidential cUSDC (ERC-7984). Balances and the pot stay hidden." />
        </div>
      </section>

      <section className="land-band">
        <div className="fair">
          <div>
            <h2>Fair, and you can prove it</h2>
            <p className="lead small">
              When the game ends, the contract makes every hidden value public. <b>Lift the fog</b> decrypts both routes, every dice roll and
              the treasure's spot with Zama KMS signatures, and the contract checks them. Anyone can replay the game and verify it was played by the
              rules.
            </p>
          </div>
          <div className="fair-cta">
            <button className="btn primary big" onClick={onPlay}>
              ▶ Enter the forest
            </button>
            <span className="muted small">No wallet? Practice against the AI first.</span>
          </div>
        </div>
      </section>
    </div>
  );
}

function Beat({ n, icon, title, text }: { n: string; icon: string; title: string; text: string }) {
  return (
    <div className="beat">
      <div className="beat-n">{n}</div>
      <div className="beat-icon">{icon}</div>
      <h3>{title}</h3>
      <p>{text}</p>
    </div>
  );
}

function Tile({ icon, title, text }: { icon: string; title: string; text: string }) {
  return (
    <div className="tile">
      <div className="tile-icon">{icon}</div>
      <h4>{title}</h4>
      <p>{text}</p>
    </div>
  );
}
