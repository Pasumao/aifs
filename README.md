> **免责声明**：本项目纯vibecoding实现，很多功能没有实测，只有核心功能是测试无误的。如果有问题那欢迎提交pr，和issue。

# aifs

OpenAI 兼容 API 的非抢占式并发调度代理。**TypeScript 原生 ESM，零运行时依赖，Node ≥ 20。**

客户端与服务端是**同一套程序**，只是配置不同：

- **服务端模式**（配合本地部署 AI，如 Strata / llama.cpp / vLLM）：上游指向本地引擎，设 `--model` 强制改写为引擎模型名，`-C` 按引擎承载能力设置（如 1）。
- **客户端模式**（对接商用订阅 API，套餐给 N 并发上限）：上游指向商用 API，用 `--api-key` 或 `--api-key-env` 提供订阅密钥，`model` 保持 `null`（透传客户端请求的模型），`-C` 设为订阅上限（如 4）。不论上层同时发起多少请求，真正打到商用 API 的同时在飞请求数永远不超过 4，不会触发并发超限 429。

## 四条调度规则

1. **非抢占**：已发往上游的请求绝不因新请求优先级更高、工具回程或热调低并发而被打断；热调低并发时在飞请求自然跑完后再收缩。
2. **工具调用挂起 + 异步换手**：上游返回 `finish_reason="tool_calls"` 时，该会话进入 `tool_waiting` 状态（不占并发名额、不阻塞其他会话），队列里其他请求立即顶上；该会话带着工具结果（`role:"tool"` 消息）回来时拿到工具票，默认进入最高优先级排队（仍不打断正在运行的请求）。
3. **短提示词优先**：同一有效级别内，预估 prompt token 数小的请求先派发（最高级别除外）。
4. **多级调度防饥饿**：请求初始级别 `baseLevel`（默认 2）每排队满 `agingMs`（默认 10s）自动升 1 级，封顶 `maxLevel`（默认 5）；**最高级别一律按到达先后 FIFO**，任何请求升到顶层后必按先来后到轮到，不会饿死。

---

## 快速开始（npx 零安装）

npm 包名为 `@pasumao/aifs`（scoped 公开包），安装后同时提供 `aifs` 和 `fairshare-ai` 两个命令名。用 `npx @pasumao/aifs ...` 运行时，npm 会自动调用其中的 `aifs` 命令。

```bash
# 1. 本地模型：连接本机 8081 引擎，限制并发 4
npx @pasumao/aifs --upstream http://127.0.0.1:8081/v1 --concurrency 4

# 2. 商用订阅：API key 走环境变量，限制并发 4，指定客户端密钥
# Linux / macOS：
OPENAI_API_KEY=sk-xxx npx @pasumao/aifs -u https://api.example.com/v1 --api-key-env OPENAI_API_KEY -C 4 --client-key mykey=sk-local-123
# Windows PowerShell：
# $env:OPENAI_API_KEY="sk-xxx"; npx @pasumao/aifs -u https://api.example.com/v1 --api-key-env OPENAI_API_KEY -C 4 --client-key mykey=sk-local-123

# 3. 直接用本地打好的 tgz 运行（免全局安装）：
npx --yes --package ./aifs-0.2.0.tgz aifs --help
```

启动后默认监听 `127.0.0.1:8082`：

- 推理入口：`http://127.0.0.1:8082/v1/chat/completions`（客户端 `apiKey` 填 `clientKeys` 里的任意一个值）
- 实时控制台：`http://127.0.0.1:8082/__ui`（离线自包含、SSE 实时推送，可在线热改并发/开关、暂停、取消请求）
- 完整状态接口：`http://127.0.0.1:8082/__status`

### 配置查找、参数覆盖与纯内存规则

- **参数优先级**：命令行参数 > `AIFS_*` 环境变量 > `config.json` > 内置默认值。
- **配置文件查找顺序**（命中即止）：
  1. `--config` / `-c` 指定的路径
  2. 环境变量 `AIFS_CONFIG`
  3. 入口脚本上一级目录的 `config.json`（源码或固定目录部署时即项目根目录）
  4. 当前工作目录 `./config.json`
  5. `~/.config/aifs/config.json`（或 `$XDG_CONFIG_HOME/aifs/config.json`；若新位置不存在但旧的 `~/.config/fairshare-ai/config.json` 存在，自动兼容读取旧文件）
- **纯内存运行**：当上述位置都找不到 `config.json`、且传了任意运行参数时，基于内置默认值加参数在内存中运行，**不写 `config.json`**，避免把命令行里的密钥落盘。加 `--save-config` 才会把合并后的完整配置以 `0600` 权限写入配置文件并继续启动服务。
- **自动密钥**：未提供任何非空 `clientKeys` 时，自动生成随机客户端密钥与管理令牌，写入数据目录 `client-keys.json`（0600）与 `admin-token.txt`（0600）。**终端只打印文件路径，不打印密钥明文**。
- **配置预览**：单独使用 `--print-config` 时，把合并后的最终配置（密钥全部显示为 `***`）以纯 JSON 输出到 stdout 后退出，不启动服务、不写任何文件（若同时叠加 `--save-config`，则会先落盘再打印）。
- **完全裸跑 `npx @pasumao/aifs`**（没有任何参数且找不到配置文件）：在 `~/.config/aifs/config.json` 自动生成默认配置与随机密钥后启动。

> **两点实用说明**：
> - `--client-key` 与 `clientKeys` 是按「密钥名称」合并的：如果 `config.json` 里已有名为 `a` 的密钥，命令行传 `--client-key b=...` 会新增 `b` 而保留 `a`；同名传入则覆盖 `a`。
> - 代码内置默认端口是 `8082`，而随包附带的 `config.example.json` 预填了 `8080`（贴合常见的反向代理生产端口）。以最终实际加载或合并出的配置为准。

> **密钥安全提示（重要）**：
> - aifs 自身的日志、状态接口、参数报错绝不输出密钥明文。
> - **npm 自身的坑**：npm 在默认 `loglevel=notice` 下，会把执行的整条命令行打印到 stderr（例如 `npm notice run aifs --api-key ...`）。用 `npx` 在命令行直接传 `--api-key` 等敏感值时，建议加 `--loglevel=error`（或设环境变量 `npm_config_loglevel=error`）；更推荐用 `--api-key-env` 或 `AIFS_API_KEY` 环境变量传密钥（不会出现在命令行参数中，也不会被 `ps` 看到）。

---

## 命令行参数全表

所有选项支持 `--key value` 与 `--key=value` 两种写法；短参需与值分开写或用等号（`-p 9000` 或 `-p=9000`，不支持 `-p9000`）。布尔开关支持 `--flag`（开）、`--flag false`（识别 `true/false/1/0/yes/no/on/off`）与 `--no-flag`（关）。未知参数直接报错退出（退出码 1）；敏感参数与多余位置参数的错误提示不回显传入的值。

### 基础与上游

| 参数 | 短参 / 别名 | 默认 | 说明 |
| --- | --- | --- | --- |
| `--config <路径>` | `-c` | 按查找顺序 | 指定 config.json |
| `--port <端口>` | `-p`、`--listen-port` | `8082` | 监听端口；`0` = 系统分配空闲端口 |
| `--host <地址>` | `--listen-host` | `127.0.0.1` | 监听地址；对外暴露设 `0.0.0.0` |
| `--data-dir <目录>` | — | `data` | 审计日志与密钥文件目录。CLI 传 `--data-dir` 时相对路径按当前工作目录解析；未传时相对路径按 config.json 所在目录解析（纯内存模式下即 `~/.config/aifs/data`） |
| `--upstream <URL>` | `-u`、`--upstream-url`、`--upstream-base-url` | `http://127.0.0.1:8081/v1` | 上游 OpenAI 兼容 baseUrl（带不带末尾 `/` 均可） |
| `--api-key <密钥>` | — | 空 | 上游 API 密钥（传空字符串可清空 config.json 里的旧 key） |
| `--api-key-env <变量名>` | — | 空 | 从指定环境变量读取上游密钥（`upstream.apiKey` 非空时优先用 `apiKey`） |
| `--model <名称>` | `-m` | `null`（透传） | 强制改写发给上游的 model；传 `none` / `null` 恢复透传 |
| `--client-key <值>` | 环境变量 `AIFS_CLIENT_KEY` | 自动生成 | 客户端 Bearer 密钥；可重复传、逗号分隔、`名称=密钥` 或裸密钥（裸密钥自动命名 `cli1`、`cli2`…） |
| `--admin-token <令牌>` | — | 自动生成或配置文件值 | 管理接口 Bearer 令牌 |

### 并发调度（对应 `scheduler.*`）

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `-C, --concurrency <数>`（别名 `--concurrency-override`） | `1` | 并发上限（1 = 严格串行，4 = 最多同时打 4 个到上游） |
| `--base-level <0..64>` | `2` | 新请求默认初始优先级 |
| `--max-level <1..64>` | `5` | 最高优先级（最高级严格 FIFO 防饥饿） |
| `--aging <ms>`（别名 `--aging-ms`） | `10000` | 排队每满多少 ms 升 1 级；`0` = 关闭老化 |
| `--short-prompt-first` / `--no-short-prompt-first` | `true` | 非最高级同级内短提示词优先 |
| `--tool-return-boost` / `--no-tool-return-boost` | `true` | 工具回程请求直接进入最高级 |
| `--tool-wait-remember <ms>`（别名 `--tool-wait-remember-ms`） | `300000` | 工具执行挂起状态保留时长（0 = 不过期） |
| `--max-inflight-per-session <数>` | `0` | 单会话同时在飞上限（0 = 不限） |
| `--max-queue-wait <ms>`（别名 `--max-queue-wait-ms`） | `180000` | 排队最长等待，超时返回 503（0 = 永不超时） |
| `--pause` / `--no-pause` | `false` | 启动即暂停派发新请求（在飞请求不抢占、照常跑完） |

### 限额、超时、审计与运行模式

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `--idle-timeout <ms>`（别名 `--idle-timeout-ms`） | `120000` | 上游空闲超时（收不到任何字节即触发）；0 = 禁用 |
| `--max-context <tokens>` | `none` | 上下文窗口预算；`none` 或 `0` 表示不限制 |
| `--max-output <tokens>` | `none` | 输出 `max_tokens` 全局上限；`none` 或 `0` 表示不限制 |
| `--chars-per-token <数>` | `3` | token 粗估换算（消息字符数 ÷ 此值） |
| `--reserve-tokens <数>` | `16` | 上下文预算预留输出 token 余量 |
| `--protect-status` / `--no-protect-status` | `true` | 非回环地址读取状态接口是否要求 adminToken（本机回环始终免令牌） |
| `--audit` / `--no-audit` | `true` | 审计记录与内存事件环开关 |
| `--print-config` | — | 打印脱敏后的最终配置（纯 JSON）后退出 |
| `--save-config` | — | 把合并后的完整配置原子写入 config.json（0600）后继续启动 |
| `-h, --help` | — | 打印帮助信息 |
| `-V, -v, --version` | — | 打印版本号 |

### 环境变量对照表

| 环境变量 | 对应参数 | 说明 |
| --- | --- | --- |
| `AIFS_CONFIG` | `--config` | 配置文件路径 |
| `AIFS_HOST` | `--host` | 监听地址 |
| `AIFS_PORT` | `--port` | 监听端口 |
| `AIFS_UPSTREAM` / `AIFS_UPSTREAM_URL` | `--upstream` | 上游 baseUrl |
| `AIFS_API_KEY` | `--api-key` | 上游密钥（推荐用环境变量传密钥） |
| `AIFS_API_KEY_ENV` | `--api-key-env` | 上游密钥所在的环境变量名 |
| `AIFS_MODEL` | `--model` | 强制改写的模型名（不需要时请不要设置此变量；设为空字符串等同未设置） |
| `AIFS_CONCURRENCY` | `--concurrency` | 并发上限 |
| `AIFS_ADMIN_TOKEN` | `--admin-token` | 管理令牌 |
| `AIFS_CLIENT_KEY` | `--client-key` | 客户端密钥（支持 `名=密钥` 或逗号分隔） |

环境变量中的空字符串一律视为「未设置」（因此环境变量适合设置参数，清空参数请用对应 CLI 写法，如 `--model none`）。

---

## 客户端调用

把客户端的 `baseUrl` 指向 aifs，apiKey 填 `clientKeys` 里的任意一个值。协议与 OpenAI 一致，支持流式 SSE 与非流式 JSON：

```
POST http://<aifs>/v1/chat/completions
Authorization: Bearer <clientKey>
```

可选请求头：

- `x-proxy-session: <会话ID>`：标识同一会话（用于会话统计和工具等待识别）。不传则自动取首条非 system 消息的前缀哈希，再退化为客户端 IP。
- `x-proxy-priority: high | io | normal | batch | 0..5`：指定初始级别（`io` = 最高级，`high` = 次高级，`batch` = 0 级，`normal` = `baseLevel`）。

## 观测与控制接口速查

读取状态：本机回环地址（127.x / ::1）免令牌；非回环地址默认需带 `Authorization: Bearer <adminToken>`（由 `admin.protectStatus` 控制）。

| 路径 | 内容 |
| --- | --- |
| `/__ui` | 离线自包含实时控制台（SSE 实时推送，断线自动退 2s 轮询） |
| `/__status` | 完整快照：脱敏配置、队列、在飞、会话、工具等待、计数器、最近事件、上游状态 |
| `/__status/summary` | 紧凑摘要（并发 C、running、queued、freeSlots、工具等待数、RPM、p50/p95、token 计数） |
| `/__status/queue` | 队列与各级人数分布，队列已按下一次实际派发顺序排好 |
| `/__status/running` | 在飞请求明细（运行时长、已收字节、空闲时长、上游状态码） |
| `/__status/sessions` | 会话表与工具等待时长 |
| `/__status/config` | 当前生效的全部参数（脱敏） |
| `/__status/metrics`、`/metrics` | JSON 指标；加 `?format=prometheus` 或直接访问 `/metrics` 得 Prometheus 文本 |
| `/__status/events`、`/__status/audit` | 调度事件环、已完成请求审计记录 |
| `/__status/stream` | SSE 实时状态流（变化 150ms 节流推送，5s 心跳） |
| `/healthz` | 极简存活探针 |

管理写接口均需 `Authorization: Bearer <adminToken>`（`adminToken` 为空时一律返回 403）：

```bash
# 热改并发为 4（立即生效；persist:true 同时原子写入 config.json）
curl -X POST http://127.0.0.1:8082/__admin/config \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"scheduler":{"concurrency":4},"persist":true}'

# 暂停 / 恢复派发（在飞请求照常跑完）
curl -X POST http://127.0.0.1:8082/__admin/pause \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"paused":true}'

# 取消排队中的请求（对在飞请求默认返回 409 保护，force:true 才中止上游）
curl -X POST http://127.0.0.1:8082/__admin/cancel \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"id":"<requestId>","force":false}'
```

热改支持 `scheduler`、`upstream`、`budget`、`timeouts`、`admin`、`clientKeys`、`clientPriorities`、`identity`、`audit`、`adminToken`；`listenHost`、`listenPort`、`dataDir` 需重启才能改，热改时会在返回的 `rejected` 数组中列出。

---

## 源码运行、全局安装与 systemd 部署

从源码构建运行：

```bash
git clone https://github.com/Pasumao/aifs.git
cd aifs
npm install
npm run build
cp config.example.json config.json   # 按需修改 upstream、clientKeys、adminToken
chmod 600 config.json
npm start                            # 等价于 node dist/cli.js，可追加任意 CLI 参数
```

从 npm 全局安装（安装后直接用 `aifs` 或 `fairshare-ai` 命令）：

```bash
npm install -g @pasumao/aifs
aifs --config /path/to/config.json    # 或 fairshare-ai
```

从本地 tgz 全局安装时，**先打包成 tgz 再安装**（不要 `npm i -g .`，目录全局安装不经过 `files` 白名单过滤，会把本地 `config.json` 和 `data/` 里的密钥拷进全局目录）：

```bash
npm pack --pack-destination /tmp/pkg
sudo npm i -g /tmp/pkg/aifs-0.2.0.tgz
aifs --config /path/to/config.json    # 或 fairshare-ai
```

systemd 部署参考 `deploy/fairshare-ai.service`。`SIGTERM` 会触发优雅关闭：停止接收新连接并等待最多 5 秒让在飞请求跑完后退出（退出码 0），因此单元文件使用 `Restart=always`（显式 `systemctl stop` 不会自动重启）。

8460 服务器面板模块（`/home/psm/server-panel/server/modules/fairshare.js`）**无需任何修改**：本项目保留了 `/__proxy/state`、`data/audit.ndjson`、`/__proxy/admin` 和 `/__ui` 兼容接口。另外 `/v1/models` 在透传上游模型列表时会自动补齐缺失的顶层 `context_window` / `max_output_tokens`（兼容只认 `context_window` 的客户端），且客户端主动取消请求不会触发面板误报上游离线。

## 测试与发布

```bash
npm run typecheck   # 全量类型检查（含 test/）
npm test            # pretest 清理 dist-test；编译最新 dist/ 与测试到 dist-test/ 后运行 26 项 node:test 测试
```

发布到 npm 官方源（需先 `npm login` 或配置好 token；账号开启 2FA 时按提示输入验证码）：

```bash
npm pack --dry-run   # 检查发布文件清单（仅模拟，不上传；会自动执行 prepack 构建）
npm publish          # publishConfig 已锁定官方源并设置 access=public（scoped 包默认私有，必须带此项）
```

`package.json` 的 `files` 白名单只包含 `dist/`、`public/`、`README.md`、`当前实现文档.md`、`config.example.json`（npm 另自动附带 `package.json` 和 `LICENSE`），打包与 `publish` 前都会通过 `prepack` 自动重新编译 `dist/`。

---

更深入的调度算法推导、转发实现细节、全部配置字段默认值与接口返回结构见包根目录的 **`当前实现文档.md`**（在源码仓库或本地环境中可直接查看：[当前实现文档.md](当前实现文档.md)；在 npm 网页上阅读时，该文件已随包发布，安装包根目录即可找到）。
