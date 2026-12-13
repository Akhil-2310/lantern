import { CACHES_TO_ESCAPE_TEXT } from "./text";

export function HowToPlay({ onClose }: { onClose: () => void }) {
  return (
    <div className="modal" role="dialog" aria-modal="true" aria-label="How to play" onClick={onClose}>
      <div className="modal-body" onClick={(e) => e.stopPropagation()}>
        <h2>How to play Lantern</h2>
        <ol className="rules">
          <li>
            <b>Two roles.</b> The <b>Runner</b> hides in an 8×8 city. The <b>Hunter</b> commands two agents that start at police HQ in the
            middle. Each player stakes 50 OIL, and the winner takes the pot.
          </li>
          <li>
            <b>The Runner is invisible.</b> Their position is encrypted with FHE. The contract can compute with it, but nobody can read it:
            not the Hunter, not validators, not us.
          </li>
          <li>
            <b>Loot and escape.</b> Three caches and one exit are hidden by onchain randomness. The Runner gets a private hint, the distance
            to the nearest cache, and sees the exit. {CACHES_TO_ESCAPE_TEXT}
          </li>
          <li>
            <b>Runner's turn:</b> move up to 2 blocks, and optionally fire a <b>flare</b> (20 OIL) to fake a sighting in any district.
            Looting is noisy: the alarm is likely to go off that turn and report your real district.
          </li>
          <li>
            <b>Hunter's turn:</b> move each agent 1 block and optionally <b>scan</b> (10 OIL) around one agent: "is the Runner within 2
            blocks?". Only the Hunter sees the answer. Land an agent on the Runner to catch them.
          </li>
          <li>
            <b>Sightings could be bluffs.</b> A real alarm and a flare look identical onchain. Decide whether to trust them.
          </li>
          <li>
            <b>After the game the fog lifts.</b> Every hidden value is decrypted with proofs from Zama's key management service, and the
            contract checks them, so anyone can replay and verify the Runner's trail.
          </li>
        </ol>
        <button className="primary" onClick={onClose}>
          Got it
        </button>
      </div>
    </div>
  );
}
