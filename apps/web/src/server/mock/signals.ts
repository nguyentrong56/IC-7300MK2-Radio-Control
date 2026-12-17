// Simulated band activity for the mock radio, so the S-meter and squelch do
// something believable while you tune around.

export interface Station {
  hz: number;
  dbm: number;
  width_hz: number;
  what: string;
}

export const STATIONS: Station[] = [
  // FT8 activity on the usual frequencies
  { hz: 1841500, dbm: -96, width_hz: 3000, what: "FT8" },
  { hz: 3574500, dbm: -88, width_hz: 3000, what: "FT8" },
  { hz: 5358500, dbm: -97, width_hz: 3000, what: "FT8" },
  { hz: 7075500, dbm: -78, width_hz: 3000, what: "FT8" },
  { hz: 10137500, dbm: -90, width_hz: 3000, what: "FT8" },
  { hz: 14075500, dbm: -75, width_hz: 3000, what: "FT8" },
  { hz: 18101500, dbm: -92, width_hz: 3000, what: "FT8" },
  { hz: 21075500, dbm: -84, width_hz: 3000, what: "FT8" },
  { hz: 24916500, dbm: -98, width_hz: 3000, what: "FT8" },
  { hz: 28075500, dbm: -89, width_hz: 3000, what: "FT8" },
  { hz: 50314500, dbm: -101, width_hz: 3000, what: "FT8" },
  // Voice
  { hz: 3850000, dbm: -68, width_hz: 2700, what: "SSB net" },
  { hz: 7185000, dbm: -62, width_hz: 2700, what: "SSB net" },
  { hz: 14200000, dbm: -70, width_hz: 2700, what: "SSB QSO" },
  { hz: 14250000, dbm: -81, width_hz: 2700, what: "SSB QSO" },
  { hz: 21300000, dbm: -86, width_hz: 2700, what: "SSB QSO" },
  // CW
  { hz: 7030000, dbm: -82, width_hz: 200, what: "CW" },
  { hz: 14025000, dbm: -84, width_hz: 200, what: "CW" },
  // Time signals
  { hz: 2500000, dbm: -80, width_hz: 6000, what: "WWV" },
  { hz: 5000000, dbm: -74, width_hz: 6000, what: "WWV" },
  { hz: 10000000, dbm: -69, width_hz: 6000, what: "WWV" },
  { hz: 15000000, dbm: -77, width_hz: 6000, what: "WWV" },
  { hz: 20000000, dbm: -92, width_hz: 6000, what: "WWV" },
];

/** Band noise in dBm: low bands are noisier. */
export function noiseFloorDbm(hz: number): number {
  if (hz < 2.5e6) return -96;
  if (hz < 5e6) return -101;
  if (hz < 8e6) return -106;
  if (hz < 15e6) return -112;
  if (hz < 22e6) return -117;
  if (hz < 30e6) return -121;
  return -124;
}

/** Strongest station inside the receive passband, or null. */
export function stationInPassband(hz: number, bandwidthHz: number): Station | null {
  let best: Station | null = null;
  for (const s of STATIONS) {
    if (Math.abs(s.hz - hz) <= bandwidthHz / 2 + s.width_hz / 2 && (!best || s.dbm > best.dbm)) best = s;
  }
  return best;
}

/**
 * SWR of the simulated antenna without the tuner: good near the middle of a
 * band, worse towards the edges, poor on 160 m and 6 m and outside the bands.
 */
export function antennaSwr(hz: number, txRanges: { min_hz: number; max_hz: number; label?: string }[]): number {
  const band = txRanges.find((r) => hz >= r.min_hz && hz <= r.max_hz);
  if (!band) return 6.0;
  const centre = (band.min_hz + band.max_hz) / 2;
  const half = (band.max_hz - band.min_hz) / 2;
  const off = Math.abs(hz - centre) / half; // 0 at centre, 1 at the edges
  let swr = 1.25 + off * 1.3;
  if (band.label === "160 m") swr += 1.6;
  if (band.label === "6 m") swr += 0.9;
  return Math.round(swr * 100) / 100;
}
