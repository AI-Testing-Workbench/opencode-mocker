# blank：webview 白屏复现套件使用指南

复现目标 bug：TestAgent 插件 webview 白屏。四个子场景分别对应代码分析出的四类根源。

## 子场景与对应根源

| 子场景    | 复现的白屏根源                                                                 |
| --------- | ------------------------------------------------------------------------------ |
| notify    | 会话跑完弹「任务完成」系统通知 → 点通知/切屏回来 → 白屏。对应 `revealWebview()` 调用不存在的 `testagent.new.focus` 命令（KiloProvider.ts:5025）+ 隐藏期渲染堆积 |
| hidden    | 任务运行中切走（面板隐藏/窗口失焦），流式消息不停推送且渲染任务堆积 → 切回瞬间爆发 → 假死或 renderer OOM 永久白屏（无任何日志） |
| subtask   | 父会话派发 task 子代理，子代理输出 MB 级内容 → `handleSyncSession` 全量（无分页）`messagesLoaded` 推送（KiloProvider.ts:2381）+ TaskToolExpanded 内联全量渲染 → OOM |
| links     | 点击消息里的链接 → webview 整体导航离开 → 白屏且无日志（无全局导航守卫；历史提交 76273e574/8f07dbca7 只修了局部） |

## 前置条件

1. 启动 mock LLM（**需要重启**才能加载 blank 场景代码）：

   ```bash
   cd packages/opencode-mocker
   node server.js   # http://localhost:3100
   ```

2. 配置指向 mocker 的自定义 provider（与 TASK_RACE_TEST.md 相同）：

   ```json
   { "id": "mock", "apiBase": "http://localhost:3100/v1", "apiKey": "mock-key",
     "models": [{ "id": "mock-model", "name": "Mock Model" }] }
   ```

3. 打开控制面板 `http://localhost:3100/`，场景选 **Blank — webview 白屏复现套件**，
   选子场景后点「应用配置」。也可命令行切换：

   ```bash
   curl -X POST localhost:3100/api/scenario -H 'Content-Type: application/json' \
     -d '{"mode":"blank","blankCase":"notify","blankRunMs":120000}'
   ```

## 各场景操作步骤

### notify — 完成通知 + 切屏回来（最贴近用户报告的路径）

1. 参数：`blankRunMs` 建议 120000（2 分钟，留出切屏时间）
2. 在 TestAgent 新会话发送任意消息，任务开始长时间输出
3. **切走**（切到其他应用/最小化窗口）
4. 等待系统弹出「任务完成」通知
5. 观察点 A：**点击通知** → 面板是否被带回前台（预期失败：命令不存在）
6. 观察点 B：手动切回 TESTAGENT 面板 → 是否白屏
7. 白屏时验证：`Developer: Open Webview Developer Tools` 是否显示 "Page crashed"；
   Output → Extension Host 里是否还有 `✅ webviewReady received`

### hidden — 隐藏期堆积

1. 参数：`blankRunMs` 300000、`blankChunkKB` 32、`blankChunkMs` 10（高强度）
2. 发送任意消息后**立刻切到别的侧边栏面板或最小化窗口**
3. 1~2 分钟后切回 → 观察是白屏假死（主线程爆发）还是永久白屏（renderer 崩溃）
4. 同时用任务管理器观察 "Code Renderer" 进程内存

### subtask — 子会话大 payload

1. 参数：`blankSubtaskMB` 8（内存小的机器先用 2~4）、`blankChunkKB` 64、`blankChunkMs` 5
2. 新会话发送任意消息 → 父会话派发 task 子代理 → 子代理输出 MB 级内容
3. 观察点：TaskToolExpanded 卡片展开渲染时 webview 是否卡死/白屏；
   任务完成后切走再回来是否放大问题

### links — 链接导航白屏

1. 新会话发送任意消息，模型回复 10 种链接探针
2. **依次点击**，重点验证标注「预期白屏」的：
   - 原始 HTML `<a>` 无 target
   - `mailto:` / `tel:` / 自定义 scheme
   - 无扩展名相对路径 `[docs](./docs)`
3. 命中即：页面变纯白、DevTools 无 JS 错误、Extension Host 日志无 webview crash
   —— 因为导航销毁了整个 JS 上下文（beacon 也一起死）

## 协议自测（不开 webview）

```bash
node server.js &
node test-blank.js   # 验证 4 个子场景响应形态
```

## 判定标准

- **永久白屏 + 无任何日志** → renderer 进程崩溃或页面被导航替换（notify/hidden/subtask/links 的预期产物）
- **白屏但稍后恢复** → 主线程被堆积任务阻塞（hidden 典型）
- **出现红色崩溃卡片** → JS 异常被 ErrorBoundary 捕获，**不是**本套件目标场景，
  把卡片堆栈发回来单独分析
