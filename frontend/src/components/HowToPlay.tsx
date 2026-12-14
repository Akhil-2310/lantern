import { FLARE_COST, MAX_ROUNDS, SCAN_COST, STAKE } from "../lib/game";

const RULES: { icon: string; title: string; text: string }[] = [
  {
    icon: "🎭",
    title: "Two roles",
    text: `The Runner hides in an 8×8 city. The Hunter commands two police units that start at HQ in the middle. Each player stakes ${STAKE} cUSDC, and the winner takes the pot.`,
  },
  {
    icon: "🔒",
    title: "The Runner is invisible",
    text: "Their position is encrypted with FHE. The contract computes with it, but nobody can read it: not the Hunter, not validators, not us.",
  },
  {
    icon: "💰",
    title: "Loot, then escape",
    text: `Three caches and an exit are hidden by onchain randomness. The Runner sees the exit and a private hint (the distance to the nearest cache). Loot 2 caches, then reach the exit within ${MAX_ROUNDS} rounds.`,
  },
  {
    icon: "⚡",
    title: "Everyone moves at once",
    text: "Each round the Hunter seals encrypted orders for both units, then the Runner moves without seeing them. The contract moves everyone at the same time. Ending on the Runner's cell, or swapping cells with them, is a capture.",
  },
  {
    icon: "✦",
    title: "Flares and alarms",
    text: `Looting is noisy: an alarm may report the Runner's real district. A flare (${FLARE_COST} cUSDC) fakes a sighting anywhere, and onchain a flare looks exactly like an alarm.`,
  },
  {
    icon: "📡",
    title: "Scans",
    text: `For ${SCAN_COST} cUSDC the Hunter can scan around one unit: "is the Runner within 2 blocks?" Only the Hunter can decrypt the answer. The map shades every cell the Runner could still be on.`,
  },
  {
    icon: "🌫",
    title: "The fog lifts at the end",
    text: "Every hidden value is decrypted with signatures from Zama's key management service, and the contract checks them. Anyone can replay the Runner's real route and verify it.",
  },
];

export function HowToPlay({ onClose }: { onClose: () => void }) {
  return (
    <div className="modal" role="dialog" aria-modal="true" aria-label="How to play" onClick={onClose}>
      <div className="modal-body" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>How to play</h2>
          <button className="ghost-btn" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
        <div className="rules">
          {RULES.map((r, i) => (
            <div className="rule" key={r.title}>
              <div className="rule-icon">{r.icon}</div>
              <div>
                <b>
                  {i + 1}. {r.title}
                </b>
                <p>{r.text}</p>
              </div>
            </div>
          ))}
        </div>
        <button className="btn primary big" onClick={onClose}>
          Let's play
        </button>
      </div>
    </div>
  );
}
