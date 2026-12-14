// Turns a crew's decrypted round report into map effects, radio lines and deduction intel.
// Shared by the onchain game and offline practice.
import type { CityFx } from "../components/CityMap";
import type { FeedItem } from "../components/Playfield";
import type { Report } from "./engine";
import { Act, CREWS, DISTRICTS, cellName, districtOf, type ActId, type Crew, type RoundIntel } from "./game";

export function narrate(opts: {
  round: number;
  me: Crew;
  report: Report;
  prev: Report | null;
  action: ActId | null;
  beacon: number; // contract beacon: 0 none, 1..4 district + 1, 5 still buried
  fx: CityFx | null;
}): { feed: FeedItem[]; intel: RoundIntel } {
  const { round: r, me, report: mine, prev, action, beacon, fx } = opts;
  const rival = CREWS[1 - me].name;
  const prevCarrying = !!prev?.carrying;
  const stole = mine.tackle === 1 && mine.carrying && !prevCarrying;
  const sentRivalHome = mine.tackle === 1 && !stole;
  const items: FeedItem[] = [];

  if (mine.chest) {
    fx?.dig(mine.pos, mine.chest === 2 ? "treasure" : "empty");
    items.push(
      mine.chest === 2
        ? { round: r, icon: "💰", text: `You dug at ${cellName(mine.pos)}: THE TREASURE!`, tone: "gold" }
        : { round: r, icon: "🕳", text: `You dug at ${cellName(mine.pos)}, but the hole is empty. ${rival} got here first.`, tone: "bad" },
    );
  } else if (!mine.carrying) {
    items.push({ round: r, icon: "🏮", text: `Your lantern map: the treasure is ${mine.near} ${mine.near === 1 ? "step" : "steps"} away.`, tone: "info" });
  }
  if (action === Act.Scan && mine.scan) {
    fx?.scan(mine.pos, mine.scan - 1);
    items.push({ round: r, icon: "📡", text: `Scan: ${rival} is ${mine.scan - 1} step${mine.scan - 1 === 1 ? "" : "s"} away.`, tone: "info" });
  }
  if (action === Act.Decoy && prev && mine.decoys < prev.decoys) {
    fx?.decoy(mine.pos, me);
    items.push({ round: r, icon: "🎭", text: `Decoy planted in ${DISTRICTS[districtOf(mine.pos)].name} for 3 rounds.` });
  }
  if (mine.myRoll) {
    fx?.tackle(mine.see ?? mine.pos, mine.tackle === 1 ? true : mine.tackle === 2 ? false : null);
    items.push({
      round: r,
      icon: "💥",
      text:
        mine.tackle === 1
          ? stole
            ? `Tackle won ${mine.myRoll}-${mine.theirRoll}: you STOLE the treasure!`
            : `Tackle won ${mine.myRoll}-${mine.theirRoll}: ${rival} is sent back to their camp.`
          : mine.tackle === 2
            ? prevCarrying && !mine.carrying
              ? `Tackled ${mine.theirRoll}-${mine.myRoll}: they took the treasure!`
              : `Tackled ${mine.theirRoll}-${mine.myRoll}: you are sent back to camp.`
            : `Scuffle! Dice ${mine.myRoll}-${mine.theirRoll}, nobody wins.`,
      tone: mine.tackle === 1 ? "good" : mine.tackle === 2 ? "bad" : "info",
    });
    if (sentRivalHome && mine.see) fx?.sentHome(mine.see);
  }
  if (mine.see)
    items.push({
      round: r,
      icon: "👀",
      text: `${rival} spotted at ${cellName(mine.see)}${mine.seeCarrying ? ", carrying the treasure!" : "."}`,
      tone: mine.seeCarrying ? "bad" : undefined,
    });
  if (beacon) {
    const d = beacon - 1;
    setTimeout(() => fx?.beacon(d), 400);
    items.push({ round: r, icon: "🔦", text: d === 4 ? "Beacon: the treasure is still buried." : `Beacon: the treasure is in ${DISTRICTS[d].name}!`, tone: "gold" });
  }

  return {
    feed: items,
    intel: {
      round: r,
      myPos: mine.pos,
      seen: mine.see,
      scan: mine.scan ? mine.scan - 1 : null,
      beacon: beacon ? beacon - 1 : null,
      rivalCarrying: mine.seeCarrying,
      iCarried: mine.carrying,
      sentHome: sentRivalHome,
    },
  };
}
