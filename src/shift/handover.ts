import { createHash } from "node:crypto";
import { RequestError } from "../ledger/contracts.js";
import type { IntakeLimits } from "../ledger/contracts.js";
import { referenceKey } from "../ledger/deliveries.js";
import type { DeliveryEntry, DeliveryManifest } from "../ledger/deliveries.js";
import type { Ledger } from "../ledger/receive.js";
import { HEADER } from "../register/intake.js";
import type { Role, Shift } from "../register/registry.js";
import { CsvParser } from "../tabular/csv.js";
import type { Span } from "../tabular/csv.js";
import { formatRecord } from "../tabular/format.js";

export interface ClaimRequest {
  actor: string;
  role: Role;
  at: string;
  columns: string[];
}

export interface ClaimResult {
  delivery: DeliveryManifest;
  replay: boolean;
  alreadyDelivered: number;
  newlyDelivered: number;
}

export interface DeliveryBudget {
  references: number;
  bytes: number;
}

const DEFAULT_BUDGET: Readonly<DeliveryBudget> = { references: 8192, bytes: 8 * 1024 * 1024 };
const VERIFY_WIDTHS: readonly number[] = [1, 4096];

export function checkColumns(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > HEADER.length ||
      new Set(value).size !== value.length ||
      value.some(column => typeof column !== "string" ||
        !(HEADER as readonly string[]).includes(column))) {
    throw new RequestError(400, "delivery_columns", "交付列应为表头列名的非空不重复子集");
  }
  return value as string[];
}

function columnIndexes(columns: string[]): number[] {
  return columns.map(column => {
    const index = (HEADER as readonly string[]).indexOf(column);
    if (index < 0) throw new RequestError(422, "delivery_columns", "交付登记的列不在表头中");
    return index;
  });
}

function parseRecord(bytes: Buffer, limits: IntakeLimits): string[] {
  const parser = new CsvParser({ recordBytes: limits.recordBytes, fields: limits.fields });
  const events = [...parser.push(bytes)];
  const fault = parser.finish();
  if (fault !== undefined || events.length !== 1 || events[0]!.kind !== "record") {
    throw new Error("归档记录字节无法复原为单条记录");
  }
  return events[0]!.fields;
}

interface BuiltDelivery {
  artifact: Buffer;
  entries: DeliveryEntry[];
  excerpts: number;
  admitted: number;
  rejected: number;
}

async function build(
  ledger: Ledger,
  shift: Shift,
  columns: string[],
  budget: DeliveryBudget,
): Promise<BuiltDelivery> {
  const indexes = columnIndexes(columns);
  const parts: Buffer[] = [];
  const entries: DeliveryEntry[] = [];
  let offset = 0;
  const push = (text: string): Span => {
    const bytes = Buffer.from(text);
    parts.push(bytes);
    const span = { start: offset, end: offset + bytes.length };
    offset += bytes.length;
    return span;
  };
  entries.push({ kind: "header", index: 1, span: push(formatRecord(columns)) });
  let index = 1;
  let admitted = 0;
  let rejected = 0;
  let references = 0;
  let referenceBytes = 0;
  for (const id of await ledger.documents.list()) {
    const manifest = await ledger.documents.manifest(id);
    if (manifest.status !== "indexed") continue;
    for await (const row of ledger.documents.rows(id)) {
      if (row.kind !== "admitted" && row.kind !== "rejected") continue;
      const scope = row.kind === "admitted" ? row.evidence.shift : row.shift;
      if (scope !== shift.id) continue;
      references++;
      referenceBytes += row.span.end - row.span.start;
      if (references > budget.references || referenceBytes > budget.bytes || offset > budget.bytes) {
        throw new RequestError(422, "delivery_limit", "交付范围超过单次生成容量");
      }
      const { bytes } = await ledger.documents.original(id, row.index, row.span);
      const fields = parseRecord(bytes, ledger.limits);
      const span = push(formatRecord(indexes.map(position => fields[position] ?? "")));
      index++;
      if (row.kind === "admitted") admitted++;
      else rejected++;
      entries.push({
        kind: "excerpt",
        index,
        span,
        decision: row.kind,
        ...(row.kind === "rejected" ? { code: row.code } : {}),
        original: { ...id, index: row.index, span: row.span },
      });
    }
  }
  return { artifact: Buffer.concat(parts), entries, excerpts: index - 1, admitted, rejected };
}

export async function claimDelivery(
  ledger: Ledger,
  shiftId: string,
  request: ClaimRequest,
  budget: DeliveryBudget = DEFAULT_BUDGET,
): Promise<ClaimResult> {
  const shift = ledger.registry.shift(shiftId);
  if (!shift) throw new RequestError(404, "shift_missing", "交班范围未登记");
  const columns = checkColumns(request.columns);
  const grant = ledger.registry.columnGrant(request.actor, request.role, shift.area, request.at);
  if (grant === undefined) {
    throw new RequestError(403, "delivery_denied", "该人员在所给时段没有此作业段的交付许可");
  }
  if (grant !== "all") {
    const outside = columns.filter(column => !grant.includes(column));
    if (outside.length) {
      throw new RequestError(403, "column_scope", `请求的列超出授权范围：${outside.join(",")}`);
    }
  }
  const built = await build(ledger, shift, columns, budget);
  const digest = createHash("sha256").update(built.artifact).digest("hex");
  const manifest: DeliveryManifest = {
    schema: 1,
    id: digest,
    registry: ledger.registry.fingerprint,
    shift: shift.id,
    area: shift.area,
    columns,
    bytes: built.artifact.length,
    digest,
    excerpts: built.excerpts,
    admitted: built.admitted,
    rejected: built.rejected,
  };
  await ledger.deliveries.publish(manifest, built.artifact, built.entries);
  const { replay, deliveredKeys } = await ledger.deliveries.registerClaim({
    actor: request.actor,
    role: request.role,
    shift: shift.id,
    at: request.at,
    columns,
    delivery: digest,
    excerpts: built.excerpts,
  });
  const delivered = new Set(deliveredKeys);
  let already = 0;
  for (const entry of built.entries) {
    if (entry.kind === "excerpt" && delivered.has(referenceKey(entry.original))) already++;
  }
  return {
    delivery: manifest,
    replay,
    alreadyDelivered: already,
    newlyDelivered: built.excerpts - already,
  };
}

function parseSpans(bytes: Buffer, width: number, limits: IntakeLimits): Span[] {
  const parser = new CsvParser({ recordBytes: limits.recordBytes, fields: limits.fields });
  const spans: Span[] = [];
  for (let at = 0; at < bytes.length; at += width) {
    for (const event of parser.push(bytes.subarray(at, Math.min(at + width, bytes.length)))) {
      if (event.kind !== "record") {
        throw new RequestError(422, "delivery_parse", "交付摘录包含无法解析的记录");
      }
      spans.push(event.span);
    }
  }
  if (parser.finish() !== undefined) {
    throw new RequestError(422, "delivery_parse", "交付摘录末尾不完整");
  }
  return spans;
}

export async function verifyDelivery(ledger: Ledger, id: string) {
  const manifest = await ledger.deliveries.manifest(id);
  if (manifest.registry !== ledger.registry.fingerprint) {
    throw new RequestError(422, "delivery_registry", "交付使用了另一份站点登记");
  }
  const artifact = await ledger.deliveries.artifact(id);
  const digest = createHash("sha256").update(artifact).digest("hex");
  if (artifact.length !== manifest.bytes || digest !== manifest.digest || manifest.id !== digest) {
    throw new RequestError(422, "delivery_content", "交付摘录的长度或摘要与登记不符");
  }
  const entries: DeliveryEntry[] = [];
  for await (const entry of ledger.deliveries.entries(id)) entries.push(entry);
  let covered = 0;
  for (const [position, entry] of entries.entries()) {
    if (entry.index !== position + 1 || entry.span.start !== covered ||
        entry.span.end <= entry.span.start || entry.span.end > artifact.length) {
      throw new RequestError(422, "delivery_index", "交付索引的范围不连续或越界");
    }
    covered = entry.span.end;
  }
  if (covered !== artifact.length || entries.length !== manifest.excerpts + 1) {
    throw new RequestError(422, "delivery_index", "交付索引与登记的摘录数量不符");
  }
  for (const width of VERIFY_WIDTHS) {
    const spans = parseSpans(artifact, width, ledger.limits);
    const matches = spans.length === entries.length && spans.every((span, position) =>
      span.start === entries[position]!.span.start && span.end === entries[position]!.span.end);
    if (!matches) {
      throw new RequestError(422, "delivery_parse", "交付摘录按不同分块复算不一致");
    }
  }
  const indexes = columnIndexes(manifest.columns);
  const originals = new Set<string>();
  for (const entry of entries) {
    const slice = artifact.subarray(entry.span.start, entry.span.end);
    if (entry.kind === "header") {
      if (!slice.equals(Buffer.from(formatRecord(manifest.columns)))) {
        throw new RequestError(422, "delivery_index", "交付表头与登记的列不符");
      }
      continue;
    }
    originals.add(referenceKey(entry.original));
    const { bytes } = await ledger.documents.original(
      entry.original, entry.original.index, entry.original.span);
    const fields = parseRecord(bytes, ledger.limits);
    const expected = Buffer.from(formatRecord(indexes.map(position => fields[position] ?? "")));
    if (!slice.equals(expected)) {
      throw new RequestError(422, "delivery_index", "交付摘录与原件记录不一致");
    }
  }
  return {
    verified: true,
    delivery: manifest.id,
    shift: manifest.shift,
    area: manifest.area,
    columns: manifest.columns,
    bytes: manifest.bytes,
    excerpts: manifest.excerpts,
    admitted: manifest.admitted,
    rejected: manifest.rejected,
    originals: originals.size,
    widths: [...VERIFY_WIDTHS],
  };
}
