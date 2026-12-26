/**
 * Pre-fetch STM data from CKAN into src/data/, to be bundled by `npm run build`.
 * Run with: npm run build-stm-data
 *
 * This avoids a runtime dependency on CKAN, whose servers often time out.
 */
import { writeFileSync } from "node:fs";
import {
  CkanClient, HORARIOS_FILE, MIN_HORARIOS, MIN_LINEAS, MIN_PARADAS,
} from "../src/data/ckan-client.js";
import { HorarioStore } from "../src/data/horario-store.js";

const ATTEMPTS = 6;

function save(filename: string, data: string | Buffer, rows: number, minRows: number): void {
  if (rows < minRows) throw new Error(`${filename}: only ${rows} rows, expected at least ${minRows}`);
  writeFileSync(new URL(`../src/data/${filename}`, import.meta.url), data);
  console.log(`${filename}: ${rows} rows, ${Math.round(data.length / 1024)} KB`);
}

async function withRetries(name: string, fn: () => Promise<void>): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      console.error(`${name} failed (attempt ${attempt}/${ATTEMPTS}):`, err);
      if (attempt === ATTEMPTS) throw err;
      await new Promise((resolve) => setTimeout(resolve, attempt * 3000));
    }
  }
}

// Always hit CKAN: never reuse previously generated files or the disk cache
const client = new CkanClient({ skipLocalFiles: true });

await Promise.all([
  withRetries("paradas", async () => {
    const paradas = await client.getParadas();
    save("stm-paradas.json", JSON.stringify(paradas), paradas.length, MIN_PARADAS);
  }),
  withRetries("lineas", async () => {
    const lineas = await client.getLineas();
    save("stm-lineas.json", JSON.stringify(lineas), lineas.length, MIN_LINEAS);
  }),
  withRetries("horarios", async () => {
    const table = await client.downloadHorariosTable();
    save(HORARIOS_FILE, table, HorarioStore.fromBuffer(table).length, MIN_HORARIOS);
  }),
]);
