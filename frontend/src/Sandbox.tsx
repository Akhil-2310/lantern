// Dev-only: the 3D city on its own (open /#city).
import { CityMap } from "./components/CityMap";
export default function Sandbox() {
  return (
    <div style={{ position: "fixed", inset: 0 }}>
      <CityMap view={{ mode: "attract", units: [] }} />
    </div>
  );
}
