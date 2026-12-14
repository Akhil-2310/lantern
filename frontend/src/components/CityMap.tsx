import Phaser from "phaser";
import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { CityScene, W, type CityView } from "../game/CityScene";
import type { Pos } from "../lib/game";

export type CityFx = {
  scan: (at: Pos, hit: boolean | null) => void;
  sighting: (district: number, label: string) => void;
  flare: (district: number) => void;
  loot: (at: Pos) => void;
  captured: (at: Pos | null) => void;
  escaped: (at: Pos | null) => void;
  stamp: (text: string, color: string) => void;
};

type Props = { view: CityView; onCell?: (p: Pos) => void; className?: string };

/** Mounts the Phaser city once and streams view updates into it. */
export const CityMap = forwardRef<CityFx, Props>(function CityMap({ view, onCell, className }, ref) {
  const host = useRef<HTMLDivElement>(null);
  const scene = useRef<CityScene | null>(null);
  const latest = useRef({ view, onCell });
  latest.current = { view, onCell };

  useEffect(() => {
    let game: Phaser.Game | null = null;
    let cancelled = false;
    // Wait for the display font so canvas text renders in it from the first frame.
    document.fonts.ready.then(() => {
      if (cancelled || !host.current) return;
      const s = new CityScene();
      const dpr = Math.min(2, Math.max(1, Math.round(window.devicePixelRatio || 1)));
      game = new Phaser.Game({
        type: Phaser.AUTO,
        parent: host.current,
        width: W * dpr,
        height: W * dpr,
        backgroundColor: "#a6d99c",
        scene: s,
        banner: false,
        scale: { mode: Phaser.Scale.FIT, autoCenter: Phaser.Scale.CENTER_BOTH },
        render: { antialias: true },
      });
      s.onCell = (p) => latest.current.onCell?.(p);
      s.setView(latest.current.view);
      scene.current = s;
      // Dev-only handle for poking the scene from the console.
      if (import.meta.env.DEV) (window as unknown as { __city?: CityScene[] }).__city = [...((window as unknown as { __city?: CityScene[] }).__city ?? []), s];
    });
    return () => {
      cancelled = true;
      scene.current = null;
      game?.destroy(true);
    };
  }, []);

  useEffect(() => {
    scene.current?.setView(view);
  }, [view]);

  useImperativeHandle(
    ref,
    () => ({
      scan: (a, h) => scene.current?.fxScan(a, h),
      sighting: (d, l) => scene.current?.fxSighting(d, l),
      flare: (d) => scene.current?.fxFlare(d),
      loot: (a) => scene.current?.fxLoot(a),
      captured: (a) => scene.current?.fxCaptured(a),
      escaped: (a) => scene.current?.fxEscaped(a),
      stamp: (t, c) => scene.current?.fxStamp(t, c),
    }),
    [],
  );

  return <div ref={host} className={`city ${className ?? ""}`} />;
});
