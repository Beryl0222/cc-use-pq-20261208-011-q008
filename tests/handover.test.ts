import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { RequestError } from "../src/ledger/contracts.js";
import type { DeliveryEntry, ExcerptRecord } from "../src/ledger/deliveries.js";
import { Ledger } from "../src/ledger/receive.js";
import { HEADER } from "../src/register/intake.js";
import { claimDelivery, verifyDelivery } from "../src/shift/handover.js";
import type { ClaimRequest } from "../src/shift/handover.js";
import { formatRecord } from "../src/tabular/format.js";
import { chunks, csv, csvHeader, csvRow, everyByte, fields, fixtures, newLedger, parseOne } from "./support.js";

const AT = "2026-11-30T09:00:00.000Z";
const LATE = "2026-12-01T12:00:00.000Z";

function requestCode(code: string) {
  return (error: unknown) => error instanceof RequestError && error.code === code;
}

async function entriesOf(ledger: Ledger, id: string): Promise<DeliveryEntry[]> {
  const entries: DeliveryEntry[] = [];
  for await (const entry of ledger.deliveries.entries(id)) entries.push(entry);
  return entries;
}

function excerpts(entries: DeliveryEntry[]): ExcerptRecord[] {
  return entries.filter((entry): entry is ExcerptRecord => entry.kind === "excerpt");
}

test("按授权生成摘录，出处可核验且不含范围外记录", async t => {
  const { ledger } = await newLedger(t);
  const data = await fixtures();
  await ledger.ingest("field", chunks(data.field, everyByte(data.field)));
  await ledger.ingest("desk", chunks(data.desk));
  await ledger.ingest("annex", chunks(csv([fields(0, { id: "AX-1", shift: "annex", ticket: "TX" })])));
  await ledger.ingest("copies",
    chunks(csv([fields(0, { id: "NT-1", shift: "night", at: "2026-11-30T16:01:00.000Z" })])));

  const columns = ["evidence", "observed_at", "note"];
  const result = await claimDelivery(ledger, "day",
    { actor: "ren", role: "reviewer", at: AT, columns });
  assert.equal(result.replay, false);
  assert.equal(result.delivery.excerpts, 5);
  assert.equal(result.delivery.admitted, 5);
  assert.equal(result.delivery.rejected, 0);
  assert.equal(result.alreadyDelivered, 0);
  assert.equal(result.newlyDelivered, 5);
  assert.equal(result.delivery.shift, "day");
  assert.equal(result.delivery.area, "yard");
  assert.deepEqual(result.delivery.columns, columns);

  const artifact = await ledger.deliveries.artifact(result.delivery.id);
  assert.equal(artifact.length, result.delivery.bytes);
  assert.equal(createHash("sha256").update(artifact).digest("hex"), result.delivery.id);

  // 范围外的记录与未授权的列不进入交付
  assert.ok(!artifact.includes("AX-1"));
  assert.ok(!artifact.includes("NT-1"));
  assert.ok(!artifact.includes("recorder"));
  assert.ok(!artifact.includes("observer"));

  const entries = await entriesOf(ledger, result.delivery.id);
  assert.equal(entries.length, 6);
  assert.deepEqual(entries[0], {
    kind: "header", index: 1,
    span: { start: 0, end: Buffer.byteLength(formatRecord(columns)) },
  });
  assert.equal(
    artifact.subarray(entries[0]!.span.start, entries[0]!.span.end).toString(),
    formatRecord(columns));

  // 每条摘录都能对照原件的同一记录、同一字节范围核验
  const indexes = columns.map(column => (HEADER as readonly string[]).indexOf(column));
  for (const [position, entry] of excerpts(entries).entries()) {
    assert.equal(entry.index, position + 2);
    const original = await ledger.documents.original(
      entry.original, entry.original.index, entry.original.span);
    const expected = formatRecord(indexes.map(place => parseOne(original.bytes)[place] ?? ""));
    assert.equal(artifact.subarray(entry.span.start, entry.span.end).toString(), expected);
  }

  // 跨行、引号与中文备注在摘录中完整保留
  const lift = excerpts(entries).find(entry =>
    entry.original.source === "field" && entry.original.index === 2)!;
  const text = artifact.subarray(lift.span.start, lift.span.end).toString();
  assert.ok(text.startsWith("E17-L,2026-11-30T08:01:00.000Z,"));
  assert.ok(text.includes('"构件「甲」, 编号复核\r\n备注含 ""双引号"" 和 🧾"'));

  // 摘录的字节范围可独立核对
  const piece = await ledger.deliveries.excerptBytes(result.delivery.id, lift.index, lift.span);
  assert.deepEqual(piece.bytes, artifact.subarray(lift.span.start, lift.span.end));
  await assert.rejects(
    ledger.deliveries.excerptBytes(result.delivery.id, lift.index,
      { start: lift.span.start, end: lift.span.end - 1 }),
    requestCode("span_mismatch"));
  await assert.rejects(ledger.deliveries.excerptBytes(result.delivery.id, 99),
    requestCode("excerpt_missing"));
  await assert.rejects(ledger.deliveries.manifest("0".repeat(63) + "g"),
    requestCode("delivery_id"));
  await assert.rejects(ledger.deliveries.manifest("0".repeat(64)),
    requestCode("delivery_missing"));
});

test("列与时段越权给出清楚结果，不留领取记录", async t => {
  const { ledger } = await newLedger(t);
  await ledger.ingest("field", chunks(csv([fields(0)])));
  const claim = (override: Partial<Parameters<typeof claimDelivery>[2]>) =>
    claimDelivery(ledger, "day",
      { actor: "ren", role: "reviewer", at: AT, columns: ["note"], ...override });

  await assert.rejects(claim({ columns: ["evidence", "actor"] }), requestCode("column_scope"));
  await assert.rejects(claim({ columns: ["role"] }), requestCode("column_scope"));
  await assert.rejects(claim({ columns: ["bogus"] }), requestCode("delivery_columns"));
  await assert.rejects(claim({ columns: [] }), requestCode("delivery_columns"));
  await assert.rejects(claim({ columns: ["note", "note"] }), requestCode("delivery_columns"));
  await assert.rejects(claim({ at: LATE }), requestCode("delivery_denied"));
  await assert.rejects(claim({ actor: "mallory" }), requestCode("delivery_denied"));
  await assert.rejects(claim({ role: "recorder" }), requestCode("delivery_denied"));
  await assert.rejects(
    claimDelivery(ledger, "annex", { actor: "ren", role: "reviewer", at: AT, columns: ["note"] }),
    requestCode("delivery_denied"));
  await assert.rejects(
    claimDelivery(ledger, "missing", { actor: "ren", role: "reviewer", at: AT, columns: ["note"] }),
    requestCode("shift_missing"));
  assert.equal((await ledger.deliveries.claims()).length, 0);

  // 许可未登记列范围的人员不受列限制
  const wide = await claimDelivery(ledger, "day",
    { actor: "qiao", role: "inspector", at: AT, columns: ["actor", "role", "note"] });
  assert.equal(wide.delivery.excerpts, 1);
  assert.equal((await ledger.deliveries.claims()).length, 1);
});

test("重复领取返回原交付，新材料到达后区分已得与可领", async t => {
  const { ledger, root, registry } = await newLedger(t);
  await ledger.ingest("field", chunks(csv([fields(0), fields(1)])));
  const request: ClaimRequest = { actor: "qiao", role: "inspector", at: AT, columns: ["evidence", "note"] };

  const first = await claimDelivery(ledger, "day", { ...request });
  assert.equal(first.replay, false);
  assert.equal(first.delivery.excerpts, 2);
  const again = await claimDelivery(ledger, "day", { ...request });
  assert.equal(again.replay, true);
  assert.equal(again.delivery.id, first.delivery.id);
  assert.equal(again.alreadyDelivered, 2);
  assert.equal(again.newlyDelivered, 0);

  await ledger.ingest("desk", chunks(csv([fields(2), fields(3)])));
  const grown = await claimDelivery(ledger, "day", { ...request });
  assert.equal(grown.replay, false);
  assert.notEqual(grown.delivery.id, first.delivery.id);
  assert.equal(grown.delivery.excerpts, 4);
  assert.equal(grown.alreadyDelivered, 2);
  assert.equal(grown.newlyDelivered, 2);

  // 另一小组领取相同范围得到同一交付，但已得范围独立计算
  const other = await claimDelivery(ledger, "day",
    { actor: "ren", role: "reviewer", at: AT, columns: ["evidence", "note"] });
  assert.equal(other.delivery.id, grown.delivery.id);
  assert.equal(other.replay, false);
  assert.equal(other.alreadyDelivered, 0);
  assert.equal(other.newlyDelivered, 4);

  const claims = await ledger.deliveries.claims();
  assert.deepEqual(claims.map(claim => [claim.actor, claim.seq, claim.excerpts]), [
    ["qiao", 0, 2], ["qiao", 1, 4], ["ren", 2, 4],
  ]);

  // 重启后领取记录与交付仍然有效
  const replacement = new Ledger(registry, root);
  await replacement.initialize();
  const resumed = await claimDelivery(replacement, "day", { ...request });
  assert.equal(resumed.replay, true);
  assert.equal(resumed.delivery.id, grown.delivery.id);
  assert.equal(resumed.alreadyDelivered, 4);
  assert.equal(resumed.newlyDelivered, 0);
});

test("权限变化后旧凭证清楚拒绝，当前许可人员仍可追查真正位置", async t => {
  const { ledger } = await newLedger(t);
  await ledger.ingest("field", chunks(csv([fields(0)])));
  const columns = ["evidence", "note"];

  const claim = await claimDelivery(ledger, "day",
    { actor: "lin", role: "recorder", at: AT, columns });
  assert.equal(claim.delivery.excerpts, 1);

  // 许可时段已过的旧凭证重试得到明确拒绝
  await assert.rejects(
    claimDelivery(ledger, "day", { actor: "lin", role: "recorder", at: LATE, columns }),
    requestCode("delivery_denied"));

  // 交付仍在，持有当前许可的人员可生成同一交付并追查出处
  const now = await claimDelivery(ledger, "day",
    { actor: "qiao", role: "inspector", at: LATE, columns });
  assert.equal(now.delivery.id, claim.delivery.id);
  assert.equal(now.alreadyDelivered, 0);
  const [excerpt] = excerpts(await entriesOf(ledger, claim.delivery.id));
  assert.equal(excerpt!.original.source, "field");
  const original = await ledger.documents.original(
    excerpt!.original, excerpt!.original.index, excerpt!.original.span);
  assert.ok(original.bytes.toString().startsWith("S-0,"));
  const verified = await verifyDelivery(ledger, claim.delivery.id);
  assert.equal(verified.verified, true);
});

test("拒绝与隔离材料在交付中的呈现", async t => {
  const { ledger } = await newLedger(t);
  await ledger.ingest("field", chunks(csv([fields(0)])));
  await ledger.ingest("desk", chunks(csv([fields(3, { id: "BAD-ACTOR", actor: "qiao" })])));
  await ledger.ingest("copies", chunks(Buffer.from(csvHeader + csvRow(fields(1).slice(0, -1)))));
  const broken = Buffer.concat([csv([fields(2)]), Buffer.from('"unfinished')]);
  const quarantined = await ledger.ingest("copies", chunks(broken));
  assert.equal(quarantined.manifest.status, "quarantined");

  const result = await claimDelivery(ledger, "day",
    { actor: "qiao", role: "inspector", at: AT, columns: ["evidence", "note"] });
  assert.equal(result.delivery.excerpts, 3);
  assert.equal(result.delivery.admitted, 1);
  assert.equal(result.delivery.rejected, 2);

  const artifact = await ledger.deliveries.artifact(result.delivery.id);
  assert.ok(!artifact.includes("S-2"));
  assert.ok(!artifact.includes("unfinished"));

  const rows = excerpts(await entriesOf(ledger, result.delivery.id));
  const byEvidence = new Map(rows.map(entry => [
    artifact.subarray(entry.span.start, entry.span.end).toString().split(",")[0]!, entry,
  ]));
  assert.equal(byEvidence.get("S-0")!.decision, "admitted");
  assert.equal(byEvidence.get("S-0")!.code, undefined);
  const denied = byEvidence.get("BAD-ACTOR")!;
  assert.equal(denied.decision, "rejected");
  assert.equal(denied.code, "role_denied");
  // 字段不足的记录缺列按空值交付，出处仍指向原件
  const short = byEvidence.get("S-1")!;
  assert.equal(short.decision, "rejected");
  assert.equal(short.code, "field_count");
  assert.equal(artifact.subarray(short.span.start, short.span.end).toString(), "S-1,\r\n");

  const verified = await verifyDelivery(ledger, result.delivery.id);
  assert.equal(verified.verified, true);
  assert.equal(verified.originals, 3);
});

test("跨行引号中文的摘录按任意分块复算一致，篡改可被发现", async t => {
  const { ledger, root } = await newLedger(t);
  const note = '跨行\r\n备注,含 "引号" 和 🧾 中文';
  const data = csv([fields(0, { note })], true);
  await ledger.ingest("copies", chunks(data, everyByte(data)));
  const result = await claimDelivery(ledger, "day",
    { actor: "ren", role: "reviewer", at: AT, columns: ["evidence", "note"] });
  assert.equal(result.delivery.excerpts, 1);

  const artifact = await ledger.deliveries.artifact(result.delivery.id);
  const [excerpt] = excerpts(await entriesOf(ledger, result.delivery.id));
  const slice = artifact.subarray(excerpt!.span.start, excerpt!.span.end);
  assert.deepEqual(parseOne(slice), ["S-0", note]);

  const verified = await verifyDelivery(ledger, result.delivery.id);
  assert.equal(verified.verified, true);
  assert.equal(verified.excerpts, 1);
  assert.equal(verified.originals, 1);
  assert.deepEqual(verified.widths, [1, 4096]);

  // 篡改摘录字节：长度或摘要对不上登记
  const dir = join(root, "deliveries", result.delivery.id);
  const artifactPath = join(dir, "excerpt.csv");
  const content = await readFile(artifactPath);
  const tampered = Buffer.from(content);
  const at = tampered.length - 3;
  tampered[at] = tampered[at]! ^ 0x01;
  await writeFile(artifactPath, tampered);
  await assert.rejects(verifyDelivery(ledger, result.delivery.id), requestCode("delivery_content"));
  await writeFile(artifactPath, content);
  assert.equal((await verifyDelivery(ledger, result.delivery.id)).verified, true);

  // 篡改摘录索引范围：与交付字节对不上
  const indexPath = join(dir, "index.ndjson");
  const indexContent = await readFile(indexPath, "utf8");
  const lines = indexContent.trimEnd().split("\n").map(line => JSON.parse(line) as DeliveryEntry);
  lines[1]!.span = { start: lines[1]!.span.start, end: lines[1]!.span.end + 1 };
  await writeFile(indexPath, lines.map(line => JSON.stringify(line)).join("\n") + "\n");
  await assert.rejects(verifyDelivery(ledger, result.delivery.id), requestCode("delivery_index"));
});
