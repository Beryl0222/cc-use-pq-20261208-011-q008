import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { evidenceService } from "../src/service/http.js";
import { Ledger } from "../src/ledger/receive.js";
import { readRegistry } from "../src/register/registry.js";

const tmp = await mkdtemp(join(tmpdir(), "offline-shift-accept-"));
const ledger = new Ledger(await readRegistry("fixtures/registry.json"), tmp);
await ledger.initialize();
const service = evidenceService(ledger);
service.listen(0, "127.0.0.1");
await once(service, "listening");
const address = service.address();
assert.ok(address && typeof address === "object");
const {port} = address;

async function upload(source: string, data: Buffer, width: number) {
  return await new Promise<{status:number;body:any}>((resolve,reject)=>{
    const client = request({port,host:"127.0.0.1",method:"POST",path:"/imports/"+source,
      headers:{"Content-Type":"text/csv"}}, response=>{
      const buffers:Buffer[]=[];
      response.on("data",chunk=>buffers.push(chunk));
      response.on("end",()=>resolve({status:response.statusCode ?? 0,body:JSON.parse(Buffer.concat(buffers).toString())}));
      response.on("error",reject);
    });
    client.on("error",reject);
    for(let index=0;index<data.length;index+=width) client.write(data.subarray(index,index+width));
    client.end();
  });
}

const get = (path: string) => fetch("http://127.0.0.1:"+port+path);
const postJson = (path: string, body: unknown) => fetch("http://127.0.0.1:"+port+path, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});
try {
  assert.equal((await (await get("/health")).json()).ready,true);
  const field = await readFile("fixtures/field.csv");
  const desk = await readFile("fixtures/desk.csv");
  const first = await upload("field",field,1);
  const second = await upload("desk",desk,11);
  assert.equal(first.status,201);
  assert.equal(second.status,201);
  assert.equal(first.body.manifest.status,"indexed");
  assert.deepEqual((await upload("field",field,4096)).body.manifest,first.body.manifest);
  const good = await (await get("/shifts/day")).json();
  assert.ok(good.complete.length);
  assert.ok(good.components.some((row:{status:string})=>row.status!=="complete"));
  const group = "/imports/field/"+first.body.manifest.digest;
  const entries = await (await get(group+"/rows?limit=2")).json();
  const row = entries.rows[1];
  const range = "/raw/"+row.index+"?start="+row.span.start+"&end="+row.span.end;
  const original = Buffer.from(await (await get(group+range)).arrayBuffer());
  assert.deepEqual(original,field.subarray(row.span.start,row.span.end));
  const audit = await (await get(group+"/verify")).json();
  assert.equal(audit.verified,true);
  const work = await (await get("/shifts/day/desk?limit=1")).json();
  assert.equal(work.components.length,1);
  const broken = await upload("field",Buffer.concat([field,Buffer.from('"unfinished')]),2);
  assert.equal(broken.body.manifest.status,"quarantined");
  const after = await (await get("/shifts/day")).json();
  assert.deepEqual(after.complete,good.complete);
  assert.ok(after.quarantined.some((r:{digest:string})=>r.digest===broken.body.manifest.digest));

  const claimBody = {actor:"ren",role:"reviewer",at:"2026-11-30T09:00:00.000Z",
    columns:["evidence","observed_at","note"]};
  const claimed = await postJson("/shifts/day/deliveries",claimBody);
  assert.equal(claimed.status,201);
  const claimResult = await claimed.json();
  assert.equal(claimResult.replay,false);
  assert.equal(claimResult.delivery.excerpts,5);
  assert.equal(claimResult.newlyDelivered,5);
  const deliveryId = claimResult.delivery.id;
  const replayed = await postJson("/shifts/day/deliveries",claimBody);
  assert.equal(replayed.status,200);
  assert.equal((await replayed.json()).delivery.id,deliveryId);
  const access = "actor=ren&role=reviewer&at=2026-11-30T09:00:00.000Z";
  const listing = await (await get(`/deliveries/${deliveryId}/excerpts?${access}`)).json();
  assert.equal(listing.entries.length,6);
  const lift = listing.entries.find((e:any)=>e.kind==="excerpt"&&e.original.source==="field"&&e.original.index===2);
  const piece = Buffer.from(await (await get(
    `/deliveries/${deliveryId}/raw/${lift.index}?${access}&start=${lift.span.start}&end=${lift.span.end}`
  )).arrayBuffer());
  assert.equal(piece.toString(),
    'E17-L,2026-11-30T08:01:00.000Z,"构件「甲」, 编号复核\r\n备注含 ""双引号"" 和 🧾"\r\n');
  const mismatch = await get(
    `/deliveries/${deliveryId}/raw/${lift.index}?${access}&start=${lift.span.start}&end=${lift.span.end-1}`);
  assert.equal(mismatch.status,409);
  const denied = await get(
    `/deliveries/${deliveryId}/excerpts?actor=lin&role=recorder&at=2026-12-01T12:00:00.000Z`);
  assert.equal(denied.status,403);
  assert.equal((await denied.json()).code,"delivery_denied");
  const traced = await get(
    `/deliveries/${deliveryId}/excerpts?actor=qiao&role=inspector&at=2026-12-01T12:00:00.000Z`);
  assert.equal(traced.status,200);
  const provenance = (await traced.json()).entries.find((e:any)=>e.kind==="excerpt").original;
  const origin = Buffer.from(await (await get(
    `/imports/${provenance.source}/${provenance.digest}/raw/${provenance.index}`+
    `?start=${provenance.span.start}&end=${provenance.span.end}`)).arrayBuffer());
  assert.ok(origin.toString().startsWith("E17-A,"));
  const checked = await (await get(`/deliveries/${deliveryId}/verify?${access}`)).json();
  assert.equal(checked.verified,true);
  const tooWide = await postJson("/shifts/day/deliveries",{...claimBody,columns:["evidence","actor"]});
  assert.equal(tooWide.status,403);
  assert.equal((await tooWide.json()).code,"column_scope");
  const myClaims = await (await get(`/shifts/day/deliveries?${access}`)).json();
  assert.equal(myClaims.claims.length,1);
  console.log("交班结果、独立收件、出处回读、分块一致性、损坏件隔离和授权交付已通过");
} finally {
  service.close();
  await once(service,"close");
  await rm(tmp,{recursive:true,force:true});
}
