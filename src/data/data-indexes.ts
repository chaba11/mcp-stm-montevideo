/**
 * DataIndexes — singleton that lazily builds and caches lookup indexes
 * for paradas and lineas data. Uses reference equality to detect
 * when CkanClient cache expires and data arrays change → auto-rebuild.
 */
import type { Parada } from "../types/parada.js";
import type { LineaVariante } from "../types/linea.js";
import { buildSpatialGrid, type SpatialGrid } from "../geo/spatial-grid.js";
import { fastDistMeters } from "../geo/distance.js";
import { log } from "../utils/log.js";

export const MAX_CONSECUTIVE_GAP_M = 2500;
export const MIN_STOPS_PER_VARIANT = 2;
export const GHOST_STOP_IDS = new Set([6806]);
export const BLOCKED_LINE_PREFIXES = ["BT"];
export const BLOCKED_LINE_NAMES = ["M-A"];

function isBlockedLine(linea: string): boolean {
  if (BLOCKED_LINE_NAMES.includes(linea)) return true;
  return BLOCKED_LINE_PREFIXES.some((prefix) => linea.startsWith(prefix));
}

/**
 * Filter variants through multiple phases:
 * Phase 0: Remove ghost stops. If a variant's first stop was ghost → remove entire variant.
 * Phase 1: Remove variants by line name blocklist (BT*, M-A).
 * Phase 2: Remove variants with <2 stops.
 * Phase 3: Remove variants with consecutive gap >2500m (exempt SD lines).
 * Mutates the map in place. Returns count of removed variants.
 */
export function filterSuspiciousVariants(
  map: Map<number, Parada[]>,
  maxGapMeters = MAX_CONSECUTIVE_GAP_M,
  minStops = MIN_STOPS_PER_VARIANT
): number {
  let removed = 0;

  // Phase 0: Ghost stops
  for (const [codVariante, stops] of map) {
    if (stops.length > 0 && GHOST_STOP_IDS.has(stops[0].id)) {
      log.warn(`Variant ${codVariante} (${stops[0].linea}): removed (origin is ghost stop ${stops[0].id})`);
      map.delete(codVariante);
      removed++;
      continue;
    }
    // Remove ghost stops from mid-route
    const filtered = stops.filter((s) => !GHOST_STOP_IDS.has(s.id));
    if (filtered.length !== stops.length) {
      log.warn(`Variant ${codVariante}: removed ${stops.length - filtered.length} ghost stop(s)`);
      map.set(codVariante, filtered);
    }
  }

  // Phase 1: Line name blocklist
  for (const [codVariante, stops] of map) {
    if (stops.length > 0 && isBlockedLine(stops[0].linea)) {
      log.warn(`Variant ${codVariante} (${stops[0].linea}): removed (blocked line)`);
      map.delete(codVariante);
      removed++;
    }
  }

  // Phase 2: Too few stops
  for (const [codVariante, stops] of map) {
    if (stops.length < minStops) {
      log.warn(`Variant ${codVariante}: removed (only ${stops.length} stop(s))`);
      map.delete(codVariante);
      removed++;
    }
  }

  // Phase 3: Consecutive gap filter (exempt SD lines)
  for (const [codVariante, stops] of map) {
    const linea = stops[0]?.linea ?? "";
    if (linea.includes("SD")) continue; // semidirecto — legitimately skips stops

    let suspicious = false;
    for (let i = 1; i < stops.length; i++) {
      const gap = fastDistMeters(stops[i - 1].lat, stops[i - 1].lng, stops[i].lat, stops[i].lng);
      if (gap > maxGapMeters) {
        log.warn(`Variant ${codVariante} (${linea}): ${Math.round(gap)}m gap between stops ${stops[i - 1].id}→${stops[i].id}, removed`);
        suspicious = true;
        break;
      }
    }
    if (suspicious) {
      map.delete(codVariante);
      removed++;
    }
  }

  return removed;
}

// --- LookupMaps (used by como-llegar) ---
export interface LookupMaps {
  variantesByParadaId: Map<number, Set<number>>;
  paradasByVariante: Map<number, Parada[]>;
  paradaForVariante: Map<string, Parada>; // `${id}:${variante}` → Parada
  lineasMap: Map<number, LineaVariante>;
}

class DataIndexes {
  // Spatial grid for paradas
  private _paradasGrid: SpatialGrid | null = null;
  private _paradasRef: Parada[] | null = null;

  // Parada indexes
  private _paradasByVariante: Map<number, Parada[]> | null = null;
  private _paradasByVarianteRef: Parada[] | null = null;

  // como-llegar lookup maps
  private _lookupMaps: LookupMaps | null = null;
  private _lookupMapsParadasRef: Parada[] | null = null;
  private _lookupMapsLineasRef: LineaVariante[] | null = null;

  // --- Staleness check helpers ---

  private ensureParadasByVariante(paradas: Parada[]): void {
    if (this._paradasByVarianteRef === paradas) return;
    this._paradasByVarianteRef = paradas;

    const map = new Map<number, Parada[]>();
    for (const p of paradas) {
      let arr = map.get(p.variante);
      if (!arr) {
        arr = [];
        map.set(p.variante, arr);
      }
      arr.push(p);
    }
    // Sort each variant's stops by ordinal
    for (const stops of map.values()) {
      stops.sort((a, b) => a.ordinal - b.ordinal);
    }
    filterSuspiciousVariants(map);
    this._paradasByVariante = map;
  }

  private ensureParadasGrid(paradas: Parada[]): void {
    if (this._paradasRef === paradas) return;
    this._paradasRef = paradas;
    this._paradasGrid = buildSpatialGrid(paradas);
  }

  private ensureLookupMaps(paradas: Parada[], lineas: LineaVariante[]): void {
    if (this._lookupMapsParadasRef === paradas && this._lookupMapsLineasRef === lineas) return;
    this._lookupMapsParadasRef = paradas;
    this._lookupMapsLineasRef = lineas;

    // Reuse paradasByVariante if already built for same data
    this.ensureParadasByVariante(paradas);

    const variantesByParadaId = new Map<number, Set<number>>();
    const paradaForVariante = new Map<string, Parada>();

    for (const p of paradas) {
      let set = variantesByParadaId.get(p.id);
      if (!set) {
        set = new Set();
        variantesByParadaId.set(p.id, set);
      }
      set.add(p.variante);
      paradaForVariante.set(`${p.id}:${p.variante}`, p);
    }

    const lineasMap = new Map<number, LineaVariante>();
    for (const lv of lineas) lineasMap.set(lv.codVariante, lv);

    this._lookupMaps = {
      variantesByParadaId,
      paradasByVariante: this._paradasByVariante!,
      paradaForVariante,
      lineasMap,
    };
  }

  // --- Public API ---

  getParadasByVariante(codVariante: number, paradas: Parada[]): Parada[] {
    this.ensureParadasByVariante(paradas);
    return this._paradasByVariante!.get(codVariante) ?? [];
  }

  getParadasGrid(paradas: Parada[]): SpatialGrid {
    this.ensureParadasGrid(paradas);
    return this._paradasGrid!;
  }

  getLookupMaps(paradas: Parada[], lineas: LineaVariante[]): LookupMaps {
    this.ensureLookupMaps(paradas, lineas);
    return this._lookupMaps!;
  }
}

let _instance: DataIndexes | null = null;

export function getDataIndexes(): DataIndexes {
  if (!_instance) _instance = new DataIndexes();
  return _instance;
}

/** Reset singleton (for testing). */
export function _resetDataIndexes(): void {
  _instance = null;
}
