// Lantern's living city: a top-down 8x8 map drawn entirely in code (no image assets), with traffic,
// pedestrians, palms, boats, clouds and a helicopter, plus the game layer (police units, the
// Runner, planned orders, deduction fog, hint ring, effects).
import Phaser from "phaser";
import { DISTRICTS, HQ, type Pos, SIZE, isBuilding, key } from "../lib/game";

export const T = 80; // cell size
export const M = 56; // border around the city
export const W = SIZE * T + 2 * M; // 752
const RW = 40; // road width
const DPR = Math.min(2, Math.max(1, Math.round(window.devicePixelRatio || 1)));

const C = {
  asphalt: 0x6b7480,
  asphaltDark: 0x5d6570,
  lane: 0xf6f1e6,
  laneYellow: 0xffc145,
  sidewalk: 0xece5d8,
  curb: 0xd8cfbf,
  water: 0x7fd3df,
  waterDeep: 0x5fc4d3,
  sand: 0xf5e6bb,
  grass: 0xa6d99c,
  grassDark: 0x86c47b,
  shadow: 0x2a2f3a,
  police: 0x2b59c3,
  runner: 0xff3e9a,
  amber: 0xf0a202,
  white: 0xffffff,
  ink: 0x1b1d24,
  green: 0x1faa59,
  red: 0xe5484d,
};

const CAR_COLORS = [0xff6b6b, 0x4dabf7, 0xffd43b, 0x69db7c, 0xf783ac, 0xffa94d, 0xe9ecef, 0x9775fa, 0x38d9a9];

export type CityView = {
  mode: "attract" | "game";
  /** Police units' public positions. */
  units?: [Pos, Pos] | null;
  /** Planned (Hunter) or sealed orders shown as ghost cars. */
  ghosts?: (Pos | null)[];
  activeUnit?: number | null;
  /** The Runner's own position (Runner view and replay only). */
  runner?: Pos | null;
  runnerGhost?: Pos | null;
  trail?: Pos[];
  exit?: Pos | null;
  caches?: { p: Pos; looted?: boolean }[];
  hint?: number | null;
  /** Cells the player can click right now. */
  targets?: Pos[];
  /** Hunter deduction: cells the Runner could be on. Everything else is fogged. */
  possible?: Set<string> | null;
  scanFrom?: Pos | null;
  sightedDistrict?: number | null;
  round?: number;
  selectable?: boolean;
};

const cx = (x: number) => M + x * T + T / 2;
const cy = (y: number) => M + y * T + T / 2;

/** Deterministic pseudo-random so the city looks the same on every screen. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

export class CityScene extends Phaser.Scene {
  onCell: (p: Pos) => void = () => {};
  private view: CityView = { mode: "attract" };
  private ready = false;

  private overlay!: Phaser.GameObjects.Graphics; // fog, possible cells
  private marks!: Phaser.GameObjects.Graphics; // targets, hint ring, scan area, trail
  private hover!: Phaser.GameObjects.Graphics;
  private ghostLines!: Phaser.GameObjects.Graphics;
  private districtFlash!: Phaser.GameObjects.Graphics;
  private dusk!: Phaser.GameObjects.Rectangle;
  private units: Phaser.GameObjects.Container[] = [];
  private ghosts: Phaser.GameObjects.Container[] = [];
  private runner!: Phaser.GameObjects.Container;
  private runnerGhost!: Phaser.GameObjects.Image;
  private exitMarker!: Phaser.GameObjects.Container;
  private cacheIcons: Phaser.GameObjects.Image[] = [];
  private heli!: Phaser.GameObjects.Container;
  private spot!: Phaser.GameObjects.Ellipse;
  private lastUnits: [Pos, Pos] | null = null;
  private lastRunner: Pos | null = null;

  constructor() {
    super("city");
  }

  // ------------------------------------------------------------------ textures

  preload() {
    this.makeTextures();
  }

  private tex(name: string, w: number, h: number, draw: (g: Phaser.GameObjects.Graphics) => void) {
    const g = this.make.graphics({ x: 0, y: 0 }, false);
    draw(g);
    g.generateTexture(name, w, h);
    g.destroy();
  }

  private makeTextures() {
    // Civilian cars, facing east.
    CAR_COLORS.forEach((col, i) =>
      this.tex(`car${i}`, 34, 20, (g) => {
        g.fillStyle(C.shadow, 0.25).fillRoundedRect(2, 3, 32, 17, 5);
        g.fillStyle(col).fillRoundedRect(0, 0, 32, 17, 5);
        g.fillStyle(0x24303f, 0.85).fillRoundedRect(18, 2, 7, 13, 2); // windshield
        g.fillStyle(0x24303f, 0.6).fillRoundedRect(5, 3, 4, 11, 2); // rear window
        g.fillStyle(0xffffff, 0.35).fillRoundedRect(10, 3, 7, 11, 2); // roof shine
        g.fillStyle(0xfff3bf).fillRect(30, 2, 2, 3).fillRect(30, 12, 2, 3); // headlights
      }),
    );
    // Police car, facing east.
    this.tex("police", 44, 26, (g) => {
      g.fillStyle(C.shadow, 0.3).fillRoundedRect(3, 4, 41, 22, 6);
      g.fillStyle(0xffffff).fillRoundedRect(0, 0, 40, 22, 6);
      g.fillStyle(C.police).fillRect(12, 0, 14, 22); // doors
      g.fillStyle(0x1b2a4a).fillRoundedRect(27, 3, 7, 16, 2); // windshield
      g.fillStyle(0x1b2a4a, 0.8).fillRoundedRect(5, 4, 5, 14, 2);
      g.fillStyle(0xfff3bf).fillRect(38, 2, 2, 4).fillRect(38, 16, 2, 4);
    });
    // The Runner: a figure in a hot pink jacket, seen from above, facing east.
    this.tex("runner", 30, 30, (g) => {
      g.fillStyle(C.shadow, 0.25).fillEllipse(17, 18, 24, 18);
      g.fillStyle(C.runner).fillEllipse(14, 15, 18, 24); // shoulders
      g.fillStyle(0x2d1b3d).fillCircle(16, 15, 6.5); // hood
      g.fillStyle(0xffd8a8).fillCircle(19, 15, 3); // face peeking
      g.fillStyle(0x2d1b3d).fillRoundedRect(4, 6, 6, 4, 2).fillRoundedRect(4, 20, 6, 4, 2); // bag straps
    });
    this.tex("ped", 12, 12, (g) => {
      g.fillStyle(C.shadow, 0.2).fillCircle(7, 7, 5);
      g.fillStyle(0xffffff).fillCircle(6, 6, 5);
      g.fillStyle(0x5c4033).fillCircle(6, 6, 2.6);
    });
    // Palm from above.
    this.tex("palm", 48, 48, (g) => {
      g.fillStyle(C.shadow, 0.18).fillCircle(28, 28, 18);
      const leaf = (a: number, col: number) => {
        const x = 24 + Math.cos(a) * 12;
        const y = 24 + Math.sin(a) * 12;
        g.fillStyle(col).fillEllipse(x, y, 22, 9);
      };
      for (let i = 0; i < 7; i++) leaf((i / 7) * Math.PI * 2, i % 2 ? 0x2f9e44 : 0x40c057);
      g.fillStyle(0x37b24d);
      for (let i = 0; i < 7; i++) {
        const a = (i / 7) * Math.PI * 2 + 0.4;
        g.fillTriangle(
          24 + Math.cos(a - 0.25) * 6,
          24 + Math.sin(a - 0.25) * 6,
          24 + Math.cos(a + 0.25) * 6,
          24 + Math.sin(a + 0.25) * 6,
          24 + Math.cos(a) * 22,
          24 + Math.sin(a) * 22,
        );
      }
      g.fillStyle(0x8d6e4a).fillCircle(24, 24, 4);
    });
    this.tex("tree", 36, 36, (g) => {
      g.fillStyle(C.shadow, 0.18).fillCircle(20, 20, 14);
      g.fillStyle(0x51cf66).fillCircle(18, 18, 13);
      g.fillStyle(0x69db7c).fillCircle(14, 14, 7);
    });
    this.tex("boat", 40, 18, (g) => {
      g.fillStyle(0xffffff).fillTriangle(30, 0, 40, 9, 30, 18).fillRect(0, 0, 30, 18);
      g.fillStyle(0x1c7ed6).fillRect(0, 13, 32, 5);
      g.fillStyle(0xdbe4ff).fillRoundedRect(8, 4, 12, 10, 2);
    });
    this.tex("heli", 64, 40, (g) => {
      g.fillStyle(C.shadow, 0.2).fillEllipse(30, 28, 34, 20);
      g.fillStyle(0x1b1d24).fillRect(0, 18, 26, 4); // tail
      g.fillStyle(0x1b1d24).fillRect(0, 12, 4, 16);
      g.fillStyle(C.police).fillEllipse(36, 20, 30, 20);
      g.fillStyle(0xbfe3ff).fillEllipse(44, 20, 12, 14);
    });
    this.tex("rotor", 70, 70, (g) => {
      g.fillStyle(0x1b1d24, 0.55).fillRect(0, 33, 70, 4).fillRect(33, 0, 4, 70);
    });
    this.tex("cloud", 160, 90, (g) => {
      g.fillStyle(0xffffff).fillCircle(50, 50, 32).fillCircle(85, 40, 38).fillCircle(120, 52, 28).fillRect(50, 52, 70, 30);
    });
    this.tex("coin", 18, 18, (g) => {
      g.fillStyle(0xd9a200).fillCircle(9, 9, 9);
      g.fillStyle(0xffd43b).fillCircle(9, 9, 6.5);
    });
    this.tex("spark", 8, 8, (g) => g.fillStyle(0xffffff).fillCircle(4, 4, 4));
    this.tex("bag", 30, 30, (g) => {
      g.fillStyle(C.shadow, 0.25).fillCircle(17, 18, 11);
      g.fillStyle(0x2f9e44).fillCircle(15, 16, 11);
      g.fillStyle(0xffffff).fillRect(13, 9, 4, 14).fillRect(9, 13, 12, 2).fillRect(9, 18, 12, 2);
    });
  }

  // ------------------------------------------------------------------ static city

  create() {
    const cam = this.cameras.main;
    cam.setOrigin(0, 0).setZoom(DPR).setBackgroundColor("#a6d99c");

    this.drawCity();
    this.spawnAmbient();

    this.districtFlash = this.add.graphics().setDepth(1);
    this.overlay = this.add.graphics().setDepth(1.5);
    this.marks = this.add.graphics().setDepth(2);
    this.hover = this.add.graphics().setDepth(2.1);
    this.ghostLines = this.add.graphics().setDepth(4.9);
    this.tweens.add({ targets: this.marks, alpha: { from: 1, to: 0.55 }, duration: 900, yoyo: true, repeat: -1 });

    // Exit marker (Runner only): a waiting speedboat-style pickup pin.
    const ring = this.add.circle(0, 0, 26, C.green, 0.18).setStrokeStyle(3, C.green);
    const label = this.text(0, 30, "EXIT", 12, "#1faa59");
    const pin = this.add.image(0, -2, "bag").setScale(0.9);
    this.exitMarker = this.add.container(0, 0, [ring, pin, label]).setDepth(3).setVisible(false);
    this.tweens.add({ targets: ring, scale: { from: 0.85, to: 1.15 }, duration: 800, yoyo: true, repeat: -1 });

    for (let i = 0; i < 3; i++) this.cacheIcons.push(this.add.image(0, 0, "coin").setScale(1.4).setDepth(3).setVisible(false));

    // Police units.
    for (let i = 0; i < 2; i++) this.units.push(this.makeUnit(i, false));
    for (let i = 0; i < 2; i++) this.ghosts.push(this.makeUnit(i, true));

    // Runner.
    const pulse = this.add.circle(0, 0, 22, C.runner, 0.15).setStrokeStyle(2, C.runner);
    this.tweens.add({ targets: pulse, scale: { from: 0.8, to: 1.5 }, alpha: { from: 1, to: 0 }, duration: 1300, repeat: -1 });
    const body = this.add.image(0, 0, "runner");
    const tag = this.text(0, -28, "YOU", 11, "#ff3e9a");
    this.runner = this.add.container(cx(0), cy(0), [pulse, body, tag]).setDepth(5).setVisible(false);
    this.tweens.add({ targets: body, scaleY: { from: 1, to: 0.92 }, duration: 260, yoyo: true, repeat: -1 });
    this.runnerGhost = this.add.image(0, 0, "runner").setAlpha(0.45).setDepth(4.9).setVisible(false);

    // Helicopter with spotlight.
    this.spot = this.add.ellipse(0, 0, 150, 150, 0xfffbe6, 0.0).setDepth(6);
    const rotor = this.add.image(36, 20, "rotor");
    this.heli = this.add.container(-100, -100, [this.add.image(0, 0, "heli").setOrigin(0, 0), rotor]).setDepth(7);
    this.tweens.add({ targets: rotor, angle: 360, duration: 220, repeat: -1 });

    // Time of day.
    this.dusk = this.add.rectangle(0, 0, W, W, 0xff8c42, 0).setOrigin(0, 0).setDepth(6.5);

    this.input.on("pointermove", (p: Phaser.Input.Pointer) => this.onHover(p));
    this.input.on("pointerdown", (p: Phaser.Input.Pointer) => {
      const cell = this.cellAt(p);
      if (cell && this.view.selectable && this.isTarget(cell)) this.onCell(cell);
    });

    this.ready = true;
    this.applyView(true);
    this.heliPatrol();
  }

  private text(x: number, y: number, s: string, size: number, color: string) {
    return this.add
      .text(x, y, s, { fontFamily: "Bungee, Inter, sans-serif", fontSize: `${size}px`, color })
      .setOrigin(0.5)
      .setResolution(DPR * 2);
  }

  private drawCity() {
    const g = this.add.graphics().setDepth(0);
    const rand = rng(7);

    // Border: water to the north and west, beach line, park to the east and south.
    g.fillStyle(C.grass).fillRect(0, 0, W, W);
    g.fillStyle(C.water).fillRect(0, 0, W, M).fillRect(0, 0, M, W);
    g.fillStyle(C.sand).fillRect(M - 10, M - 10, W - M + 10, 10).fillRect(M - 10, M - 10, 10, W - M + 10);
    for (let i = 0; i < 26; i++) {
      g.fillStyle(C.grassDark, 0.7).fillCircle(M + rand() * (W - M), W - M / 2 + (rand() - 0.5) * 30, 4 + rand() * 6);
      g.fillStyle(C.grassDark, 0.7).fillCircle(W - M / 2 + (rand() - 0.5) * 30, M + rand() * (W - M), 4 + rand() * 6);
    }
    // Piers in the Docks.
    g.fillStyle(0xc9a26b);
    [1, 3].forEach((x) => g.fillRect(M + x * T + 20, 6, 10, M - 10));
    [1, 3].forEach((y) => g.fillRect(6, M + y * T + 20, M - 10, 10));

    // City ground: district-tinted sidewalks, then a grid of roads on the even rows and columns.
    const ground = [0xe4eef0, 0xeeeafb, 0xfbefd8, 0xf7e4da];
    for (let d = 0; d < 4; d++)
      g.fillStyle(ground[d]).fillRect(M + (d % 2) * 4 * T, M + Math.floor(d / 2) * 4 * T, 4 * T, 4 * T);
    g.fillStyle(C.asphalt);
    for (let i = 0; i < SIZE; i += 2) {
      g.fillRect(M, cy(i) - RW / 2, SIZE * T, RW);
      g.fillRect(cx(i) - RW / 2, M, RW, SIZE * T);
    }
    // Curbs.
    g.lineStyle(2, C.curb, 1);
    for (let i = 0; i < SIZE; i += 2) {
      g.lineBetween(M, cy(i) - RW / 2, W - M, cy(i) - RW / 2).lineBetween(M, cy(i) + RW / 2, W - M, cy(i) + RW / 2);
      g.lineBetween(cx(i) - RW / 2, M, cx(i) - RW / 2, W - M).lineBetween(cx(i) + RW / 2, M, cx(i) + RW / 2, W - M);
    }
    g.fillStyle(C.asphalt);
    for (let y = 0; y < SIZE; y += 2) for (let x = 0; x < SIZE; x += 2) g.fillRect(cx(x) - RW / 2 + 1, cy(y) - RW / 2 + 1, RW - 2, RW - 2);

    for (let y = 0; y < SIZE; y++)
      for (let x = 0; x < SIZE; x++) {
        const x0 = M + x * T;
        const y0 = M + y * T;
        if (isBuilding({ x, y })) {
          this.drawBlock(g, x, y, x0, y0, rand);
        } else if (x % 2 === 0 && y % 2 === 0) {
          // Intersection with zebra crossings.
          g.fillStyle(C.lane, 0.9);
          for (let k = 0; k < 4; k++) {
            const o = -RW / 2 + 5 + k * 9;
            if (y > 0) g.fillRect(cx(x) + o, cy(y) - RW / 2 - 9, 5, 8);
            if (y < SIZE - 1) g.fillRect(cx(x) + o, cy(y) + RW / 2 + 1, 5, 8);
            if (x > 0) g.fillRect(cx(x) - RW / 2 - 9, cy(y) + o, 8, 5);
            if (x < SIZE - 1) g.fillRect(cx(x) + RW / 2 + 1, cy(y) + o, 8, 5);
          }
          g.fillStyle(C.laneYellow).fillCircle(cx(x), cy(y), 3);
        } else {
          const horizontal = y % 2 === 0;
          // Lane markings on the road band.
          g.fillStyle(C.lane, 0.9);
          for (let k = 0; k < 3; k++) {
            if (horizontal) g.fillRect(x0 + 8 + k * 26, cy(y) - 1, 14, 2);
            else g.fillRect(cx(x) - 1, y0 + 8 + k * 26, 2, 14);
          }
          // Street furniture on both sidewalks: trees, lamps, benches, kiosks.
          for (const side of [-1, 1]) {
            const r = rand();
            const px = horizontal ? x0 + 14 + rand() * (T - 28) : cx(x) + side * (RW / 2 + 10);
            const py = horizontal ? cy(y) + side * (RW / 2 + 10) : y0 + 14 + rand() * (T - 28);
            if (r < 0.45) {
              g.fillStyle(C.shadow, 0.15).fillCircle(px + 2, py + 2, 8);
              g.fillStyle(rand() < 0.5 ? 0x51cf66 : 0x40c057).fillCircle(px, py, 8);
              g.fillStyle(0x8ce99a).fillCircle(px - 3, py - 3, 3);
            } else if (r < 0.7) {
              g.fillStyle(0x495057).fillCircle(px, py, 3);
              g.fillStyle(0xfff3bf, 0.8).fillCircle(px, py, 2);
            } else if (r < 0.85) {
              g.fillStyle(0xa47148);
              if (horizontal) g.fillRect(px - 9, py - 2.5, 18, 5);
              else g.fillRect(px - 2.5, py - 9, 5, 18);
            } else {
              g.fillStyle(rand() < 0.5 ? 0xff8787 : 0x74c0fc).fillRoundedRect(px - 7, py - 7, 14, 14, 3);
              g.fillStyle(0xffffff, 0.8).fillRect(px - 4, py - 4, 8, 3);
            }
          }
        }
      }

    // Police HQ badges.
    HQ.forEach((h) => {
      g.fillStyle(C.police, 0.18).fillRoundedRect(M + h.x * T + 6, M + h.y * T + 6, T - 12, T - 12, 10);
      g.lineStyle(2, C.police, 0.6).strokeRoundedRect(M + h.x * T + 6, M + h.y * T + 6, T - 12, T - 12, 10);
    });
    this.text(M + 4 * T, M + 4 * T, "HQ", 14, "#2b59c3").setDepth(0.5).setAlpha(0.8);

    // Grid labels.
    for (let i = 0; i < SIZE; i++) {
      this.text(cx(i), M - 22, "ABCDEFGH"[i], 11, "#1b5e6b").setAlpha(0.75);
      this.text(M - 22, cy(i), String(i + 1), 11, "#1b5e6b").setAlpha(0.75);
    }
    // District signs.
    const sign = (x: number, y: number, d: number) => {
      const t = this.text(x, y, DISTRICTS[d].name.toUpperCase(), 13, "#ffffff").setDepth(0.6);
      const bg = this.add
        .rectangle(x, y, t.width + 18, 22, Phaser.Display.Color.HexStringToColor(DISTRICTS[d].color).color)
        .setDepth(0.55);
      bg.setStrokeStyle(2, 0xffffff);
    };
    sign(M + 2 * T, M - 40 + 8, 0);
    sign(M + 6 * T, M - 40 + 8, 1);
    sign(M + 2 * T, W - 22, 2);
    sign(M + 6 * T, W - 22, 3);
    // Thin district boundary lines.
    g.lineStyle(2, 0xffffff, 0.25);
    g.lineBetween(M + 4 * T, M, M + 4 * T, W - M).lineBetween(M, M + 4 * T, W - M, M + 4 * T);

    // Waves.
    const waves = this.add.graphics().setDepth(0.2);
    const drawWaves = (phase: number) => {
      waves.clear().lineStyle(2, 0xffffff, 0.55);
      for (let i = 0; i < 9; i++) {
        const o = ((i * 83 + phase) % (W - M)) + M;
        waves.lineBetween(o, 14 + (i % 3) * 12, o + 16, 14 + (i % 3) * 12);
        waves.lineBetween(10 + (i % 3) * 12, o, 10 + (i % 3) * 12, o + 16);
      }
    };
    let ph = 0;
    this.time.addEvent({ delay: 80, loop: true, callback: () => drawWaves((ph += 2)) });

    // Boats bobbing at the piers.
    [
      [M + T + 40, 22, 0],
      [M + 3 * T + 40, 30, 0],
      [24, M + T + 40, 90],
      [30, M + 3 * T + 44, 90],
    ].forEach(([x, y, a], i) => {
      const b = this.add.image(x, y, "boat").setAngle(a).setDepth(0.3);
      this.tweens.add({ targets: b, y: y + 2, angle: a + 3, duration: 1400 + i * 200, yoyo: true, repeat: -1, ease: "Sine.inOut" });
    });

    // Palms along the park, swaying.
    const palms: [number, number][] = [];
    for (let i = 0; i < SIZE; i++) {
      palms.push([cx(i) + (i % 2 ? 18 : -18), W - M + 14]);
      palms.push([W - M + 14, cy(i) + (i % 2 ? -18 : 18)]);
    }
    palms.push([M - 26, W - 30], [W - 30, M - 26], [W - 26, W - 26]);
    palms.forEach(([x, y], i) => {
      const p = this.add.image(x, y, i % 3 === 2 ? "tree" : "palm").setDepth(0.4);
      this.tweens.add({ targets: p, angle: { from: -5, to: 5 }, duration: 1800 + (i % 5) * 300, yoyo: true, repeat: -1, ease: "Sine.inOut" });
    });
  }

  /** One city block: sidewalk, a district-styled building with a flat drop shadow and roof details. */
  private drawBlock(g: Phaser.GameObjects.Graphics, x: number, y: number, x0: number, y0: number, rand: () => number) {
    const d = (x >= 4 ? 1 : 0) + (y >= 4 ? 2 : 0);
    const bx = x0 + RW / 2 - 12;
    const by = y0 + RW / 2 - 12;
    const bw = T - RW + 24;
    g.fillStyle(C.shadow, 0.22).fillRect(bx + 6, by + 6, bw, bw);
    const pick = <V>(arr: V[]) => arr[Math.floor(rand() * arr.length)];

    if (d === 0) {
      // Docks: warehouses and shipping containers.
      g.fillStyle(pick([0x9cc9d3, 0xb5d6dc, 0x8fbcc7])).fillRect(bx, by, bw, bw);
      g.lineStyle(1.5, 0x6e98a3, 0.8);
      for (let k = 1; k < 5; k++) g.lineBetween(bx, by + (k * bw) / 5, bx + bw, by + (k * bw) / 5);
      const cols = [0xe2583e, 0x1c9aa8, 0xf0a202, 0x2b59c3, 0x7a5cfa];
      for (let k = 0; k < 3; k++) {
        g.fillStyle(pick(cols)).fillRect(bx + 4 + k * 17, by + bw - 16, 14, 11);
        g.fillStyle(0x000000, 0.15).fillRect(bx + 4 + k * 17, by + bw - 16, 14, 3);
      }
    } else if (d === 1) {
      // Uptown: towers with helipads, pools and AC units.
      const roof = pick([0xd0c4ff, 0xb9e2f5, 0xe4dbff, 0xc5f0e3]);
      g.fillStyle(roof).fillRect(bx, by, bw, bw);
      g.lineStyle(3, 0xffffff, 0.9).strokeRect(bx + 3, by + 3, bw - 6, bw - 6);
      if (rand() < 0.5) {
        g.fillStyle(0xffffff).fillCircle(bx + bw / 2, by + bw / 2, 15);
        g.fillStyle(0x495057).fillRect(bx + bw / 2 - 6, by + bw / 2 - 7, 3, 14).fillRect(bx + bw / 2 + 3, by + bw / 2 - 7, 3, 14);
        g.fillRect(bx + bw / 2 - 6, by + bw / 2 - 1.5, 12, 3);
      } else {
        g.fillStyle(0x4dc3e8).fillRect(bx + 8, by + 8, bw - 26, bw - 30);
        g.lineStyle(2, 0xffffff).strokeRect(bx + 8, by + 8, bw - 26, bw - 30);
        g.fillStyle(0xadb5bd).fillRect(bx + bw - 14, by + bw - 14, 9, 9).fillRect(bx + 8, by + bw - 14, 9, 9);
      }
    } else if (d === 2) {
      // Market: striped awnings and stalls.
      const a = pick([0xf0a202, 0xff6b6b, 0x20c997, 0x4dabf7]);
      g.fillStyle(0xfff4dc).fillRect(bx, by, bw, bw);
      const stripes = 7;
      for (let k = 0; k < stripes; k++) g.fillStyle(k % 2 ? 0xffffff : a).fillRect(bx + (k * bw) / stripes, by, bw / stripes, bw / 2);
      for (let k = 0; k < 4; k++) g.fillStyle(pick([0xff8787, 0xffd43b, 0x8ce99a])).fillCircle(bx + 9 + k * 12, by + bw - 12, 4);
    } else {
      // Old Town: terracotta roofs and courtyards.
      g.fillStyle(pick([0xe58b62, 0xd9734e, 0xeb9b74])).fillRect(bx, by, bw, bw);
      g.lineStyle(2, 0xb85a36, 0.9).lineBetween(bx, by + bw / 2, bx + bw, by + bw / 2);
      g.lineStyle(1, 0xb85a36, 0.5);
      for (let k = 1; k < 6; k++) g.lineBetween(bx + (k * bw) / 6, by, bx + (k * bw) / 6, by + bw);
      g.fillStyle(0x8ce99a).fillRect(bx + bw / 2 - 8, by + bw / 2 - 8, 16, 16);
      g.fillStyle(0x51cf66).fillCircle(bx + bw / 2, by + bw / 2, 6);
    }
  }

  // ------------------------------------------------------------------ ambient life

  private spawnAmbient() {
    const roads = [0, 2, 4, 6];
    const spawnCar = (delay: number) => {
      const horizontal = Math.random() < 0.5;
      const road = roads[Math.floor(Math.random() * roads.length)];
      const forward = Math.random() < 0.5;
      const lane = forward ? 10 : -10;
      const car = this.add.image(0, 0, `car${Math.floor(Math.random() * CAR_COLORS.length)}`).setDepth(3.5);
      const from = forward ? M - 20 : W - M + 20;
      const to = forward ? W - M + 20 : M - 20;
      if (horizontal) car.setPosition(from, cy(road) + lane).setAngle(forward ? 0 : 180);
      else car.setPosition(cx(road) - lane, from).setAngle(forward ? 90 : -90);
      car.setAlpha(0);
      this.tweens.add({
        targets: car,
        ...(horizontal ? { x: to } : { y: to }),
        alpha: { from: 1, to: 1 },
        delay,
        duration: 7000 + Math.random() * 6000,
        onStart: () => car.setAlpha(1),
        onComplete: () => {
          car.destroy();
          spawnCar(Math.random() * 1500);
        },
      });
    };
    for (let i = 0; i < 11; i++) spawnCar(i * 700);

    // Pedestrians strolling around blocks.
    for (let i = 0; i < 14; i++) {
      const bx = 1 + 2 * Math.floor(Math.random() * 4);
      const by = 1 + 2 * Math.floor(Math.random() * 4);
      const x0 = M + bx * T - 6;
      const y0 = M + by * T - 6;
      const s = T + 12;
      const pts = [
        [x0, y0],
        [x0 + s, y0],
        [x0 + s, y0 + s],
        [x0, y0 + s],
      ];
      const start = Math.floor(Math.random() * 4);
      const ped = this.add.image(pts[start][0], pts[start][1], "ped").setDepth(3.4).setScale(0.8);
      const walk = (k: number) => {
        const [nx, ny] = pts[(k + 1) % 4];
        this.tweens.add({ targets: ped, x: nx, y: ny, duration: 3500 + Math.random() * 2500, onComplete: () => walk(k + 1) });
      };
      walk(start);
    }

    // Clouds drifting over the city.
    for (let i = 0; i < 2; i++) {
      const c = this.add.image(-200, 120 + i * 320, "cloud").setAlpha(0.32).setDepth(6.2).setScale(0.8 + i * 0.2);
      const drift = (first: boolean) => {
        c.x = first ? Math.random() * W : -200;
        this.tweens.add({ targets: c, x: W + 200, duration: 40000 + i * 9000, onComplete: () => drift(false) });
      };
      drift(true);
    }
  }

  private heliPatrol() {
    const fly = () => {
      if (this.spot.alpha > 0.05) return this.time.delayedCall(4000, fly);
      const y = M + 40 + Math.random() * (W - 2 * M - 80);
      const ltr = Math.random() < 0.5;
      this.heli.setPosition(ltr ? -80 : W + 80, y).setScale(ltr ? 1 : -1, 1);
      this.tweens.add({
        targets: this.heli,
        x: ltr ? W + 80 : -80,
        y: y + (Math.random() - 0.5) * 120,
        duration: 9000,
        onComplete: () => this.time.delayedCall(9000 + Math.random() * 9000, fly),
      });
    };
    this.time.delayedCall(2500, fly);
  }

  // ------------------------------------------------------------------ game objects

  private makeUnit(i: number, ghost: boolean) {
    const car = this.add.image(0, 0, "police");
    const red = this.add.rectangle(-2, -5, 6, 5, 0xff2d2d);
    const blue = this.add.rectangle(-2, 5, 6, 5, 0x2d6bff);
    const badge = this.add.circle(0, -22, 9, ghost ? 0xffffff : C.police).setStrokeStyle(2, C.police);
    const num = this.text(0, -22, String(i + 1), 10, ghost ? "#2b59c3" : "#ffffff");
    const cont = this.add.container(cx(HQ[i].x), cy(HQ[i].y), [car, red, blue, badge, num]).setDepth(ghost ? 4.95 : 5);
    (cont as Phaser.GameObjects.Container & { car?: Phaser.GameObjects.Image }).car = car;
    if (ghost) {
      cont.setAlpha(0.5).setVisible(false);
    } else {
      this.time.addEvent({
        delay: 220,
        loop: true,
        callback: () => {
          const on = red.fillAlpha > 0.5;
          red.setFillStyle(0xff2d2d, on ? 0.25 : 1);
          blue.setFillStyle(0x2d6bff, on ? 1 : 0.25);
        },
      });
    }
    return cont;
  }

  private carOf(c: Phaser.GameObjects.Container) {
    return (c as Phaser.GameObjects.Container & { car: Phaser.GameObjects.Image }).car;
  }

  // ------------------------------------------------------------------ view

  setView(v: CityView) {
    this.view = v;
    if (this.ready) this.applyView(false);
  }

  private moveTo(obj: Phaser.GameObjects.Container, p: Pos, instant: boolean, rotateTarget?: Phaser.GameObjects.Image) {
    const x = cx(p.x);
    const y = cy(p.y);
    if (instant) {
      obj.setPosition(x, y);
      return;
    }
    if (rotateTarget && (obj.x !== x || obj.y !== y)) {
      rotateTarget.setRotation(Phaser.Math.Angle.Between(obj.x, obj.y, x, y));
    }
    this.tweens.add({ targets: obj, x, y, duration: 900, ease: "Cubic.inOut" });
  }

  private applyView(first: boolean) {
    const v = this.view;
    const attract = v.mode === "attract";

    // Police units.
    if (attract) {
      if (first) this.attractPatrol();
    } else {
      const units = v.units ?? (HQ as [Pos, Pos]);
      units.forEach((u, i) => {
        const changed = !this.lastUnits || this.lastUnits[i].x !== u.x || this.lastUnits[i].y !== u.y;
        if (changed) this.moveTo(this.units[i], u, first || !this.lastUnits, this.carOf(this.units[i]));
        this.units[i].setScale(v.activeUnit === i ? 1.15 : 1);
      });
      this.lastUnits = [{ ...units[0] }, { ...units[1] }];
    }

    // Ghost orders.
    this.ghostLines.clear();
    this.ghosts.forEach((gh, i) => {
      const p = v.ghosts?.[i];
      const from = v.units?.[i];
      if (!p || !from || (p.x === from.x && p.y === from.y)) return gh.setVisible(false);
      gh.setVisible(true).setPosition(cx(p.x), cy(p.y));
      this.carOf(gh).setRotation(Phaser.Math.Angle.Between(cx(from.x), cy(from.y), cx(p.x), cy(p.y)));
      this.dashed(this.ghostLines, cx(from.x), cy(from.y), cx(p.x), cy(p.y), C.police);
    });

    // Runner.
    if (v.runner) {
      const wasHidden = !this.runner.visible;
      this.runner.setVisible(true);
      if (!this.lastRunner || this.lastRunner.x !== v.runner.x || this.lastRunner.y !== v.runner.y) {
        this.moveTo(this.runner, v.runner, wasHidden, this.runner.list[1] as Phaser.GameObjects.Image);
      }
      this.lastRunner = { ...v.runner };
    } else {
      this.runner.setVisible(false);
      this.lastRunner = null;
    }
    if (v.runnerGhost) {
      this.runnerGhost.setVisible(true).setPosition(cx(v.runnerGhost.x), cy(v.runnerGhost.y));
      if (v.runner) this.dashed(this.ghostLines, cx(v.runner.x), cy(v.runner.y), cx(v.runnerGhost.x), cy(v.runnerGhost.y), C.runner);
    } else this.runnerGhost.setVisible(false);

    // Exit and caches.
    if (v.exit) this.exitMarker.setVisible(true).setPosition(cx(v.exit.x), cy(v.exit.y));
    else this.exitMarker.setVisible(false);
    this.cacheIcons.forEach((ic, i) => {
      const c = v.caches?.[i];
      if (!c) return ic.setVisible(false);
      ic.setVisible(true)
        .setPosition(cx(c.p.x) + (i - 1) * 6, cy(c.p.y) + (i - 1) * 6)
        .setAlpha(c.looted ? 0.35 : 1);
    });

    // Overlays.
    this.overlay.clear();
    if (v.possible) {
      for (let y = 0; y < SIZE; y++)
        for (let x = 0; x < SIZE; x++) {
          if (isBuilding({ x, y })) continue;
          const x0 = M + x * T;
          const y0 = M + y * T;
          if (v.possible.has(key({ x, y }))) {
            this.overlay.fillStyle(C.amber, 0.22).fillRect(x0 + 3, y0 + 3, T - 6, T - 6);
            this.overlay.lineStyle(2, C.amber, 0.8).strokeRect(x0 + 3, y0 + 3, T - 6, T - 6);
          } else {
            this.overlay.fillStyle(0xf7f4ee, 0.62).fillRect(x0, y0, T, T);
          }
        }
    }

    this.marks.clear();
    // Trail.
    (v.trail ?? []).forEach((p, i, arr) => {
      if (i > 0) {
        const a = arr[i - 1];
        this.marks.lineStyle(4, C.runner, 0.55).lineBetween(cx(a.x), cy(a.y), cx(p.x), cy(p.y));
      }
      this.marks.fillStyle(C.runner, 0.9).fillCircle(cx(p.x), cy(p.y), 5);
    });
    // Hint ring: every street cell at exactly the hinted distance from the Runner.
    if (v.runner && v.hint != null && v.hint > 0 && v.hint < 15) {
      for (let y = 0; y < SIZE; y++)
        for (let x = 0; x < SIZE; x++) {
          if (isBuilding({ x, y })) continue;
          if (Math.max(Math.abs(x - v.runner.x), Math.abs(y - v.runner.y)) !== v.hint) continue;
          this.marks.lineStyle(2, C.amber, 1);
          this.dashedRect(this.marks, M + x * T + 10, M + y * T + 10, T - 20, T - 20);
        }
    }
    // Scan area.
    if (v.scanFrom) {
      const s = v.scanFrom;
      const x0 = M + Math.max(0, s.x - 2) * T;
      const y0 = M + Math.max(0, s.y - 2) * T;
      const x1 = M + (Math.min(SIZE - 1, s.x + 2) + 1) * T;
      const y1 = M + (Math.min(SIZE - 1, s.y + 2) + 1) * T;
      this.marks.fillStyle(C.police, 0.1).fillRect(x0, y0, x1 - x0, y1 - y0);
      this.marks.lineStyle(3, C.police, 0.9).strokeRect(x0, y0, x1 - x0, y1 - y0);
    }
    // Clickable targets.
    if (v.selectable)
      (v.targets ?? []).forEach((p) => {
        this.marks.fillStyle(0xffffff, 0.22).fillRect(M + p.x * T + 6, M + p.y * T + 6, T - 12, T - 12);
        this.marks.lineStyle(2.5, 0xffffff, 0.95).strokeRect(M + p.x * T + 6, M + p.y * T + 6, T - 12, T - 12);
      });

    // Last sighting district.
    this.districtFlash.clear();
    if (v.sightedDistrict != null) {
      const d = v.sightedDistrict;
      const col = Phaser.Display.Color.HexStringToColor(DISTRICTS[d].color).color;
      this.districtFlash.fillStyle(col, 0.14).fillRect(M + (d % 2) * 4 * T, M + Math.floor(d / 2) * 4 * T, 4 * T, 4 * T);
      this.districtFlash.lineStyle(4, col, 0.9).strokeRect(M + (d % 2) * 4 * T + 2, M + Math.floor(d / 2) * 4 * T + 2, 4 * T - 4, 4 * T - 4);
    }

    // Time of day: afternoon -> golden hour -> dusk as the 15 rounds run out.
    const r = v.round ?? 0;
    if (r >= 13) this.dusk.setFillStyle(0x6a3fa0, 0.12 + (r - 13) * 0.05);
    else if (r >= 9) this.dusk.setFillStyle(0xff8c42, 0.05 + (r - 9) * 0.025);
    else this.dusk.setFillStyle(0xff8c42, 0);

    this.hover.clear();
  }

  private attractPatrol() {
    const patrol = (i: number) => {
      const u = this.units[i];
      const roads = [0, 2, 4, 6];
      const horizontal = Math.random() < 0.5;
      const road = roads[Math.floor(Math.random() * 4)];
      const target = horizontal
        ? { x: Math.floor(Math.random() * 8), y: road }
        : { x: road, y: Math.floor(Math.random() * 8) };
      // Move along a street: first along x, then along y, to stay on roads.
      const mid = { x: target.x, y: Math.round((u.y - M - T / 2) / T) };
      const legs = [mid, target].filter((p) => !isBuilding(p));
      const step = (k: number) => {
        if (k >= legs.length) return this.time.delayedCall(600 + Math.random() * 1200, () => patrol(i));
        const p = legs[k];
        this.carOf(u).setRotation(Phaser.Math.Angle.Between(u.x, u.y, cx(p.x), cy(p.y)));
        this.tweens.add({ targets: u, x: cx(p.x), y: cy(p.y), duration: 1600, ease: "Sine.inOut", onComplete: () => step(k + 1) });
      };
      step(0);
    };
    this.units.forEach((u, i) => {
      u.setPosition(cx(HQ[i].x), cy(HQ[i].y));
      this.time.delayedCall(400 + i * 900, () => patrol(i));
    });
  }

  private dashed(g: Phaser.GameObjects.Graphics, x1: number, y1: number, x2: number, y2: number, col: number) {
    const len = Phaser.Math.Distance.Between(x1, y1, x2, y2);
    const n = Math.max(1, Math.floor(len / 12));
    g.lineStyle(3, col, 0.85);
    for (let i = 0; i < n; i += 2) {
      const a = i / n;
      const b = Math.min(1, (i + 1) / n);
      g.lineBetween(x1 + (x2 - x1) * a, y1 + (y2 - y1) * a, x1 + (x2 - x1) * b, y1 + (y2 - y1) * b);
    }
  }

  private dashedRect(g: Phaser.GameObjects.Graphics, x: number, y: number, w: number, h: number) {
    const seg = 8;
    for (let i = 0; i < w; i += seg * 2) {
      g.lineBetween(x + i, y, x + Math.min(w, i + seg), y);
      g.lineBetween(x + i, y + h, x + Math.min(w, i + seg), y + h);
    }
    for (let i = 0; i < h; i += seg * 2) {
      g.lineBetween(x, y + i, x, y + Math.min(h, i + seg));
      g.lineBetween(x + w, y + i, x + w, y + Math.min(h, i + seg));
    }
  }

  // ------------------------------------------------------------------ input

  private cellAt(p: Phaser.Input.Pointer): Pos | null {
    const x = Math.floor((p.worldX - M) / T);
    const y = Math.floor((p.worldY - M) / T);
    return x >= 0 && y >= 0 && x < SIZE && y < SIZE ? { x, y } : null;
  }

  private isTarget(p: Pos) {
    return (this.view.targets ?? []).some((t) => t.x === p.x && t.y === p.y);
  }

  private onHover(p: Phaser.Input.Pointer) {
    this.hover.clear();
    const cell = this.cellAt(p);
    const ok = !!cell && !!this.view.selectable && this.isTarget(cell);
    this.input.setDefaultCursor(ok ? "pointer" : "default");
    if (!ok || !cell) return;
    this.hover.fillStyle(0xffffff, 0.35).fillRect(M + cell.x * T + 4, M + cell.y * T + 4, T - 8, T - 8);
    this.hover.lineStyle(3, C.ink, 0.9).strokeRect(M + cell.x * T + 4, M + cell.y * T + 4, T - 8, T - 8);
  }

  // ------------------------------------------------------------------ effects

  /** A radar sweep from a police unit. hit: true = Runner within 2, false = clear, null = unknown yet. */
  fxScan(at: Pos, hit: boolean | null) {
    if (!this.ready) return;
    const col = hit === null ? C.police : hit ? C.green : 0x868e96;
    for (let k = 0; k < 3; k++) {
      const r = this.add.rectangle(cx(at.x), cy(at.y), 5 * T, 5 * T).setStrokeStyle(4, col).setDepth(8).setScale(0.1);
      this.tweens.add({ targets: r, scale: 1, alpha: { from: 1, to: 0 }, delay: k * 350, duration: 1100, onComplete: () => r.destroy() });
    }
    if (hit !== null) this.banner(hit ? "SCAN: RUNNER NEARBY" : "SCAN: ALL CLEAR", hit ? "#1faa59" : "#495057", cx(at.x), cy(at.y) - 50);
  }

  /** A sighting: district lights up red/blue and the helicopter sweeps it with a spotlight. */
  fxSighting(district: number, label: string) {
    if (!this.ready) return;
    const x0 = M + (district % 2) * 4 * T;
    const y0 = M + Math.floor(district / 2) * 4 * T;
    const flash = this.add.rectangle(x0, y0, 4 * T, 4 * T, 0xff2d2d, 0.25).setOrigin(0, 0).setDepth(7.5);
    let n = 0;
    this.time.addEvent({
      delay: 180,
      repeat: 9,
      callback: () => {
        n++;
        flash.setFillStyle(n % 2 ? 0x2d6bff : 0xff2d2d, 0.25);
        if (n >= 10) flash.destroy();
      },
    });
    const mx = x0 + 2 * T;
    const my = y0 + 2 * T;
    this.tweens.killTweensOf(this.heli);
    this.heli.setScale(1, 1);
    this.tweens.add({
      targets: this.heli,
      x: mx - 30,
      y: my - 60,
      duration: 1100,
      ease: "Cubic.out",
      onComplete: () => {
        this.spot.setPosition(mx, my).setAlpha(0.35);
        this.tweens.add({
          targets: this.spot,
          x: { from: mx - 90, to: mx + 90 },
          y: { from: my - 60, to: my + 70 },
          duration: 1400,
          yoyo: true,
          repeat: 1,
          onComplete: () => {
            this.tweens.add({ targets: this.spot, alpha: 0, duration: 500 });
            this.tweens.add({ targets: this.heli, x: W + 100, y: my - 200, duration: 2500 });
          },
        });
      },
    });
    this.banner(label, "#e5484d", mx, y0 + 26);
  }

  /** Flare (Runner's own view): fireworks over the chosen district. */
  fxFlare(district: number) {
    if (!this.ready) return;
    const x = M + (district % 2) * 4 * T + 2 * T;
    const y = M + Math.floor(district / 2) * 4 * T + 2 * T;
    this.burst(x, y, [0xff3e9a, 0xffc145, 0xffffff], 28, 120);
    this.banner("FLARE FIRED", "#ff3e9a", x, y - 60);
  }

  fxLoot(at: Pos) {
    if (!this.ready) return;
    for (let i = 0; i < 10; i++) {
      const c = this.add.image(cx(at.x), cy(at.y), "coin").setDepth(8);
      this.tweens.add({
        targets: c,
        x: c.x + (Math.random() - 0.5) * 90,
        y: c.y - 40 - Math.random() * 60,
        alpha: 0,
        angle: 360,
        duration: 1000 + Math.random() * 400,
        ease: "Cubic.out",
        onComplete: () => c.destroy(),
      });
    }
    this.banner("CACHE LOOTED", "#d9a200", cx(at.x), cy(at.y) - 50);
  }

  fxCaptured(at: Pos | null) {
    if (!this.ready) return;
    this.cameras.main.shake(500, 0.012);
    this.cameras.main.flash(300, 255, 255, 255);
    if (at) this.burst(cx(at.x), cy(at.y), [0xff2d2d, 0x2d6bff, 0xffffff], 24, 90);
    this.stamp("BUSTED", "#e5484d");
  }

  fxEscaped(at: Pos | null) {
    if (!this.ready) return;
    if (at) this.burst(cx(at.x), cy(at.y), [0x1faa59, 0xffc145, 0xff3e9a, 0x4dabf7], 40, 160);
    this.stamp("ESCAPED", "#1faa59");
  }

  fxStamp(text: string, color: string) {
    if (this.ready) this.stamp(text, color);
  }

  private burst(x: number, y: number, cols: number[], n: number, r: number) {
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      const s = this.add.image(x, y, "spark").setTint(cols[i % cols.length]).setDepth(8).setScale(1 + Math.random());
      this.tweens.add({
        targets: s,
        x: x + Math.cos(a) * r * (0.6 + Math.random() * 0.5),
        y: y + Math.sin(a) * r * (0.6 + Math.random() * 0.5),
        alpha: 0,
        duration: 900 + Math.random() * 500,
        ease: "Cubic.out",
        onComplete: () => s.destroy(),
      });
    }
  }

  private banner(s: string, color: string, x: number, y: number) {
    const t = this.text(0, 0, s, 14, "#ffffff");
    const bg = this.add.rectangle(0, 0, t.width + 22, 28, Phaser.Display.Color.HexStringToColor(color).color).setStrokeStyle(2, 0xffffff);
    const c = this.add
      .container(Phaser.Math.Clamp(x, 120, W - 120), Phaser.Math.Clamp(y, 40, W - 40), [bg, t])
      .setDepth(9)
      .setScale(0.4)
      .setAlpha(0);
    this.tweens.add({ targets: c, scale: 1, alpha: 1, duration: 260, ease: "Back.out" });
    this.tweens.add({ targets: c, y: c.y - 20, alpha: 0, delay: 2200, duration: 500, onComplete: () => c.destroy() });
  }

  private stamp(s: string, color: string) {
    const t = this.add
      .text(W / 2, W / 2, s, { fontFamily: "Bungee, sans-serif", fontSize: "72px", color, stroke: "#ffffff", strokeThickness: 10 })
      .setOrigin(0.5)
      .setResolution(DPR * 2)
      .setDepth(10)
      .setAngle(-12)
      .setScale(3)
      .setAlpha(0);
    this.tweens.add({ targets: t, scale: 1, alpha: 1, duration: 380, ease: "Back.out" });
    this.tweens.add({ targets: t, alpha: 0, delay: 2600, duration: 700, onComplete: () => t.destroy() });
  }
}
