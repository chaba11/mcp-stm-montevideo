/**
 * HorarioStore — the ~1.9M-row schedule table, kept on disk instead of in RAM.
 *
 * As JS objects the table costs hundreds of MB. Every query only needs the rows of
 * one stop or one variant, so the table is written twice, grouped by each key, and
 * a lookup is a single contiguous read. Source order is preserved within a group.
 *
 * File layout (little endian):
 *   magic u32 | row count u32
 *   stop offsets u32[65537] | variant offsets u32[65537]   (row ranges per key)
 *   rows grouped by stop    | rows grouped by variant      (10 bytes each)
 */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { HorarioRow, TipoDiaValue } from "../types/horario.js";

const MAGIC = 0x314d5453; // "STM1"
const HEADER_BYTES = 8;
const ROW_BYTES = 10;
const MAX_KEYS = 65536; // stop and variant codes are stored as u16
const OFFSETS_BYTES = (MAX_KEYS + 1) * 4;
const ROWS_START = HEADER_BYTES + 2 * OFFSETS_BYTES;

// Byte offsets of each field within a row
const DIA = 0; // tipo_dia | dia_anterior << 4
const ORDINAL = 1;
const PARADA = 2;
const VARIANTE = 4;
const FRECUENCIA = 6;
const HORA = 8;

const DIA_ANTERIOR = ["N", "S", "*"] as const;
const COLUMNS = [
  "tipo_dia", "cod_variante", "frecuencia", "cod_ubic_parada", "ordinal", "hora", "dia_anterior",
] as const;

type ReadFn = (position: number, length: number) => Buffer;

export class HorarioStore {
  readonly length: number;

  private constructor(private readonly read: ReadFn, totalBytes: number) {
    const header = totalBytes >= HEADER_BYTES ? read(0, HEADER_BYTES) : null;
    if (!header || header.readUInt32LE(0) !== MAGIC) {
      throw new Error("Invalid schedule table: unrecognized format");
    }
    this.length = header.readUInt32LE(4);
    if (totalBytes !== ROWS_START + 2 * this.length * ROW_BYTES) {
      throw new Error("Invalid schedule table: truncated file");
    }
  }

  /** Open a table file. Rows stay on disk; only the ones a query needs are read. */
  static open(path: string): HorarioStore {
    const fd = openSync(path, "r");
    try {
      return new HorarioStore((position, length) => {
        const buf = Buffer.allocUnsafe(length);
        if (readSync(fd, buf, 0, length, position) !== length) {
          throw new Error(`Short read from schedule table ${path}`);
        }
        return buf;
      }, fstatSync(fd).size);
    } catch (err) {
      closeSync(fd);
      throw err;
    }
  }

  static fromBuffer(table: Buffer): HorarioStore {
    return new HorarioStore((pos, len) => table.subarray(pos, pos + len), table.length);
  }

  static fromRows(rows: HorarioRow[]): HorarioStore {
    const out = Buffer.alloc(rows.length * ROW_BYTES);
    rows.forEach((r, i) => {
      writeRow(
        out, i, r.tipo_dia, r.cod_variante, r.frecuencia, r.cod_ubic_parada, r.ordinal, r.hora,
        DIA_ANTERIOR.indexOf(r.dia_anterior)
      );
    });
    return HorarioStore.fromBuffer(buildTable(out));
  }

  /** All scheduled passes at a stop. */
  byParada(paradaId: number): HorarioRow[] {
    return this.lookup(paradaId, HEADER_BYTES, ROWS_START);
  }

  /** All scheduled passes of a route variant. */
  byVariante(codVariante: number): HorarioRow[] {
    return this.lookup(
      codVariante, HEADER_BYTES + OFFSETS_BYTES, ROWS_START + this.length * ROW_BYTES
    );
  }

  private lookup(key: number, offsetsStart: number, rowsStart: number): HorarioRow[] {
    // Keys come from user input: anything that isn't a valid code simply has no rows
    if (!Number.isInteger(key) || key < 0 || key >= MAX_KEYS) return [];
    const range = this.read(offsetsStart + key * 4, 8);
    const start = range.readUInt32LE(0);
    const count = range.readUInt32LE(4) - start;
    if (count === 0) return [];

    const buf = this.read(rowsStart + start * ROW_BYTES, count * ROW_BYTES);
    return Array.from({ length: count }, (_, i) => {
      const o = i * ROW_BYTES;
      const dia = buf[o + DIA];
      return {
        tipo_dia: (dia & 15) as TipoDiaValue,
        cod_variante: buf.readUInt16LE(o + VARIANTE),
        frecuencia: buf.readUInt16LE(o + FRECUENCIA),
        cod_ubic_parada: buf.readUInt16LE(o + PARADA),
        ordinal: buf[o + ORDINAL],
        hora: buf.readUInt16LE(o + HORA),
        dia_anterior: DIA_ANTERIOR[dia >> 4],
      };
    });
  }
}

/** Write one row, throwing rather than silently truncating an out-of-range value. */
function writeRow(
  out: Buffer, i: number, tipoDia: number, variante: number, frecuencia: number,
  parada: number, ordinal: number, hora: number, diaAnterior: number
): void {
  if (!(tipoDia >= 1 && tipoDia <= 3) || !(diaAnterior >= 0 && diaAnterior <= 2)) {
    throw new Error(`Invalid day type in schedule row ${i + 1}`);
  }
  const o = i * ROW_BYTES;
  out.writeUInt8(tipoDia | (diaAnterior << 4), o + DIA);
  // Buffer.write* throw ERR_OUT_OF_RANGE when the value doesn't fit
  out.writeUInt8(ordinal, o + ORDINAL);
  out.writeUInt16LE(parada, o + PARADA);
  out.writeUInt16LE(variante, o + VARIANTE);
  out.writeUInt16LE(frecuencia, o + FRECUENCIA);
  out.writeUInt16LE(hora, o + HORA);
}

/** Build the final table (offsets + both groupings) from rows in source order. */
function buildTable(rows: Buffer): Buffer {
  const count = rows.length / ROW_BYTES;
  const table = Buffer.alloc(ROWS_START + 2 * rows.length);
  table.writeUInt32LE(MAGIC, 0);
  table.writeUInt32LE(count, 4);

  [PARADA, VARIANTE].forEach((keyField, section) => {
    // Counting sort: stable, so source order survives within each group
    const offsets = new Uint32Array(MAX_KEYS + 1);
    for (let i = 0; i < count; i++) offsets[rows.readUInt16LE(i * ROW_BYTES + keyField) + 1]++;
    for (let k = 0; k < MAX_KEYS; k++) offsets[k + 1] += offsets[k];

    const offsetsStart = HEADER_BYTES + section * OFFSETS_BYTES;
    offsets.forEach((v, k) => table.writeUInt32LE(v, offsetsStart + k * 4));

    const rowsStart = ROWS_START + section * rows.length;
    for (let i = 0; i < count; i++) {
      const src = i * ROW_BYTES;
      const dest = offsets[rows.readUInt16LE(src + keyField)]++;
      rows.copy(table, rowsStart + dest * ROW_BYTES, src, src + ROW_BYTES);
    }
  });
  return table;
}

/**
 * Convert uptu_pasada_variante.csv straight into a schedule table, without creating
 * an object per row. Throws on malformed input instead of storing garbage.
 */
export function horariosCsvToTable(csv: Buffer): Buffer {
  const NEWLINE = 10;
  const hasBom = csv[0] === 0xef && csv[1] === 0xbb && csv[2] === 0xbf;
  let headerEnd = csv.indexOf(NEWLINE);
  if (headerEnd === -1) headerEnd = csv.length;
  const header = csv.toString("utf-8", hasBom ? 3 : 0, headerEnd).trim();
  if (!header) return buildTable(Buffer.alloc(0));

  const names = header.split(";").map((name) => name.trim());
  const fieldOf = names.map((name) => (COLUMNS as readonly string[]).indexOf(name));
  const missing = COLUMNS.filter((name) => !names.includes(name));
  if (missing.length > 0) {
    throw new Error(`Schedule CSV is missing columns: ${missing.join(", ")}`);
  }

  // Shortest possible row is "1;1;1;1;1;1;N" = 13 bytes. Untouched pages cost no RAM.
  const rows = Buffer.allocUnsafeSlow((Math.ceil(csv.length / 13) + 1) * ROW_BYTES);
  const values = new Array<number>(COLUMNS.length);
  let count = 0;

  for (let pos = headerEnd + 1; pos < csv.length; ) {
    let end = csv.indexOf(NEWLINE, pos);
    if (end === -1) end = csv.length;
    let stop = end;
    while (stop > pos && csv[stop - 1] <= 32) stop--; // trim \r and trailing spaces

    if (stop > pos) {
      let column = 0;
      let value = -1; // -1 = empty field
      for (let p = pos; p <= stop; p++) {
        const c = p < stop ? csv[p] : 59;
        if (c === 59) { // ";"
          if (value < 0) throw new Error(`Malformed schedule CSV at row ${count + 1}`);
          if (fieldOf[column] >= 0) values[fieldOf[column]] = value;
          column++;
          value = -1;
        } else if (COLUMNS[fieldOf[column]] === "dia_anterior") {
          value = DIA_ANTERIOR.indexOf(String.fromCharCode(c) as "N");
        } else if (c >= 48 && c <= 57) {
          value = Math.max(value, 0) * 10 + c - 48;
        } else {
          throw new Error(`Malformed schedule CSV at row ${count + 1}`);
        }
      }
      if (column !== names.length) throw new Error(`Malformed schedule CSV at row ${count + 1}`);
      const [tipoDia, variante, frecuencia, parada, ordinal, hora, diaAnterior] = values;
      writeRow(rows, count++, tipoDia, variante, frecuencia, parada, ordinal, hora, diaAnterior);
    }
    pos = end + 1;
  }
  return buildTable(rows.subarray(0, count * ROW_BYTES));
}
