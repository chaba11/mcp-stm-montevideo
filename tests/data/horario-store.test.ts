import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import AdmZip from "adm-zip";
import { build } from "esbuild";
import { HorarioStore, horariosCsvToTable } from "../../src/data/horario-store.js";
import { CkanClient, HORARIOS_FILE } from "../../src/data/ckan-client.js";
import { composeFetch, mockAnyPackageResponse, mockBinaryDownload } from "../helpers/mock-fetch.js";
import type { HorarioRow } from "../../src/types/horario.js";

const HEADER = "tipo_dia;cod_variante;frecuencia;cod_ubic_parada;ordinal;hora;dia_anterior";
const parse = (csv: string) => HorarioStore.fromBuffer(horariosCsvToTable(Buffer.from(csv)));
const row = (over: Partial<HorarioRow> = {}): HorarioRow => ({
  tipo_dia: 1, cod_variante: 52, frecuencia: 23580, cod_ubic_parada: 4836,
  ordinal: 129, hora: 2359, dia_anterior: "N", ...over,
});

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "stm-store-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("HorarioStore", () => {
  it("round-trips rows and keeps source order within each group", () => {
    const rows = [
      row({ hora: 900 }),
      row({ cod_ubic_parada: 7, dia_anterior: "*", tipo_dia: 3 }),
      row({ hora: 800, dia_anterior: "S", tipo_dia: 2 }),
      row({ cod_variante: 9, hora: 850 }),
    ];
    const store = HorarioStore.fromRows(rows);
    expect(store.length).toBe(4);
    expect(store.byParada(4836)).toEqual([rows[0], rows[2], rows[3]]);
    expect(store.byVariante(52)).toEqual([rows[0], rows[1], rows[2]]);
  });

  it("supports the first and last representable codes", () => {
    const rows = [row({ cod_ubic_parada: 0 }), row({ cod_ubic_parada: 65535 })];
    const store = HorarioStore.fromRows(rows);
    expect(store.byParada(0)).toEqual([rows[0]]);
    expect(store.byParada(65535)).toEqual([rows[1]]);
  });

  it("returns no rows for unknown or invalid codes", () => {
    const store = HorarioStore.fromRows([row()]);
    for (const id of [1, -1, 1.5, NaN, Infinity, 65536, 1e12]) {
      expect(store.byParada(id)).toEqual([]);
      expect(store.byVariante(id)).toEqual([]);
    }
  });

  it("refuses values that don't fit instead of truncating them", () => {
    expect(() => HorarioStore.fromRows([row({ cod_variante: 70000 })])).toThrow();
    expect(() => HorarioStore.fromRows([row({ ordinal: 256 })])).toThrow();
    expect(() => HorarioStore.fromRows([row({ tipo_dia: 4 as 1 })])).toThrow();
  });

  it("rejects foreign and truncated files", () => {
    const path = join(dir, "t.bin");
    const table = horariosCsvToTable(Buffer.from(`${HEADER}\n1;52;5000;1;1;500;N\n`));
    for (const bad of [Buffer.alloc(0), Buffer.from("[[1,2,3]]"), table.subarray(0, -1)]) {
      writeFileSync(path, bad);
      expect(() => HorarioStore.open(path)).toThrow("Invalid schedule table");
    }
  });
});

describe("horariosCsvToTable", () => {
  it("handles BOM, CRLF, blank lines and a missing final newline", () => {
    const store = parse(`\ufeff${HEADER}\r\n1;52;5000;1;1;500;N\r\n\r\n2;52;5000;1;2;501;*`);
    expect(store.byVariante(52).map((r) => [r.tipo_dia, r.hora, r.dia_anterior])).toEqual([
      [1, 500, "N"], [2, 501, "*"],
    ]);
  });

  it("maps columns by name, ignoring order", () => {
    const store = parse("hora;dia_anterior;ordinal;cod_ubic_parada;frecuencia;cod_variante;tipo_dia\n500;S;3;1;5000;52;2\n");
    expect(store.byParada(1)).toEqual([
      row({ hora: 500, dia_anterior: "S", ordinal: 3, cod_ubic_parada: 1, frecuencia: 5000, tipo_dia: 2 }),
    ]);
  });

  it("fits the shortest possible rows", () => {
    expect(parse(HEADER + "\n1;1;1;1;1;1;N".repeat(5000)).length).toBe(5000);
  });

  it.each([
    ["missing field", "1;52;5000;1;1;500"],
    ["empty field", "1;52;;1;1;500;N"],
    ["text in a number", "1;52;5000;x;1;500;N"],
    ["unknown day flag", "1;52;5000;1;1;500;Z"],
    ["extra field", "1;52;5000;1;1;500;N;9"],
  ])("throws on malformed rows: %s", (_name, line) => {
    expect(() => parse(`${HEADER}\n${line}\n`)).toThrow();
  });

  it("throws when a column is missing", () => {
    expect(() => parse("tipo_dia;hora\n1;500\n")).toThrow("missing columns");
  });
});

describe("schedule cache on disk", () => {
  const origXdg = process.env.XDG_CACHE_HOME;
  beforeEach(() => { process.env.XDG_CACHE_HOME = dir; });
  afterEach(() => {
    if (origXdg === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = origXdg;
  });

  function makeClient(rows: number) {
    const zip = new AdmZip();
    zip.addFile("uptu.csv", Buffer.from(HEADER + "\n1;52;5000;1;1;500;N".repeat(rows)));
    let downloads = 0;
    const fetchFn = composeFetch(
      (url) => { if (url.endsWith(".zip")) downloads++; return null as never; },
      mockAnyPackageResponse([{ id: "a", name: "h", format: "CSV", url: "https://x.uy/uptu_pasada_variante.zip" }]),
      mockBinaryDownload("uptu_pasada_variante.zip", zip.toBuffer())
    );
    const client = new CkanClient({ fetchFn, skipLocalFiles: true, skipDiskCache: false });
    return { client, downloads: () => downloads };
  }

  it("downloads once, then new processes open the cached file", async () => {
    expect((await makeClient(10_000).client.getHorarios()).length).toBe(10_000);
    const second = makeClient(10_000);
    expect((await second.client.getHorarios()).byParada(1).length).toBe(10_000);
    expect(second.downloads()).toBe(0);
    expect(readdirSync(join(dir, "mcp-stm-montevideo"))).toEqual([HORARIOS_FILE]); // no temp leftovers
  });

  it("removes the JSON schedule cached by older versions", async () => {
    const cacheDir = join(dir, "mcp-stm-montevideo");
    mkdirSync(cacheDir);
    for (const f of ["stm-horarios.json", "stm-horarios.meta.json", "stm-paradas.json"]) {
      writeFileSync(join(cacheDir, f), "[]");
    }
    await makeClient(10_000).client.getHorarios();
    expect(readdirSync(cacheDir).sort()).toEqual([HORARIOS_FILE, "stm-paradas.json"].sort());
  });

  it("re-downloads when the cached file is corrupt", async () => {
    mkdirSync(join(dir, "mcp-stm-montevideo"));
    writeFileSync(join(dir, "mcp-stm-montevideo", HORARIOS_FILE), "garbage");
    const { client, downloads } = makeClient(10_000);
    expect((await client.getHorarios()).length).toBe(10_000);
    expect(downloads()).toBe(1);
  });

  it("never caches a suspiciously small dataset", async () => {
    expect((await makeClient(3).client.getHorarios()).length).toBe(3);
    expect(readdirSync(join(dir, "mcp-stm-montevideo"))).toEqual([]);
  });
});

// Regression: the REST bundle (dist/api/index.js) never found dist/data/, so production
// ignored the data baked into the image and re-downloaded it from CKAN on every boot.
it.each(["dist/index.mjs", "dist/api/index.mjs"])("findDataFile finds dist/data from %s", async (out) => {
  const outfile = join(dir, out);
  await build({
    entryPoints: ["src/data/disk-cache.ts"], bundle: true, platform: "node", format: "esm", outfile,
  });
  mkdirSync(join(dir, "dist/data"));
  writeFileSync(join(dir, "dist/data/probe.json"), "ok");
  const { findDataFile } = await import(pathToFileURL(outfile).href);
  expect(readFileSync(findDataFile("probe.json"), "utf-8")).toBe("ok");
  expect(findDataFile("missing.json")).toBeNull();
});
