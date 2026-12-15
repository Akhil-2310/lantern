// The Lantern forest in 3D (Three.js). Everything is built in code: no model files.
//
// Grid: 7x7 cells. Even rows/columns are dirt trails (narrow), odd ones are thickets (wide), so cells
// where both x and y are odd are dense forest, and every other cell is a trail a crew can stand on. World x follows grid x, world z follows grid y (south is +z).
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { CREWS, DISTRICTS, HOME, SHRINE, SIZE, SPOTS, dist, districtOf, isStreet, key, same, streets, type Crew, type Pos, type SpotState } from "../lib/game";

// ------------------------------------------------------------------ geometry of the grid

const R = 7; // road width
const B = 13; // block width
const w = (i: number) => (i % 2 === 0 ? R : B);
const OFFS: number[] = [];
{
  let o = 0;
  for (let i = 0; i <= SIZE; i++) {
    OFFS.push(o);
    o += w(i);
  }
}
export const SPAN = OFFS[SIZE]; // 67
const HALF = SPAN / 2;
const cx = (i: number) => OFFS[i] + w(i) / 2 - HALF;
const lo = (i: number) => OFFS[i] - HALF;
export const cellCenter = (p: Pos) => new THREE.Vector3(cx(p.x), 0, cx(p.y));
function cellAt(x: number, z: number): Pos | null {
  const find = (v: number) => {
    for (let i = 0; i < SIZE; i++) if (v >= lo(i) && v < lo(i) + w(i)) return i;
    return -1;
  };
  const p = { x: find(x), y: find(z) };
  return p.x < 0 || p.y < 0 ? null : p;
}
const districtCenter = (d: number) =>
  new THREE.Vector3(d & 1 ? (lo(4) + HALF) / 2 : (lo(0) + lo(4)) / 2, 0, d & 2 ? (lo(4) + HALF) / 2 : (lo(0) + lo(4)) / 2);
const districtRect = (d: number) => {
  const x0 = d & 1 ? lo(4) : lo(0);
  const x1 = d & 1 ? HALF : lo(4);
  const z0 = d & 2 ? lo(4) : lo(0);
  const z1 = d & 2 ? HALF : lo(4);
  return { x0, x1, z0, z1 };
};

// ------------------------------------------------------------------ public view model

export type Unit = { crew: Crew; pos: Pos; carrying?: boolean; label?: string };
export type { SpotState };
export type View3D = {
  mode: "attract" | "game" | "replay";
  /** Whose point of view (camera side, highlights). */
  me?: Crew;
  units: Unit[];
  plan?: Pos | null;
  targets?: Pos[];
  possible?: Set<string>;
  lastSeen?: Pos | null;
  spots?: SpotState[];
  /** Your distance to the buried treasure: draws the ring of cells it could be on. */
  near?: number | null;
  beacon?: number | null; // district of the last beacon, 4 = still buried (the shrine)
  dusk?: number; // 0 day .. 1 night
  trails?: { crew: Crew; path: Pos[] }[];
  /** Push the rendered city right by this fraction of the width (room for an overlay on the left). */
  shiftX?: number;
};

// ------------------------------------------------------------------ palette & small helpers

const C = {
  meadow: 0x9bd17f,
  moss: 0x86c167,
  mossDark: 0x6aa84f,
  path: 0xd4ad74,
  shore: 0xe2d2a6,
  stone: 0xc2bcae,
  water: 0x4fb7d4,
  gold: 0xffc23d,
  wood: 0x9c5b2e,
};

const rand = (a: number, b: number) => a + Math.random() * (b - a);
const pick = <T,>(a: readonly T[]) => a[Math.floor(Math.random() * a.length)];
const lerp = THREE.MathUtils.lerp;
function seeded(seed: number) {
  let s = seed;
  return () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

function mat(color: number, opts: Partial<THREE.MeshStandardMaterialParameters> = {}) {
  return new THREE.MeshStandardMaterial({ color, roughness: 0.85, metalness: 0, ...opts });
}
function box(wd: number, h: number, d: number, m: THREE.Material, shadow = true) {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(wd, h, d), m);
  mesh.castShadow = shadow;
  mesh.receiveShadow = true;
  return mesh;
}

// ------------------------------------------------------------------ instanced trees, bushes, rocks

type TreeKind = "pine" | "oak" | "birch" | "autumn" | "blossom" | "giant";

/** Collects trees, bushes and rocks, then draws each part as one instanced mesh. */
class Batch {
  private parts = new Map<string, { geo: THREE.BufferGeometry; mat: THREE.Material; items: { m: THREE.Matrix4; c: THREE.Color }[]; shadow: boolean }>();
  private static geo: Record<string, THREE.BufferGeometry> = {};
  private static g(name: string, make: () => THREE.BufferGeometry) {
    return (Batch.geo[name] ??= make());
  }
  private add(name: string, geo: THREE.BufferGeometry, m: THREE.Material, pos: THREE.Vector3, scale: THREE.Vector3, rotY: number, color: number, shadow = true) {
    let p = this.parts.get(name);
    if (!p) this.parts.set(name, (p = { geo, mat: m, items: [], shadow }));
    p.items.push({ m: new THREE.Matrix4().compose(pos, new THREE.Quaternion().setFromEuler(new THREE.Euler(0, rotY, 0)), scale), c: new THREE.Color(color) });
  }

  tree(kind: TreeKind, at: THREE.Vector3, size: number, r: () => number) {
    const S = new THREE.Vector3(size, size, size);
    const rot = r() * Math.PI * 2;
    const flat = mat(0xffffff, { flatShading: true });
    if (kind === "pine") {
      const trunk = Batch.g("pineTrunk", () => new THREE.CylinderGeometry(0.22, 0.32, 1.6, 6).translate(0, 0.8, 0));
      this.add("pineTrunk", trunk, mat(0xffffff), at, S, rot, 0x7a4a24);
      const greens = [0x24603c, 0x2a6f45, 0x1f5535, 0x2f7d4f];
      const col = greens[Math.floor(r() * greens.length)];
      for (let k = 0; k < 4; k++) {
        const g = Batch.g(`pine${k}`, () => new THREE.ConeGeometry(1.9 - k * 0.42, 2.1, 8).translate(0, 2 + k * 1.05, 0));
        this.add(`pine${k}`, g, flat, at, S, rot + k, col);
      }
      return;
    }
    if (kind === "giant") {
      // An old forest giant: thick flared trunk, roots, a wide layered canopy.
      const trunk = Batch.g("giantTrunk", () => new THREE.CylinderGeometry(0.45, 0.85, 5, 7).translate(0, 2.5, 0));
      this.add("giantTrunk", trunk, mat(0xffffff), at, S, rot, 0x6b4a2e);
      const root = Batch.g("root", () => new THREE.BoxGeometry(0.35, 0.35, 1.6).translate(0, 0.12, 0.8));
      for (let k = 0; k < 4; k++) this.add("root", root, mat(0xffffff), at, S, rot + (k * Math.PI) / 2 + 0.4, 0x5e4026);
      const lobe = Batch.g("giantLobe", () => new THREE.IcosahedronGeometry(1.9, 1).translate(0, 0, 0));
      const greens = [0x2e7a3e, 0x3b8c45, 0x276b36];
      for (let k = 0; k < 5; k++) {
        const a = rot + k * 1.26;
        const off = k === 0 ? new THREE.Vector3(0, 6.4, 0) : new THREE.Vector3(Math.cos(a) * 1.7, 5.4 + r() * 0.8, Math.sin(a) * 1.7);
        this.add("giantLobe", lobe, flat, at.clone().add(off.multiplyScalar(size)), S.clone().multiplyScalar(0.85 + r() * 0.35), a, greens[Math.floor(r() * 3)]);
      }
      return;
    }
    const trunkCol = kind === "birch" ? 0xf1ede4 : 0x8b5a2b;
    const trunk = Batch.g("trunk", () => new THREE.CylinderGeometry(0.2, 0.3, 2, 6).translate(0, 1, 0));
    this.add("trunk", trunk, mat(0xffffff), at, S, rot, trunkCol);
    const palette =
      kind === "birch" ? [0x9ad36a, 0xb4de7c, 0x8cc95f] : kind === "autumn" ? [0xe8833a, 0xd9562b, 0xf2b33d, 0xc94f2a] : [0x4caf50, 0x5cb85c, 0x3f9b4f, 0x6cc070];
    const pal = kind === "blossom" ? [0xf08fb8, 0xe96fa4, 0xf7b3cf, 0xd95d96] : palette;
    // A fuller crown: a main lobe and two smaller ones, so trees read as leafy, not as single blobs.
    const crown = Batch.g("crown", () => new THREE.IcosahedronGeometry(1.45, 1).translate(0, 2.8, 0));
    const tall = kind === "birch" ? 1.25 : 1;
    const base = pal[Math.floor(r() * pal.length)];
    this.add("crown", crown, flat, at, S.clone().multiply(new THREE.Vector3(1, tall, 1)), rot, base);
    for (let k = 0; k < 2; k++) {
      const a = rot + k * 2.4 + r();
      const off = new THREE.Vector3(Math.cos(a) * 0.9, 0.3 + r() * 0.5, Math.sin(a) * 0.9).multiplyScalar(size);
      this.add("crown", crown, flat, at.clone().add(off), S.clone().multiplyScalar(0.62 + r() * 0.15), a, pal[Math.floor(r() * pal.length)]);
    }
  }

  /** Low ferns and grass for the forest floor (no shadows: there are thousands). */
  fern(at: THREE.Vector3, size: number, r: () => number) {
    const g = Batch.g("fern", () => new THREE.ConeGeometry(0.55, 1.1, 5, 1, true).translate(0, 0.55, 0));
    this.add("fern", g, mat(0xffffff, { flatShading: true, side: THREE.DoubleSide }), at, new THREE.Vector3(size * 1.4, size, size * 1.4), r() * 6, pick([0x3d8c3a, 0x4d9c3f, 0x2f7a35, 0x5aa646]), false);
  }

  grass(at: THREE.Vector3, size: number, r: () => number, color?: number) {
    const g = Batch.g("grass", () => new THREE.ConeGeometry(0.12, 0.9, 3).translate(0, 0.45, 0));
    const m = mat(0xffffff, { flatShading: true });
    const col = color ?? pick([0x7fbf5a, 0x8cc865, 0x6eae4c, 0x9ccf6c, 0xb5c76a]);
    for (let k = 0; k < 3; k++) {
      const a = r() * 6;
      this.add("grass", g, m, at.clone().add(new THREE.Vector3(Math.cos(a) * 0.18, 0, Math.sin(a) * 0.18)), new THREE.Vector3(size, size * (0.7 + r() * 0.6), size), a, col, false);
    }
  }

  bush(at: THREE.Vector3, size: number) {
    const g = Batch.g("bush", () => new THREE.IcosahedronGeometry(0.9, 0).translate(0, 0.5, 0));
    this.add("bush", g, mat(0xffffff, { flatShading: true }), at, new THREE.Vector3(size * 1.3, size * 0.8, size), Math.random() * 6, pick([0x3f8f45, 0x4f9d4a, 0x5aa84f]));
  }

  rock(at: THREE.Vector3, size: number) {
    const g = Batch.g("rock", () => new THREE.DodecahedronGeometry(1, 0).translate(0, 0.4, 0));
    this.add("rock", g, mat(0xffffff, { flatShading: true }), at, new THREE.Vector3(size * 1.2, size * 0.8, size), Math.random() * 6, pick([0xa7a39a, 0x9a958b, 0xb7b2a6]));
  }

  build(scene: THREE.Scene) {
    for (const p of this.parts.values()) {
      const im = new THREE.InstancedMesh(p.geo, p.mat, p.items.length);
      p.items.forEach((it, i) => {
        im.setMatrixAt(i, it.m);
        im.setColorAt(i, it.c);
      });
      im.castShadow = p.shadow;
      im.receiveShadow = true;
      scene.add(im);
    }
  }
}



function textSprite(text: string, opts: { color?: string; bg?: string; size?: number; border?: string } = {}) {
  const size = opts.size ?? 64;
  const cv = document.createElement("canvas");
  const g = cv.getContext("2d")!;
  g.font = `800 ${size}px Bungee, Inter, sans-serif`;
  const tw = g.measureText(text).width;
  cv.width = Math.ceil(tw + size * 0.9);
  cv.height = Math.ceil(size * 1.5);
  g.font = `800 ${size}px Bungee, Inter, sans-serif`;
  if (opts.bg) {
    g.fillStyle = opts.bg;
    const r = size * 0.35;
    g.beginPath();
    g.roundRect(3, 3, cv.width - 6, cv.height - 6, r);
    g.fill();
    if (opts.border) {
      g.lineWidth = 5;
      g.strokeStyle = opts.border;
      g.stroke();
    }
  }
  g.fillStyle = opts.color ?? "#1c1d26";
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.fillText(text, cv.width / 2, cv.height / 2 + size * 0.05);
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: t, depthTest: false, transparent: true }));
  s.renderOrder = 20;
  s.scale.set((cv.width / cv.height) * 2.4, 2.4, 1);
  return s;
}

// ------------------------------------------------------------------ characters

type Character = {
  root: THREE.Group;
  body: THREE.Group;
  legs: [THREE.Object3D, THREE.Object3D];
  arms: [THREE.Object3D, THREE.Object3D];
  bag: THREE.Mesh;
  ring: THREE.Mesh;
  tag: THREE.Sprite;
  from: THREE.Vector3;
  to: THREE.Vector3;
  t: number;
  dur: number;
  pos: Pos | null;
  wander?: number;
  /** Spawn animation progress, 0..1 (1 = done). */
  spawnT: number;
  landed: boolean;
  beam: THREE.Mesh;
  wave: THREE.Mesh;
};

const SPAWN_DUR = 1.9;
const streetCells = streets();

function makeCharacter(crew: Crew, label: string): Character {
  const color = new THREE.Color(CREWS[crew].color);
  const root = new THREE.Group();
  const body = new THREE.Group();
  root.add(body);
  const S = 2.2;
  body.scale.setScalar(S);

  const hoodie = mat(color.getHex(), { roughness: 0.7 });
  const pants = mat(0x2a2d3a);
  const skin = mat(0xf1c7a5);
  const dark = mat(color.clone().multiplyScalar(0.55).getHex());

  const legMesh = (side: number) => {
    const pivot = new THREE.Object3D();
    pivot.position.set(0.22 * side, 0.95, 0);
    const leg = box(0.3, 0.95, 0.34, pants);
    leg.position.y = -0.48;
    const shoe = box(0.34, 0.18, 0.5, mat(0xffffff));
    shoe.position.set(0, -0.92, 0.07);
    pivot.add(leg, shoe);
    body.add(pivot);
    return pivot;
  };
  const armMesh = (side: number) => {
    const pivot = new THREE.Object3D();
    pivot.position.set(0.52 * side, 1.78, 0);
    const arm = box(0.24, 0.8, 0.28, hoodie);
    arm.position.y = -0.38;
    const hand = box(0.22, 0.18, 0.22, skin);
    hand.position.y = -0.84;
    pivot.add(arm, hand);
    body.add(pivot);
    return pivot;
  };
  const torso = box(0.84, 0.95, 0.5, hoodie);
  torso.position.y = 1.42;
  const pocket = box(0.5, 0.2, 0.05, dark);
  pocket.position.set(0, 1.22, 0.27);
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.34, 20, 16), skin);
  head.position.y = 2.18;
  head.castShadow = true;
  const hood = new THREE.Mesh(new THREE.SphereGeometry(0.39, 20, 16, 0, Math.PI * 2, 0, Math.PI * 0.55), dark);
  hood.position.y = 2.2;
  hood.rotation.x = -0.25;
  hood.castShadow = true;
  const mask = box(0.6, 0.12, 0.1, mat(0x1c1d26));
  mask.position.set(0, 2.22, 0.3);
  const bag = box(0.62, 0.62, 0.36, mat(C.gold, { emissive: C.gold, emissiveIntensity: 0.6, metalness: 0.4, roughness: 0.35 }));
  bag.position.set(0, 1.5, -0.42);
  bag.visible = false;
  body.add(torso, pocket, head, hood, mask, bag);

  const legs: [THREE.Object3D, THREE.Object3D] = [legMesh(-1), legMesh(1)];
  const arms: [THREE.Object3D, THREE.Object3D] = [armMesh(-1), armMesh(1)];

  const ring = new THREE.Mesh(
    new THREE.RingGeometry(1.9, 2.5, 40),
    new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.9, depthWrite: false }),
  );
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.06;
  root.add(ring);

  const tag = textSprite(label, { color: "#fff", bg: CREWS[crew].color, size: 44, border: "#1c1d26" });
  tag.position.y = 7.2;
  root.add(tag);

  // Spawn effects: a light beam from the sky and a shockwave ring on landing.
  const beam = new THREE.Mesh(
    new THREE.CylinderGeometry(1.5, 2.4, 70, 24, 1, true),
    new THREE.MeshBasicMaterial({ color: color.clone().lerp(new THREE.Color(0xffffff), 0.35), transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending }),
  );
  beam.position.y = 35;
  beam.visible = false;
  root.add(beam);
  const wave = new THREE.Mesh(
    new THREE.RingGeometry(0.8, 1.4, 48),
    new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0, depthWrite: false }),
  );
  wave.rotation.x = -Math.PI / 2;
  wave.position.y = 0.12;
  wave.visible = false;
  root.add(wave);

  return { root, body, legs, arms, bag, ring, tag, from: new THREE.Vector3(), to: new THREE.Vector3(), t: 1, dur: 1, pos: null, spawnT: 1, landed: true, beam, wave };
}

// ------------------------------------------------------------------ particles

type Burst = { pts: THREE.Points; vel: Float32Array; life: number; max: number; gravity: number };

// ------------------------------------------------------------------ the scene

export class City3D {
  onCell?: (p: Pos) => void;
  onHover?: (p: Pos | null) => void;

  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private composer: EffectComposer;
  private bloom: UnrealBloomPass;
  private sun: THREE.DirectionalLight;
  private hemi: THREE.HemisphereLight;
  private clock = new THREE.Clock();
  private raf = 0;
  private host: HTMLElement;
  private ro: ResizeObserver;
  private ray = new THREE.Raycaster();
  private ground = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  private downAt: { x: number; y: number } | null = null;

  private view: View3D = { mode: "attract", units: [] };
  private dusk = 0;
  private crystalMats: THREE.MeshStandardMaterial[] = [];
  private duskTarget = 0;
  private windowMats: THREE.MeshStandardMaterial[] = [];
  private lampMats: THREE.MeshStandardMaterial[] = [];
  private lampLights: THREE.PointLight[] = [];

  private chars: [Character, Character];
  private ghost: THREE.Group;
  private planLine: THREE.Line;
  private overlay = new THREE.Group();
  private tiles = new Map<string, THREE.Mesh>();
  private hover: Pos | null = null;
  private spotMeshes: { group: THREE.Group; mound: THREE.Object3D; hole: THREE.Object3D; chest: THREE.Object3D; glow: THREE.Mesh; mark: THREE.Sprite; state: SpotState }[] = [];
  private nearRing: THREE.LineLoop | null = null;
  private fires: { flame: THREE.Mesh; light: THREE.PointLight }[] = [];
  private flags: THREE.Mesh[] = [];
  private flocks: THREE.Group[] = [];
  private fireflies!: THREE.Points;
  private cars: { mesh: THREE.Group; axis: "x" | "z"; line: number; dir: number; speed: number; t: number }[] = [];
  private peds: { mesh: THREE.Group; block: Pos; t: number; speed: number; legs: THREE.Object3D[] }[] = [];
  private clouds: THREE.Mesh[] = [];
  private boats: THREE.Group[] = [];
  private heli: THREE.Group;
  private rotor: THREE.Object3D;
  private spot: THREE.SpotLight;
  private heliTarget: THREE.Vector3 | null = null;
  private heliUntil = 0;
  private bursts: Burst[] = [];
  private rings: { mesh: THREE.Mesh; t: number; max: number; scale: number }[] = [];
  private pillars: { mesh: THREE.Mesh; t: number; max: number }[] = [];
  private beaconMarker: THREE.Group;
  private districtFlash: THREE.Mesh;
  private flashT = 0;
  private shake = 0;
  private camTween: { fromPos: THREE.Vector3; fromTarget: THREE.Vector3; toPos: THREE.Vector3; toTarget: THREE.Vector3; t: number; dur: number } | null = null;
  private trailGroup = new THREE.Group();
  private attractNext = 0;

  constructor(host: HTMLElement) {
    this.host = host;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    host.appendChild(this.renderer.domElement);
    this.renderer.domElement.style.display = "block";
    this.renderer.domElement.style.touchAction = "none";

    this.camera = new THREE.PerspectiveCamera(34, 1, 1, 900);
    this.camera.position.set(-50, 96, 96);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.set(0, 0, 2);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.enablePan = false;
    this.controls.minDistance = 55;
    this.controls.maxDistance = 190;
    this.controls.minPolarAngle = 0.3;
    this.controls.maxPolarAngle = 1.12;
    this.controls.rotateSpeed = 0.55;

    this.scene.background = new THREE.Color(0xcdeaff);
    this.scene.fog = new THREE.Fog(0xd8ecdf, 150, 380);

    this.hemi = new THREE.HemisphereLight(0xeaf6ff, 0x8fb47a, 1.1);
    this.scene.add(this.hemi);
    this.sun = new THREE.DirectionalLight(0xfff1d6, 2.6);
    this.sun.position.set(-95, 190, 80);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    const sc = this.sun.shadow.camera;
    sc.left = -70;
    sc.right = 70;
    sc.top = 70;
    sc.bottom = -70;
    sc.near = 20;
    sc.far = 420;
    this.sun.shadow.bias = -0.0005;
    this.sun.shadow.normalBias = 0.04;
    this.scene.add(this.sun);

    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloom = new UnrealBloomPass(new THREE.Vector2(256, 256), 0.35, 0.5, 0.88);
    this.composer.addPass(this.bloom);
    this.composer.addPass(new OutputPass());

    this.buildWorld();
    this.chars = [makeCharacter(0, CREWS[0].name.toUpperCase()), makeCharacter(1, CREWS[1].name.toUpperCase())];
    for (const c of this.chars) {
      c.root.visible = false;
      this.scene.add(c.root);
    }
    this.ghost = makeCharacter(0, "PLAN").root;
    this.ghost.traverse((o) => {
      const m = (o as THREE.Mesh).material as THREE.Material | undefined;
      if (m) {
        const cl = (m as THREE.MeshStandardMaterial).clone();
        cl.transparent = true;
        cl.opacity = 0.35;
        cl.depthWrite = false;
        (o as THREE.Mesh).material = cl;
        (o as THREE.Mesh).castShadow = false;
      }
    });
    this.ghost.visible = false;
    this.scene.add(this.ghost);
    this.planLine = new THREE.Line(
      new THREE.BufferGeometry(),
      new THREE.LineDashedMaterial({ color: 0x1c1d26, dashSize: 0.9, gapSize: 0.6, transparent: true, opacity: 0.75 }),
    );
    this.planLine.visible = false;
    this.scene.add(this.planLine, this.overlay, this.trailGroup);

    this.beaconMarker = new THREE.Group();
    this.scene.add(this.beaconMarker);
    this.districtFlash = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0, depthWrite: false }),
    );
    this.districtFlash.rotation.x = -Math.PI / 2;
    this.districtFlash.position.y = 0.5;
    this.scene.add(this.districtFlash);

    // Helicopter with a searchlight.
    this.heli = new THREE.Group();
    const hb = new THREE.Mesh(new THREE.CapsuleGeometry(1.2, 2.6, 6, 12), mat(0xf4f1ea, { roughness: 0.4 }));
    hb.rotation.z = Math.PI / 2;
    hb.castShadow = true;
    const tail = box(4.2, 0.4, 0.4, mat(0xf4f1ea));
    tail.position.x = -3.6;
    const stripe = box(2.6, 0.5, 2.45, mat(0xff7a1a));
    stripe.position.y = -0.2;
    const glass = new THREE.Mesh(new THREE.SphereGeometry(0.95, 16, 12), mat(0x203040, { roughness: 0.1, metalness: 0.5 }));
    glass.position.set(1.6, 0.25, 0);
    this.rotor = new THREE.Object3D();
    const blade = box(9, 0.08, 0.35, mat(0x333333), false);
    const blade2 = blade.clone();
    blade2.rotation.y = Math.PI / 2;
    this.rotor.add(blade, blade2);
    this.rotor.position.y = 1.45;
    this.heli.add(hb, tail, stripe, glass, this.rotor);
    this.spot = new THREE.SpotLight(0xfff4c2, 0, 140, 0.24, 0.6, 1.2);
    this.spot.castShadow = false;
    this.heli.add(this.spot);
    this.scene.add(this.spot.target);
    this.heli.position.set(0, 40, 0);
    this.scene.add(this.heli);

    // Input.
    const el = this.renderer.domElement;
    el.addEventListener("pointerdown", (e) => (this.downAt = { x: e.clientX, y: e.clientY }));
    el.addEventListener("pointerup", (e) => {
      if (!this.downAt) return;
      const moved = Math.hypot(e.clientX - this.downAt.x, e.clientY - this.downAt.y);
      this.downAt = null;
      if (moved > 6) return;
      const p = this.pick(e);
      if (p && this.isTarget(p)) this.onCell?.(p);
    });
    el.addEventListener("pointermove", (e) => {
      const p = this.pick(e);
      const t = p && this.isTarget(p) ? p : null;
      if (!same(t, this.hover) && (t || this.hover)) {
        this.hover = t;
        this.onHover?.(t);
        this.refreshTiles();
      }
      el.style.cursor = t ? "pointer" : "grab";
    });
    el.addEventListener("pointerleave", () => {
      this.hover = null;
      this.onHover?.(null);
      this.refreshTiles();
    });

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(host);
    this.resize();
    this.loop();
  }

  destroy() {
    cancelAnimationFrame(this.raf);
    this.ro.disconnect();
    this.controls.dispose();
    this.renderer.dispose();
    this.scene.traverse((o) => {
      const m = o as THREE.Mesh;
      m.geometry?.dispose?.();
    });
    this.renderer.domElement.remove();
  }

  // ================================================================ world building

  private buildWorld() {
    const s = this.scene;
    const r = seeded(11);
    const trees = new Batch();

    // Ground: meadow, lake to the north and west, mountains far away.
    const meadow = new THREE.Mesh(new THREE.PlaneGeometry(900, 900), mat(C.meadow));
    meadow.rotation.x = -Math.PI / 2;
    meadow.position.y = -0.3;
    meadow.receiveShadow = true;
    s.add(meadow);
    const lake = mat(C.water, { roughness: 0.2, metalness: 0.1 });
    const lakeN = new THREE.Mesh(new THREE.PlaneGeometry(900, 400), lake);
    lakeN.rotation.x = -Math.PI / 2;
    lakeN.position.set(0, -0.2, -HALF - 7 - 200);
    const lakeW = new THREE.Mesh(new THREE.PlaneGeometry(400, 900), lake);
    lakeW.rotation.x = -Math.PI / 2;
    lakeW.position.set(-HALF - 7 - 200, -0.2, 0);
    lakeN.receiveShadow = lakeW.receiveShadow = true;
    s.add(lakeN, lakeW);
    // Pebble shore.
    const shore = mat(C.shore);
    const sN = box(SPAN + 14, 0.35, 7, shore, false);
    sN.position.set(3.5, -0.12, -HALF - 3.5);
    const sW = box(7, 0.35, SPAN + 14, shore, false);
    sW.position.set(-HALF - 3.5, -0.12, 3.5);
    s.add(sN, sW);
    // Ripples and lily pads.
    for (let i = 0; i < 24; i++) {
      const wv = box(rand(2, 5), 0.04, 0.25, new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.35 }), false);
      const north = i % 2 === 0;
      wv.position.set(north ? rand(-HALF - 20, HALF + 30) : -HALF - rand(12, 45), -0.12, north ? -HALF - rand(12, 45) : rand(-HALF - 20, HALF + 30));
      if (!north) wv.rotation.y = Math.PI / 2;
      s.add(wv);
    }
    const padMat = mat(0x3f9b4f);
    for (let i = 0; i < 30; i++) {
      const pad = new THREE.Mesh(new THREE.CylinderGeometry(rand(0.7, 1.3), rand(0.7, 1.3), 0.08, 10, 1, false, 0.3, Math.PI * 1.8), padMat);
      const north = i % 2 === 0;
      pad.position.set(north ? rand(-HALF, HALF) : -HALF - rand(9, 22), -0.13, north ? -HALF - rand(9, 22) : rand(-HALF, HALF));
      pad.rotation.y = rand(0, 6);
      s.add(pad);
      if (i % 5 === 0) {
        const lily = new THREE.Mesh(new THREE.SphereGeometry(0.32, 8, 6), mat(0xffd1e8, { emissive: 0xff9ccf, emissiveIntensity: 0.2 }));
        lily.position.copy(pad.position).setY(0.05);
        s.add(lily);
      }
    }
    // Reeds along the shore.
    const reedMat = mat(0x6a9a3a);
    for (let i = 0; i < 70; i++) {
      const north = i % 2 === 0;
      const along = rand(-HALF - 4, HALF + 8);
      const off = -HALF - rand(6.5, 9);
      const reed = box(0.12, rand(1.2, 2.6), 0.12, reedMat, false);
      reed.position.set(north ? along : off, 0.6, north ? off : along);
      reed.rotation.z = rand(-0.2, 0.2);
      s.add(reed);
    }
    // Canoes.
    for (let i = 0; i < 4; i++) {
      const b = new THREE.Group();
      const hull = new THREE.Mesh(new THREE.CapsuleGeometry(0.75, 4.2, 4, 10), mat(pick([0xd9773b, 0xc0392b, 0xe7b04a, 0x2f6bff])));
      hull.rotation.z = Math.PI / 2;
      hull.scale.set(1, 1, 0.75);
      hull.position.y = 0.1;
      const rim = box(4.6, 0.2, 1.1, mat(0x7a4a24));
      rim.position.y = 0.55;
      b.add(hull, rim);
      const north = i < 2;
      b.position.set(north ? -14 + i * 30 : -HALF - 20 - i * 5, 0, north ? -HALF - 18 - i * 6 : -6 + i * 16);
      b.rotation.y = north ? rand(-0.4, 0.4) : Math.PI / 2 + rand(-0.4, 0.4);
      b.userData.phase = rand(0, 6);
      this.boats.push(b);
      s.add(b);
    }
    // Mountains on the horizon.
    const rockM = mat(0x8a93a6, { flatShading: true });
    const snowM = mat(0xf4f7fb, { flatShading: true });
    for (let i = 0; i < 9; i++) {
      const a = -0.35 + i * 0.32;
      const d = rand(300, 360);
      const h = rand(70, 120);
      const m = new THREE.Mesh(new THREE.ConeGeometry(rand(55, 80), h, 7), rockM);
      m.position.set(Math.sin(a) * d - 120, h / 2 - 2, -Math.cos(a) * d + 40);
      const cap = new THREE.Mesh(new THREE.ConeGeometry(m.geometry.parameters.radius * 0.3, h * 0.3, 7), snowM);
      cap.position.copy(m.position).setY(h - 2 - h * 0.15);
      s.add(m, cap);
    }

    // Forest floor over the grid, dirt trails on every walkable row and column.
    const floor = box(SPAN, 0.2, SPAN, mat(C.moss, { roughness: 1 }), false);
    floor.position.y = -0.1;
    s.add(floor);
    const dirt = mat(C.path, { roughness: 1 });
    for (let i = 0; i < SIZE; i += 2) {
      const h = box(SPAN, 0.12, R - 0.6, dirt, false);
      h.position.set(0, 0.04, cx(i));
      const v = box(R - 0.6, 0.12, SPAN, dirt, false);
      v.position.set(cx(i), 0.045, 0);
      s.add(h, v);
    }
    // Pebbles and grass tufts along the trails.
    const pebbles = new THREE.InstancedMesh(new THREE.DodecahedronGeometry(0.28, 0), mat(0xbdb3a0, { flatShading: true }), 500);
    const m4 = new THREE.Matrix4();
    let n = 0;
    for (let i = 0; i < 500; i++) {
      const line = cx(pick([0, 2, 4, 6]));
      const along = rand(-HALF, HALF);
      const off = (r() < 0.5 ? -1 : 1) * rand(R / 2 - 1.2, R / 2 - 0.2);
      const horiz = r() < 0.5;
      m4.compose(
        new THREE.Vector3(horiz ? along : line + off, 0.12, horiz ? line + off : along),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(rand(0, 3), rand(0, 3), 0)),
        new THREE.Vector3(1, 0.5, 1).multiplyScalar(rand(0.6, 1.5)),
      );
      pebbles.setMatrixAt(n++, m4);
    }
    pebbles.count = n;
    s.add(pebbles);

    // Thickets: the impassable cells, each district with its own trees.
    for (let y = 1; y < SIZE; y += 2) for (let x = 1; x < SIZE; x += 2) if (!(x === 3 && y === 3)) this.buildThicket({ x, y }, trees);
    this.buildShrine();
    this.buildGridLabels();

    // Camps.
    for (const crew of [0, 1] as Crew[]) this.buildCamp(crew);

    // Possible treasure spots: C4, the shrine D4, E4.
    SPOTS.forEach((p) => this.buildSpot(p));

    // Hanging lanterns at every trail crossing.
    const postMat = mat(0x6b4423);
    for (let y = 0; y < SIZE; y += 2)
      for (let x = 0; x < SIZE; x += 2) {
        const c0 = cellCenter({ x, y });
        const corner = new THREE.Vector3(c0.x + (x < 6 ? R / 2 + 0.5 : -R / 2 - 0.5), 0, c0.z + (y < 6 ? R / 2 + 0.5 : -R / 2 - 0.5));
        const post = box(0.35, 4.6, 0.35, postMat);
        post.position.set(corner.x, 2.3, corner.z);
        const arm = box(1.6, 0.25, 0.25, postMat);
        arm.position.set(corner.x + (x < 6 ? -0.7 : 0.7), 4.45, corner.z);
        const headMat = mat(0xfff1c1, { emissive: 0xffb347, emissiveIntensity: 0.25 });
        this.lampMats.push(headMat);
        const head = box(0.7, 0.9, 0.7, headMat);
        head.position.set(corner.x + (x < 6 ? -1.3 : 1.3), 3.85, corner.z);
        const cap = new THREE.Mesh(new THREE.ConeGeometry(0.6, 0.45, 4), mat(0x3a2a1a));
        cap.position.set(head.position.x, 4.5, corner.z);
        cap.rotation.y = Math.PI / 4;
        s.add(post, arm, head, cap);
        if ((x + y) % 4 === 0) {
          const pl = new THREE.PointLight(0xffb347, 0, 16, 1.6);
          pl.position.set(head.position.x, 3.6, corner.z);
          this.lampLights.push(pl);
          s.add(pl);
        }
      }

    // The forest around the grid (south and east): a dense wall of trees that thins into the haze.
    // Clearings around both camps and a strip along the map edge keep camps and labels visible.
    const camps = [new THREE.Vector3(-HALF - 3, 0, HALF + 3), new THREE.Vector3(HALF + 3, 0, -HALF - 3)];
    const open = (x: number, z: number, rad: number) => camps.some((c) => Math.hypot(c.x - x, c.z - z) < rad);
    for (let i = 0; i < 720; i++) {
      const side = r() < 0.5;
      const depth = Math.pow(r(), 0.85) * 95;
      const x = side ? lerp(-HALF - 6, HALF + 95, r()) : HALF + 9 + depth;
      const z = side ? HALF + 9 + depth : lerp(-HALF - 6, HALF + 95, r());
      if (open(x, z, 16)) continue;
      const k = r();
      const kind: TreeKind = depth > 8 && k < 0.1 ? "giant" : k < 0.5 ? "pine" : k < 0.72 ? "oak" : k < 0.86 ? "birch" : k < 0.94 ? "blossom" : "autumn";
      trees.tree(kind, new THREE.Vector3(x, 0, z), kind === "giant" ? 1 + r() * 0.4 : 0.9 + r() * 1.2, r);
    }
    for (let i = 0; i < 160; i++) {
      const side = r() < 0.5;
      const at = new THREE.Vector3(side ? rand(-HALF, HALF + 60) : HALF + rand(6, 45), 0, side ? HALF + rand(6, 45) : rand(-HALF, HALF + 60));
      if (!open(at.x, at.z, 11)) trees.bush(at, rand(0.8, 1.7));
    }
    for (let i = 0; i < 260; i++) {
      const side = r() < 0.5;
      const at = new THREE.Vector3(side ? rand(-HALF, HALF + 40) : HALF + rand(6, 30), 0, side ? HALF + rand(6, 30) : rand(-HALF, HALF + 40));
      if (!open(at.x, at.z, 9)) trees.fern(at, 0.7 + r() * 0.7, r);
    }
    // Long grass: along the trails' edges, on the meadow and the far lake shores.
    for (let i = 0; i < 700; i++) {
      const line = cx(pick([0, 2, 4, 6]));
      const along = rand(-HALF, HALF);
      const off = (r() < 0.5 ? -1 : 1) * (R / 2 - 0.15 - r() * 0.5);
      const horiz = r() < 0.5;
      trees.grass(new THREE.Vector3(horiz ? along : line + off, 0, horiz ? line + off : along), 0.5 + r() * 0.5, r);
    }
    for (let i = 0; i < 900; i++) {
      const side = r() < 0.5;
      trees.grass(new THREE.Vector3(side ? rand(-HALF - 2, HALF + 60) : HALF + rand(1, 40), 0, side ? HALF + rand(1, 40) : rand(-HALF - 2, HALF + 60)), 0.7 + r() * 0.8, r);
    }
    this.buildDock();
    trees.build(s);


    // Wildlife: deer along the trails, rabbits around the thickets.
    for (let i = 0; i < 9; i++) {
      const axis = i % 2 ? "x" : "z";
      const line = pick([0, 2, 4, 6]);
      const dir = Math.random() < 0.5 ? 1 : -1;
      this.cars.push({ mesh: this.deer(i % 3 === 0), axis, line, dir, speed: rand(2.2, 3.6), t: Math.random() });
      s.add(this.cars[this.cars.length - 1].mesh);
    }
    for (let i = 0; i < 14; i++) {
      const block = { x: pick([1, 3, 5]), y: pick([1, 3, 5]) };
      const p = this.rabbit();
      this.peds.push({ mesh: p.mesh, legs: p.legs, block, t: Math.random(), speed: rand(0.01, 0.018) * (Math.random() < 0.5 ? 1 : -1) });
      s.add(p.mesh);
    }
    // Birds circling over the lake.
    for (let f = 0; f < 3; f++) {
      const flock = new THREE.Group();
      for (let k = 0; k < 5; k++) {
        const bird = new THREE.Group();
        const wingM = mat(0x2b2f3a);
        const l = box(1.1, 0.06, 0.35, wingM, false);
        l.position.x = -0.5;
        l.rotation.z = 0.35;
        const rt = l.clone();
        rt.position.x = 0.5;
        rt.rotation.z = -0.35;
        bird.add(l, rt);
        bird.position.set(k * 1.6 - 3, k % 2 ? 0.5 : 0, Math.abs(k - 2) * 1.4);
        flock.add(bird);
      }
      flock.userData = { phase: f * 2.1, radius: 70 + f * 20, height: 30 + f * 6 };
      this.flocks.push(flock);
      s.add(flock);
    }
    // Clouds.
    const cloudMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, transparent: true, opacity: 0.92 });
    for (let i = 0; i < 6; i++) {
      const cl = new THREE.Mesh(new THREE.IcosahedronGeometry(1, 1), cloudMat);
      cl.scale.set(rand(9, 15), rand(2, 3.2), rand(5, 8));
      cl.position.set(rand(-120, 120), rand(118, 130), rand(-90, 90));
      cl.castShadow = true;
      this.clouds.push(cl);
      s.add(cl);
    }
    // Fireflies, out at dusk.
    const ffGeo = new THREE.BufferGeometry();
    const ffPos = new Float32Array(260 * 3);
    for (let i = 0; i < 260; i++) {
      ffPos[i * 3] = rand(-HALF - 10, HALF + 30);
      ffPos[i * 3 + 1] = rand(0.8, 5);
      ffPos[i * 3 + 2] = rand(-HALF - 10, HALF + 30);
    }
    ffGeo.setAttribute("position", new THREE.BufferAttribute(ffPos, 3));
    this.fireflies = new THREE.Points(
      ffGeo,
      new THREE.PointsMaterial({ color: 0xfff27a, size: 0.55, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending }),
    );
    this.fireflies.userData.base = ffPos.slice();
    s.add(this.fireflies);
  }

  /** A block of dense forest: trees, bushes and rocks styled by district. */
  private buildThicket(b: Pos, trees: Batch) {
    const c0 = cellCenter(b);
    const d = districtOf(b);
    const r = seeded(b.x * 31 + b.y * 7 + 3);
    const mound = box(B - 0.8, 0.5, B - 0.8, mat(d === 3 ? 0x9aa86a : C.mossDark), false);
    mound.position.set(c0.x, 0.25, c0.z);
    this.scene.add(mound);
    const kinds: TreeKind[][] = [
      ["birch", "blossom", "oak", "birch"], // Lakeside
      ["pine", "pine", "pine", "oak"], // Pinewood
      ["oak", "oak", "pine", "birch"], // Mossy Hollow
      ["autumn", "autumn", "pine", "autumn"], // Ridge
    ];
    // One old giant in the middle of most thickets, then a ring of younger trees around it.
    const giant = d !== 3 && r() < 0.75;
    if (giant) trees.tree("giant", new THREE.Vector3(c0.x + (r() - 0.5) * 2, 0.5, c0.z + (r() - 0.5) * 2), 0.95 + r() * 0.2, r);
    const count = (giant ? 9 : 13) + Math.floor(r() * 4);
    for (let i = 0; i < count; i++) {
      const a = r() * Math.PI * 2;
      const rad = giant ? 3.2 + r() * 2.2 : r() * 5;
      const p = new THREE.Vector3(c0.x + Math.cos(a) * rad, 0.5, c0.z + Math.sin(a) * rad);
      p.x = THREE.MathUtils.clamp(p.x, c0.x - B / 2 + 1.6, c0.x + B / 2 - 1.6);
      p.z = THREE.MathUtils.clamp(p.z, c0.z - B / 2 + 1.6, c0.z + B / 2 - 1.6);
      trees.tree(kinds[d][Math.floor(r() * 4)], p, 0.8 + r() * 0.8, r);
    }
    for (let i = 0; i < 12; i++) trees.bush(new THREE.Vector3(c0.x + (r() - 0.5) * (B - 1.2), 0.5, c0.z + (r() - 0.5) * (B - 1.2)), 0.6 + r() * 0.6);
    // Undergrowth: ferns and long grass up to the thicket's edge.
    for (let i = 0; i < 26; i++) trees.fern(new THREE.Vector3(c0.x + (r() - 0.5) * (B - 0.8), 0.5, c0.z + (r() - 0.5) * (B - 0.8)), 0.6 + r() * 0.6, r);
    for (let i = 0; i < 30; i++) {
      const edge = r() * 4;
      const t = (r() - 0.5) * (B - 0.6);
      const e = B / 2 - 0.3 - r() * 0.6;
      const x = edge < 1 ? t : edge < 2 ? -e : edge < 3 ? t : e;
      const z = edge < 1 ? -e : edge < 2 ? t : edge < 3 ? e : t;
      trees.grass(new THREE.Vector3(c0.x + x, 0.5, c0.z + z), 0.7 + r() * 0.6, r);
    }
    if (d === 2 || d === 0) this.crystals(c0, r, d === 2 ? 3 : 1);
    const rocks = d === 3 ? 5 : 2;
    for (let i = 0; i < rocks; i++) trees.rock(new THREE.Vector3(c0.x + (r() - 0.5) * (B - 2), 0.5, c0.z + (r() - 0.5) * (B - 2)), 0.6 + r() * 1.2);
    if (d === 2)
      for (let i = 0; i < 4; i++) {
        const at = new THREE.Vector3(c0.x + (r() - 0.5) * (B - 2), 0.5, c0.z + (r() - 0.5) * (B - 2));
        const stem = box(0.22, 0.5, 0.22, mat(0xf4ecd8), false);
        stem.position.copy(at).setY(0.75);
        const capM = new THREE.Mesh(new THREE.SphereGeometry(0.42, 10, 6, 0, Math.PI * 2, 0, Math.PI / 2), mat(0xe2463b, { emissive: 0x6b0f0a, emissiveIntensity: 0.2 }));
        capM.position.copy(at).setY(0.95);
        this.scene.add(stem, capM);
      }
    // District sign on the corner thicket.
    if (b.x === (d & 1 ? 5 : 1) && b.y === (d & 2 ? 5 : 1)) {
      const sign = textSprite(DISTRICTS[d].name.toUpperCase(), { color: "#fff", bg: DISTRICTS[d].color, size: 30 });
      sign.scale.multiplyScalar(0.55);
      sign.position.set(c0.x + B / 2 - 2, 2.4, c0.z + B / 2 - 0.4);
      this.scene.add(sign);
    }
  }

  /** Glowing blue crystals in the undergrowth (Mossy Hollow, Lakeside). */
  private crystals(c0: THREE.Vector3, r: () => number, n: number) {
    const m = mat(0x7fd8ff, { emissive: 0x2aa8ff, emissiveIntensity: 1.6, roughness: 0.3, flatShading: true, transparent: true, opacity: 0.92 });
    this.crystalMats.push(m);
    for (let i = 0; i < n; i++) {
      const at = new THREE.Vector3(c0.x + (r() - 0.5) * (B - 3), 0.5, c0.z + (r() - 0.5) * (B - 3));
      for (let k = 0; k < 3; k++) {
        const h = 0.9 + r() * 1.2;
        const c = new THREE.Mesh(new THREE.OctahedronGeometry(0.35, 0), m);
        c.scale.set(1, h * 1.6, 1);
        c.position.set(at.x + (r() - 0.5) * 0.9, 0.5 + h * 0.4, at.z + (r() - 0.5) * 0.9);
        c.rotation.set((r() - 0.5) * 0.6, r() * 3, (r() - 0.5) * 0.6);
        this.scene.add(c);
      }
    }
  }

  /** A wooden boardwalk down to the lake, with a little jetty and a railing. */
  private buildDock() {
    const plank = mat(0xa8774a, { roughness: 0.95 });
    const dark = mat(0x6e4a2b);
    const z0 = cx(2);
    // Jetty out into the west lake.
    const deck = new THREE.Group();
    for (let i = 0; i < 14; i++) {
      const p = box(1.1, 0.22, 4.2, plank);
      p.position.set(-HALF - 2 - i * 1.15, 0.25, z0);
      p.rotation.y = (Math.random() - 0.5) * 0.04;
      deck.add(p);
    }
    for (let i = 0; i < 5; i++)
      for (const side of [-1, 1]) {
        const post = box(0.35, 2.2, 0.35, dark);
        post.position.set(-HALF - 2.5 - i * 3.6, 0.6, z0 + side * 2.05);
        deck.add(post);
      }
    const rail = box(15.5, 0.18, 0.18, dark);
    rail.position.set(-HALF - 2 - 7.5, 1.55, z0 - 2.05);
    deck.add(rail);
    const rail2 = rail.clone();
    rail2.position.z = z0 + 2.05;
    deck.add(rail2);
    // A small T at the end, with a moored canoe.
    const end = box(4.4, 0.22, 7, plank);
    end.position.set(-HALF - 19, 0.25, z0);
    deck.add(end);
    this.scene.add(deck);
    // Boardwalk along the north shore.
    for (let i = 0; i < 26; i++) {
      const p = box(1.8, 0.2, 2.6, plank, false);
      p.position.set(-HALF + 6 + i * 2, 0.18, -HALF - 3.4);
      p.rotation.y = (Math.random() - 0.5) * 0.05;
      this.scene.add(p);
    }
    for (let i = 0; i < 9; i++) {
      const post = box(0.25, 1.4, 0.25, dark);
      post.position.set(-HALF + 5 + i * 6.2, 0.75, -HALF - 4.7);
      this.scene.add(post);
    }
    const nRail = box(50, 0.14, 0.14, dark);
    nRail.position.set(-HALF + 5 + 25, 1.35, -HALF - 4.7);
    this.scene.add(nRail);
  }

  /** Map coordinates around the edge: A–G along the top and bottom, 1–7 down both sides. */
  private buildGridLabels() {
    const style = { color: "#3b2a12", bg: "#fff3cf", size: 44, border: "#1c1d26" };
    const put = (text: string, x: number, z: number) => {
      const s = textSprite(text, style);
      s.scale.multiplyScalar(1.45);
      s.position.set(x, 2, z);
      this.scene.add(s);
    };
    for (let i = 0; i < SIZE; i++) {
      put("ABCDEFG"[i], cx(i), -HALF - 3.6);
      put("ABCDEFG"[i], cx(i), HALF + 3.6);
      put(String(i + 1), -HALF - 3.6, cx(i));
      put(String(i + 1), HALF + 3.6, cx(i));
    }
  }

  /** The old shrine in the middle: stone ruins around a glowing lantern. */
  private buildShrine() {
    const c0 = cellCenter(SHRINE);
    const g = new THREE.Group();
    g.position.copy(c0);
    const stone = mat(C.stone, { flatShading: true });
    // An open stone plaza you can walk onto, with ruined pillars at the corners.
    const base = box(B - 0.8, 0.3, B - 0.8, mat(0xb4ae9f), false);
    base.position.y = 0.15;
    g.add(base);
    for (let i = -2; i <= 2; i++) {
      const slab = box(B - 3, 0.04, 0.12, mat(0x9a9485), false);
      slab.position.set(0, 0.32, i * 2.4);
      g.add(slab);
    }
    for (const [px, pz, h] of [
      [-5, -5, 5.2],
      [5, -5, 4.2],
      [-5, 5, 2.2],
      [5, 5, 5.2],
    ]) {
      const col = new THREE.Mesh(new THREE.CylinderGeometry(0.6, 0.7, h, 8), stone);
      col.position.set(px, 0.3 + h / 2, pz);
      col.castShadow = true;
      g.add(col);
      if (h > 3) {
        const top = box(1.6, 0.4, 1.6, stone);
        top.position.set(px, 0.3 + h + 0.2, pz);
        g.add(top);
      }
    }
    const lintel = box(11, 0.6, 1.3, stone);
    lintel.position.set(0, 5.8, -5);
    g.add(lintel);
    // Ivy creeping over the edges.
    for (let i = 0; i < 14; i++) {
      const ivy = new THREE.Mesh(new THREE.IcosahedronGeometry(0.5, 0), mat(0x3f8f45, { flatShading: true }));
      const edge = i % 4;
      const t = rand(-5.5, 5.5);
      ivy.position.set(edge < 2 ? (edge ? 5.6 : -5.6) : t, rand(0.3, 0.8), edge < 2 ? t : edge === 2 ? 5.6 : -5.6);
      g.add(ivy);
    }
    // Pedestal and the great lantern, at the back of the plaza (the middle stays open for digging).
    const ped = box(1.4, 1.4, 1.4, stone);
    ped.position.set(0, 1, -5);
    const glowM = mat(0xfff1c1, { emissive: 0xffb347, emissiveIntensity: 1.4 });
    this.lampMats.push(glowM);
    const lantern = box(1.1, 1.4, 1.1, glowM);
    lantern.position.set(0, 2.4, -5);
    const roof = new THREE.Mesh(new THREE.ConeGeometry(1.05, 0.8, 4), mat(0x3a2a1a));
    roof.position.set(0, 3.5, -5);
    roof.rotation.y = Math.PI / 4;
    g.add(ped, lantern, roof);
    const light = new THREE.PointLight(0xffb347, 6, 26, 1.4);
    light.position.set(0, 3, -3);
    g.add(light);
    this.lampLights.push(light);
    this.scene.add(g);
    const sign = textSprite("SHRINE", { color: "#5b3b00", bg: "#fff3cf", size: 40, border: "#1c1d26" });
    sign.scale.multiplyScalar(0.6);
    sign.position.set(c0.x, 8, c0.z - 5);
    this.scene.add(sign);
  }

  /** A crew's camp just outside its corner: tent, campfire, flag. */
  private buildCamp(crew: Crew) {
    const h = HOME[crew];
    const c0 = cellCenter(h);
    const color = new THREE.Color(CREWS[crew].color);
    const out = crew === 0 ? new THREE.Vector3(-1, 0, 1) : new THREE.Vector3(1, 0, -1);
    const g = new THREE.Group();
    g.position.copy(c0).addScaledVector(out, 9);
    const tent = new THREE.Mesh(new THREE.ConeGeometry(4, 5, 4), mat(color.getHex(), { flatShading: true }));
    tent.position.set(-1.5, 2.5, 0);
    tent.rotation.y = Math.PI / 4;
    tent.castShadow = true;
    const flap = new THREE.Mesh(new THREE.PlaneGeometry(1.8, 2.6), mat(0x2b2f3a, { side: THREE.DoubleSide }));
    flap.position.set(-1.5 + 1.45, 1.3, 1.45);
    flap.rotation.y = Math.PI / 4;
    g.add(tent, flap);
    // Campfire.
    const logM = mat(0x6b4423);
    for (let k = 0; k < 3; k++) {
      const log = box(2.2, 0.35, 0.35, logM);
      log.position.set(2.6, 0.25, 0);
      log.rotation.y = (k * Math.PI) / 3;
      g.add(log);
    }
    const flameM = mat(0xffa53b, { emissive: 0xff7a1a, emissiveIntensity: 2.2, transparent: true, opacity: 0.95 });
    const flame = new THREE.Mesh(new THREE.ConeGeometry(0.7, 1.8, 6), flameM);
    flame.position.set(2.6, 1.2, 0);
    const fireLight = new THREE.PointLight(0xff8a3b, 4, 18, 1.5);
    fireLight.position.set(2.6, 2, 0);
    g.add(flame, fireLight);
    this.fires.push({ flame, light: fireLight });
    for (const z of [-2, 2]) {
      const seat = box(2.4, 0.6, 0.7, logM);
      seat.position.set(2.6, 0.3, z);
      g.add(seat);
    }
    // Flag.
    const pole = box(0.18, 6, 0.18, mat(0x6b4423));
    pole.position.set(-4.8, 3, -2.4);
    const flag = box(2.2, 1.3, 0.08, mat(color.getHex(), { emissive: color.getHex(), emissiveIntensity: 0.25 }));
    flag.position.set(-3.65, 5.3, -2.4);
    g.add(pole, flag);
    this.flags.push(flag);
    g.lookAt(c0.x, 0, c0.z);
    this.scene.add(g);
    const tag = textSprite(`${CREWS[crew].name.toUpperCase()} CAMP`, { color: "#fff", bg: CREWS[crew].color, size: 30, border: "#1c1d26" });
    tag.scale.multiplyScalar(0.6);
    tag.position.copy(c0).addScaledVector(out, 9).setY(8);
    this.scene.add(tag);
    // Ring on the home cell.
    const pad = new THREE.Mesh(new THREE.RingGeometry(2.2, 3, 48), new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.85, depthWrite: false }));
    pad.rotation.x = -Math.PI / 2;
    pad.position.set(c0.x, 0.12, c0.z);
    this.scene.add(pad);
  }

  /** One of the 8 cells where the treasure may be buried: a dirt mound that can be dug. */
  private buildSpot(at: Pos) {
    const c0 = cellCenter(at);
    const group = new THREE.Group();
    group.position.copy(c0);
    const earth = mat(0x8a5a33, { flatShading: true });
    const mound = new THREE.Mesh(new THREE.SphereGeometry(1.5, 10, 6, 0, Math.PI * 2, 0, Math.PI / 2), earth);
    mound.scale.y = 0.45;
    mound.position.y = 0.1;
    const hole = new THREE.Group();
    const pit = new THREE.Mesh(new THREE.CircleGeometry(1.4, 20), new THREE.MeshBasicMaterial({ color: 0x2a1a0e }));
    pit.rotation.x = -Math.PI / 2;
    pit.position.y = 0.13;
    const pile = new THREE.Mesh(new THREE.SphereGeometry(0.9, 8, 5, 0, Math.PI * 2, 0, Math.PI / 2), earth);
    pile.scale.y = 0.6;
    pile.position.set(1.9, 0.1, 0.6);
    const shovel = new THREE.Group();
    const handle = box(0.14, 2.6, 0.14, mat(0x9c5b2e));
    handle.position.y = 1.3;
    const blade = box(0.6, 0.7, 0.08, mat(0x9aa3ad, { metalness: 0.6, roughness: 0.35 }));
    blade.position.y = 0.2;
    shovel.add(handle, blade);
    shovel.position.set(2.1, 0.2, -0.6);
    shovel.rotation.z = 0.35;
    hole.add(pit, pile, shovel);
    // The treasure chest, shown once found.
    const chest = new THREE.Group();
    const wood = mat(C.wood, { roughness: 0.7 });
    const goldM = mat(C.gold, { metalness: 0.7, roughness: 0.3, emissive: 0x8a5a00, emissiveIntensity: 0.5 });
    const cb = box(2, 1.1, 1.4, wood);
    cb.position.y = 0.55;
    const band = box(2.1, 0.2, 1.5, goldM);
    band.position.y = 0.85;
    const lid = box(2, 0.5, 1.4, wood);
    lid.position.set(0, 1.5, -0.6);
    lid.rotation.x = -1.1;
    const coins = new THREE.Mesh(new THREE.SphereGeometry(0.8, 10, 6, 0, Math.PI * 2, 0, Math.PI / 2), goldM);
    coins.scale.y = 0.5;
    coins.position.y = 1.05;
    chest.add(cb, band, lid, coins);
    const glow = new THREE.Mesh(
      new THREE.CylinderGeometry(2.4, 2.4, 0.05, 40),
      new THREE.MeshBasicMaterial({ color: C.gold, transparent: true, opacity: 0.3, depthWrite: false }),
    );
    glow.position.y = 0.14;
    const mark = textSprite("?", { color: "#7a4b00", bg: "#ffe08a", size: 56, border: "#1c1d26" });
    mark.scale.multiplyScalar(0.45);
    mark.position.y = 3.4;
    group.add(mound, hole, chest, glow, mark);
    group.scale.setScalar(1.2);
    this.scene.add(group);
    this.spotMeshes.push({ group, mound, hole, chest, glow, mark, state: "possible" });
  }

  private deer(antlers: boolean) {
    const g = new THREE.Group();
    const fur = mat(0xa86b3c);
    const body = box(2.4, 1.1, 0.9, fur);
    body.position.y = 1.7;
    const neck = box(0.45, 1.1, 0.45, fur);
    neck.position.set(1.05, 2.4, 0);
    neck.rotation.z = -0.4;
    const head = box(0.9, 0.55, 0.5, fur);
    head.position.set(1.45, 2.95, 0);
    const tail = box(0.25, 0.35, 0.3, mat(0xf4ecd8));
    tail.position.set(-1.25, 2, 0);
    g.add(body, neck, head, tail);
    const legs: THREE.Object3D[] = [];
    for (const [x, z] of [
      [0.85, 0.3],
      [0.85, -0.3],
      [-0.85, 0.3],
      [-0.85, -0.3],
    ]) {
      const p = new THREE.Object3D();
      p.position.set(x, 1.2, z);
      const leg = box(0.2, 1.2, 0.2, mat(0x7a4a24));
      leg.position.y = -0.6;
      p.add(leg);
      g.add(p);
      legs.push(p);
    }
    g.userData.legs = legs;
    if (antlers)
      for (const z of [-0.2, 0.2]) {
        const a = box(0.1, 0.8, 0.1, mat(0xe8d9b5), false);
        a.position.set(1.35, 3.5, z);
        a.rotation.x = z * 2;
        g.add(a);
      }
    return g;
  }

  private rabbit() {
    const g = new THREE.Group();
    const fur = mat(pick([0xe9e4da, 0xb9a48a, 0x8c7a66]));
    const body = new THREE.Mesh(new THREE.SphereGeometry(0.45, 10, 8), fur);
    body.scale.set(1.25, 0.95, 0.9);
    body.position.y = 0.45;
    body.castShadow = true;
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.28, 10, 8), fur);
    head.position.set(0.5, 0.78, 0);
    const legs: THREE.Object3D[] = [];
    for (const z of [-0.1, 0.1]) {
      const ear = box(0.08, 0.5, 0.14, fur, false);
      ear.position.set(0.45, 1.15, z);
      g.add(ear);
      const p = new THREE.Object3D();
      p.position.set(-0.3, 0.3, z * 2);
      g.add(p);
      legs.push(p);
    }
    const tail = new THREE.Mesh(new THREE.SphereGeometry(0.14, 8, 6), mat(0xffffff));
    tail.position.set(-0.55, 0.55, 0);
    g.add(body, head, tail);
    g.scale.setScalar(1.3);
    return { mesh: g, legs };
  }

  // ================================================================ view updates

  setView(v: View3D) {
    const prev = this.view;
    this.view = v;
    this.duskTarget = v.dusk ?? 0;
    if ((v.shiftX ?? 0) !== (prev.shiftX ?? 0)) this.resize();

    // Camera: straight on, like a map on the table. Column A is on the left, row 1 at the top.
    if (v.me !== prev.me && v.me !== undefined) {
      const endTarget = new THREE.Vector3(0, 0, 6);
      const endPos = new THREE.Vector3(0, 124, 96);
      const mine = v.units.find((u) => u.crew === v.me);
      if (v.mode === "game" && mine) {
        // Swoop: start close behind your crew as it drops in, then pull back to the whole city.
        const at = cellCenter(mine.pos);
        // Stand on the city side of your hideout, looking back at it, so the garage doesn't block the view.
        const inward = new THREE.Vector3(-at.x, 0, -at.z).normalize();
        this.camTween = {
          fromPos: at.clone().add(inward.multiplyScalar(17)).add(new THREE.Vector3(0, 10, 0)),
          fromTarget: at.clone().setY(3),
          toPos: endPos,
          toTarget: endTarget,
          t: -0.9,
          dur: 2.6,
        };
        this.camera.position.copy(this.camTween.fromPos);
        this.controls.target.copy(this.camTween.fromTarget);
      } else {
        this.controls.target.copy(endTarget);
        this.camera.position.copy(endPos);
      }
    }
    this.controls.autoRotate = v.mode === "attract";
    this.controls.autoRotateSpeed = 0.35;

    // Characters.
    for (const crew of [0, 1] as Crew[]) {
      const c = this.chars[crew];
      const u = v.units.find((x) => x.crew === crew);
      if (!u) {
        if (v.mode !== "attract") c.root.visible = false;
        continue;
      }
      c.bag.visible = !!u.carrying;
      const appearing = !c.root.visible || !c.pos;
      const teleport = !appearing && !!c.pos && Math.max(Math.abs(c.pos.x - u.pos.x), Math.abs(c.pos.y - u.pos.y)) > 2;
      if (appearing || teleport) {
        c.root.visible = true;
        c.root.position.copy(cellCenter(u.pos));
        c.from.copy(c.root.position);
        c.to.copy(c.root.position);
        c.t = 1;
        if (v.mode === "game") this.spawn(c);
      } else if (!same(c.pos, u.pos)) {
        this.walk(c, u.pos);
      }
      c.pos = { ...u.pos };
      if (u.label) this.retag(c, crew, u.label);
    }

    // Plan ghost and dashed line from me.
    const meChar = v.me !== undefined ? this.chars[v.me] : null;
    if (v.plan && meChar?.pos && !same(v.plan, meChar.pos)) {
      this.ghost.visible = true;
      this.ghost.position.copy(cellCenter(v.plan));
      const pts = [cellCenter(meChar.pos).setY(0.3), cellCenter(v.plan).setY(0.3)];
      this.planLine.geometry.dispose();
      this.planLine.geometry = new THREE.BufferGeometry().setFromPoints(pts);
      this.planLine.computeLineDistances();
      this.planLine.visible = true;
    } else {
      this.ghost.visible = false;
      this.planLine.visible = false;
    }

    // Treasure spots, and the ring your distance reading puts the treasure on.
    (v.spots ?? SPOTS.map(() => "possible" as SpotState)).forEach((s, i) => (this.spotMeshes[i].state = s));
    if (this.nearRing) {
      this.scene.remove(this.nearRing);
      this.nearRing.geometry.dispose();
      this.nearRing = null;
    }
    const mine = v.units.find((u) => u.crew === v.me && u.label === "YOU");
    if (v.mode === "game" && mine && v.near !== null && v.near !== undefined && v.near > 0) {
      const n = v.near;
      const x0 = lo(Math.max(0, mine.pos.x - n)) + 0.6;
      const x1 = lo(Math.min(SIZE - 1, mine.pos.x + n)) + w(Math.min(SIZE - 1, mine.pos.x + n)) - 0.6;
      const z0 = lo(Math.max(0, mine.pos.y - n)) + 0.6;
      const z1 = lo(Math.min(SIZE - 1, mine.pos.y + n)) + w(Math.min(SIZE - 1, mine.pos.y + n)) - 0.6;
      const pts = [new THREE.Vector3(x0, 0.6, z0), new THREE.Vector3(x1, 0.6, z0), new THREE.Vector3(x1, 0.6, z1), new THREE.Vector3(x0, 0.6, z1)];
      this.nearRing = new THREE.LineLoop(
        new THREE.BufferGeometry().setFromPoints(pts),
        new THREE.LineDashedMaterial({ color: C.gold, dashSize: 1.6, gapSize: 0.9, transparent: true, opacity: 0.95 }),
      );
      this.nearRing.computeLineDistances();
      this.scene.add(this.nearRing);
    }

    // Beacon marker (persistent): a soft column over the last beacon's district.
    this.beaconMarker.clear();
    if (v.beacon !== null && v.beacon !== undefined && v.mode === "game") {
      const at = v.beacon === 4 ? cellCenter(SHRINE) : districtCenter(v.beacon);
      const col = new THREE.Mesh(
        new THREE.CylinderGeometry(2.4, 3.2, 40, 24, 1, true),
        new THREE.MeshBasicMaterial({ color: C.gold, transparent: true, opacity: 0.16, depthWrite: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending }),
      );
      col.position.set(at.x, 20, at.z);
      this.beaconMarker.add(col);
    }

    this.refreshTiles();
    this.refreshTrails();
  }

  private retag(c: Character, crew: Crew, label: string) {
    if (c.tag.userData.label === label) return;
    c.root.remove(c.tag);
    c.tag = textSprite(label, { color: "#fff", bg: CREWS[crew].color, size: 44, border: "#1c1d26" });
    c.tag.userData.label = label;
    c.tag.userData.base = c.tag.scale.clone();
    c.tag.position.y = 7.2;
    if (c.spawnT < 1) c.tag.scale.multiplyScalar(0.001);
    c.root.add(c.tag);
  }

  /** Drop a character in from the sky inside a light beam. */
  private spawn(c: Character) {
    c.spawnT = 0;
    c.landed = false;
    c.beam.visible = true;
    c.wave.visible = true;
    c.body.position.y = 18;
    if (!c.tag.userData.base) c.tag.userData.base = c.tag.scale.clone();
    c.tag.scale.copy(c.tag.userData.base as THREE.Vector3).multiplyScalar(0.001);
  }

  private walk(c: Character, to: Pos) {
    c.from.copy(c.root.position);
    c.to.copy(cellCenter(to));
    c.t = 0;
    c.dur = Math.max(0.8, c.from.distanceTo(c.to) / 9);
  }

  private isTarget(p: Pos) {
    return !!this.view.targets?.some((t) => same(t, p));
  }

  private tile(p: Pos, color: number, opacity: number, inset = 0.8) {
    const k = `${key(p)}:${color}`;
    let m = this.tiles.get(k);
    if (!m) {
      m = new THREE.Mesh(new THREE.PlaneGeometry(w(p.x) - inset, w(p.y) - inset), new THREE.MeshBasicMaterial({ color, transparent: true, depthWrite: false }));
      m.rotation.x = -Math.PI / 2;
      const c0 = cellCenter(p);
      m.position.set(c0.x, 0.16, c0.z);
      this.tiles.set(k, m);
    }
    (m.material as THREE.MeshBasicMaterial).opacity = opacity;
    m.userData.base = opacity;
    this.overlay.add(m);
  }

  private refreshTiles() {
    this.overlay.clear();
    const v = this.view;
    const meColor = v.me !== undefined ? new THREE.Color(CREWS[v.me].color).getHex() : 0xffffff;
    for (const k of v.possible ?? []) {
      const p = { x: +k.split(",")[0], y: +k.split(",")[1] };
      this.tile(p, v.me === 0 ? 0x2f6bff : 0xff4d5e, 0.2, 1.2);
    }
    for (const t of v.targets ?? []) {
      if (same(t, v.plan)) continue;
      this.tile(t, meColor, same(t, this.hover) ? 0.7 : 0.34, 1.2);
    }
    // The ring your distance reading puts the treasure on.
    const mine = v.units.find((u) => u.crew === v.me && u.label === "YOU");
    if (v.mode === "game" && mine && v.near)
      for (const p of streetCells) if (dist(p, mine.pos) === v.near && !(v.targets ?? []).some((t) => same(t, p))) this.tile(p, C.gold, 0.32, 1.6);
    if (v.plan) this.tile(v.plan, 0xffc23d, 0.85, 0.6);
    if (v.lastSeen) this.tile(v.lastSeen, 0xffb020, 0.45, 2);
  }

  private refreshTrails() {
    this.trailGroup.clear();
    for (const t of this.view.trails ?? []) {
      if (t.path.length < 2) continue;
      const pts = t.path.map((p, i) => cellCenter(p).setY(0.35 + i * 0.01));
      const curve = new THREE.CatmullRomCurve3(pts, false, "catmullrom", 0.1);
      const tube = new THREE.Mesh(
        new THREE.TubeGeometry(curve, pts.length * 12, 0.32, 8, false),
        new THREE.MeshBasicMaterial({ color: new THREE.Color(CREWS[t.crew].color), transparent: true, opacity: 0.85 }),
      );
      this.trailGroup.add(tube);
      t.path.forEach((p, i) => {
        const dot = textSprite(String(i), { color: "#fff", bg: CREWS[t.crew].color, size: 34 });
        dot.scale.multiplyScalar(0.42);
        dot.position.copy(cellCenter(p)).setY(1.4 + t.crew * 0.9);
        this.trailGroup.add(dot);
      });
    }
  }

  // ================================================================ effects

  /** A radar pulse sweeping out from `at`, then the scanned district lights up. */
  /** Scan: a radar pulse that stops at the rival's distance (about 10 world units per step). */
  fxScan(at: Pos, steps: number | null) {
    this.ring(cellCenter(at), 0x2f6bff, steps === null ? 60 : Math.max(6, steps * 10 + 3), 1.8);
  }

  /** The treasure beacon: a column of gold light and the helicopter's searchlight. */
  fxBeacon(district: number) {
    const at = district === 4 ? cellCenter({ x: 3, y: 3 }) : districtCenter(district);
    const col = new THREE.Mesh(
      new THREE.CylinderGeometry(3.4, 5, 70, 32, 1, true),
      new THREE.MeshBasicMaterial({ color: C.gold, transparent: true, opacity: 0.55, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending }),
    );
    col.position.set(at.x, 35, at.z);
    this.scene.add(col);
    this.pillars.push({ mesh: col, t: 0, max: 3.2 });
    this.ring(at, C.gold, 26, 1.6);
    if (district < 4) this.flashDistrict(district, C.gold);
    this.heliTarget = at.clone();
    this.heliUntil = this.clock.elapsedTime + 6;
  }

  fxDig(at: Pos, result: "empty" | "treasure") {
    const p = cellCenter(at).setY(1.8);
    if (result === "treasure") {
      this.burst(p, 90, [0xffc23d, 0xfff1a8, 0xffffff], 12, -9, 1.6);
      this.ring(cellCenter(at), C.gold, 14, 1.2);
    } else {
      this.burst(p, 45, [0x8a5a33, 0x6b4423, 0xb08a55], 6, -9, 1.1);
    }
  }

  fxTackle(at: Pos, won: boolean | null) {
    const p = cellCenter(at).setY(2);
    this.burst(p, 70, won === null ? [0xffffff, 0xffb020] : won ? [0xffb020, 0xffffff, 0x06d6a0] : [0xff4d5e, 0xffffff], 14, -14, 1.0);
    this.ring(cellCenter(at), 0xffffff, 10, 0.7);
    this.shake = 0.6;
  }

  fxDecoy(at: Pos, crew: Crew) {
    const p = cellCenter(at).setY(2);
    this.burst(p, 50, [new THREE.Color(CREWS[crew].color).getHex(), 0xffffff, 0xb79cff], 6, 2, 1.4);
    this.ring(cellCenter(at), 0xb79cff, 12, 1.2);
  }

  fxSentHome(from: Pos) {
    this.burst(cellCenter(from).setY(1.5), 50, [0xffffff, 0xdddddd], 7, -3, 1);
  }

  fxExtract(crew: Crew) {
    const at = cellCenter(HOME[crew]);
    const colors = [new THREE.Color(CREWS[crew].color).getHex(), 0xffc23d, 0xffffff, 0x06d6a0];
    for (let i = 0; i < 6; i++)
      setTimeout(() => {
        const p = at.clone().add(new THREE.Vector3(rand(-12, 12), rand(14, 24), rand(-12, 12)));
        this.burst(p, 110, colors, 13, -6, 1.8);
      }, i * 380);
  }

  private flashDistrict(d: number, color: number) {
    const r = districtRect(d);
    this.districtFlash.scale.set(r.x1 - r.x0, r.z1 - r.z0, 1);
    this.districtFlash.position.set((r.x0 + r.x1) / 2, 0.6, (r.z0 + r.z1) / 2);
    (this.districtFlash.material as THREE.MeshBasicMaterial).color.setHex(color);
    this.flashT = 2.4;
  }

  private ring(at: THREE.Vector3, color: number, scale: number, dur: number) {
    const m = new THREE.Mesh(
      new THREE.RingGeometry(0.85, 1, 64),
      new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.9, depthWrite: false, side: THREE.DoubleSide }),
    );
    m.rotation.x = -Math.PI / 2;
    m.position.set(at.x, 0.5, at.z);
    this.scene.add(m);
    this.rings.push({ mesh: m, t: 0, max: dur, scale });
  }

  private burst(at: THREE.Vector3, count: number, colors: number[], speed: number, gravity: number, life: number) {
    const geo = new THREE.BufferGeometry();
    const pos = new Float32Array(count * 3);
    const col = new Float32Array(count * 3);
    const vel = new Float32Array(count * 3);
    const c = new THREE.Color();
    for (let i = 0; i < count; i++) {
      pos.set([at.x, at.y, at.z], i * 3);
      const dir = new THREE.Vector3(rand(-1, 1), rand(0.2, 1.2), rand(-1, 1)).normalize().multiplyScalar(speed * rand(0.4, 1));
      vel.set([dir.x, dir.y, dir.z], i * 3);
      c.setHex(pick(colors));
      col.set([c.r, c.g, c.b], i * 3);
    }
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geo.setAttribute("color", new THREE.BufferAttribute(col, 3));
    const pts = new THREE.Points(
      geo,
      new THREE.PointsMaterial({ size: 0.75, vertexColors: true, transparent: true, depthWrite: false }),
    );
    this.scene.add(pts);
    this.bursts.push({ pts, vel, life: 0, max: life, gravity });
  }

  // ================================================================ input & frame loop

  private pick(e: PointerEvent): Pos | null {
    const r = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    this.ray.setFromCamera(ndc, this.camera);
    const hit = new THREE.Vector3();
    if (!this.ray.ray.intersectPlane(this.ground, hit)) return null;
    return cellAt(hit.x, hit.z);
  }

  private resize() {
    const wd = this.host.clientWidth || 800;
    const ht = this.host.clientHeight || 600;
    this.renderer.setSize(wd, ht, false);
    this.renderer.domElement.style.width = "100%";
    this.renderer.domElement.style.height = "100%";
    this.composer.setSize(wd, ht);
    this.camera.aspect = wd / ht;
    // Keep the whole city in frame on narrow screens.
    this.camera.fov = wd / ht < 1 ? 46 : 34;
    const shift = wd > 1100 ? (this.view.shiftX ?? 0) : 0;
    if (shift) this.camera.setViewOffset(wd, ht, -wd * shift, 0, wd, ht);
    else this.camera.clearViewOffset();
    this.camera.updateProjectionMatrix();
  }

  private loop = () => {
    this.raf = requestAnimationFrame(this.loop);
    if (document.hidden) return;
    const dt = Math.min(0.12, this.clock.getDelta());
    const t = this.clock.elapsedTime;
    this.tick(dt, t);
    this.controls.update();
    if (this.shake > 0) {
      this.shake = Math.max(0, this.shake - dt);
      const k = this.shake * 0.8;
      this.camera.position.add(new THREE.Vector3(rand(-k, k), rand(-k, k), rand(-k, k)));
    }
    this.composer.render();
  };

  private tick(dt: number, t: number) {
    // Light: day -> golden hour -> lantern-lit dusk.
    this.dusk = lerp(this.dusk, this.duskTarget, Math.min(1, dt * 1.5));
    const d = this.dusk;
    const day = new THREE.Color(0xd8ecdf);
    const gold = new THREE.Color(0xffd7a8);
    const night = new THREE.Color(0x4a4f86);
    const sky = d < 0.5 ? day.clone().lerp(gold, d * 2) : gold.clone().lerp(night, (d - 0.5) * 2);
    (this.scene.background as THREE.Color).copy(sky);
    (this.scene.fog as THREE.Fog).color.copy(sky);
    this.sun.intensity = lerp(2.6, 0.55, d);
    this.sun.color.setHex(d < 0.5 ? 0xfff1d6 : 0xffb88a);
    this.hemi.intensity = lerp(1.1, 0.55, d);
    for (const m of this.crystalMats) m.emissiveIntensity = 1.3 + d * 1.5 + Math.sin(t * 2) * 0.3;
    const lampOn = THREE.MathUtils.smoothstep(d, 0.35, 0.8);
    for (const m of this.lampMats) m.emissiveIntensity = 0.2 + lampOn * 3;
    for (const l of this.lampLights) l.intensity = lampOn * 22;
    for (const m of this.windowMats) m.emissiveIntensity = lampOn * 1.4;
    (this.fireflies.material as THREE.PointsMaterial).opacity = THREE.MathUtils.smoothstep(d, 0.25, 0.7);
    this.bloom.strength = 0.3 + lampOn * 0.5;

    // Camera swoop into a new game.
    if (this.camTween) {
      const k = this.camTween;
      k.t += dt;
      const u = THREE.MathUtils.clamp(k.t / k.dur, 0, 1);
      const e = u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
      this.camera.position.lerpVectors(k.fromPos, k.toPos, e);
      this.controls.target.lerpVectors(k.fromTarget, k.toTarget, e);
      this.camera.lookAt(this.controls.target);
      this.controls.enabled = false;
      if (u >= 1) {
        this.camTween = null;
        this.controls.enabled = true;
      }
    }

    // Characters spawning: beam, drop, squash, shockwave.
    for (const c of this.chars) {
      if (c.spawnT >= 1 || !c.root.visible) continue;
      c.spawnT = Math.min(1, c.spawnT + dt / SPAWN_DUR);
      const p = c.spawnT;
      const beamMat = c.beam.material as THREE.MeshBasicMaterial;
      beamMat.opacity = p < 0.25 ? (p / 0.25) * 0.55 : p < 0.7 ? 0.55 : Math.max(0, 0.55 * (1 - (p - 0.7) / 0.3));
      c.beam.scale.set(1 + Math.sin(t * 30) * 0.04, 1, 1 + Math.sin(t * 30) * 0.04);
      const fall = THREE.MathUtils.clamp((p - 0.22) / 0.4, 0, 1);
      if (p < 0.62) {
        c.body.position.y = 18 * (1 - fall * fall);
        c.body.scale.set(2.2 * 0.85, 2.2 * 1.25, 2.2 * 0.85);
        c.body.rotation.y += dt * 9 * (1 - fall);
      } else {
        if (!c.landed) {
          c.landed = true;
          const at = c.root.position.clone().setY(0.6);
          const col = new THREE.Color(CREWS[this.chars.indexOf(c) as Crew].color).getHex();
          this.burst(at, 70, [col, 0xffffff, 0xffe08a], 9, -10, 1.1);
          this.burst(at, 30, [0xd9d4c7, 0xb7b2a6], 5, -5, 0.9);
          this.shake = Math.max(this.shake, 0.25);
        }
        const q = (p - 0.62) / 0.38;
        // Squash on impact, then an elastic settle.
        const squash = Math.exp(-6 * q) * Math.cos(q * 14);
        c.body.position.y = Math.max(0, Math.sin(q * Math.PI * 2) * 0.6 * (1 - q));
        c.body.scale.set(2.2 * (1 + squash * 0.25), 2.2 * (1 - squash * 0.3), 2.2 * (1 + squash * 0.25));
        const w = c.wave.material as THREE.MeshBasicMaterial;
        c.wave.scale.setScalar(1 + q * 7);
        w.opacity = 0.9 * (1 - q);
        const tagS = THREE.MathUtils.clamp(q * 2.2, 0.001, 1);
        const base = c.tag.userData.base as THREE.Vector3 | undefined;
        if (base) c.tag.scale.copy(base).multiplyScalar(tagS < 1 ? tagS * (1.15 - 0.15 * tagS) : 1);
      }
      if (c.spawnT >= 1) {
        c.beam.visible = false;
        c.wave.visible = false;
        c.body.scale.setScalar(2.2);
        c.body.position.y = 0;
        const base = c.tag.userData.base as THREE.Vector3 | undefined;
        if (base) c.tag.scale.copy(base);
      }
    }

    // Characters walking.
    for (const c of this.chars) {
      if (!c.root.visible || c.spawnT < 1) continue;
      if (c.t < 1) {
        c.t = Math.min(1, c.t + dt / c.dur);
        const e = c.t < 0.5 ? 2 * c.t * c.t : 1 - Math.pow(-2 * c.t + 2, 2) / 2;
        c.root.position.lerpVectors(c.from, c.to, e);
        const dir = c.to.clone().sub(c.from);
        if (dir.lengthSq() > 0.01) c.body.rotation.y = Math.atan2(dir.x, dir.z);
        const sw = Math.sin(t * 14) * 0.7;
        c.legs[0].rotation.x = sw;
        c.legs[1].rotation.x = -sw;
        c.arms[0].rotation.x = -sw * 0.8;
        c.arms[1].rotation.x = sw * 0.8;
        c.body.position.y = Math.abs(Math.sin(t * 14)) * 0.15;
      } else {
        c.legs[0].rotation.x = c.legs[1].rotation.x = 0;
        c.arms[0].rotation.x = c.arms[1].rotation.x = Math.sin(t * 2) * 0.05;
        c.body.position.y = Math.sin(t * 2.4) * 0.05;
      }
      const ring = c.ring.material as THREE.MeshBasicMaterial;
      ring.opacity = 0.65 + Math.sin(t * 4) * 0.25;
      if (c.bag.visible) c.bag.rotation.y = Math.sin(t * 3) * 0.1;
    }
    if (this.ghost.visible) this.ghost.rotation.y = t * 1.2;

    // Attract mode: crews wander the trails.
    if (this.view.mode === "attract" && t > this.attractNext) {
      this.attractNext = t + 2.6;
      for (const crew of [0, 1] as Crew[]) {
        const c = this.chars[crew];
        c.root.visible = true;
        if (c.t < 1) continue;
        const from = c.pos ?? HOME[crew];
        if (!c.pos) {
          c.pos = { ...from };
          c.root.position.copy(cellCenter(from));
        }
        const opts: Pos[] = [];
        for (let x = from.x - 2; x <= from.x + 2; x++)
          for (let y = from.y - 2; y <= from.y + 2; y++) if (isStreet({ x, y }) && !(x === from.x && y === from.y)) opts.push({ x, y });
        const to = pick(opts);
        this.walk(c, to);
        c.pos = to;
      }
    }

    // Treasure spots: glowing "?" while possible, a dug hole when empty, the chest when found.
    for (const sp of this.spotMeshes) {
      const st = sp.state;
      sp.mound.visible = st === "possible" || st === "ruled";
      sp.hole.visible = st === "dug" || st === "found";
      sp.chest.visible = st === "found";
      sp.mark.visible = st === "possible";
      sp.mark.position.y = 3.4 + Math.sin(t * 2.5 + sp.group.position.x) * 0.25;
      const g = sp.glow.material as THREE.MeshBasicMaterial;
      g.opacity = st === "possible" ? 0.26 + Math.sin(t * 3 + sp.group.position.x) * 0.12 : st === "found" ? 0.45 + Math.sin(t * 5) * 0.15 : 0;
      (sp.mound as THREE.Mesh).scale.y = st === "ruled" ? 0.2 : 0.45;
    }
    // Campfires flicker, flags wave, fireflies drift, birds circle.
    for (const f of this.fires) {
      const k = 1 + Math.sin(t * 17 + f.flame.id) * 0.12 + Math.sin(t * 7.3) * 0.08;
      f.flame.scale.set(1, k, 1);
      f.light.intensity = 3.2 + k * 1.6 + this.dusk * 6;
    }
    for (const fl of this.flags) fl.rotation.y = Math.sin(t * 3 + fl.id) * 0.25;
    if (this.fireflies.visible) {
      const pos = this.fireflies.geometry.getAttribute("position") as THREE.BufferAttribute;
      const base = this.fireflies.userData.base as Float32Array;
      for (let i = 0; i < pos.count; i++)
        pos.setXYZ(i, base[i * 3] + Math.sin(t * 0.7 + i) * 1.2, base[i * 3 + 1] + Math.sin(t * 1.3 + i * 1.7) * 0.6, base[i * 3 + 2] + Math.cos(t * 0.6 + i) * 1.2);
      pos.needsUpdate = true;
    }
    for (const fk of this.flocks) {
      const { phase, radius, height } = fk.userData as { phase: number; radius: number; height: number };
      const a = t * 0.15 + phase;
      fk.position.set(Math.cos(a) * radius - 60, height, Math.sin(a) * radius - 60);
      fk.rotation.y = -a;
      fk.children.forEach((b, i) => (b.rotation.x = Math.sin(t * 9 + i) * 0.5));
    }

    // Deer wandering the trails.
    for (const car of this.cars) {
      car.t += (car.dir * car.speed * dt) / (SPAN + 20);
      if (car.t > 1) car.t -= 1;
      if (car.t < 0) car.t += 1;
      const along = -HALF - 4 + car.t * (SPAN + 8);
      const lane = cx(car.line) + car.dir * 1.6;
      if (car.axis === "x") {
        car.mesh.position.set(along, 0, lane);
        car.mesh.rotation.y = car.dir > 0 ? 0 : Math.PI;
      } else {
        car.mesh.position.set(-lane, 0, along);
        car.mesh.position.x = cx(car.line) - car.dir * 1.6;
        car.mesh.rotation.y = car.dir > 0 ? -Math.PI / 2 : Math.PI / 2;
      }
      const edge = Math.min(car.t, 1 - car.t);
      car.mesh.scale.setScalar(THREE.MathUtils.clamp(edge * 25, 0, 1));
      const legs = car.mesh.userData.legs as THREE.Object3D[] | undefined;
      legs?.forEach((l, i) => (l.rotation.z = Math.sin(t * 8 + i * Math.PI * 0.5 + car.line) * 0.45));
    }

    // Rabbits hopping around their thicket.
    for (const p of this.peds) {
      p.t = (p.t + p.speed * dt * 6 + 1) % 1;
      const c0 = cellCenter(p.block);
      const half = B / 2 + 0.7;
      const per = p.t * 4;
      const side = Math.floor(per);
      const f = per - side;
      const pts = [
        [-half + f * 2 * half, -half],
        [half, -half + f * 2 * half],
        [half - f * 2 * half, half],
        [-half, half - f * 2 * half],
      ][side];
      p.mesh.position.set(c0.x + pts[0], 0.45 + Math.abs(Math.sin(t * 7 + p.block.x * 3)) * 0.6, c0.z + pts[1]);
      p.mesh.rotation.y = (-side * Math.PI) / 2 + (p.speed > 0 ? Math.PI / 2 : -Math.PI / 2);
      const sw = Math.sin(t * 10 + p.block.x) * 0.6;
      p.legs[0].rotation.x = sw;
      p.legs[1].rotation.x = -sw;
    }

    // Clouds, boats, sway.
    for (const cl of this.clouds) {
      cl.position.x += dt * 2.2;
      if (cl.position.x > 150) cl.position.x = -150;
    }
    for (const b of this.boats) {
      b.position.y = 0.15 + Math.sin(t * 1.6 + b.userData.phase) * 0.18;
      b.rotation.z = Math.sin(t * 1.2 + b.userData.phase) * 0.05;
    }

    // Helicopter: patrol circle, or hover over the beacon with the searchlight on.
    this.rotor.rotation.y += dt * 30;
    const hovering = this.heliTarget && t < this.heliUntil;
    const goal = hovering
      ? this.heliTarget!.clone().add(new THREE.Vector3(Math.sin(t) * 4, 26, Math.cos(t) * 4))
      : new THREE.Vector3(Math.cos(t * 0.12) * 70, 40, Math.sin(t * 0.12) * 70);
    const prev = this.heli.position.clone();
    this.heli.position.lerp(goal, Math.min(1, dt * (hovering ? 1.2 : 0.6)));
    const vel = this.heli.position.clone().sub(prev);
    if (vel.lengthSq() > 1e-4) this.heli.rotation.y = Math.atan2(-vel.z, vel.x);
    this.spot.intensity = lerp(this.spot.intensity, hovering ? 900 : 0, Math.min(1, dt * 3));
    this.spot.position.set(0, -1, 0);
    if (this.heliTarget) this.spot.target.position.copy(this.heliTarget);

    // Effects.
    for (let i = this.rings.length - 1; i >= 0; i--) {
      const r = this.rings[i];
      r.t += dt;
      const k = r.t / r.max;
      r.mesh.scale.setScalar(1 + k * r.scale);
      (r.mesh.material as THREE.MeshBasicMaterial).opacity = 0.9 * (1 - k);
      if (k >= 1) {
        this.scene.remove(r.mesh);
        r.mesh.geometry.dispose();
        this.rings.splice(i, 1);
      }
    }
    for (let i = this.pillars.length - 1; i >= 0; i--) {
      const p = this.pillars[i];
      p.t += dt;
      const k = p.t / p.max;
      (p.mesh.material as THREE.MeshBasicMaterial).opacity = 0.55 * Math.sin(Math.min(1, k) * Math.PI);
      p.mesh.scale.set(1 + k * 0.4, 1, 1 + k * 0.4);
      if (k >= 1) {
        this.scene.remove(p.mesh);
        this.pillars.splice(i, 1);
      }
    }
    for (let i = this.bursts.length - 1; i >= 0; i--) {
      const b = this.bursts[i];
      b.life += dt;
      const pos = b.pts.geometry.getAttribute("position") as THREE.BufferAttribute;
      for (let k = 0; k < pos.count; k++) {
        b.vel[k * 3 + 1] += b.gravity * dt;
        pos.setXYZ(k, pos.getX(k) + b.vel[k * 3] * dt, pos.getY(k) + b.vel[k * 3 + 1] * dt, pos.getZ(k) + b.vel[k * 3 + 2] * dt);
      }
      pos.needsUpdate = true;
      (b.pts.material as THREE.PointsMaterial).opacity = 1 - b.life / b.max;
      if (b.life >= b.max) {
        this.scene.remove(b.pts);
        b.pts.geometry.dispose();
        this.bursts.splice(i, 1);
      }
    }
    if (this.flashT > 0) {
      this.flashT = Math.max(0, this.flashT - dt);
      (this.districtFlash.material as THREE.MeshBasicMaterial).opacity = Math.min(0.4, this.flashT * 0.3) * (0.7 + Math.sin(t * 12) * 0.3);
    }
    // Tiles pulse.
    for (const m of this.overlay.children as THREE.Mesh[]) {
      const base = m.userData.base ?? 0.3;
      (m.material as THREE.MeshBasicMaterial).opacity = base * (0.8 + Math.sin(t * 3) * 0.2);
    }
  }
}
