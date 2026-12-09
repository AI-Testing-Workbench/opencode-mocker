/**
 * webview 白屏复现套件（mode = 'blank'，用 blankCase 选子场景）
 *
 * 对应代码分析出的四类白屏根源：
 * - notify  ：长时间跑一轮 → busy→idle 触发系统“任务完成”通知。
 *            用于复现「通知弹出 → 切屏回来 → 白屏」链路
 *            （配合扩展宿主 revealWebview 调用不存在命令的 bug）。
 * - subtask ：父会话派发 task 子代理，子代理输出 MB 级内容。
 *            用于复现 handleSyncSession 全量（无分页）messagesLoaded 推送 +
 *            TaskToolExpanded 内联渲染全部子会话 parts → renderer OOM/假死。
 * - links   ：输出 10 种链接形态（markdown http / 原始 HTML <a> / mailto /
 *            tel / 无扩展名相对路径 / 自定义 scheme / 锚点 / 裸 URL / 表格内链接）。
 *            用于复现「点击链接 → webview 导航 → 无日志白屏」。
 * - hidden  ：高频大块流式 + 重渲染内容（代码块/表格/长列表）。
 *            用于复现「隐藏期间流式推送不停 → 切屏回来一次性爆发 → 白屏」。
 */
const { randomBytes, randomUUID } = require('node:crypto');

const CASES = ['notify', 'subtask', 'links', 'hidden'];

const ranges = {
  blankRunMs: [5000, 1800000],
  blankChunkKB: [1, 256],
  blankChunkMs: [0, 2000],
  blankSubtaskMB: [0.1, 64],
};

function configure(body) {
  const settings = {};
  if (body.blankCase !== undefined) {
    if (!CASES.includes(body.blankCase)) return { error: `blankCase 必须是 ${CASES.join(' / ')}` };
    settings.blankCase = body.blankCase;
  }
  for (const [key, range] of Object.entries(ranges)) {
    if (body[key] === undefined) continue;
    const value = Number(body[key]);
    if (!Number.isFinite(value) || value < range[0] || value > range[1]) {
      return { error: `${key} 必须在 ${range[0]} 到 ${range[1]} 之间` };
    }
    settings[key] = value;
  }
  return settings;
}

// ── SSE 工具 ──

function sseHead(res) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
}

function frame(id, created, model, delta, finish = null) {
  return `data: ${JSON.stringify({
    id, object: 'chat.completion.chunk', created, model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// 背压写入：消费端慢时等待 drain，避免 socket 缓冲把 mocker 自己撑爆。
function writeFrame(res, controller, value) {
  if (controller.signal.aborted) return Promise.resolve(false);
  if (res.write(value)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (ok) => {
      controller.signal.removeEventListener('abort', abort);
      resolve(ok);
    };
    const drain = () => done(true);
    const abort = () => done(false);
    res.once('drain', drain);
    controller.signal.addEventListener('abort', abort, { once: true });
  });
}

// 重渲染 markdown 块：标题/段落/列表/表格/代码块，触发 marked + Shiki + 布局成本
function heavyBlock(n) {
  return [
    `### 压测段落 ${n}（渲染负载对照）`,
    '',
    '这是一段用于 webview 渲染压力测试的正文，包含较长的中文句子以撑开 markdown 解析、样式计算与布局成本。',
    '',
    '- 列表项 A：测试编排场景执行中，请勿切换面板',
    '- 列表项 B：观察切屏回来后是否白屏或假死',
    '',
    '| 指标 | 值 | 说明 |',
    '| --- | --- | --- |',
    `| 轮次 | ${n} | 当前输出序号 |`,
    '| 状态 | running | blank 场景 |',
    '',
    '```ts',
    `const step${n} = { index: ${n}, items: Array.from({ length: 64 }, (_, i) => i * ${n}) };`,
    `console.log(step${n}.items.reduce((a, b) => a + b, 0));`,
    '```',
    '',
  ].join('\n');
}

// ── notify / hidden：单轮长时间流式输出 ──

async function longStreamCase(res, cfg, stream, model, caseName) {
  const deadline = Date.now() + cfg.blankRunMs;
  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);

  if (!stream) {
    let content = '';
    let n = 0;
    while (content.length < cfg.blankRunMs / 10) content += heavyBlock(++n);
    return res.json({
      id, object: 'chat.completion', created, model,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: Math.ceil(content.length / 4), total_tokens: 100 },
    });
  }

  sseHead(res);
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  if (!await writeFrame(res, controller, frame(id, created, model, { role: 'assistant', content: '' }))) return;

  let n = 0;
  const started = Date.now();
  let lastReport = started;
  while (Date.now() < deadline && !controller.signal.aborted) {
    let piece = heavyBlock(++n);
    if (caseName === 'hidden') {
      // 隐藏期堆积场景：额外灌入随机大块文本，放大消息体与内存压力
      const extra = randomBytes(Math.max(0, cfg.blankChunkKB * 1024 - piece.length));
      piece += `\n\`${extra.toString('hex').replace(/(.{160})/g, '$1\n')}\`\n\n`;
    }
    if (!await writeFrame(res, controller, frame(id, created, model, { content: piece }))) break;
    if (cfg.blankChunkMs) await sleep(cfg.blankChunkMs);
    if (Date.now() - lastReport >= 30000) {
      lastReport = Date.now();
      console.log(`  🖥️ blank/${caseName}: 已输出 ${n} 块，${Math.round((Date.now() - started) / 1000)}s / ${Math.round(cfg.blankRunMs / 1000)}s`);
    }
  }
  if (controller.signal.aborted) {
    console.log(`  🖥️ blank/${caseName}: 客户端断开，停止输出（共 ${n} 块）`);
    return;
  }
  console.log(`  🖥️ blank/${caseName}: ✅ 完成，共 ${n} 块，耗时 ${Math.round((Date.now() - started) / 1000)}s`);
  const done = `\n\n✅ blank/${caseName} 完成：共 ${n} 块，耗时 ${Math.round((Date.now() - started) / 1000)}s。现在切走再切回 webview 观察是否白屏。`;
  await writeFrame(res, controller, frame(id, created, model, { content: done }));
  await writeFrame(res, controller, frame(id, created, model, {}, 'stop'));
  await writeFrame(res, controller, 'data: [DONE]\n\n');
  res.end();
}

// ── links：各类链接白屏探针 ──

function linksCase(res, stream, model) {
  const content = [
    '# webview 链接白屏探针',
    '',
    '逐个点击下面的链接。**预期白屏**的项点击后 webview 会整体导航、页面变白且无任何日志（这正是 bug）。',
    '',
    '## 1. markdown http 链接（预期安全：marked 已加 target=_blank）',
    '[example.com](https://example.com)',
    '',
    '## 2. 原始 HTML a 无 target（预期白屏：直通 innerHTML，点击导航 webview）',
    '<a href="https://example.com">原始 HTML 链接</a>',
    '',
    '## 3. mailto（预期白屏：非文件路径不被拦截）',
    '<a href="mailto:test@example.com">发邮件</a>',
    '',
    '## 4. tel（预期白屏）',
    '<a href="tel:+10086">拨打电话</a>',
    '',
    '## 5. 无扩展名相对路径（预期白屏：extractFilePathFromHref 返回 undefined）',
    '[docs 目录](./docs)',
    '',
    '## 6. 带扩展名相对路径（预期安全：按文件打开）',
    '[README.md](./README.md)',
    '',
    '## 7. 自定义 scheme（预期白屏）',
    '<a href="custom-protocol://do-something">custom scheme</a>',
    '',
    '## 8. 页内锚点（预期安全：仅滚动）',
    '<a href="#sec-anchor">跳到锚点</a>',
    '<div id="sec-anchor">锚点目标</div>',
    '',
    '## 9. 表格里的 markdown 链接（预期安全）',
    '| 名称 | 链接 |',
    '| --- | --- |',
    '| kilo | [github](https://github.com/Kilo-Org/kilocode) |',
    '',
    '## 10. 裸 URL autolink（预期安全）',
    'https://example.com/bare',
    '',
    '> 若第 2/3/4/5/7 项点击后白屏：确认「无全局导航守卫」根源。',
  ].join('\n');
  if (stream) {
    const id = `chatcmpl-${randomUUID()}`;
    const created = Math.floor(Date.now() / 1000);
    sseHead(res);
    res.write(frame(id, created, model, { role: 'assistant', content: '' }));
    for (const line of content.split('\n')) {
      res.write(frame(id, created, model, { content: line + '\n' }));
    }
    res.write(frame(id, created, model, {}, 'stop'));
    res.write('data: [DONE]\n\n');
    return res.end();
  }
  return res.json({
    id: `chatcmpl-${randomUUID()}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300 },
  });
}

// ── subtask：父子会话大 payload ──

async function subtaskCase(req, res, cfg, messages, stream, model) {
  const last = messages[messages.length - 1];
  const text = typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content ?? '');

  // 子会话：MOCKBLOAT 关键词 → 流式输出 blankSubtaskMB 内容
  if (last?.role === 'user' && text.includes('MOCKBLOAT')) {
    const bytes = Math.round(cfg.blankSubtaskMB * 1024 * 1024);
    const chunkSize = cfg.blankChunkKB * 1024;
    const id = `chatcmpl-${randomUUID()}`;
    const created = Math.floor(Date.now() / 1000);
    console.log(`  🧵 blank/subtask: 子会话输出 ${cfg.blankSubtaskMB}MB（chunk ${cfg.blankChunkKB}KB / ${cfg.blankChunkMs}ms）`);

    if (!stream) {
      let out = '';
      while (Buffer.byteLength(out, 'utf8') < bytes) {
        out += randomBytes(Math.min(chunkSize, 4096)).toString('hex').replace(/(.{200})/g, '$1\n');
      }
      return res.json({
        id, object: 'chat.completion', created, model,
        choices: [{ index: 0, message: { role: 'assistant', content: out.slice(0, bytes) + '\n【子会话完成】全部用例已生成。' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: Math.ceil(bytes / 4), total_tokens: 100 },
      });
    }

    sseHead(res);
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    if (!await writeFrame(res, controller, frame(id, created, model, { role: 'assistant', content: '' }))) return;
    let sent = 0;
    while (sent < bytes && !controller.signal.aborted) {
      const size = Math.min(chunkSize, bytes - sent);
      const piece = randomBytes(Math.ceil(size / 2)).toString('hex').replace(/(.{160})/g, '$1\n').slice(0, size);
      if (!await writeFrame(res, controller, frame(id, created, model, { content: piece }))) break;
      sent += Buffer.byteLength(piece, 'utf8');
      if (cfg.blankChunkMs) await sleep(cfg.blankChunkMs);
    }
    if (controller.signal.aborted) {
      console.log(`  🧵 blank/subtask: 子会话被中断（已输出 ${Math.round(sent / 1024 / 1024 * 10) / 10}MB）`);
      return;
    }
    await writeFrame(res, controller, frame(id, created, model, { content: '\n【子会话完成】全部用例已生成。' }));
    await writeFrame(res, controller, frame(id, created, model, {}, 'stop'));
    await writeFrame(res, controller, 'data: [DONE]\n\n');
    res.end();
    console.log('  🧵 blank/subtask: 子会话完成，等待父会话收尾');
    return;
  }

  // 父会话
  const toolResults = messages.filter((m) => m.role === 'tool');
  if (toolResults.length === 0) {
    const call = {
      id: `call_blank_${randomUUID().slice(0, 8)}`,
      type: 'function',
      function: {
        name: 'task',
        arguments: JSON.stringify({
          description: '生成测试用例（大输出）',
          prompt: 'MOCKBLOAT: 生成测试用例 CSV，输出尽可能完整，不要省略',
          subagent_type: 'general',
        }),
      },
    };
    console.log('  🧵 blank/subtask: 父会话派发 task 子代理');
    if (stream) {
      const id = `chatcmpl-${randomUUID()}`;
      const created = Math.floor(Date.now() / 1000);
      sseHead(res);
      res.write(frame(id, created, model, { role: 'assistant' }));
      res.write(frame(id, created, model, { content: '好的，我启动子任务生成完整测试用例。' }));
      res.write(frame(id, created, model, { tool_calls: [{ index: 0, id: call.id, type: call.type, function: call.function }] }));
      res.write(frame(id, created, model, {}, 'tool_calls'));
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    return res.json({
      id: `chatcmpl-${randomUUID()}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model,
      choices: [{ index: 0, message: { role: 'assistant', content: '好的，我启动子任务生成完整测试用例。', tool_calls: [call] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
    });
  }

  const content = '子任务已完成。若此刻 webview 白屏/假死，即为「子会话全量 messagesLoaded 推送 + TaskToolExpanded 内联渲染」的复现。';
  if (stream) return longText(res, content, model);
  return res.json({
    id: `chatcmpl-${randomUUID()}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
  });
}

async function longText(res, content, model) {
  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  sseHead(res);
  res.write(frame(id, created, model, { role: 'assistant', content: '' }));
  res.write(frame(id, created, model, { content }));
  res.write(frame(id, created, model, {}, 'stop'));
  res.write('data: [DONE]\n\n');
  res.end();
}

// ── 入口 ──

async function handle(req, res, cfg) {
  const messages = req.body.messages || [];
  const stream = !!req.body.stream;
  const model = req.body.model || 'mock-model';
  try {
    if (cfg.blankCase === 'links') return linksCase(res, stream, model);
    if (cfg.blankCase === 'subtask') return subtaskCase(req, res, cfg, messages, stream, model);
    return await longStreamCase(res, cfg, stream, model, cfg.blankCase);
  } catch (err) {
    if (!res.headersSent) res.status(500).json({ error: { message: err.message } });
    else res.destroy(err);
  }
}

module.exports = { configure, handle, CASES };
