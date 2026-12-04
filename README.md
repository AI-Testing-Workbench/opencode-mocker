# OpenCode Mocker

Mock LLM Server for OpenCode/TestAgent Testing

一个灵活的模拟服务器，用于测试 LLM 集成的各种场景，包括正常操作、错误、延迟和网络问题。

## 快速开始

```bash
# 启动服务器
node server.js

# 在另一个终端运行测试
node test-client.js
```

服务器将在 http://localhost:3100 启动。

## 测试场景

### 🔁 连续相同内容检测测试（新增！）

测试模型连续 3 次返回完全相同内容时的死循环保护：

```bash
# 方法 1：自动化测试脚本
./test-duplicate-response.sh

# 方法 2：手动运行测试
node test-duplicate-response.js
```

**测试内容**：
- 模拟模型连续 3 次返回相同的文本和工具调用
- 验证系统能否正确检测并自动停止
- 确认在第 3 步后停止，不继续执行第 4 步

**场景文件**：`scenarios/duplicate-response-scenario.js`

### 🖼 工具样式全览（showcase）

一次会话演示 webview 全部工具卡片形态，用于样式走查：

```bash
node server.js
curl -X POST localhost:3100/api/scenario -H 'Content-Type: application/json' -d '{"mode":"showcase"}'
# webview 里新建会话，发送：样式秀
```

自动依次触发（每收到一个工具结果推进一步，provider 自动重试按 tool_call_id 幂等去重）：
`todowrite(+reasoning) → bash pwd（探测工作区，跨 macOS/Windows）→ bash 成功 → bash 超长输出 5000 行（截断+文件链接）→ bash 超时（黄色警告环）→ bash 失败（红标题）→ write → edit → apply_patch（多文件卡）→ read → read 缺参（校验错误卡）→ glob → grep → webfetch 错误 → webfetch 成功（mocker /health）→ task 纯文本子代理 → task 带工具子代理（嵌套工具行）→ question（单选+多选+自由输入）→ 强制 HTTP 500（ErrorDisplay+重试按钮，需点一次重试继续）→ 长 markdown 流式收尾（代码块/表格/嵌套列表/引用/行内文件引用）`。

说明：
- 共 20 步；倒数第 2 步返回 500，消息流出现错误卡片，点「重试」才继续收尾
- 第 0 步带 `reasoning_content`，可顺带检查推理行样式
- 演示文件写到工作区 `.testagent-showcase.md`、`showcase-patch-1.txt`、`showcase-patch-2.txt`，看完手动删除
- question 步骤会阻塞等待你在弹窗里作答，作答后继续
- 两种子代理（纯文本 / 带工具）由 prompt 关键词自动识别，天然终止
- Windows 下超时演示自动改用 `ping -n 31`，失败演示改用 `& exit 3`

### 🛑 Abort 测试

测试 session abort 后 UI 状态恢复：

```bash
# 方法 1：自动化测试
./test-abort.sh

# 方法 2：手动测试脚本
node test-abort-scenario.js
```

查看详细说明：[ABORT_TEST.md](./ABORT_TEST.md)

### 🎭 其他测试场景

- **scenario**: 多轮对话场景（支持工具调用）
- **duplicate-response**: 连续 3 次返回相同内容（死循环检测）🔁
- **echo**: 回显用户输入
- **fixed**: 返回固定响应
- **delay**: 延迟响应
- **bigdata**: 大数据传输
- **error**: HTTP 错误
- **longrun**: 长时间运行
- **reset**: 连接重置
- **hang**: 流挂起
- **stream-error**: 流传输错误
- **tool-hang**: 工具调用挂起
- **thinking-hang**: 思考内容后挂起
- **flaky**: 前 N 次调用失败后自动恢复 🎲（YOLO 错误中断自动化测试专用，含 mid/http/empty/truncate 四形态）
- **slow-turn**: 单轮拖超 5 分钟 🐢（复现 extension→CLI 的 `UND_ERR_HEADERS_TIMEOUT`）
- **longturns**: 长轮次对话压测 🔁（自驱动 50/100/150 轮，测 webview 多轮渲染是否崩）

### 🔁 长轮次压测（webview 崩溃测试）

无需人工输入：mocker 每条回复都附带一个无害的 `bash echo` 工具调用，客户端执行工具后自动回灌并再次请求，
自驱动跑满 N 轮后发收尾消息结束。每轮 ≈ 1 条助手消息 + 1 次工具往返（50/100/150 轮约产生
100/200/300 条消息项），用于压测 webview 在长对话下的渲染与内存稳定性。

```bash
# 切换并设置轮数（turnDelayMs 控制每轮节奏，0 = 最快加压）
curl -X POST localhost:3100/api/scenario \
  -H 'Content-Type: application/json' \
  -d '{"mode":"longturns","turns":100,"turnDelayMs":300}'

# 不打开 webview，先用驱动脚本自校验轮数是否精确（50/100/150）
npm run test:longturns -- 100
```

然后在 VS Code 里向该 mock 提供商发一条消息，对话即可自动跑到设定轮数；观察 webview 是否白屏、
卡死或崩溃。也可在 http://localhost:3100 控制面板中选择 "Long Turns" 并选 50/100/150 轮。

查看 YOLO 错误中断测试指南：[YOLO_ERROR_TEST.md](./YOLO_ERROR_TEST.md)

### 大文本流式内存压测（memhog）

用于向 TestAgent webview 持续施加文本和消息累积压力。每轮流式输出指定大小的随机文本，再调用一次小型 `bash echo` 自动进入下一轮；该场景不依赖工具输出绕过 CLI 的截断保护。

```bash
node server.js

# 300 轮，每轮 4 MiB，64 KiB 分片，分片间隔 10ms
curl -X POST http://localhost:3100/api/scenario \
  -H 'Content-Type: application/json' \
  -d '{"mode":"memhog","memhogTurns":300,"memhogMB":4,"memhogChunkKB":64,"memhogDelayMs":10}'
```

也可在控制面板选择“Memhog - 大文本流式内存压测”并应用。TestAgent 提供商须使用 OpenAI 兼容的 `http://localhost:3100/v1`，允许 `bash` 工具，并选择足够的执行步数。在新会话选择该提供商后发送一条消息，即开始自动压测。

| 参数 | 默认值 | 范围 |
| --- | --- | --- |
| `memhogTurns` | 300 | 1–1000 轮 |
| `memhogMB` | 4 | 每轮 0.01–32 MiB 文本 |
| `memhogChunkKB` | 64 | 每个分片 1–256 KiB |
| `memhogDelayMs` | 10 | 分片间隔 0–1000 ms |

300 × 4 MiB 累计约 1.17 GiB 文本，这与实际 JavaScript 堆用量不同，不能据此预测固定的崩溃轮数。使用 Webview Developer Tools 的内存面板记录堆快照，并观察 renderer 进程内存；崩溃后仍需用转储或日志确认是否为内存不足（OOM）。在 TestAgent 中停止任务会关闭当前流，切换 mocker 场景不会停止正在发送的响应。

每次应用配置都会重置 memhog 的会话计数。使用 `x-opencode-session` 或 `x-session-affinity` 识别会话，缺少这些请求头时按第一条用户消息区分，因此多个测试应使用不同提示。压缩请求返回简短纯文本，带会话请求头的正常请求继续原来的轮次。是否清理历史、自动压缩或提前停止仍由实际 CLI 决定。

服务端请求体上限默认提升为 256 MiB，可通过 `BODY_LIMIT=512mb node server.js` 调整。若历史回灌先触发 HTTP 413、CLI 内存不足或步数限制，这不代表已复现 webview OOM。压测日志只保留最近四条消息的短预览，避免重复记录完整历史。

```bash
# 先验证模拟器协议，默认 3 轮 × 0.125 MiB，不打开 webview
npm run test:memhog

# 指定轮数、每轮大小及服务地址
npm run test:memhog -- 3 4 http://localhost:3100
```

驱动脚本验证完整历史回灌、精确输出大小、流式与非流式响应、轮次收尾、配置校验、压缩后续跑及取消行为，结束时恢复原场景配置。应对独立测试实例执行，避免重置正在进行的压测。脚本通过仅说明模拟器协议正常。

### 🐢 headersTimeout 复现

复现 `TypeError: fetch failed` / `UND_ERR_HEADERS_TIMEOUT`：`/session/:id/resume` 同步阻塞，
要等整轮跑完才回响应头，而扩展侧 undici 默认 `headersTimeout = 300s`。

```bash
# 切到 slow-turn：首轮注入失败 + 后续慢轮 330s
curl -X POST localhost:3100/api/scenario \
  -H 'Content-Type: application/json' \
  -d '{"mode":"slow-turn","slowStyle":"stream","slowTurnMs":330000,"slowFailFirst":true,"slowFailTimes":1}'

# 验证 mocker 能否稳定拖够时长（8 项检查）
npm run test:headers-timeout
```

> ⚠️ `slowFailFirst` 必开：`canContinue()` 要求 assistant 消息带 `error` 才显示「继续任务」按钮，
> 首轮正常完成就走不到 `resume`，也就复现不了。

查看完整复现与回归步骤：[HEADERS_TIMEOUT_TEST.md](./HEADERS_TIMEOUT_TEST.md)

## 场景配置

### 通过 Web UI

访问 http://localhost:3100 打开配置面板。

### 通过 API

```bash
# 切换到 abort 测试场景
curl -X POST http://localhost:3100/api/scenario \
  -H "Content-Type: application/json" \
  -d '{"mode":"scenario","loopCount":1}'

# 切换到错误场景
curl -X POST http://localhost:3100/api/scenario \
  -H "Content-Type: application/json" \
  -d '{"mode":"error","statusCode":500,"message":"Internal Server Error"}'
```

## 工具 Mock

配置工具调用的模拟响应：

```bash
# 启用工具 mock 模式
curl -X POST http://localhost:3100/api/tools \
  -H "Content-Type: application/json" \
  -d '{"enabled":true}'

# 配置特定工具的响应
curl -X POST http://localhost:3100/api/tools/read_file \
  -H "Content-Type: application/json" \
  -d '{
    "enabled": true,
    "response": {
      "title": "Read File",
      "output": "Custom file content",
      "metadata": {"path": "/custom/path.txt"}
    },
    "delay": 1000,
    "error": null
  }'
```

## 日志

所有请求都会记录到 `logs/` 目录：

```bash
# 查看所有请求
cat logs/all_requests.jsonl | jq .

# 实时查看请求
tail -f logs/all_requests.jsonl | jq .
```

## 场景文件

自定义场景保存在 `scenarios/` 目录：

- `opencode-scenario.js` - OpenCode 客户端场景
- `web-project-scenario.js` - Web 项目场景
- `duplicate-response-scenario.js` - 连续相同内容测试场景（新增）
- `abort-test-scenario.js` - Abort 测试场景

## 文件结构

```
opencode-mocker/
├── server.js                          # 主服务器
├── scenarios/                         # 场景定义
│   ├── opencode-scenario.js
│   ├── web-project-scenario.js
│   ├── duplicate-response-scenario.js # 新增
│   └── abort-test-scenario.js
├── test-duplicate-response.js         # 连续相同内容测试脚本（新增）
├── test-duplicate-response.sh         # 快速测试脚本（新增）
├── test-abort-scenario.js             # Abort 测试脚本
├── test-abort.sh                      # 快速测试脚本
├── ABORT_TEST.md                      # Abort 测试文档
├── test-headers-timeout.js            # headersTimeout 复现验证脚本
├── HEADERS_TIMEOUT_TEST.md            # headersTimeout 复现文档
├── test-client.js                     # 通用测试客户端
├── test-stream.js                     # 流式测试
├── test-tool-mocker.js                # 工具 mock 测试
├── logs/                              # 请求日志
└── public/                            # Web UI
```

## API 端点

### LLM API

- `POST /v1/chat/completions` - 聊天补全（兼容 OpenAI API）

### 管理 API

- `GET /health` - 健康检查
- `GET /api/scenario` - 获取当前场景配置
- `POST /api/scenario` - 更新场景配置
- `GET /api/tools` - 获取工具 mock 配置
- `POST /api/tools` - 更新工具 mock 配置
- `POST /api/tools/:toolName` - 更新单个工具配置
- `POST /api/tools/reset` - 重置工具配置

## 环境变量

```bash
PORT=3100  # 服务器端口（默认 3100）
```

## 使用示例

### 在 TestAgent 中使用

配置自定义提供商：

```json
{
  "providers": {
    "custom": [{
      "id": "mocker",
      "name": "Mock LLM",
      "apiBase": "http://localhost:3100/v1",
      "apiKey": "mock-key",
      "models": [{
        "id": "mock-model",
        "name": "Mock Model"
      }]
    }]
  }
}
```

### 作为测试依赖

```javascript
const fetch = require('node-fetch');

async function testLLM() {
  const response = await fetch('http://localhost:3100/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'mock-model',
      messages: [
        { role: 'user', content: 'Hello!' }
      ],
      stream: false
    })
  });
  
  const data = await response.json();
  console.log(data.choices[0].message.content);
}
```

## 贡献

欢迎提交 Issue 和 Pull Request！

## License

MIT
