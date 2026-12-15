import { useEffect } from "react";
import { DECOYS, MAX_ROUNDS, STAKE, TURN_SECONDS } from "../lib/game";

const RULES: { icon: string; title: string; text: string }[] = [
  {
    icon: "🦊",
    title: "Two crews, one buried treasure",
    text: `Red Fox camps in Mossy Hollow (bottom left), Blue Jay in Pinewood (top right). Onchain randomness buries one treasure on the old shrine at D4 or one of the four cells next to it: D3, C4, E4, D5. Nobody knows where. Each crew stakes ${STAKE} cUSDC and the winner takes the pot.`,
  },
  {
    icon: "🔒",
    title: "You are invisible",
    text: "Your position is encrypted with Zama FHE. The contract computes with it, but nobody can read it: not your rival, not validators, not us. You only see your rival if they come within 2 steps.",
  },
  {
    icon: "⏱",
    title: `${TURN_SECONDS} seconds a round, both at once`,
    text: `Each round, pick a trail cell up to 2 steps away and one action, then seal your orders. They're encrypted in your browser. The round resolves when both crews have sealed. Miss the ${TURN_SECONDS}-second clock and you hold still; miss it twice and you forfeit.`,
  },
  {
    icon: "🏮",
    title: "Follow your lantern",
    text: "Every round your private report says how far you are from the treasure, and a gold ring on the map shows where it could be. Spots that don't fit your readings fade away. Stand on the right spot to dig it up. Only you learn what you dug.",
  },
  {
    icon: "💰",
    title: "Bring it home",
    text: `Carrying the treasure slows you to 1 step per round. Reach your own camp with it to win. Every second round a beacon reveals which district the treasure is in. After ${MAX_ROUNDS} rounds without a winner it's a draw and stakes are refunded.`,
  },
  {
    icon: "💥",
    title: "Tackle, scan, decoy",
    text: `Tackle: if your rival ends within 1 step, both roll a d6 onchain. Win and you steal the treasure, or send them back to camp. Scan: privately learn exactly how many steps away your rival is. Decoy (${DECOYS} per game): leave a fake trace where you stand; for 3 rounds scans and the beacon point to it instead of you.`,
  },
  {
    icon: "🌫",
    title: "The fog lifts at the end",
    text: "Every hidden value (both routes, the treasure's spot, every dice roll) is decrypted with signatures from Zama's key management service, and the contract checks them. Anyone can replay the game and verify it was fair.",
  },
];

export function HowToPlay({ onClose }: { onClose: () => void }) {
  // Esc closes the dialog.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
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
