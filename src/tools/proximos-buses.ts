import * as z from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CkanClient } from "../data/ckan-client.js";
import type { GpsClient } from "../data/gps-client.js";
import type { HorarioStore } from "../data/horario-store.js";
import { withTimeout } from "../data/fetch-with-timeout.js";
import { getNextBuses } from "../data/schedule.js";
import { findNearestParadas } from "../geo/distance.js";
import { geocodeIntersection } from "../geo/geocode.js";
import { estimateEtaFromPositions } from "../geo/route-eta.js";
import { fuzzySearchParadas } from "../geo/search.js";
import type { Parada } from "../types/parada.js";
import type { LineaVariante } from "../types/linea.js";
import { log } from "../utils/log.js";

export interface ProximosBusesArgs {
  parada_id?: number;
  calle1?: string;
  calle2?: string;
  linea?: string;
  cantidad?: number;
}

export interface ProximoBusResult {
  linea: string;
  variante: number;
  destino: string;
  horario_estimado: string;
  minutos_restantes: number;
  parada_nombre: string;
  fuente: "tiempo_real" | "gps_estimado" | "horario_planificado";
}

export interface ToolResponse {
  content: Array<{ type: "text"; text: string }>;
}

/** Total time to spend on real-time data before answering with the schedule instead */
const REALTIME_BUDGET_MS = 6000;

const INPUT_SCHEMA = {
  parada_id: z
    .number()
    .optional()
    .describe("ID de la parada obtenido de buscar_parada"),
  calle1: z
    .string()
    .optional()
    .describe("Calle o avenida para buscar la parada automáticamente"),
  calle2: z.string().optional().describe("Calle de intersección"),
  linea: z
    .string()
    .optional()
    .describe("Número de línea a filtrar (ej: 181, D10)"),
  cantidad: z
    .number()
    .optional()
    .default(5)
    .describe("Cantidad de próximos buses a mostrar (por defecto: 5)"),
};

function textResponse(text: string): ToolResponse {
  return { content: [{ type: "text", text }] };
}

async function resolveParadaId(
  calle1: string,
  calle2: string | undefined,
  paradas: Parada[],
  linea?: string
): Promise<{ id: number; nombre: string } | null> {
  // When a line is known, prefer stops on that line for better precision.
  // This also helps when encoding corruption breaks intersection search on the full dataset,
  // since the smaller filtered set may match differently.
  const lineParadas = linea ? paradas.filter((p) => p.linea === linea) : [];
  const primaryPool = lineParadas.length > 0 ? lineParadas : paradas;

  if (calle2) {
    // Try against line-specific stops first, then fall back to all stops
    const point =
      (await geocodeIntersection(calle1, calle2, primaryPool)) ??
      (lineParadas.length > 0 ? await geocodeIntersection(calle1, calle2, paradas) : null);
    if (!point) return null;
    const nearest = findNearestParadas(point.lat, point.lon, primaryPool, 500, 1);
    if (nearest.length === 0) return null;
    const p = nearest[0];
    return { id: p.id, nombre: `${p.calle}${p.esquina ? " y " + p.esquina : ""}` };
  }

  const matches = fuzzySearchParadas(calle1, primaryPool);
  if (matches.length === 0) return null;
  const best = matches[0];
  return { id: best.id, nombre: `${best.calle}${best.esquina ? " y " + best.esquina : ""}` };
}

/**
 * Next arrivals from the real-time API: its own predictions when it has any, otherwise
 * our estimate from the current bus positions. Empty when neither yields a result.
 */
async function getRealtimeBuses(
  gps: GpsClient,
  paradaId: number,
  paradaNombre: string,
  lines: string[],
  cantidad: number,
  now: Date,
  data: { paradas: Parada[]; horarios: HorarioStore; lineas: LineaVariante[] }
): Promise<ProximoBusResult[]> {
  const toOutput = (
    buses: Array<{ linea: string; destino: string; eta_segundos: number }>,
    fuente: ProximoBusResult["fuente"]
  ): ProximoBusResult[] =>
    [...buses]
      .sort((a, b) => a.eta_segundos - b.eta_segundos)
      .slice(0, cantidad)
      .map((b) => ({
        linea: b.linea,
        variante: 0,
        destino: b.destino,
        horario_estimado: new Date(now.getTime() + b.eta_segundos * 1000).toLocaleTimeString(
          "en-GB",
          { timeZone: "America/Montevideo", hour: "2-digit", minute: "2-digit" }
        ),
        minutos_restantes: Math.round(b.eta_segundos / 60),
        parada_nombre: paradaNombre,
        fuente,
      }));

  // CKAN and the real-time API share the same stop IDs
  const upcoming = await gps.fetchUpcomingBuses(paradaId, lines, cantidad);
  if (upcoming.buses?.length) return toOutput(upcoming.buses, "tiempo_real");

  // One request for all lines: opening connections to this API is what takes seconds
  const { positions = [] } = await gps.fetchBusPositions(lines.join(","));
  const estimates = lines.flatMap((line) => {
    const linePositions = positions.filter((p) => p.linea === line);
    if (linePositions.length === 0) return [];
    const variantes = new Set(
      data.lineas.filter((l) => l.descLinea === line).map((l) => l.codVariante)
    );
    const routeParadas = data.paradas.filter((p) => variantes.has(p.variante));
    return estimateEtaFromPositions(paradaId, linePositions, routeParadas, line, now, data.horarios);
  });
  return toOutput(estimates, "gps_estimado");
}

/**
 * Core handler for proximos_buses — exported for direct unit testing.
 */
export async function proximosBusesHandler(
  args: ProximosBusesArgs,
  client: CkanClient,
  gps?: GpsClient | null,
  now?: Date
): Promise<ToolResponse> {
  const { parada_id, calle1, calle2, cantidad = 5 } = args;
  const linea = args.linea?.trim().toUpperCase() || undefined;
  const currentTime = now ?? new Date();

  // Early exit for missing input
  if (parada_id === undefined && !calle1) {
    return textResponse(
      "Proporciona un parada_id o una dirección (calle1 y opcionalmente calle2)."
    );
  }

  // Load all datasets in parallel upfront — avoids sequential waterfall
  let paradas, horarios, lineas;
  try {
    [paradas, horarios, lineas] = await Promise.all([
      client.getParadas(),
      client.getHorarios(),
      client.getLineas(),
    ]);
  } catch (err) {
    return textResponse(
      `Error al cargar datos del STM: ${err instanceof Error ? err.message : "Error desconocido"}.`
    );
  }

  let paradaId: number;
  let paradaNombre: string;

  if (parada_id !== undefined) {
    paradaId = parada_id;
    paradaNombre = `Parada ${paradaId}`;
  } else {
    const resolved = await resolveParadaId(calle1!, calle2, paradas, linea);
    if (!resolved) {
      return textResponse(
        `No se encontró ninguna parada en "${calle1}${calle2 ? " y " + calle2 : ""}".`
      );
    }
    paradaId = resolved.id;
    paradaNombre = resolved.nombre;
  }

  if (gps) {
    try {
      const variantesAtStop = new Set(horarios.byParada(paradaId).map((h) => h.cod_variante));
      const lines = linea
        ? [linea]
        : [...new Set(lineas.filter((l) => variantesAtStop.has(l.codVariante)).map((l) => l.descLinea))];

      if (lines.length > 0) {
        const buses = await withTimeout(
          getRealtimeBuses(gps, paradaId, paradaNombre, lines, cantidad, currentTime, {
            paradas, horarios, lineas,
          }),
          REALTIME_BUDGET_MS,
          "real-time API"
        );
        if (buses.length > 0) return textResponse(JSON.stringify(buses, null, 2));
      }
    } catch (err) {
      log.warn("Real-time data unavailable, using schedule:", err instanceof Error ? err.message : err);
    }
  }

  // Static schedule fallback
  const result = getNextBuses(
    { paradaId, linea, count: cantidad, now: currentTime },
    horarios,
    lineas
  );

  if (result.buses.length === 0) {
    return textResponse(
      `No se encontraron horarios para la parada ${paradaId}${linea ? ` (línea ${linea})` : ""}.`
    );
  }

  const output: ProximoBusResult[] = result.buses.map((b) => ({
    linea: b.linea,
    variante: b.variante,
    destino: b.destino,
    horario_estimado: b.horario_estimado,
    minutos_restantes: b.minutos_restantes,
    parada_nombre: paradaNombre,
    fuente: "horario_planificado" as const,
  }));

  if (result.isNextDay) {
    return textResponse(
      `No hay más buses hoy para la parada ${paradaId}. Primeros buses de mañana:\n` +
        JSON.stringify(output, null, 2)
    );
  }

  return textResponse(JSON.stringify(output, null, 2));
}

export function registerProximosBuses(
  server: McpServer,
  client: CkanClient,
  gps?: GpsClient
): void {
  server.registerTool(
    "proximos_buses",
    {
      description:
        "Consulta los próximos ómnibus que pasan por una parada del STM en Montevideo. " +
        "Proporciona parada_id (obtenido de buscar_parada) o una dirección (calle1 y opcionalmente calle2). " +
        "Opcionalmente filtra por número de línea. " +
        "Si hay credenciales API disponibles, usa datos en tiempo real; sino, usa horarios planificados.",
      inputSchema: INPUT_SCHEMA,
    },
    (args) => proximosBusesHandler(args as ProximosBusesArgs, client, gps)
  );
}
