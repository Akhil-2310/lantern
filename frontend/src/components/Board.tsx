import { DISTRICTS, SIZE, cellName, districtOf, isBuilding, type Pos } from "../lib/game";

export type CellMark = {
  runner?: boolean; // your Runner (or the replayed Runner)
  agent?: 0 | 1;
  plannedAgent?: 0 | 1;
  exit?: boolean;
  cache?: "hidden" | "looted";
  trailStep?: number;
  flare?: boolean;
  alarm?: boolean;
  reachable?: boolean;
  selected?: boolean;
  possible?: boolean; // Hunter deduction overlay
  hintRing?: boolean;
  scanArea?: "yes" | "no";
};

type Props = {
  marks: Record<string, CellMark>;
  fog?: boolean;
  sightedDistrict?: number | null;
  onCell?: (p: Pos) => void;
  caption?: string;
};

export function Board({ marks, fog, sightedDistrict, onCell, caption }: Props) {
  const cells = [];
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const p = { x, y };
      const m = marks[`${x},${y}`] ?? {};
      const building = isBuilding(p);
      const d = districtOf(p);
      const cls = [
        "cell",
        building ? "building" : "street",
        m.reachable ? "reachable" : "",
        m.selected ? "selected" : "",
        fog && !building && !m.runner && m.agent === undefined ? "fog" : "",
        m.possible ? "possible" : "",
        m.hintRing ? "hint-ring" : "",
        m.scanArea ? `scan-${m.scanArea}` : "",
        sightedDistrict === d && !building ? "sighted" : "",
        onCell && !building ? "clickable" : "",
      ]
        .filter(Boolean)
        .join(" ");
      cells.push(
        <button
          key={`${x},${y}`}
          className={cls}
          style={{ ["--district" as string]: DISTRICTS[d].color }}
          onClick={() => !building && onCell?.(p)}
          disabled={building || !onCell}
          title={building ? "Building" : `${cellName(p)} · ${DISTRICTS[d].name}`}
          aria-label={building ? `Building ${cellName(p)}` : `${cellName(p)}, ${DISTRICTS[d].name}`}
        >
          {building && <span className="roof" />}
          {m.trailStep !== undefined && <span className="trail">{m.trailStep}</span>}
          {m.cache && <span className={`cache ${m.cache}`}>{m.cache === "looted" ? "◆" : "◇"}</span>}
          {m.exit && <span className="exit">⇲</span>}
          {m.flare && <span className="badge flare">✦</span>}
          {m.alarm && <span className="badge alarm">!</span>}
          {m.agent !== undefined && <span className="agent">{m.agent === 0 ? "A" : "B"}</span>}
          {m.plannedAgent !== undefined && <span className="agent planned">{m.plannedAgent === 0 ? "A" : "B"}</span>}
          {m.runner && <span className="runner" />}
        </button>,
      );
    }
  }
  return (
    <div className="board-wrap">
      <div className="board">{cells}</div>
      <div className="axis">
        {DISTRICTS.map((d, i) => (
          <span key={d.name} className={sightedDistrict === i ? "legend on" : "legend"}>
            <i style={{ background: d.color }} /> {d.name}
          </span>
        ))}
      </div>
      {caption && <p className="caption">{caption}</p>}
    </div>
  );
}
