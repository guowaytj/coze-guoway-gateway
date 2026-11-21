# guoway-coze-gateway

果唯云客服通道 → Coze 智能体 的常驻网关。把 `openclaw-guoway-channel` 里「Agent 执行」这一层换掉，其余通道能力（WS 监听、重连自愈、会话串行、60s 窗口、兜底、转人工、护栏）全部保留。

**映射关系：1 个果唯云 Bot ↔ 1 个 Coze Bot。** 每个账号独立配置 `botId` + `botSecret` + `cozeBotId`，互不串台。

零依赖，只要求 Node ≥ 22.12（用原生 `fetch` 与全局 `WebSocket`）。

---

## 架构

```
访客 ──► 果唯云 ──WS──► 本网关
                        │
                        ├─ 入站护栏 / 去重 / 阶段过滤
                        ├─ 会话事件：坐席接入 / 会话关闭即静默（30min TTL）
                        ├─ 关键词直达人工（不调模型）
                        ├─ 问候秒回（不调模型）
                        ├─ 知识库检索（3s 超时，命中注入变量）
                        ├─ 会话串行队列（同会话不并发，全局限流）
                        ├─ Coze POST /v3/chat（stream）
                        └─ 60s 窗口兜底 / 迟到补发
                        │
                        └──HTTP──► 果唯云发消息接口 ──► 访客
```

时间预算（服务端 60s 硬窗口）：

| 阶段 | 预算 |
| --- | --- |
| 入站 + 知识库检索 | ≤ 3s |
| Coze 对话 | `replyTimeoutMs`（默认 45s） |
| 兜底发出 | 到点立即发，不等模型 |
| 迟到补发 | `lateReplyGraceMs`（默认 0，最多 4s） |

## 快速开始

```bash
cp config.example.json config.json
# 填入 botId / botSecret / cozeToken / cozeBotId
node src/index.js
node --test        # 75 个用例，含 SSE、超时与会话事件 mock
```

配置也可以用环境变量兜底：`GUOWAY_BASE_URL`、`GUOWAY_BOT_ID`、`GUOWAY_BOT_SECRET`、`COZE_API_BASE`、`COZE_API_TOKEN`、`COZE_BOT_ID`、`LOG_LEVEL`、`GUOWAY_HEALTH_PORT`。

## 健康检查（可选）

设置 `healthPort`（如 `8787`）或 `GUOWAY_HEALTH_PORT=8787` 后，进程在 `127.0.0.1:8787` 提供：

```
GET /healthz  →  { "uptimeSec": 123, "accounts": [ { "id": ..., "status": "connected", "ws": {...}, "pipeline": {...} } ] }
```

仅供本机监控/反向代理探活，不对外网开放；未配置时不启用。

## 运维约定

- 进程由 pm2 / systemd / nssm 等守护进程拉起：未捕获异常会记录日志后退出（exit 1），由守护进程重启，避免带伤运行
- 优雅退出（SIGINT/SIGTERM）：断新入站 → 关 WS → 排空在飞任务（最多 10s）→ 会话映射落盘
- 单会话排队上限 3 条（防洪发时批量到期集中发兜底放大上下游请求）；访客消息超过 4000 字会被截断后再送模型
- 会话静默：收到 `session_transfer` / `session_closed` 或转人工成功后，立即停止向该会话发送消息（在飞回复、排队消息、兜底、迟到补发全部丢弃）；30 分钟后自动解除，事件丢失时靠消息体 `serve_status` 兜底

## 目录

| 文件 | 职责 |
| --- | --- |
| `src/index.js` | 进程入口、多账号启动、优雅退出、状态日志 |
| `src/config.js` | 配置解析、1:1 校验、超时钳制、环境变量兜底 |
| `src/account.js` | 单账号装配（API + WS + Coze + 队列 + 流水线） |
| `src/guoway-ws.js` | WS 长连接、心跳、指数退避、被踢熔断、token 失效重连、会话事件分发 |
| `src/guoway-api.js` | 果唯云 HTTP 客户端、token 缓存与 401 重取、409 会话关闭 |
| `src/coze-client.js` | `/v3/chat` 流式调用、SSE 解析、错误码映射、超时中止 |
| `src/inbound.js` | 消息流水线：去重 → 阶段 → 静默 → 关键词 → 问候 → 护栏 → 队列 → 回复 |
| `src/session-map.js` | `session_id ↔ conversation_id` 映射（TTL + LRU + 可落盘） |
| `src/queue.js` | 会话串行 + 全局并发上限 |
| `src/guard.js` | 入站命令/注入拦截、不可信输入包裹、输出痕迹清洗、来源策略 |
| `src/util.js` / `src/logger.js` | 分块、退避、脱敏日志 |

## 三个关键设计

### 1. 系统提示走 `custom_variables`，不拼进用户消息

`/v3/chat` 的 `additional_messages` 只接受 `user` / `assistant`，塞不进 system。所以 `[客服身份]`、`[知识库]`、`[回答依据]` 三段改为变量传递：

```js
custom_variables: {
  tenant_name, bot_name,
  knowledge, knowledge_hit, knowledge_keyword,
}
```

在 Coze 智能体的人设里用 `{{knowledge}}` / `{{knowledge_hit}}` 占位。这样访客无法通过伪造 `[知识库]` 标记污染上下文。

### 2. 来源标记在 prompt 里约定，网关剥离

要求智能体首行输出 `[来源:服务端]` / `[来源:本地]` / `[来源:通用]`，网关按策略处理：

- `knowledgeRequireSource=true`（默认）：知识库没命中时，回复末尾追加 AI 生成说明
- 无论开关，首行标记都会被剥掉，访客看不到

### 3. 60s 窗口由网关守，不由模型守

- 超时立即发兜底并**释放会话队列**，不等模型
- 迟到回复走 detached 分支：只有「本轮未被新消息顶掉」才补发「补充：…」
- 同会话严格串行，靠队列而非模型自律

## 错误码映射

| 场景 | 处理 |
| --- | --- |
| `401 / 403` | token 失效 → 告警 + 兜底 |
| `4016`（会话有进行中对话） | 兜底 + 释放队列，不当普通失败重试 |
| `429` | 限流 → 兜底，`retryable=true` |
| `conversation.chat.failed` | 兜底，记录 code/msg |
| 空回复 | `fallbackOnEmpty=true` 时发兜底 |
| 网络/超时 | 兜底 + 迟到补发（如启用） |

## 与 openclaw 版的差异

| | openclaw 版 | 本网关 |
| --- | --- | --- |
| Agent | 本地 openclaw Agent | Coze 智能体 `/v3/chat` |
| 宿主 | openclaw 插件进程 | 独立常驻服务 |
| 会话历史 | 网关侧拼接（建议 30 条） | Coze conversation 自维护 |
| 工具面 | 宿主工具（含执行类） | 智能体侧可控工具，无 shell |
| 知识库 | 插件内检索后注入 | 网关检索 → 变量注入 |
| 会话事件 | 支持：转人工 / 关闭后静默 | 支持：同上 |

## 果唯云接口（已对 kf.guoway.net 探测核对）

用「无凭证请求返回 401 / 不存在返回 404」的方式核对过，下面这些路径真实存在：

| 用途 | 方法 + 路径 | 状态 |
| --- | --- | --- |
| 取 token | `POST /api/v1/bot/token` | 已验证（401 `Bot 凭证无效`） |
| 发消息 | `POST /api/v1/bot/messages` | 已验证（401） |
| 转人工 | `POST /api/v1/bot/sessions/{sessionId}/transfer` | 已验证（401） |
| 会话历史 | `GET /api/v1/bot/sessions/{sessionId}/messages` | 已验证（401） |
| 会话列表 | `GET /api/v1/bot/sessions` | 已验证（401） |
| 企业信息 | `GET /api/v1/bot/tenant` | 已验证（401） |
| 知识库检索 | `GET /api/v1/bot/knowledge/search` | 已验证（401） |
| 健康检查 | `GET /api/v1/bot/ping` | 已验证（401） |
| WS 通道 | `GET /ws` | 唯一响应 upgrade 的路径（其余 404） |

`endpoints` 仍全部可配，路径变更不用改代码：

```json
"endpoints": {
  "token":    "/api/v1/bot/token",
  "messages": "/api/v1/bot/messages",
  "transfer": "/api/v1/bot/sessions/{sessionId}/transfer",
  "history":  "/api/v1/bot/sessions/{sessionId}/messages",
  "sessions": "/api/v1/bot/sessions",
  "tenant":   "/api/v1/bot/tenant",
  "knowledge":"/api/v1/bot/knowledge/search",
  "ping":     "/api/v1/bot/ping"
}
```

**还需要你确认的只有报文形状**，路径已经对上了：

1. WS 握手参数名（`bot_id` / `token`，还是 `botId` / `access_token`）
2. 入站事件名与字段（`bot_message_receive`、`msg_id`、`session_id`、`content`、`content_type`、`serve_status`、`serve_type`）
3. `POST /api/v1/bot/messages` 的 body 字段名（当前发 `session_id` / `content` / `content_type` / `msg_type` / `client_msg_id`）
4. token 响应的字段（当前兼容 `data.access_token` / `data.token`，`expires_in` 秒）
5. 转人工 body 是否需要更多字段（当前只发 `reason`）；响应里的 `queue`（在线坐席数 / 排队位次）只写日志，不参与流程

`normalizeInbound`、`unwrapData`、`searchKnowledge` 都对常见命名做了兼容，字段名不同时改一处即可。

## 上线前检查

- [ ] `config.json` 含 botSecret / cozeToken，部署后限制文件权限（Linux `chmod 600`，Windows ACL 仅服务账号可读），或改用环境变量注入
- [ ] 由守护进程（pm2/systemd/nssm）拉起，确认崩溃会自动重启
- [ ] 如需监控，配置 `GUOWAY_HEALTH_PORT` 并接入探活
- [ ] Coze 智能体已发布为 **API 服务**，`cozeBotId` 是 Bot ID 不是 App ID
- [ ] `cozeToken` 用 PAT 还是 OAuth JWT，按账号版本选；PAT 会过期
- [ ] Coze 账号是**付费版**：免费版 API 累计 500 次额度，用尽即不可调用
- [ ] 限流：发起对话 20 QPS、模型 RPM 300，多账号共享同一账号额度
- [ ] 智能体人设里已写入 `{{knowledge}}` 占位与 `[来源:xxx]` 首行协议
- [ ] 访客内容进入 Coze 的合规口径已确认
- [ ] `replyTimeoutMs` 实测过：知识库 + 工具长尾容易顶到 30s+
