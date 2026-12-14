import { DECOYS, MAX_ROUNDS, STAKE } from "../lib/game";

const RULES: { icon: string; title: string; text: string }[] = [
  {
    icon: "🦊",
    title: "Two crews, one treasure",
    text: `Red Fox starts at the Market hideout (bottom left), Blue Jay at the Uptown hideout (top right). Four chests sit around the Vault in the middle. Only one holds the treasure. Each crew stakes ${STAKE} cUSDC and the winner takes the pot.`,
  },
  {
    icon: "🔒",
    title: "You are invisible",
    text: "Your position is encrypted with Zama FHE. The contract computes with it, but nobody can read it: not your rival, not validators, not us. You only see your rival if they come within 2 blocks.",
  },
  {
    icon: "⚡",
    title: "Both crews move at once",
    text: "Each round, pick a cell up to 2 blocks away and one action, then seal your orders. They're encrypted in your browser. When both crews have sealed, the round resolves. Nobody can react to the other's move.",
  },
  {
    icon: "📦",
    title: "Open the chests",
    text: "Step on a chest to open it. Only you learn whether it held the treasure, so walking away from an empty chest is a perfect bluff. The real chest is chosen by onchain randomness.",
  },
  {
    icon: "💰",
    title: "Bring it home",
    text: `Carrying the treasure slows you to 1 block per round. Reach your own hideout with it to win. Every second round a beacon reveals which district the treasure is in. After ${MAX_ROUNDS} rounds without an extraction it's a draw and stakes are refunded.`,
  },
  {
    icon: "💥",
    title: "Tackle, scan, decoy",
    text: `Tackle: if your rival ends within 1 block, both roll a d6 onchain. Win and you steal the treasure, or send them back to their hideout. Scan: privately learn your rival's district. Decoy (${DECOYS} per game): fake your district on scans and the beacon for 3 rounds.`,
  },
  {
    icon: "🌫",
    title: "The fog lifts at the end",
    text: "Every hidden value (both routes, the real chest, every dice roll) is decrypted with signatures from Zama's key management service, and the contract checks them. Anyone can replay the game and verify it was fair.",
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
