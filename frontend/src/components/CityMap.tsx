import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { City3D, type View3D } from "../game/City3D";
import type { Crew, Pos } from "../lib/game";

export type CityFx = {
  scan: (at: Pos, district: number | null) => void;
  beacon: (district: number) => void;
  chest: (at: Pos, result: "empty" | "treasure") => void;
  tackle: (at: Pos, won: boolean | null) => void;
  decoy: (at: Pos, crew: Crew) => void;
  sentHome: (from: Pos) => void;
  extract: (crew: Crew) => void;
};

type Props = { view: View3D; onCell?: (p: Pos) => void; onHover?: (p: Pos | null) => void; className?: string };

/** Mounts the Three.js city once and streams view updates into it. */
export const CityMap = forwardRef<CityFx, Props>(function CityMap({ view, onCell, onHover, className }, ref) {
  const host = useRef<HTMLDivElement>(null);
  const city = useRef<City3D | null>(null);
  const latest = useRef({ view, onCell, onHover });
  latest.current = { view, onCell, onHover };

  useEffect(() => {
    let c: City3D | null = null;
    let cancelled = false;
    // Wait for the display font so sprite labels render in it.
    document.fonts.ready.then(() => {
      if (cancelled || !host.current) return;
      c = new City3D(host.current);
      c.onCell = (p) => latest.current.onCell?.(p);
      c.onHover = (p) => latest.current.onHover?.(p);
      c.setView(latest.current.view);
      city.current = c;
      if (import.meta.env.DEV) (window as unknown as { __city?: City3D }).__city = c;
    });
    return () => {
      cancelled = true;
      city.current = null;
      c?.destroy();
    };
  }, []);

  useEffect(() => {
    city.current?.setView(view);
  }, [view]);

  useImperativeHandle(
    ref,
    () => ({
      scan: (a, d) => city.current?.fxScan(a, d),
      beacon: (d) => city.current?.fxBeacon(d),
      chest: (a, r) => city.current?.fxChest(a, r),
      tackle: (a, w) => city.current?.fxTackle(a, w),
      decoy: (a, c) => city.current?.fxDecoy(a, c),
      sentHome: (f) => city.current?.fxSentHome(f),
      extract: (c) => city.current?.fxExtract(c),
    }),
    [],
  );

  return <div ref={host} className={`city ${className ?? ""}`} />;
});
