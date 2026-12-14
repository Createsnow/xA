# Ecology 流程创建 API 说明

插件调用的泛微 Ecology HTTP 接口。域名 `https://adtekoa.com`。插件侧状态与错误码见 [OA Workflow Bridge 接入手册.md](OA%20Workflow%20Bridge%20接入手册.md)，身份链路见 [企微到OA身份.md](企微到OA身份.md)。

| 接口 | 用途 | 认证 |
| --- | --- | --- |
| `POST /api/ec/dev/auth/applytoken` | 换 token | `appid` + RSA(secret) |
| `POST /api/workflow/paService/doCreateRequest` | 建单 | token + `appid` + RSA(**申请人**人员 id) |
| `POST /api/workflow/paService/doForceDrawBack` | 强制收回（退回申请人待办） | token + `appid` + RSA(**申请人**人员 id) |
| `POST /api/workflow/paService/deleteRequest` | 流程删除（仅限已撤回工单，不可恢复） | token + `appid` + RSA(**申请人**人员 id) |
| `POST /api/workflow/paService/getCreateWorkflowList` | 只读预检：602 是否可建 | token + `appid` + RSA(接口账号人员 id) |
| `GET /api/hrm/simpleinfo/getHrmSimpleInfo?userid=` | 提交前取部门 / 岗位 / 地点 | 同建单 |
| `POST /api/hrm/resful/getHrmUserInfoWithPage` | 按工号查人员 id（身份转换） | 现网只带 `Content-Type`，需 IP 白名单 |

## 1. RSA 加密

用 OA 给的 RSA 公钥（`.env` 的 `OA_PUBLIC_KEY`）分别加密 secret 和 userid：

```java
String secretEncry = rsa.encrypt(null, secret, null, "utf-8", spk, false);   // 换 token 用
String useridEncry = rsa.encrypt(null, userid, null, "utf-8", spk, false);   // 后续接口 Header 用
```

secret 只放部署目录的 `.env`（`OA_APP_SECRET`），不写进文档或仓库。

## 2. 换 token

`POST /api/ec/dev/auth/applytoken`，无 body，Header：`appid`、`secret` = `secretEncry`。**不带 userid。**

```json
{ "status": true, "code": 0, "msg": "获取成功!", "token": "770a10d8-…" }
```

成功 = `status=true` 且 `code=0` 且有 token。token 默认 30 分钟有效，插件缓存约 25 分钟。

## 3. 建单

`POST /api/workflow/paService/doCreateRequest`，`Content-Type: application/json`。

Header：`token`、`appid`、`userid` = RSA(**申请人**人员 id，与 `xqsqr` 同一人)。用接口账号人员 id 会让单据落到接口账号名下。**不要**写 `Content-Length: 0`，那会把请求体裁空。

```json
{
  "workflowId": "602",
  "requestName": "[IT-20261110-093015-AB12] 电脑死机",
  "otherParams": { "isnextflow": "0", "delReqFlowFaild": "1", "isVerifyPer": "1" },
  "mainData": [
    { "fieldName": "xqsqr", "fieldValue": "13437" },
    { "fieldName": "xqsqbm", "fieldValue": "714" },
    { "fieldName": "gw", "fieldValue": "636" },
    { "fieldName": "bgdd", "fieldValue": "3" },
    { "fieldName": "sqlx", "fieldValue": "0" },
    { "fieldName": "wtlx", "fieldValue": "10" },
    { "fieldName": "wtxqmskftp", "fieldValue": "电脑死机。" },
    { "fieldName": "clry", "fieldValue": "938" }
  ]
}
```

成功 = `code=SUCCESS` 且有数字 `data.requestid`。网络中断、5xx、没有单号都算结果不明（插件记 `unknown`，禁止自动重试）。

`otherParams`：`isnextflow` 取自 `.env` 的 `OA_ISNEXTFLOW`，只允许 `"0"` / `"1"`。现网 `"0"` = 建单成功但停在申请人节点（生产测试开关，不是失败）；`"1"` = 自动流转。`delReqFlowFaild`、`isVerifyPer` 固定 `"1"`。

`mainData` 字段（`fieldValue` 一律字符串）：

| 字段 | 含义 | 必填 | 来源 |
| --- | --- | --- | --- |
| `xqsqr` | 申请人人员 id | 是 | 身份转换 |
| `xqsqbm` / `gw` / `bgdd` | 部门 / 岗位 / 办公地点资源 id | 是 | 提交前 `getHrmSimpleInfo`（接口建单不触发表单联动，必须自己填） |
| `sqlx` | 申请类型：`0` 运维支持、`1` 权限申请、`2` IT 需求 | 是 | 模型给类型，插件转码 |
| `wtlx` / `szxt` / `szxtxq` | 所属系统选项 id，分别对应三种申请类型 | 按类型三选一 | `systems.json` 的 `optionId` |
| `xqlx1` | 需求类型（见 `demand-types.json`）：`0` OA流程新建、`1` OA流程优化、`5` ERP流程新建/优化、`2` 数据处理、`3` 集成对接、`4` 功能优化、`6` 硬件相关需求、`7` AI应用场景评估(需要提供业务使用量、ROI分析等数据) | IT 需求 | 模型给名称或字母 A–H，插件转码 |
| `yjygsh` | 月节约工时 | IT 需求 | 模型 |
| `wtxqmskftp` | 问题描述，HTML 渲染 | 是 | 员工原文（转义、换行写 `<br/>`）+ 影响范围 / 发生时间 / 已尝试措施 / 最终补充；图片以 `<img src="data:image/…;base64,…">` 内嵌（小图原样无损直通，超预算大图按像素预算区域平均缩放并压成 JPEG）。不写内部工单号 |
| `clry` | 处理人人员 id，多人逗号分隔 | 是 | `systems.json` 的 `handlers` |
| `scfj` | 文档附件 | 有文档才写 | 见下 |

`scfj` 的值是数组 `[{"filePath":"base64:<裸 base64>","fileName":"含扩展名"}]` 再 `JSON.stringify` 成字符串。`filePath` 必须带 `base64:` 前缀；发原生数组或裸 base64 都会 `PARAM_ERROR`。只放文档（pdf / office / txt 等），图片走 `wtxqmskftp`。

所属系统选项 id 与处理人 id 的唯一维护处是插件 `systems.json`（OA 选项编号没有 22）。`systemName` 必须与其中名称完全一致，如 `MES系统（越南B部）`。

## 4. 两条人事接口（不要混）

| | 身份点查 | 提交前资料 |
| --- | --- | --- |
| 接口 | `POST /api/hrm/resful/getHrmUserInfoWithPage`（官方拼写 `resful`） | `GET /api/hrm/simpleinfo/getHrmSimpleInfo?userid=<人员 id>` |
| 调用方 | `src/identity/oa-hrm.mjs`，`prepare` 缓存 miss 时 | `src/hrm-profile.mjs`，`submit_confirmed` 建单前 |
| 认证 | 只 `Content-Type`；需 OA 把 Gateway 出口 IP 加白 | 与建单同一套（无 token 返回 `002` 未登录） |
| 输入 | body `{"params":{"workcode":"<工号>"}}` | Query `userid` = Header 里的同一申请人 |
| 产出 | `data.dataList[0].id` | `simpleInfo.departmentid` / `jobtitle` / `locationid` |
| 超时 | 30 秒，不重试 | 30 秒，不重试 |
| 失败 | `OA_IDENTITY_*`，不写待确认单 | `OA_PROFILE_LOOKUP_FAILED` / `OA_PROFILE_INCOMPLETE`，退回待确认，不建单、不标 `unknown` |

`getHrmUserInfoWithPage` 判定：

| 结果 | 条件 |
| --- | --- |
| 成功 | `code="1"`（字符串）且 `data.totalSize=1`，`dataList[0].id` 为 1–18 位数字 |
| 未找到 | `totalSize=0` |
| 多条 | `totalSize>1`，不猜 |
| 账号无效 | `status` 为 `4` 解聘 / `5` 离职 / `6` 退休 / `7` 无效，或 `accounttype=1`（次账号） |

```bash
curl -sS -X POST 'https://adtekoa.com/api/hrm/resful/getHrmUserInfoWithPage' \
  -H 'Content-Type: application/json; charset=utf-8' \
  --data '{"params":{"workcode":"<工号>"}}'
```

返回的人员记录含密码密文、身份证、手机、住址等，只取需要的数字 id，不写日志、不落库、不贴群；每次只查一个人，不当花名册接口扫。用到的字段：`id`（人员 id）、`workcode`（工号）、`status`、`accounttype`、`departmentid`、`jobtitle`、`locationid`。

## 5. 强制收回（撤回已提交的工单）

员工对小A说「撤回 / 撤销工单」时，桥接 `withdraw` 调本接口，把已提交的单从处理人那里收回，退回申请人待办（不删除）。Ecology 9.00 起支持。

> 说明：Ecology 9 另有「流程撤回」接口 `POST /api/workflow/paService/withdrawRequest`，但公司 OA 流程 602（现网活动版本 647）启用的是「强制收回」而非「流程撤回」，调用 `withdrawRequest` 会返回 `SYSTEM_INNER_ERROR` + `{"result":"noright","msg":"暂无权限"}`；因此桥接统一走 `doForceDrawBack`。

| 项目 | 内容 |
| --- | --- |
| 接口 | `POST /api/workflow/paService/doForceDrawBack` |
| 认证 | 与建单相同：`token` + `appid` + `userid`（RSA 人员 id）+ `Content-Type: application/json` |
| `requestId` | 必填。要收回的流程请求 id，即员工看到的「工单号」（建单返回的 `requestid`） |
| `otherParams` | 选填。传 `{"ismonitor":"1"}` 时以监控权限收回；不传则默认按操作者自身流程权限收回 |
| 返回 | `{"code":"SUCCESS","errMsg":{}}`。返回码：`SUCCESS` / `PARAM_ERROR` / `NO_PERMISSION` / `SYSTEM_INNER_ERROR` / `USER_EXCEPTION`，`errMsg` 为异常信息 |

```json
{ "requestId": "1504371" }
```

xA 用法：

- **生效条件**：撤回功能只能在工单**没有被第一个节点处理**时才生效；一旦第一个节点已处理（或工单已退回、流程节点不允许收回），OA 会返回 `NO_PERMISSION`。
- Header `userid` = RSA(**申请人**人员 id，即建单时的 `oa_requester_id`)，不传 `otherParams`：按申请人的流程权限收回。
- 桥接只允许员工撤回 `oa_ticket` 里本人 `status=submitted` 的单，不会按模型或员工报的任意单号收回别人的流程。
- 只认 `code=SUCCESS`；若 `SYSTEM_INNER_ERROR` 的 `errMsg.result` 为 `noright`，归类为 `NO_PERMISSION`（明确拒绝）；其余 `SYSTEM_INNER_ERROR`、网络中断、`HTTP_5xx` 视为结果不明（请员工先到 OA 看单子是否已回到待办），其余视为拒绝。

## 6. 流程删除（仅限已撤回的工单）

员工对小A说「删除工单 / 删除 `<工单号>`」时，桥接 `delete` 调本接口，将流程从 OA 中彻底删除（不可恢复）。Ecology 9.00 起支持。

> **不可逾越的边界**：**必须先撤回才能够删除**。桥接层硬性校验本地 `oa_ticket.status === 'withdrawn'`，对仍为 `submitted`（尚未撤回）的工单直接拒绝（`DELETE_REQUIRES_WITHDRAW`），绝不直接调用 `deleteRequest`。

| 项目 | 内容 |
| --- | --- |
| 接口 | `POST /api/workflow/paService/deleteRequest` |
| 认证 | 与建单相同：`token` + `appid` + `userid`（RSA 人员 id）+ `Content-Type: application/json` |
| `requestId` | String，必填。要删除的流程请求 id |
| `otherParams` | String，选填。传 `{"ismonitor":"1"}` 时以监控权限删除；**xA 不传此参数**，严格按申请人自身流程权限判断 |
| 返回 | `{"code":"SUCCESS","errMsg":{}}`。返回码：`SUCCESS` / `PARAM_ERROR` / `NO_PERMISSION` / `SYSTEM_INNER_ERROR` / `USER_EXCEPTION`，`errMsg` 为异常信息 |

```json
{ "requestId": "1504371" }
```

xA 用法：

- Header `userid` = RSA(**申请人**人员 id，即建单时的 `oa_requester_id`)，**不传 `otherParams.ismonitor`**，与 OA 网页端权限保持一致。
- 只允许删除 `oa_ticket` 里本人 `status=withdrawn` 的单；未撤回（`submitted`）直接拒删并提示先撤回。
- 只认 `code=SUCCESS`；若 `SYSTEM_INNER_ERROR` 的 `errMsg.result` 为 `noright`，归类为 `NO_PERMISSION`（明确拒绝）；其余 `SYSTEM_INNER_ERROR`、网络中断、`HTTP_5xx` 视为结果不明，其余视为拒绝。

参考：[Ecology API 文档](https://e-cloudstore.com/ec/api/applist/index.html#/)。
