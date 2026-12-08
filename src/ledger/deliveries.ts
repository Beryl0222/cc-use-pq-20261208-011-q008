import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, open, opendir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { hasCode, isDigest, RequestError } from "./contracts.js";
import { syncDirectory } from "./documents.js";
import type { Reference, RejectionCode } from "../register/intake.js";
import type { Role } from "../register/registry.js";
import type { Span } from "../tabular/csv.js";

export interface DeliveryManifest {
  schema: 1;
  id: string;
  registry: string;
  shift: string;
  area: string;
  columns: string[];
  bytes: number;
  digest: string;
  excerpts: number;
  admitted: number;
  rejected: number;
}

export interface ExcerptHeader {
  kind: "header";
  index: number;
  span: Span;
}

export interface ExcerptRecord {
  kind: "excerpt";
  index: number;
  span: Span;
  decision: "admitted" | "rejected";
  code?: RejectionCode;
  original: Reference;
}

export type DeliveryEntry = ExcerptHeader | ExcerptRecord;

export interface EntryPage {
  entries: DeliveryEntry[];
  next: number | null;
}

export interface Claim {
  seq: number;
  actor: string;
  role: Role;
  shift: string;
  at: string;
  columns: string[];
  delivery: string;
  excerpts: number;
}

export function referenceKey(reference: Reference): string {
  return `${reference.source}:${reference.digest}:${reference.index}`;
}

async function writeExclusive(path: string, content: string | Buffer): Promise<void> {
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export class Deliveries {
  private readonly committed: string;
  private readonly staging: string;
  private readonly claimsDir: string;
  private gate: Promise<void> = Promise.resolve();

  constructor(root: string, private readonly registry: string) {
    this.committed = join(root, "deliveries");
    this.staging = join(root, "delivering");
    this.claimsDir = join(this.committed, "claims");
  }

  async open(): Promise<void> {
    await mkdir(this.committed, { recursive: true });
    await mkdir(this.staging, { recursive: true });
    await mkdir(this.claimsDir, { recursive: true });
  }

  async publish(manifest: DeliveryManifest, artifact: Buffer, entries: DeliveryEntry[]): Promise<boolean> {
    if (!isDigest(manifest.id) || manifest.id !== manifest.digest) {
      throw new RequestError(400, "delivery_id", "交付编号无效");
    }
    return this.withLock(async () => {
      const stage = await mkdtemp(join(this.staging, "delivery-"));
      try {
        await writeExclusive(join(stage, "excerpt.csv"), artifact);
        await writeExclusive(join(stage, "index.ndjson"),
          entries.map(entry => JSON.stringify(entry) + "\n").join(""));
        await writeExclusive(join(stage, "manifest.json"), JSON.stringify(manifest) + "\n");
        await syncDirectory(stage);
        try {
          await rename(stage, join(this.committed, manifest.id));
        } catch (error) {
          if (!hasCode(error, "EEXIST") && !hasCode(error, "ENOTEMPTY")) throw error;
          const existing = await this.manifest(manifest.id);
          if (existing.digest !== manifest.digest || existing.bytes !== manifest.bytes ||
              existing.registry !== manifest.registry || existing.shift !== manifest.shift ||
              existing.columns.join(",") !== manifest.columns.join(",")) {
            throw new Error("已有交付与本次生成不一致");
          }
          return false;
        }
        await syncDirectory(this.committed);
        await syncDirectory(this.staging);
        return true;
      } finally {
        await rm(stage, { recursive: true, force: true });
      }
    });
  }

  async manifest(id: string): Promise<DeliveryManifest> {
    if (!isDigest(id)) throw new RequestError(400, "delivery_id", "交付编号无效");
    let raw: string;
    try {
      raw = await readFile(join(this.committed, id, "manifest.json"), "utf8");
    } catch (error) {
      if (!hasCode(error, "ENOENT")) throw error;
      throw new RequestError(404, "delivery_missing", "未找到已生成的交付");
    }
    const entry: DeliveryManifest = JSON.parse(raw);
    if (entry.schema !== 1 || entry.registry !== this.registry ||
        entry.id !== id || entry.digest !== id) {
      throw new Error("交付回执与归档身份不匹配");
    }
    return entry;
  }

  async *entries(id: string): AsyncIterableIterator<DeliveryEntry> {
    const input = createReadStream(join(this.committed, id, "index.ndjson"), { encoding: "utf8" });
    const lines = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) yield JSON.parse(line) as DeliveryEntry;
    } finally {
      lines.close();
      input.destroy();
    }
  }

  async entryPage(id: string, after: number, limit: number): Promise<EntryPage> {
    await this.manifest(id);
    const entries: DeliveryEntry[] = [];
    for await (const entry of this.entries(id)) {
      if (entry.index <= after) continue;
      if (entries.length === limit) return { entries, next: entries.at(-1)!.index };
      entries.push(entry);
    }
    return { entries, next: null };
  }

  async excerptBytes(id: string, index: number, expected?: Span): Promise<{ span: Span; bytes: Buffer }> {
    const manifest = await this.manifest(id);
    for await (const entry of this.entries(id)) {
      if (entry.index !== index) continue;
      const { span } = entry;
      if (expected && (span.start !== expected.start || span.end !== expected.end)) {
        throw new RequestError(409, "span_mismatch", "交付索引的字节范围与请求不符");
      }
      if (span.start < 0 || span.end > manifest.bytes || span.start >= span.end) {
        throw new Error("交付索引范围损坏");
      }
      return { span, bytes: await this.readSpan(id, span) };
    }
    throw new RequestError(404, "excerpt_missing", "没有对应的交付摘录记录");
  }

  async artifact(id: string): Promise<Buffer> {
    await this.manifest(id);
    const file = await open(join(this.committed, id, "excerpt.csv"), "r");
    try {
      const parts: Buffer[] = [];
      const buffer = Buffer.allocUnsafe(64 * 1024);
      let size = 0;
      for (;;) {
        const { bytesRead } = await file.read(buffer, 0, buffer.length, size);
        if (!bytesRead) break;
        size += bytesRead;
        if (size > 32 * 1024 * 1024) {
          throw new RequestError(422, "delivery_limit", "交付摘录超过允许容量");
        }
        parts.push(Buffer.from(buffer.subarray(0, bytesRead)));
      }
      return Buffer.concat(parts);
    } finally {
      await file.close();
    }
  }

  async claims(): Promise<Claim[]> {
    const names: string[] = [];
    const directory = await opendir(this.claimsDir);
    for await (const entry of directory) {
      if (entry.isFile() && /^\d{8}\.json$/.test(entry.name)) names.push(entry.name);
    }
    names.sort();
    const result: Claim[] = [];
    for (const name of names) {
      result.push(JSON.parse(await readFile(join(this.claimsDir, name), "utf8")) as Claim);
    }
    return result;
  }

  async registerClaim(input: Omit<Claim, "seq">): Promise<{ replay: boolean; deliveredKeys: string[] }> {
    return this.withLock(async () => {
      const all = await this.claims();
      const mine = all.filter(claim => claim.actor === input.actor && claim.shift === input.shift);
      const replay = mine.some(claim => claim.delivery === input.delivery);
      const keys = new Set<string>();
      for (const claim of mine) {
        for await (const entry of this.entries(claim.delivery)) {
          if (entry.kind === "excerpt") keys.add(referenceKey(entry.original));
        }
      }
      if (!replay) {
        const claim: Claim = { seq: all.length, ...input };
        const name = `${String(claim.seq).padStart(8, "0")}.json`;
        await writeExclusive(join(this.claimsDir, name), JSON.stringify(claim) + "\n");
        await syncDirectory(this.claimsDir);
      }
      return { replay, deliveredKeys: [...keys] };
    });
  }

  private async readSpan(id: string, span: Span): Promise<Buffer> {
    const file = await open(join(this.committed, id, "excerpt.csv"), "r");
    try {
      const bytes = Buffer.allocUnsafe(span.end - span.start);
      let offset = 0;
      while (offset < bytes.length) {
        const part = await file.read(bytes, offset, bytes.length - offset, span.start + offset);
        if (part.bytesRead === 0) throw new Error("交付长度与索引不符");
        offset += part.bytesRead;
      }
      return bytes;
    } finally {
      await file.close();
    }
  }

  private async withLock<T>(operation: () => Promise<T>): Promise<T> {
    const predecessor = this.gate;
    let release!: () => void;
    this.gate = new Promise(resolve => { release = resolve; });
    await predecessor;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}
