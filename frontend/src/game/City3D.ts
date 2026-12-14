// The Lantern city in 3D (Three.js). Everything is built in code: no model files.
//
// Grid: 7x7 cells. Even rows/columns are roads (narrow), odd ones are blocks (wide), so cells where
// both x and y are odd are city blocks with buildings, and every other cell is a street a crew can
// stand on. World x follows grid x, world z follows grid y (south is +z).
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { CHESTS, CREWS, DISTRICTS, HOME, SIZE, districtOf, isStreet, key, same, type Crew, type Pos } from "../lib/game";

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
export type ChestState = "closed" | "empty" | "looted";
export type View3D = {
  mode: "attract" | "game" | "replay";
  /** Whose point of view (camera side, highlights). */
  me?: Crew;
  units: Unit[];
  plan?: Pos | null;
  targets?: Pos[];
  possible?: Set<string>;
  lastSeen?: Pos | null;
  chests?: ChestState[];
  beacon?: number | null; // district of the last beacon, 4 = vault
  dusk?: number; // 0 day .. 1 night
  trails?: { crew: Crew; path: Pos[] }[];
  /** Push the rendered city right by this fraction of the width (room for an overlay on the left). */
  shiftX?: number;
};

// ------------------------------------------------------------------ palette & small helpers

const C = {
  asphalt: 0x3d4250,
  asphaltEdge: 0x4b5060,
  sidewalk: 0xe8e2d6,
  curb: 0xcfc7b8,
  grass: 0x9bd17f,
  grassDark: 0x7fbf68,
  sand: 0xf2deb0,
  water: 0x4fc3dc,
  waterDeep: 0x3aa9c9,
  white: 0xffffff,
  lane: 0xf8f3e4,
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

/** Canvas texture of a building facade. `lit` returns an emissive map with only the lit windows. */
function facade(cols: number, rows: number, base: string, glass: string, seed: number) {
  const W = 256;
  const H = 256;
  const make = (lit: boolean) => {
    const cv = document.createElement("canvas");
    cv.width = W;
    cv.height = H;
    const g = cv.getContext("2d")!;
    g.fillStyle = lit ? "#000" : base;
    g.fillRect(0, 0, W, H);
    const r = seeded(seed);
    const cw = W / cols;
    const rh = H / rows;
    for (let y = 0; y < rows; y++)
      for (let x = 0; x < cols; x++) {
        const on = r() < 0.45;
        if (lit && !on) continue;
        g.fillStyle = lit ? (r() < 0.25 ? "#ffe9b0" : "#ffc96b") : glass;
        g.fillRect(x * cw + cw * 0.18, y * rh + rh * 0.2, cw * 0.64, rh * 0.55);
      }
    const t = new THREE.CanvasTexture(cv);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 4;
    return t;
  };
  return { map: make(false), emissiveMap: make(true) };
}

function stripes(a: string, b: string, n = 6) {
  const cv = document.createElement("canvas");
  cv.width = 128;
  cv.height = 16;
  const g = cv.getContext("2d")!;
  for (let i = 0; i < n; i++) {
    g.fillStyle = i % 2 ? b : a;
    g.fillRect((i * 128) / n, 0, 128 / n, 16);
  }
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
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
  private chestMeshes: { group: THREE.Group; lid: THREE.Object3D; glow: THREE.Mesh; mark: THREE.Sprite; state: ChestState; open: number }[] = [];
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
    this.scene.fog = new THREE.Fog(0xcdeaff, 170, 420);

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
    const stripe = box(2.6, 0.5, 2.45, mat(0x2f6bff));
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
    // Ground: park, beach, sea.
    const grass = new THREE.Mesh(new THREE.PlaneGeometry(900, 900), mat(C.grass));
    grass.rotation.x = -Math.PI / 2;
    grass.position.y = -0.3;
    grass.receiveShadow = true;
    s.add(grass);
    const sea = mat(C.water, { roughness: 0.25, metalness: 0.1 });
    const seaN = new THREE.Mesh(new THREE.PlaneGeometry(900, 400), sea);
    seaN.rotation.x = -Math.PI / 2;
    seaN.position.set(0, -0.2, -HALF - 6 - 200);
    const seaW = new THREE.Mesh(new THREE.PlaneGeometry(400, 900), sea);
    seaW.rotation.x = -Math.PI / 2;
    seaW.position.set(-HALF - 6 - 200, -0.2, 0);
    seaN.receiveShadow = seaW.receiveShadow = true;
    s.add(seaN, seaW);
    // Promenade and sand along the water.
    const prom = mat(C.sand);
    const pN = box(SPAN + 12, 0.4, 6, prom, false);
    pN.position.set(3, -0.1, -HALF - 3);
    const pW = box(6, 0.4, SPAN + 12, prom, false);
    pW.position.set(-HALF - 3, -0.1, 3);
    s.add(pN, pW);
    // Wave lines.
    for (let i = 0; i < 26; i++) {
      const wv = box(rand(3, 7), 0.05, 0.35, new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.55 }), false);
      const north = i % 2 === 0;
      wv.position.set(north ? rand(-HALF - 20, HALF + 30) : -HALF - rand(10, 40), -0.1, north ? -HALF - rand(10, 40) : rand(-HALF - 20, HALF + 30));
      if (!north) wv.rotation.y = Math.PI / 2;
      wv.userData.phase = rand(0, 6);
      s.add(wv);
    }
    // Boats.
    for (let i = 0; i < 5; i++) {
      const b = new THREE.Group();
      const hull = box(5, 1.2, 2, mat(pick([0xffffff, 0xff6b6b, 0xffd166, 0x2f6bff])));
      const cabin = box(2, 1.2, 1.5, mat(0xffffff));
      cabin.position.set(-0.6, 1.1, 0);
      b.add(hull, cabin);
      const north = i < 3;
      b.position.set(north ? -20 + i * 26 : -HALF - 18 - i * 6, 0.2, north ? -HALF - 16 - i * 7 : -10 + i * 18);
      b.rotation.y = north ? rand(-0.3, 0.3) : Math.PI / 2 + rand(-0.3, 0.3);
      b.userData.phase = rand(0, 6);
      this.boats.push(b);
      s.add(b);
    }

    // City base: asphalt over the whole grid, curbs on the edges.
    const asphalt = box(SPAN, 0.2, SPAN, mat(C.asphalt, { roughness: 0.95 }), false);
    asphalt.position.y = -0.1;
    s.add(asphalt);

    // Lane dashes and crosswalks.
    const dashMat = new THREE.MeshBasicMaterial({ color: C.lane });
    const dashGeo = new THREE.BoxGeometry(1.6, 0.02, 0.28);
    const dashes = new THREE.InstancedMesh(dashGeo, dashMat, 400);
    let n = 0;
    const m4 = new THREE.Matrix4();
    for (let r = 0; r < SIZE; r += 2)
      for (let c = 1; c < SIZE; c += 2)
        for (let k = 0; k < 4; k++) {
          const along = lo(c) + 1.6 + k * 3.3;
          m4.makeTranslation(along, 0.02, cx(r));
          dashes.setMatrixAt(n++, m4);
          m4.makeRotationY(Math.PI / 2).setPosition(cx(r), 0.02, along);
          dashes.setMatrixAt(n++, m4);
        }
    dashes.count = n;
    s.add(dashes);
    const zebra = new THREE.InstancedMesh(new THREE.BoxGeometry(0.4, 0.02, 1.7), new THREE.MeshBasicMaterial({ color: 0xd9d5c9 }), 800);
    n = 0;
    for (let y = 0; y < SIZE; y += 2)
      for (let x = 0; x < SIZE; x += 2) {
        const c0 = cellCenter({ x, y });
        for (const [dx, dy] of [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
        ]) {
          if (!isStreet({ x: x + dx, y: y + dy })) continue;
          for (let k = -1.5; k <= 1.5; k++) {
            if (dx) {
              m4.makeRotationY(Math.PI / 2).setPosition(c0.x + dx * (R / 2 + 1.1), 0.025, c0.z + k * 1.3);
            } else {
              m4.makeTranslation(c0.x + k * 1.3, 0.025, c0.z + dy * (R / 2 + 1.1));
            }
            zebra.setMatrixAt(n++, m4);
          }
        }
      }
    zebra.count = n;
    s.add(zebra);

    // Blocks.
    for (let y = 1; y < SIZE; y += 2) for (let x = 1; x < SIZE; x += 2) this.buildBlock({ x, y });

    // Hideouts.
    for (const crew of [0, 1] as Crew[]) this.buildHideout(crew);

    // Chests.
    CHESTS.forEach((c) => this.buildChest(c));

    // Street lamps at every intersection corner (the lanterns).
    const poleMat = mat(0x2b2f3a, { roughness: 0.5, metalness: 0.4 });
    for (let y = 0; y < SIZE; y += 2)
      for (let x = 0; x < SIZE; x += 2) {
        const c0 = cellCenter({ x, y });
        const corner = new THREE.Vector3(c0.x + (x < 6 ? R / 2 + 0.6 : -R / 2 - 0.6), 0, c0.z + (y < 6 ? R / 2 + 0.6 : -R / 2 - 0.6));
        const pole = box(0.25, 5.2, 0.25, poleMat);
        pole.position.set(corner.x, 2.6, corner.z);
        const headMat = mat(0xfff1c1, { emissive: 0xffc861, emissiveIntensity: 0.2 });
        this.lampMats.push(headMat);
        const head = new THREE.Mesh(new THREE.SphereGeometry(0.45, 12, 10), headMat);
        head.position.set(corner.x, 5.35, corner.z);
        s.add(pole, head);
        if ((x + y) % 4 === 0) {
          const pl = new THREE.PointLight(0xffc56a, 0, 16, 1.6);
          pl.position.set(corner.x, 5, corner.z);
          this.lampLights.push(pl);
          s.add(pl);
        }
      }

    // Park trees south and east.
    const r = seeded(7);
    for (let i = 0; i < 70; i++) {
      const side = r() < 0.5;
      const x = side ? lerp(-HALF, HALF + 40, r()) : HALF + 4 + r() * 40;
      const z = side ? HALF + 4 + r() * 40 : lerp(-HALF, HALF + 40, r());
      this.tree(new THREE.Vector3(x, 0, z), 0.8 + r() * 0.9);
    }
    // Palms on the promenade.
    for (let i = 0; i < 9; i++) this.palm(new THREE.Vector3(-HALF + 4 + i * 8, 0, -HALF - 3.5));
    for (let i = 0; i < 8; i++) this.palm(new THREE.Vector3(-HALF - 3.5, 0, -HALF + 10 + i * 8));

    // Traffic.
    const carColors = [0xff6b6b, 0xffd166, 0x06d6a0, 0x118ab2, 0xffffff, 0xf78c6b, 0x8d99ae, 0x2f6bff];
    for (let i = 0; i < 14; i++) {
      const axis = i % 2 ? "x" : "z";
      const line = pick([0, 2, 4, 6]);
      const dir = Math.random() < 0.5 ? 1 : -1;
      const car = this.car(pick(carColors));
      this.cars.push({ mesh: car, axis, line, dir, speed: rand(5, 9), t: Math.random() });
      s.add(car);
    }
    // Pedestrians strolling around blocks.
    for (let i = 0; i < 22; i++) {
      const block = { x: pick([1, 3, 5]), y: pick([1, 3, 5]) };
      const p = this.pedestrian();
      this.peds.push({ mesh: p.mesh, legs: p.legs, block, t: Math.random(), speed: rand(0.012, 0.022) * (Math.random() < 0.5 ? 1 : -1) });
      s.add(p.mesh);
    }
    // Clouds (their shadows drift over the city).
    const cloudMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, transparent: true, opacity: 0.92 });
    for (let i = 0; i < 6; i++) {
      const cl = new THREE.Mesh(new THREE.IcosahedronGeometry(1, 1), cloudMat);
      cl.scale.set(rand(9, 15), rand(2, 3.2), rand(5, 8));
      cl.position.set(rand(-120, 120), rand(118, 130), rand(-90, 90));
      cl.castShadow = true;
      this.clouds.push(cl);
      s.add(cl);
    }
  }

  private buildBlock(b: Pos) {
    const s = this.scene;
    const c0 = cellCenter(b);
    const dIdx = same(b, { x: 3, y: 3 }) ? -1 : districtOf(b);
    const tint = dIdx < 0 ? 0xf3e9d2 : new THREE.Color(C.sidewalk).lerp(new THREE.Color(DISTRICTS[dIdx].color), 0.12).getHex();
    const walk = box(B - 0.6, 0.45, B - 0.6, mat(tint), false);
    walk.position.set(c0.x, 0.22, c0.z);
    const curb = box(B - 0.2, 0.3, B - 0.2, mat(C.curb), false);
    curb.position.set(c0.x, 0.15, c0.z);
    s.add(curb, walk);
    const lot = B - 4;
    const r = seeded(b.x * 31 + b.y * 7 + 3);
    const top = 0.45;
    const g = new THREE.Group();
    g.position.set(c0.x, top, c0.z);
    s.add(g);

    // Trees on the sidewalk corners.
    for (const [sx, sz] of [
      [-1, -1],
      [1, 1],
    ])
      this.tree(new THREE.Vector3(c0.x + sx * (B / 2 - 1.1), top, c0.z + sz * (B / 2 - 1.1)), 0.55);

    if (dIdx === -1) {
      // The Vault: stone hall, columns, a golden dome.
      const stone = mat(0xf5efe1);
      const base = box(lot, 1.2, lot, mat(0xe2d6bd));
      base.position.y = 0.6;
      const hall = box(lot - 2, 4.5, lot - 2.5, stone);
      hall.position.y = 3.4;
      const roof = box(lot - 1.2, 0.8, lot - 1.6, mat(0xe2d6bd));
      roof.position.y = 6;
      const dome = new THREE.Mesh(
        new THREE.SphereGeometry(2.9, 32, 16, 0, Math.PI * 2, 0, Math.PI / 2),
        mat(C.gold, { metalness: 0.75, roughness: 0.25, emissive: 0x7a4b00, emissiveIntensity: 0.25 }),
      );
      dome.position.y = 6.4;
      dome.castShadow = true;
      const spire = new THREE.Mesh(new THREE.ConeGeometry(0.35, 2, 12), mat(C.gold, { metalness: 0.8, roughness: 0.2 }));
      spire.position.y = 10;
      g.add(base, hall, roof, dome, spire);
      for (let i = 0; i < 4; i++)
        for (let k = 0; k < 4; k++) {
          if (k > 0 && k < 3 && i > 0 && i < 3) continue;
          const col = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.36, 4.5, 12), stone);
          col.position.set(-lot / 2 + 0.7 + (i * (lot - 1.4)) / 3, 3.4, -lot / 2 + 0.7 + (k * (lot - 1.4)) / 3);
          col.castShadow = true;
          g.add(col);
        }
      const sign = textSprite("VAULT", { color: "#7a4b00", bg: "#fff3cf", size: 40, border: "#1c1d26" });
      sign.position.set(0, 13, 0);
      g.add(sign);
      return;
    }

    const district = DISTRICTS[dIdx];
    if (dIdx === 0) {
      // Docks: warehouses with gabled roofs, stacks of containers, a crane.
      const ware = (x: number, z: number, wd: number, d: number, color: number) => {
        const body = box(wd, 3.4, d, mat(color));
        body.position.set(x, 1.7, z);
        const roof = new THREE.Mesh(new THREE.CylinderGeometry(d / 1.7, d / 1.7, wd, 3, 1), mat(0x8a929e));
        roof.rotation.z = Math.PI / 2;
        roof.rotation.x = Math.PI / 6;
        roof.scale.set(1, 1, 0.55);
        roof.position.set(x, 3.4 + 0.35, z);
        roof.castShadow = true;
        const door = box(1.8, 2.2, 0.1, mat(0x3d4250));
        door.position.set(x, 1.1, z + d / 2 + 0.05);
        g.add(body, roof, door);
      };
      ware(-1.6, -2, 5.2, 4.2, pick([0xb8c4d1, 0xd7c7a8, 0xa5b7a3]));
      const cc = [0xff6b6b, 0x2f6bff, 0x06d6a0, 0xffd166, 0xf78c6b];
      for (let i = 0; i < 6; i++) {
        const c = box(2.6, 1.2, 1.1, mat(cc[Math.floor(r() * cc.length)]));
        c.position.set(1.6 + (i % 2) * 0.1, 0.6 + Math.floor(i / 2) * 1.2, 1.8 + (i % 2) * 1.2);
        g.add(c);
      }
      if (b.x === 1 && b.y === 1) {
        const crane = new THREE.Group();
        const leg = box(0.4, 9, 0.4, mat(0xffb020));
        leg.position.y = 4.5;
        const arm = box(8, 0.4, 0.4, mat(0xffb020));
        arm.position.set(2.5, 9, 0);
        const cable = box(0.06, 3, 0.06, mat(0x222222));
        cable.position.set(5.5, 7.5, 0);
        crane.add(leg, arm, cable);
        crane.position.set(-3.4, 0, 3.2);
        g.add(crane);
      } else {
        ware(-1.8, 2.6, 4, 3.4, pick([0xc9b79c, 0xb8c4d1]));
      }
    } else if (dIdx === 1) {
      // Uptown: glass towers with lit windows, a helipad and a rooftop pool.
      const towers = [
        { x: -1.9, z: -1.9, wd: 3.6, d: 3.6, h: 14 + r() * 8 },
        { x: 2, z: -1.6, wd: 3.2, d: 4, h: 9 + r() * 5 },
        { x: 0, z: 2.4, wd: 7.2, d: 3, h: 6 + r() * 3 },
      ];
      towers.forEach((t, i) => {
        const tex = facade(6, Math.round(t.h / 1.3), pick(["#c9d6ff", "#d9cffd", "#bfe3f0"]), "#5b74c9", b.x * 13 + i);
        tex.map.wrapS = tex.map.wrapT = THREE.RepeatWrapping;
        const m = new THREE.MeshStandardMaterial({
          map: tex.map,
          emissiveMap: tex.emissiveMap,
          emissive: 0xffd27a,
          emissiveIntensity: 0,
          roughness: 0.35,
          metalness: 0.2,
        });
        this.windowMats.push(m);
        const tw = box(t.wd, t.h, t.d, m);
        tw.position.set(t.x, t.h / 2, t.z);
        const cap = box(t.wd + 0.3, 0.4, t.d + 0.3, mat(0x51597a));
        cap.position.set(t.x, t.h + 0.2, t.z);
        g.add(tw, cap);
        if (i === 0) {
          const pad = new THREE.Mesh(new THREE.CylinderGeometry(1.4, 1.4, 0.1, 24), mat(0x2b2f3a));
          pad.position.set(t.x, t.h + 0.45, t.z);
          const hMark = textSprite("H", { color: "#fff", size: 40 });
          hMark.position.set(t.x, t.h + 1.4, t.z);
          hMark.scale.multiplyScalar(0.5);
          g.add(pad, hMark);
        }
        if (i === 2) {
          const pool = box(4, 0.15, 1.6, mat(0x4fd1ff, { roughness: 0.1, emissive: 0x0a6f9c, emissiveIntensity: 0.3 }), false);
          pool.position.set(t.x, t.h + 0.45, t.z);
          g.add(pool);
        }
      });
    } else if (dIdx === 2) {
      // Market: little shops with striped awnings, stalls and crates of fruit.
      const shopColors = [0xffd1dc, 0xfff0b3, 0xc8f2d4, 0xd6e4ff, 0xffd8b0];
      const awn = [
        ["#ff4d5e", "#ffffff"],
        ["#2f6bff", "#ffffff"],
        ["#06a77d", "#ffffff"],
        ["#ffb020", "#ffffff"],
      ];
      const spots = [
        [-2.3, -2.3],
        [2.3, -2.3],
        [-2.3, 2.3],
        [2.3, 2.3],
      ];
      spots.forEach(([x, z], i) => {
        const h = 3 + r() * 2.5;
        const tex = facade(3, 3, "#" + new THREE.Color(shopColors[i % 5]).getHexString(), "#6d8fd8", b.y * 5 + i);
        const m = new THREE.MeshStandardMaterial({ map: tex.map, emissiveMap: tex.emissiveMap, emissive: 0xffd27a, emissiveIntensity: 0, roughness: 0.8 });
        this.windowMats.push(m);
        const shop = box(3.8, h, 3.8, m);
        shop.position.set(x, h / 2, z);
        const roof = box(4, 0.3, 4, mat(0x9aa3b5));
        roof.position.set(x, h + 0.15, z);
        const a = awn[i % awn.length];
        const awning = box(3.8, 0.12, 1.3, new THREE.MeshStandardMaterial({ map: stripes(a[0], a[1]) }));
        const face = Math.sign(z) || 1;
        awning.position.set(x, 2.3, z + face * 2.4);
        awning.rotation.x = face * 0.35;
        g.add(shop, roof, awning);
      });
      for (let i = 0; i < 3; i++) {
        const crate = box(0.8, 0.5, 0.8, mat(pick([0xff6b6b, 0xffd166, 0x06d6a0, 0xf78c6b])));
        crate.position.set(-0.8 + i * 0.8, 0.25, 0);
        g.add(crate);
      }
    } else {
      // Old Town: terracotta-roofed houses around a courtyard with a fountain.
      const walls = [0xfff4e3, 0xffe6c7, 0xf7dcc0, 0xfde8d7];
      const spots = [
        [-2.4, -2.4],
        [2.4, -2.4],
        [-2.4, 2.4],
        [2.4, 2.4],
      ];
      spots.forEach(([x, z], i) => {
        const h = 3 + r() * 1.6;
        const tex = facade(3, 2, "#" + new THREE.Color(walls[i]).getHexString(), "#3f5f8f", b.x + i * 3);
        const m = new THREE.MeshStandardMaterial({ map: tex.map, emissiveMap: tex.emissiveMap, emissive: 0xffd27a, emissiveIntensity: 0, roughness: 0.9 });
        this.windowMats.push(m);
        const house = box(3.6, h, 3.6, m);
        house.position.set(x, h / 2, z);
        const roof = new THREE.Mesh(new THREE.ConeGeometry(2.9, 2, 4), mat(0xd8643c));
        roof.rotation.y = Math.PI / 4;
        roof.position.set(x, h + 1, z);
        roof.castShadow = true;
        g.add(house, roof);
      });
      const fountain = new THREE.Mesh(new THREE.CylinderGeometry(1.1, 1.3, 0.6, 20), mat(0xd9d2c3));
      fountain.position.y = 0.3;
      const water = new THREE.Mesh(new THREE.CylinderGeometry(0.9, 0.9, 0.62, 20), mat(0x4fc3dc, { roughness: 0.1 }));
      water.position.y = 0.32;
      g.add(fountain, water);
    }
    const sign = textSprite(district.name.toUpperCase(), { color: "#fff", bg: district.color, size: 30 });
    sign.scale.multiplyScalar(0.55);
    sign.position.set(B / 2 - 2, 1.6, B / 2 - 0.4);
    if (b.x === (dIdx & 1 ? 5 : 1) && b.y === (dIdx & 2 ? 5 : 1)) g.add(sign);
  }

  private buildHideout(crew: Crew) {
    const h = HOME[crew];
    const c0 = cellCenter(h);
    const color = new THREE.Color(CREWS[crew].color);
    const out = crew === 0 ? new THREE.Vector3(-1, 0, 1) : new THREE.Vector3(1, 0, -1);
    // Garage just outside the city corner.
    const g = new THREE.Group();
    g.position.copy(c0).addScaledVector(out, 8.5);
    const body = box(7, 4, 6, mat(0xf3efe6));
    body.position.y = 2;
    const door = box(4.2, 3, 0.2, mat(color.getHex(), { emissive: color.getHex(), emissiveIntensity: 0.15 }));
    door.position.set(0, 1.5, crew === 0 ? -3.05 : 3.05);
    const roof = box(7.6, 0.5, 6.6, mat(0x2b2f3a));
    roof.position.y = 4.25;
    const neon = box(5, 0.6, 0.25, mat(color.getHex(), { emissive: color.getHex(), emissiveIntensity: 1.4 }));
    neon.position.set(0, 3.7, crew === 0 ? -3.2 : 3.2);
    g.add(body, door, roof, neon);
    g.lookAt(c0.x, 0, c0.z);
    this.scene.add(g);
    const tag = textSprite(`${CREWS[crew].name.toUpperCase()} HIDEOUT`, { color: "#fff", bg: CREWS[crew].color, size: 30, border: "#1c1d26" });
    tag.scale.multiplyScalar(0.6);
    tag.position.copy(c0).addScaledVector(out, 8.5).setY(7.5);
    this.scene.add(tag);
    // Pad on the home cell.
    const pad = new THREE.Mesh(
      new THREE.RingGeometry(2.2, 3, 48),
      new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.85, depthWrite: false }),
    );
    pad.rotation.x = -Math.PI / 2;
    pad.position.set(c0.x, 0.04, c0.z);
    this.scene.add(pad);
  }

  private buildChest(at: Pos) {
    const c0 = cellCenter(at);
    const group = new THREE.Group();
    group.position.copy(c0);
    const wood = mat(C.wood, { roughness: 0.7 });
    const goldM = mat(C.gold, { metalness: 0.7, roughness: 0.3, emissive: 0x8a5a00, emissiveIntensity: 0.4 });
    const base = box(2.4, 1.3, 1.7, wood);
    base.position.y = 0.65;
    const band = box(2.5, 0.22, 1.8, goldM);
    band.position.y = 1.0;
    const lid = new THREE.Object3D();
    lid.position.set(0, 1.3, -0.85);
    const lidMesh = box(2.4, 0.6, 1.7, wood);
    lidMesh.position.set(0, 0.3, 0.85);
    const lidBand = box(2.5, 0.16, 1.8, goldM);
    lidBand.position.set(0, 0.52, 0.85);
    const lock = box(0.45, 0.55, 0.14, goldM);
    lock.position.set(0, 0.05, 1.72);
    lid.add(lidMesh, lidBand, lock);
    const glow = new THREE.Mesh(
      new THREE.CylinderGeometry(2.3, 2.3, 0.05, 40),
      new THREE.MeshBasicMaterial({ color: C.gold, transparent: true, opacity: 0.35, depthWrite: false }),
    );
    glow.position.y = 0.05;
    const mark = textSprite("?", { color: "#7a4b00", bg: "#ffe08a", size: 56, border: "#1c1d26" });
    mark.scale.multiplyScalar(0.55);
    mark.position.y = 3.6;
    group.add(mark);
    group.add(base, band, lid, glow);
    group.scale.setScalar(1.35);
    this.scene.add(group);
    this.chestMeshes.push({ group, lid, glow, mark, state: "closed", open: 0 });
  }

  private tree(at: THREE.Vector3, scale = 1) {
    const trunk = box(0.35, 1.6, 0.35, mat(0x8b5a2b));
    trunk.position.set(at.x, at.y + 0.8 * scale, at.z);
    trunk.scale.setScalar(scale);
    const crown = new THREE.Mesh(new THREE.IcosahedronGeometry(1.3, 0), mat(pick([0x5cb85c, 0x4caf50, 0x6cc070, 0x3f9b4f]), { flatShading: true }));
    crown.position.set(at.x, at.y + 2.4 * scale, at.z);
    crown.scale.setScalar(scale);
    crown.castShadow = true;
    crown.userData.sway = rand(0, 6);
    this.scene.add(trunk, crown);
  }

  private palm(at: THREE.Vector3) {
    const g = new THREE.Group();
    const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.28, 5, 8), mat(0xb08350));
    trunk.position.y = 2.5;
    trunk.rotation.z = 0.12;
    trunk.castShadow = true;
    g.add(trunk);
    for (let i = 0; i < 6; i++) {
      const leaf = box(2.8, 0.08, 0.7, mat(0x3fa34d), true);
      leaf.position.set(Math.cos((i / 6) * Math.PI * 2) * 1.2 + 0.3, 5, Math.sin((i / 6) * Math.PI * 2) * 1.2);
      leaf.rotation.y = -(i / 6) * Math.PI * 2;
      leaf.rotation.z = -0.35;
      g.add(leaf);
    }
    g.position.copy(at);
    g.userData.sway = rand(0, 6);
    this.scene.add(g);
  }

  private car(color: number) {
    const g = new THREE.Group();
    const body = box(3.6, 0.9, 1.7, mat(color, { roughness: 0.35, metalness: 0.3 }));
    body.position.y = 0.75;
    const cabin = box(2, 0.75, 1.5, mat(0x2c3e50, { roughness: 0.15, metalness: 0.4 }));
    cabin.position.set(-0.2, 1.5, 0);
    const roofTop = box(1.9, 0.12, 1.45, mat(color));
    roofTop.position.set(-0.2, 1.92, 0);
    g.add(body, cabin, roofTop);
    const wheelM = mat(0x1c1d26);
    for (const [x, z] of [
      [1.1, 0.85],
      [-1.1, 0.85],
      [1.1, -0.85],
      [-1.1, -0.85],
    ]) {
      const wh = new THREE.Mesh(new THREE.CylinderGeometry(0.38, 0.38, 0.3, 12), wheelM);
      wh.rotation.x = Math.PI / 2;
      wh.position.set(x, 0.38, z);
      g.add(wh);
    }
    const lights = box(0.1, 0.25, 1.3, mat(0xfff6d5, { emissive: 0xfff0b0, emissiveIntensity: 0.8 }), false);
    lights.position.set(1.81, 0.85, 0);
    g.add(lights);
    return g;
  }

  private pedestrian() {
    const g = new THREE.Group();
    const shirt = mat(pick([0xff6b6b, 0xffd166, 0x06d6a0, 0x118ab2, 0xf78c6b, 0x9b5de5, 0xffffff]));
    const torso = box(0.5, 0.65, 0.32, shirt);
    torso.position.y = 1.1;
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.2, 10, 8), mat(pick([0xf1c7a5, 0xc68863, 0x8d5524, 0xe0ac69])));
    head.position.y = 1.62;
    head.castShadow = true;
    const legs: THREE.Object3D[] = [];
    for (const s of [-1, 1]) {
      const p = new THREE.Object3D();
      p.position.set(0.12 * s, 0.78, 0);
      const leg = box(0.16, 0.75, 0.2, mat(0x3a3f55));
      leg.position.y = -0.38;
      p.add(leg);
      g.add(p);
      legs.push(p);
    }
    g.add(torso, head);
    g.scale.setScalar(1.3);
    return { mesh: g, legs };
  }

  // ================================================================ view updates

  setView(v: View3D) {
    const prev = this.view;
    this.view = v;
    this.duskTarget = v.dusk ?? 0;
    if ((v.shiftX ?? 0) !== (prev.shiftX ?? 0)) this.resize();

    // Camera side: your hideout toward you.
    if (v.me !== prev.me && v.me !== undefined) {
      const sx = v.me === 0 ? -1 : 1;
      const endTarget = new THREE.Vector3(sx * 3, 0, -sx * 3);
      const endPos = new THREE.Vector3(sx * 58, 104, -sx * 98);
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

    // Chests.
    (v.chests ?? ["closed", "closed", "closed", "closed"]).forEach((s, i) => (this.chestMeshes[i].state = s));

    // Beacon marker (persistent): a soft column over the last beacon's district.
    this.beaconMarker.clear();
    if (v.beacon !== null && v.beacon !== undefined && v.mode === "game") {
      const at = v.beacon === 4 ? cellCenter({ x: 3, y: 3 }) : districtCenter(v.beacon);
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
      m.position.set(c0.x, 0.07, c0.z);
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
  fxScan(at: Pos, district: number | null) {
    this.ring(cellCenter(at), 0x2f6bff, 60, 1.8);
    if (district !== null) setTimeout(() => this.flashDistrict(district, 0x2f6bff), 700);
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

  fxChest(at: Pos, result: "empty" | "treasure") {
    const p = cellCenter(at).setY(1.8);
    if (result === "treasure") {
      this.burst(p, 90, [0xffc23d, 0xfff1a8, 0xffffff], 12, -9, 1.6);
      this.ring(cellCenter(at), C.gold, 14, 1.2);
    } else {
      this.burst(p, 40, [0xb7b2a6, 0xd9d4c7], 5, -4, 1.2);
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
    const day = new THREE.Color(0xcdeaff);
    const gold = new THREE.Color(0xffd7a8);
    const night = new THREE.Color(0x4a4f86);
    const sky = d < 0.5 ? day.clone().lerp(gold, d * 2) : gold.clone().lerp(night, (d - 0.5) * 2);
    (this.scene.background as THREE.Color).copy(sky);
    (this.scene.fog as THREE.Fog).color.copy(sky);
    this.sun.intensity = lerp(2.6, 0.55, d);
    this.sun.color.setHex(d < 0.5 ? 0xfff1d6 : 0xffb88a);
    this.hemi.intensity = lerp(1.1, 0.55, d);
    const lampOn = THREE.MathUtils.smoothstep(d, 0.35, 0.8);
    for (const m of this.lampMats) m.emissiveIntensity = 0.2 + lampOn * 3;
    for (const l of this.lampLights) l.intensity = lampOn * 22;
    for (const m of this.windowMats) m.emissiveIntensity = lampOn * 1.4;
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

    // Attract mode: crews wander between chests and home.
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

    // Chests: lids, glow.
    for (const ch of this.chestMeshes) {
      const target = ch.state === "closed" ? 0 : 1;
      ch.open = lerp(ch.open, target, Math.min(1, dt * 4));
      ch.lid.rotation.x = -ch.open * 1.9;
      const g = ch.glow.material as THREE.MeshBasicMaterial;
      g.opacity = ch.state === "closed" ? 0.28 + Math.sin(t * 3 + ch.group.position.x) * 0.12 : 0;
      ch.mark.visible = ch.state === "closed";
      ch.mark.position.y = 3.6 + Math.sin(t * 2.5 + ch.group.position.x) * 0.25;
    }

    // Traffic.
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
    }

    // Pedestrians around their block.
    for (const p of this.peds) {
      p.t = (p.t + p.speed * dt * 6 + 1) % 1;
      const c0 = cellCenter(p.block);
      const half = B / 2 - 0.9;
      const per = p.t * 4;
      const side = Math.floor(per);
      const f = per - side;
      const pts = [
        [-half + f * 2 * half, -half],
        [half, -half + f * 2 * half],
        [half - f * 2 * half, half],
        [-half, half - f * 2 * half],
      ][side];
      p.mesh.position.set(c0.x + pts[0], 0.45, c0.z + pts[1]);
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
