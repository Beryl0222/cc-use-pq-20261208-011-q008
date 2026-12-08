import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { isDigest, RequestError } from "../ledger/contracts.js";
import type { Ledger } from "../ledger/receive.js";
import { isId, isRole, isTimestamp } from "../register/registry.js";
import type { Role } from "../register/registry.js";
import { reviewShift } from "../shift/review.js";
import type { ComponentReview } from "../shift/review.js";
import { deskReport } from "../shift/desk.js";
import { checkColumns, claimDelivery, verifyDelivery } from "../shift/handover.js";
import type { ClaimRequest } from "../shift/handover.js";
import { describeDocument, summarizeEntries } from "../ledger/audit.js";
import { verifyArchive } from "../ledger/verify.js";
import type { Span } from "../tabular/csv.js";

function send(response: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data) + "\n";
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  response.end(body);
}

function safeInteger(value: string, min: number, max: number): number {
  const parsed = Number(value);
  if (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(parsed) ||
      parsed < min || parsed > max) {
    throw new RequestError(400, "number_format", "索引或范围参数无效");
  }
  return parsed;
}

function queryKeys(url: URL, keys: string[]): void {
  for (const key of url.searchParams.keys()) {
    if (!keys.includes(key) || url.searchParams.getAll(key).length !== 1) {
      throw new RequestError(400, "query_fields", "存在重复或未识别的查询参数");
    }
  }
}

function spanParameter(url: URL): Span | undefined {
  const { searchParams } = url;
  const start = searchParams.get("start");
  const end = searchParams.get("end");
  if (start === null && end === null) return undefined;
  if (start === null || end === null) {
    throw new RequestError(400, "span_pair", "预期字节范围需要同时给出 start 和 end");
  }
  const from = safeInteger(start, 0, Number.MAX_SAFE_INTEGER);
  return { start: from, end: safeInteger(end, from + 1, Number.MAX_SAFE_INTEGER) };
}

function method(request: IncomingMessage, response: ServerResponse, expected: string): void {
  if (request.method === expected) return;
  response.setHeader("Allow", expected);
  throw new RequestError(405, "method", "请求方法不适用于此入口");
}

async function jsonBody(request: IncomingMessage, limit = 16 * 1024): Promise<unknown> {
  const media = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (media !== "application/json" || request.headers["content-encoding"]) {
    throw new RequestError(415, "media_type", "请提交未压缩的 application/json");
  }
  const length = request.headers["content-length"];
  if (length !== undefined && Number(length) > limit) {
    throw new RequestError(413, "body_limit", "交付请求体超过上限");
  }
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.byteLength;
    if (size > limit) throw new RequestError(413, "body_limit", "交付请求体超过上限");
    parts.push(Buffer.from(chunk));
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    throw new RequestError(400, "body_json", "交付请求不是有效的 JSON");
  }
}

function claimBody(body: unknown): ClaimRequest {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new RequestError(400, "delivery_fields", "交付请求应为 JSON 对象");
  }
  const data = body as Record<string, unknown>;
  for (const key of Object.keys(data)) {
    if (!["actor", "role", "at", "columns"].includes(key)) {
      throw new RequestError(400, "delivery_fields", "交付请求含有未识别的字段");
    }
  }
  if (!isId(data.actor)) throw new RequestError(400, "delivery_fields", "人员编号无效");
  if (!isRole(data.role)) throw new RequestError(400, "delivery_fields", "角色无效");
  if (!isTimestamp(data.at)) throw new RequestError(400, "delivery_fields", "授权时刻无效");
  return { actor: data.actor, role: data.role, at: data.at, columns: checkColumns(data.columns) };
}

function requireAccess(ledger: Ledger, area: string, url: URL): { actor: string; role: Role; at: string } {
  const actor = url.searchParams.get("actor");
  const role = url.searchParams.get("role");
  const at = url.searchParams.get("at");
  if (!isId(actor) || !isRole(role) || !isTimestamp(at)) {
    throw new RequestError(400, "access_fields", "追查需要有效的 actor、role、at 查询参数");
  }
  if (ledger.registry.columnGrant(actor, role, area, at) === undefined) {
    throw new RequestError(403, "delivery_denied", "该人员在所给时段没有此作业段的许可");
  }
  return { actor, role, at };
}

async function route(
  ledger: Ledger,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const target = request.url;
  if (!target?.startsWith("/") || target.startsWith("//")) {
    throw new RequestError(400, "request_target", "请求路径无效");
  }
  const url = new URL(target, "http://127.0.0.1");
  const parts = url.pathname.split("/").slice(1);
  const [resource, id, digest, detail, row] = parts;
  if (resource === "health" && parts.length === 1) {
    method(request, response, "GET");
    queryKeys(url, []);
    send(response, 200, { ready: true });
    return;
  }

  if (!isId(id)) throw new RequestError(404, "route", "入口不存在");
  if (resource === "shifts" && parts.length === 3 && digest === "desk") {
    method(request, response, "GET");
    queryKeys(url, ["contains", "status", "after", "limit"]);
    const status = url.searchParams.get("status");
    const contains = url.searchParams.get("contains") ?? undefined;
    if (status !== null && !["complete", "incomplete", "blocked"].includes(status)) {
      throw new RequestError(400, "desk_status", "未知的复核状态");
    }
    if (contains !== undefined && !isId(contains)) {
      throw new RequestError(400, "desk_filter", "构件筛选值无效");
    }
    const after = url.searchParams.get("after") ?? undefined;
    const limit = safeInteger(url.searchParams.get("limit") ?? "20", 1, 100);
    send(response, 200, deskReport(await reviewShift(ledger,id), {
      status: status as ComponentReview["status"] | undefined ?? undefined,
      contains, after, limit,
    }));
    return;
  }
  if (resource === "shifts" && parts.length === 3 && digest === "deliveries") {
    if (request.method === "GET") {
      queryKeys(url, ["actor", "role", "at"]);
      const shift = ledger.registry.shift(id);
      if (!shift) throw new RequestError(404, "shift_missing", "交班范围未登记");
      const access = requireAccess(ledger, shift.area, url);
      const claims = (await ledger.deliveries.claims())
        .filter(claim => claim.actor === access.actor && claim.shift === shift.id);
      send(response, 200, { shift: shift.id, claims });
      return;
    }
    method(request, response, "POST");
    queryKeys(url, []);
    const result = await claimDelivery(ledger, id, claimBody(await jsonBody(request)));
    send(response, result.replay ? 200 : 201, result);
    return;
  }
  if (resource === "shifts" && parts.length === 2) {
    method(request, response, "GET");
    queryKeys(url, []);
    send(response, 200, await reviewShift(ledger, id));
    return;
  }

  if (resource === "deliveries") {
    method(request, response, "GET");
    const deliveryId = id ?? "";
    if (!isDigest(deliveryId)) throw new RequestError(400, "delivery_id", "交付编号无效");
    const manifest = await ledger.deliveries.manifest(deliveryId);
    if (parts.length === 2) {
      queryKeys(url, ["actor", "role", "at"]);
      requireAccess(ledger, manifest.area, url);
      send(response, 200, manifest);
      return;
    }
    if (parts.length === 3 && digest === "excerpts") {
      queryKeys(url, ["actor", "role", "at", "after", "limit"]);
      requireAccess(ledger, manifest.area, url);
      const after = safeInteger(url.searchParams.get("after") ?? "0", 0, Number.MAX_SAFE_INTEGER);
      const limit = safeInteger(url.searchParams.get("limit") ?? "20", 1, 100);
      send(response, 200, await ledger.deliveries.entryPage(deliveryId, after, limit));
      return;
    }
    if (parts.length === 3 && digest === "verify") {
      queryKeys(url, ["actor", "role", "at"]);
      requireAccess(ledger, manifest.area, url);
      send(response, 200, await verifyDelivery(ledger, deliveryId));
      return;
    }
    if (parts.length === 4 && digest === "raw" && detail) {
      queryKeys(url, ["actor", "role", "at", "start", "end"]);
      requireAccess(ledger, manifest.area, url);
      const index = safeInteger(detail, 1, Number.MAX_SAFE_INTEGER);
      const { span, bytes } = await ledger.deliveries.excerptBytes(deliveryId, index, spanParameter(url));
      response.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": bytes.length,
        "X-Record-Start": span.start,
        "X-Record-End": span.end,
        "Cache-Control": "no-store",
      });
      response.end(bytes);
      return;
    }
    throw new RequestError(404, "route", "入口不存在");
  }

  if (resource !== "imports") throw new RequestError(404, "route", "入口不存在");
  if (parts.length === 2) {
    method(request, response, "POST");
    queryKeys(url, []);
    const media = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
    if (media !== "text/csv" || request.headers["content-encoding"]) {
      throw new RequestError(415, "media_type", "请上传未压缩的 text/csv");
    }
    const length = request.headers["content-length"];
    if (length !== undefined && Number(length) > ledger.limits.uploadBytes) {
      throw new RequestError(413, "upload_limit", "材料包超过接收字节上限");
    }
    const intake = await ledger.ingest(id, request.iterator({ destroyOnReturn: false }));
    send(response, intake.replay ? 200 : 201, intake);
    return;
  }

  method(request, response, "GET");
  const document = { source: id, digest: digest ?? "" };
  if (parts.length === 3) {
    queryKeys(url, []);
    send(response, 200, await ledger.documents.manifest(document));
    return;
  }
  if (parts.length === 4 && detail === "audit") {
    queryKeys(url, []);
    send(response, 200, await describeDocument(ledger, document));
    return;
  }
  if (parts.length === 4 && detail === "verify") {
    queryKeys(url, []);
    send(response, 200, await verifyArchive(ledger, document));
    return;
  }
  if (parts.length === 4 && detail === "rows") {
    queryKeys(url, ["after", "limit"]);
    const after = safeInteger(url.searchParams.get("after") ?? "0", 0, Number.MAX_SAFE_INTEGER);
    const limit = safeInteger(url.searchParams.get("limit") ?? "20", 1, 100);
    const page = await ledger.documents.page(document, after, limit);
    send(response, 200, {...page, decisionCounts: summarizeEntries(page.rows)});
    return;
  }
  if (parts.length === 5 && detail === "raw" && row) {
    queryKeys(url, ["start", "end"]);
    const index = safeInteger(row, 1, Number.MAX_SAFE_INTEGER);
    const { span, bytes } = await ledger.documents.original(document, index, spanParameter(url));
    response.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": bytes.length,
      "X-Record-Start": span.start,
      "X-Record-End": span.end,
      "Cache-Control": "no-store",
    });
    response.end(bytes);
    return;
  }
  throw new RequestError(404, "route", "入口不存在");
}

export function evidenceService(
  ledger: Ledger,
  onError: (error: unknown) => void = error => console.error("交班服务异常", error),
): Server {
  const server = createServer({
    requestTimeout: 120_000,
    keepAliveTimeout: 3_000,
    maxHeaderSize: 8 * 1024,
  }, (request, response) => {
    void route(ledger, request, response).catch(error => {
      if (!(error instanceof RequestError)) onError(error);
      if (!request.complete) request.resume();
      if (response.destroyed) return;
      if (response.headersSent) {
        response.destroy();
        return;
      }
      if (!request.complete) response.setHeader("Connection", "close");
      if (error instanceof RequestError) {
        send(response, error.status, { code: error.code, message: error.message });
      } else {
        send(response, 500, { code: "internal", message: "档案服务暂时无法处理请求" });
      }
    });
  });
  server.headersTimeout = 15_000;
  server.maxRequestsPerSocket = 200;
  return server;
}
