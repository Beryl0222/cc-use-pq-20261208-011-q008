# 构件材料交班台

值班员可以按来源归档构件作业证据，检查本班哪些构件已齐备，哪些仍须补件、解开冲突或人工复核。自带登记和全部样例均为合成数据。系统在本机运行，不能用于判断真实工程是否安全。

```sh
npm ci
npm test
npm run build
npm run acceptance
npm start
```

服务监听本机 4170，可用 `--port`、`--registry`、`--archive` 指定端口、登记和归档目录。下列请求沿用服务默认地址。

```sh
curl --data-binary @fixtures/field.csv -H 'Content-Type: text/csv' http://127.0.0.1:4170/imports/field
curl --data-binary @fixtures/desk.csv -H 'Content-Type: text/csv' http://127.0.0.1:4170/imports/desk
curl http://127.0.0.1:4170/shifts/day
curl http://127.0.0.1:4170/shifts/day/desk
npm run inspect -- --source field --file fixtures/field.csv --widths 1,127,4096
```

## 读交班结果和原文

输入是带标题行的 UTF-8 CSV，以 CRLF 分隔记录。引号里的字段允许逗号、CRLF 以及用两个引号转义的引号。原文坐标是从零起算的半开字节区间。字段与角色按登记匹配，符合格式但未获权限的记录可查拒绝原因。格式错误使整包进入隔离，已扫描部分只供追查。相同来源与摘要的再次上传返回原登记。

以 POST 返回的来源和 digest 请求 `/imports/{source}/{digest}/rows`。可用 `after` 与 `limit` 续查，再从 `/imports/{source}/{digest}/raw/{index}` 取得该条原始字节。传入 `start` 和 `end` 可检查预期边界。`/verify` 在归档原件完整、登记一致、不同分块复算索引一致时返回通过。

完整交班要求吊装登记、状态观察、对位检查、焊后复核各有一份符合登记的材料，时间严格递增。同一编号不同内容、同一工序多笔不同记录、人工暂扣或顺序错误均需进一步复核。`/desk` 按构件列处理任务，可用 `limit`、`after` 和 `status` 继续查询。

## 按授权交付交接摘录

接班小组按登记的人员许可领取本作业段的交接摘录：

```sh
curl -X POST -H 'Content-Type: application/json' \
  --data '{"actor":"ren","role":"reviewer","at":"2026-11-30T09:00:00.000Z","columns":["evidence","observed_at","note"]}' \
  http://127.0.0.1:4170/shifts/day/deliveries
```

该人员在 `at` 时刻对作业段有许可才可生成；`columns` 还须落在许可登记的列范围内（许可未登记 `columns` 时不限）。交付只含该交班的记录与所选列，隔离中的材料不进入交付。交付按内容摘要编号，与读取分块方式无关；同一人员重复领取返回原交付并标注 `replay`，响应同时区分以前已得（`alreadyDelivered`）与本次新领（`newlyDelivered`）的摘录。

```sh
curl 'http://127.0.0.1:4170/deliveries/{id}/excerpts?actor=ren&role=reviewer&at=...'
curl 'http://127.0.0.1:4170/deliveries/{id}/raw/{index}?actor=...&role=...&at=...&start=...&end=...'
curl 'http://127.0.0.1:4170/deliveries/{id}/verify?actor=...&role=...&at=...'
curl 'http://127.0.0.1:4170/shifts/day/deliveries?actor=...&role=...&at=...'
```

`excerpts` 列出每条摘录的出处（来源、原档摘要、记录索引、字节范围），`raw` 取回摘录字节并可用 `start`、`end` 核对预期边界，`verify` 复算交付摘要、按多种分块重新解析并逐条对照原件。以上读取均要求 `actor`、`role`、`at` 具备当前许可：许可失效的旧凭证得到明确的 403 结果，而持有当前许可的人员仍可追查摘录在原件中的真正位置。领取记录持久保存，`GET /shifts/{shift}/deliveries` 列出该人员此前的领取。
