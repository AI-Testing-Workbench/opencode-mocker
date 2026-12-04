const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const memhog = require('./scenarios/memhog-scenario');
const blank = require('./scenarios/blank-scenario');

// ── 场景状态（内存） ──
let scenarioConfig = {
  mode: 'scenario', // 'scenario' | 'echo' | 'fixed' | 'delay' | 'bigdata' | 'error' | 'longrun' | 'reset' | 'hang' | 'stream-error' | 'tool-hang' | 'tool-mocker'
  fixedReply: 'This is a mock response.',
  delayMs: 600000,
  sizeMB: 1,
  statusCode: 500,
  message: 'Internal Server Error',
  longrunHours: 1,
  longrunIntervalMs: 5000,
  // 网络异常场景参数
  resetAfterBytes: 1024, // reset 场景：发送多少字节后断开
  hangAfterChunks: 3,    // hang 场景：发送多少个 chunk 后挂起
  streamErrorAfterMs: 500, // stream-error 场景：多少毫秒后抛出错误
  toolHangPartial: 0.5,  // tool-hang 场景：工具参数发送比例（0-1）
  // 场景循环参数
  loopCount: 10,          // scenario 场景：循环次数
  // longturns 场景（webview 多轮压力测试专用）：自驱动 N 轮对话，每轮 1 条文本 + 1 次工具调用
  turns: 50,              // 总轮数（可选 50 / 100 / 150）
  turnDelayMs: 300,       // 每轮响应前等待，控制渲染节奏便于观察 webview
  memhogTurns: 300,
  memhogMB: 4,
  memhogChunkKB: 64,
  memhogDelayMs: 10,
  // flaky 场景（YOLO 错误/中断恢复专用）：前 failTimes 次 LLM 调用失败，之后恢复正常
  failTimes: 2,           // 连续失败几次后恢复（默认 2）
  failKind: 'mid',        // 'mid'=流中途断开(触发 emitted 闸门) | 'http'=HTTP 错误码 | 'empty'=正常结束但空响应 | 'truncate'=finish=length 截断
  midWords: 3,            // mid 模式：断开前吐出的 content chunk 数（>0 才能命中"已流出内容"判定）
  recoverReply: '【mock 已恢复】服务恢复正常。我会从这里继续把任务做完，不需要再确认。',
  // slow-turn 场景（extension→CLI headersTimeout 复现专用）：
  // 让一轮 assistant 回复耗时远超 5 分钟，从而把同步阻塞的 /session/:id/resume 拖过 undici headersTimeout
  slowTurnMs: 330000,     // 这一轮总耗时（默认 330s，刚好越过 undici 默认 300s headersTimeout）
  slowStyle: 'stream',    // 'stream'=长思考慢吐字 | 'tools'=反复调工具拖长一轮
  slowSteps: 5,           // tools 风格：这一轮内发起几次工具调用
  slowStepMs: 60000,      // tools 风格：每次工具调用前等待多久（模拟慢工具）
  slowTool: 'bash',       // tools 风格：使用哪个工具名
  slowReportEveryMs: 30000, // 心跳日志间隔（服务端控制台，用于对照前端断开时刻）
  // 首轮失败注入：制造 error 态，让 UI 出现"继续任务"按钮（否则永远走不到 resume）
  slowFailFirst: false,   // 开启后前 slowFailTimes 次请求返回错误码
  slowFailTimes: 1,       // 前几次失败
  slowFailAfterMs: 3000,  // 失败前等待多久（让 UI 先显示忙碌）
  slowFailCode: 500,      // 返回的错误码
  // taskrace 场景（"停止任务→恢复任务"按钮竞态复现专用）：
  // 父会话返回 task 工具调用 → 子会话慢流挂住；停止后点"恢复任务"，
  // 若子任务结果为空/取消，则回显 task_id 复用同一子会话（复现"子任务恢复了"）
  subHoldMs: 120000,            // 子会话慢流总时长（默认 2 分钟，保证来得及点停止）
  subChunkMs: 300,              // 子会话流式分片间隔
  resumeEcho: true,             // 恢复时回显 task_id，让子会话续跑
  parentFailAfterResume: false, // 恢复后让父会话 LLM 请求失败，复现"按钮常驻+点击看似无反应"
  // blank 场景（webview 白屏复现套件）：notify/subtask/links/hidden 四个子场景
  blankCase: 'notify',          // 子场景
  blankRunMs: 90000,            // notify/hidden：单轮持续输出时长
  blankChunkKB: 4,              // hidden 附加随机块大小 / subtask 子会话分块大小
  blankChunkMs: 30,             // 分块间隔
  blankSubtaskMB: 8,            // subtask：子会话输出总量
};

// slow-turn 请求计数（内存）：区分"首轮"和"点继续后的 resume 轮"
let slowTurnHits = 0;

// ── flaky 场景请求计数（内存）：每次进入 flaky 分支 +1，达 failTimes 后恢复 ──
let flakyHits = 0;

// ── longturns 轮次计数（内存）：sessionId -> { done } ──
const longTurns = new Map();

// ── showcase 样式全览步进（内存）：sessionId -> { step, dir } ──
const showcaseState = new Map();

// ── 会话循环跟踪（内存） ──
const sessionLoops = new Map(); // sessionId -> { current: number, total: number, currentStep: number }

// ── 工具 Mock 配置（内存） ──
let toolMockConfig = {
  enabled: false,
  tools: {
    // 文件操作工具
    read: {
      enabled: true,
      arguments: {
        path: '/test/file.txt'
      },
      response: {
        title: 'Read File',
        output: 'File content here...',
        metadata: { path: '/test/file.txt' }
      },
      delay: 0,
      error: null
    },
    write: {
      enabled: true,
      arguments: {
        path: '/test/file.txt',
        content: 'Hello, World!'
      },
      response: {
        title: 'Write File',
        output: 'File written successfully',
        metadata: { path: '/test/file.txt', bytes: 100 }
      },
      delay: 0,
      error: null
    },
    edit: {
      enabled: true,
      arguments: {
        path: '/test/file.txt',
        oldStr: 'old text',
        newStr: 'new text'
      },
      response: {
        title: 'Edit File',
        output: 'File edited successfully',
        metadata: { path: '/test/file.txt', changes: 1 }
      },
      delay: 0,
      error: null
    },
    
    // 搜索工具
    glob: {
      enabled: true,
      arguments: {
        pattern: '**/*.ts'
      },
      response: {
        title: 'Find Files',
        output: 'src/index.ts\nsrc/utils.ts\ntest/test.ts',
        metadata: { pattern: '**/*.ts', count: 3 }
      },
      delay: 0,
      error: null
    },
    grep: {
      enabled: true,
      arguments: {
        pattern: 'TODO',
        path: '/test'
      },
      response: {
        title: 'Search Files',
        output: 'file.txt:10:// TODO: implement feature\nfile.txt:25:// TODO: fix bug',
        metadata: { matches: 2 }
      },
      delay: 0,
      error: null
    },
    
    // 命令执行
    bash: {
      enabled: true,
      arguments: {
        command: 'npm install',
        description: 'Install dependencies'
      },
      response: {
        title: 'Execute Command',
        output: 'Command executed successfully\nOutput line 1\nOutput line 2',
        metadata: { exitCode: 0 }
      },
      delay: 0,
      error: null
    },
    
    // Web 工具
    webfetch: {
      enabled: true,
      arguments: {
        url: 'https://example.com',
        mode: 'truncated'
      },
      response: {
        title: 'Fetch URL',
        output: '<html>Page content</html>',
        metadata: { url: 'https://example.com', status: 200 }
      },
      delay: 0,
      error: null
    },
    
    // 任务管理
    task: {
      enabled: true,
      arguments: {
        action: 'create',
        title: 'New Task',
        description: 'Task description'
      },
      response: {
        title: 'Task Created',
        output: 'Task created successfully\nID: task-123',
        metadata: { taskId: 'task-123', action: 'create' }
      },
      delay: 0,
      error: null
    },
    todowrite: {
      enabled: true,
      arguments: {
        path: '/test/TODO.md',
        content: '- [ ] Task 1\n- [ ] Task 2'
      },
      response: {
        title: 'Write TODO',
        output: 'TODO file written successfully',
        metadata: { path: '/test/TODO.md', items: 2 }
      },
      delay: 0,
      error: null
    },
    
    // 交互工具
    question: {
      enabled: true,
      arguments: {
        question: 'Do you want to proceed?',
        options: ['Yes', 'No']
      },
      response: {
        title: 'User Response',
        output: 'User selected: Yes',
        metadata: { question: 'Do you want to proceed?', answer: 'Yes' }
      },
      delay: 0,
      error: null
    },
    
    // 其他工具
    skill: {
      enabled: true,
      arguments: {
        name: 'test-skill',
        action: 'execute'
      },
      response: {
        title: 'Skill Executed',
        output: 'Skill executed successfully',
        metadata: { skill: 'test-skill', result: 'success' }
      },
      delay: 0,
      error: null
    },
    sandbox: {
      enabled: true,
      arguments: {
        code: 'console.log("Hello")',
        language: 'javascript'
      },
      response: {
        title: 'Sandbox Execution',
        output: 'Hello\n',
        metadata: { language: 'javascript', exitCode: 0 }
      },
      delay: 0,
      error: null
    }
  }
};

// ── 工具调用 ID 到工具名称的映射（内存） ──
const toolCallIdToName = new Map();

// ── 工具函数 ──

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function buildMessage(content, model) {
  return {
    id: `chatcmpl-${uuidv4()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: model || 'mock-model',
    choices: [{
      index: 0,
      message: { role: 'assistant', content },
      finish_reason: 'stop',
    }],
    usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
  };
}

async function sendStream(res, content, model) {
  const id = `chatcmpl-${uuidv4()}`;
  const created = Math.floor(Date.now() / 1000);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  // opening role chunk
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: model || 'mock-model', choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n`);

  // content in word-sized chunks
  const words = content.split(' ');
  for (let i = 0; i < words.length; i++) {
    const piece = (i === 0 ? '' : ' ') + words[i];
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: model || 'mock-model', choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] })}\n\n`);
    await new Promise(r => setTimeout(r, 20));
  }

  // finish
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: model || 'mock-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

// 判断是否为上下文压缩（summary）请求。
// compaction 调用时传 tools: {} 且 system: []（见 session/compaction.ts），
// 同时历史里已经存在 assistant 消息。正常对话一定带工具定义，首轮则没有
// assistant 历史，二者都不会命中。
function isSummaryRequest(messages, tools) {
  if (Array.isArray(tools) && tools.length > 0) return false
  const list = messages || []
  const hasAssistant = list.some((m) => m.role === 'assistant')
  if (!hasAssistant) return false
  const lastUser = [...list].reverse().find((m) => m.role === 'user')
  const text = typeof lastUser?.content === 'string' ? lastUser.content : ''
  const flags = [
    'summarize the conversation',
    'Summarize the conversation',
    '总结以上对话',
    '对话摘要',
    'conversation summary',
    'compact',
  ]
  if (flags.some((flag) => text.includes(flag))) return true
  // 无工具定义 + 已有历史 + 有 assistant 消息，基本只可能是压缩请求
  return true
}

// 文本 + 单个 tool_call 的响应对象（非流式）
function toolMessage(content, toolCall, model) {
  return {
    id: `chatcmpl-${uuidv4()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: model || 'mock-model',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content, tool_calls: [toolCall] },
        finish_reason: 'tool_calls',
      },
    ],
    usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
  };
}

// 文本 + 单个 tool_call 的流式响应（finish_reason=tool_calls）
function sendToolStream(res, content, toolCall, model) {
  const id = `chatcmpl-${uuidv4()}`;
  const created = Math.floor(Date.now() / 1000);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: model || 'mock-model', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: model || 'mock-model', choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: model || 'mock-model', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: toolCall.id, type: toolCall.type, function: toolCall.function }] }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: model || 'mock-model', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

// showcase：文本 + 可选 reasoning + 单个 tool_call（流式）
function sendShowcaseStream(res, step, model) {
  const id = `chatcmpl-${uuidv4()}`;
  const created = Math.floor(Date.now() / 1000);
  const chunk = (delta, finish) => `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: model || 'mock-model', choices: [{ index: 0, delta, finish_reason: finish ?? null }] })}\n\n`;
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.write(chunk({ role: 'assistant' }));
  if (step.reasoning) res.write(chunk({ reasoning_content: step.reasoning }));
  res.write(chunk({ content: step.text }));
  res.write(chunk({ tool_calls: [{ index: 0, id: step.tool.id, type: step.tool.type, function: step.tool.function }] }));
  res.write(chunk({}, 'tool_calls'));
  res.write('data: [DONE]\n\n');
  res.end();
}

// showcase：非流式版本
function showcaseMessage(step, model) {
  const msg = { role: 'assistant', content: step.text, tool_calls: [step.tool] };
  if (step.reasoning) msg.reasoning_content = step.reasoning;
  return {
    id: `chatcmpl-${uuidv4()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: model || 'mock-model',
    choices: [{ index: 0, message: msg, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
  };
}

function generateBigContent(targetBytes) {
  const sentence = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. Sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris. ';
  let result = '';
  while (Buffer.byteLength(result, 'utf8') < targetBytes) result += sentence;
  return result.slice(0, targetBytes);
}

const RANDOM_SENTENCES = [
  'Analyzing the provided context and gathering relevant information.',
  'Cross-referencing multiple data sources to ensure accuracy.',
  'Evaluating potential approaches before proceeding.',
  'Identified a key pattern in the input data.',
  'Considering edge cases that may affect the outcome.',
  'Reviewing previous steps to maintain consistency.',
  'Structuring the response for clarity and completeness.',
  'Validating assumptions against known constraints.',
  'Exploring alternative solutions to find the optimal path.',
  'Synthesizing information from various components.',
  'Checking for potential conflicts in the current approach.',
  'Refining the analysis based on new observations.',
  'Breaking down the problem into smaller, manageable parts.',
  'Verifying that all requirements have been addressed.',
  'Preparing a comprehensive summary of findings.',
  'Iterating over the solution to improve quality.',
  'Detected an interesting edge case worth noting.',
  'Aligning the output with the expected format.',
  'Running internal consistency checks on the result.',
  'Almost there — finalizing the remaining details.',
];
function randomSentence() {
  return RANDOM_SENTENCES[Math.floor(Math.random() * RANDOM_SENTENCES.length)];
}

// ── 多轮对话场景模块选择 ──
function getScenarioModule(messages) {
  // 优先检查模式配置
  if (scenarioConfig.mode === 'invalid-tool') {
    console.log('  ⚠️  Using invalid-tool test scenario');
    return require('./scenarios/invalid-tool-scenario');
  }
  
  if (scenarioConfig.mode === 'duplicate-response') {
    console.log('  🔁 Using duplicate-response test scenario');
    return require('./scenarios/duplicate-response-scenario');
  }
  
  // 然后检查消息内容
  if (messages && messages.length > 0) {
    const systemMsg = messages.find(m => m.role === 'system');
    if (systemMsg && systemMsg.content) {
      // 检查是否包含 abort test 关键词
      if (systemMsg.content.includes('abort') || systemMsg.content.toLowerCase().includes('abort test')) {
        console.log('  🛑 Using abort-test scenario');
        return require('./scenarios/abort-test-scenario');
      }
      // 检查是否是 opencode 客户端
      if (systemMsg.content.includes('opencode')) {
        console.log('  📱 Detected OpenCode client');
        return require('./scenarios/opencode-scenario');
      }
    }
  }
  console.log('  🔧 Using generic scenario');
  return require('./scenarios/web-project-scenario');
}

function getStepFromMessages(messages, sessionId) {
  const lastMsg = messages[messages.length - 1];
  
  // 如果会话有循环状态，使用状态中的步骤
  if (sessionLoops.has(sessionId)) {
    const loopState = sessionLoops.get(sessionId);
    
    // 如果最后一条是用户消息，重置到步骤1
    if (lastMsg && lastMsg.role === 'user') {
      loopState.currentStep = 1;
      return 1;
    }
    
    // 如果最后一条是工具结果
    if (lastMsg && lastMsg.role === 'tool') {
      // 检查是否是自动循环触发工具
      if (lastMsg.tool_call_id && lastMsg.tool_call_id.startsWith('call_auto_loop_')) {
        console.log('  🔄 Detected auto-loop trigger, resetting to step 1');
        loopState.currentStep = 1;
        return 1;
      }
      
      // 否则步骤+1
      loopState.currentStep++;
      return loopState.currentStep;
    }
    
    // 其他情况返回当前步骤
    return loopState.currentStep;
  }
  
  // 没有循环状态时，使用原来的逻辑
  // 如果最后一条是用户消息，说明是新一轮的开始，返回步骤1
  if (lastMsg && lastMsg.role === 'user') {
    return 1;
  }
  
  // 如果最后一条是工具结果，计算从最后一个用户消息之后的工具调用数量
  if (lastMsg && lastMsg.role === 'tool') {
    // 找到最后一个用户消息的索引
    let lastUserIndex = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') {
        lastUserIndex = i;
        break;
      }
    }
    
    // 统计从最后一个用户消息之后的工具调用数量
    let toolCallCount = 0;
    for (let i = lastUserIndex + 1; i < messages.length; i++) {
      if (messages[i].role === 'assistant' && messages[i].tool_calls && messages[i].tool_calls.length > 0) {
        toolCallCount++;
      }
    }
    
    // 返回下一步：已执行的工具调用数 + 1
    return toolCallCount + 1;
  }
  
  // 默认返回步骤1
  return 1;
}

function getSessionId(messages) {
  if (messages && messages.length > 0) {
    for (const msg of messages) {
      if (msg.role === 'user') {
        const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content || '');
        return content.substring(0, 50);
      }
    }
  }
  return 'default';
}

// ── Express 应用 ──
const app = express();
const PORT = process.env.PORT || 3100;

app.use(cors());
// 历史消息回灌可能超过默认的 100KB；可按压测规模覆盖。
app.use(bodyParser.json({ limit: process.env.BODY_LIMIT || '256mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// 日志目录
const logsDir = path.join(__dirname, 'logs');
if (!fs.existsSync(logsDir)) fs.mkdirSync(logsDir);

function logRequest(endpoint, requestBody, responseBody = null) {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = path.join(logsDir, `request_${timestamp}.json`);
  const logData = {
    timestamp: new Date().toISOString(),
    endpoint,
    scenario: scenarioConfig.mode,
    // 压测只留少量预览，避免日志和控制面板再次承载完整大文本。
    request: scenarioConfig.mode === 'memhog' ? {
      model: requestBody.model,
      stream: requestBody.stream,
      messageCount: requestBody.messages?.length || 0,
      messages: (requestBody.messages || []).slice(-4).map(msg => ({
        role: msg.role,
        content: typeof msg.content === 'string' ? msg.content.slice(0, 200) : '[结构化内容已省略]',
      })),
    } : requestBody,
    response: responseBody,
  };
  fs.writeFileSync(filename, JSON.stringify(logData, null, 2));
  console.log(`📝 Request logged to: ${filename}`);
  const summaryFile = path.join(logsDir, 'all_requests.jsonl');
  fs.appendFileSync(summaryFile, JSON.stringify(logData) + '\n');
}

// ── 健康检查 ──
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', message: 'Mock LLM Server is running' });
});

// ── 场景管理 API ──
app.get('/api/scenario', (_req, res) => res.json(scenarioConfig));

app.post('/api/scenario', (req, res) => {
  const settings = memhog.configure(req.body);
  if (settings.error) return res.status(400).json({ error: settings.error });
  const blankSettings = blank.configure(req.body);
  if (blankSettings.error) return res.status(400).json({ error: blankSettings.error });
  const { mode, fixedReply, delayMs, sizeMB, statusCode, message,
          longrunHours, longrunIntervalMs, resetAfterBytes, hangAfterChunks,
          streamErrorAfterMs, toolHangPartial, loopCount,
          turns, turnDelayMs,
          failTimes, failKind, midWords, recoverReply,
           slowTurnMs, slowStyle, slowSteps, slowStepMs, slowTool, slowReportEveryMs,
           slowFailFirst, slowFailTimes, slowFailAfterMs, slowFailCode,
           subHoldMs, subChunkMs, resumeEcho, parentFailAfterResume,
           blankCase, blankRunMs, blankChunkKB, blankChunkMs, blankSubtaskMB } = req.body;
  const validModes = ['scenario', 'duplicate-response','echo', 'fixed', 'delay', 'bigdata', 'error', 'longrun',
                      'reset', 'hang', 'stream-error', 'tool-hang', 'tool-mocker', 'thinking-hang', 'flaky',
                      'slow-turn', 'longturns', 'taskrace', 'psbash', 'memhog', 'showcase', 'blank'];
  if (!validModes.includes(mode)) {
    return res.status(400).json({ error: 'Invalid mode' });
  }
  const prevMode = scenarioConfig.mode;
  scenarioConfig.mode = mode;
  Object.assign(scenarioConfig, settings);
  Object.assign(scenarioConfig, blankSettings);
  memhog.reset();
  if (fixedReply        !== undefined) scenarioConfig.fixedReply        = String(fixedReply);
  if (delayMs           !== undefined) scenarioConfig.delayMs           = Math.max(0, parseInt(delayMs));
  if (sizeMB            !== undefined) scenarioConfig.sizeMB            = Math.min(5, Math.max(0.1, parseFloat(sizeMB)));
  if (statusCode        !== undefined) scenarioConfig.statusCode        = parseInt(statusCode);
  if (message           !== undefined) scenarioConfig.message           = String(message);
  if (longrunHours      !== undefined) scenarioConfig.longrunHours      = Math.min(24, Math.max(0.1, parseFloat(longrunHours)));
  if (longrunIntervalMs !== undefined) scenarioConfig.longrunIntervalMs = Math.min(30000, Math.max(500, parseInt(longrunIntervalMs)));
  if (resetAfterBytes   !== undefined) scenarioConfig.resetAfterBytes   = Math.min(10240, Math.max(100, parseInt(resetAfterBytes)));
  if (hangAfterChunks   !== undefined) scenarioConfig.hangAfterChunks   = Math.min(20, Math.max(1, parseInt(hangAfterChunks)));
  if (streamErrorAfterMs !== undefined) scenarioConfig.streamErrorAfterMs = Math.min(10000, Math.max(100, parseInt(streamErrorAfterMs)));
  if (toolHangPartial   !== undefined) scenarioConfig.toolHangPartial   = Math.min(1, Math.max(0, parseFloat(toolHangPartial)));
  if (loopCount         !== undefined) scenarioConfig.loopCount         = Math.min(150, Math.max(1, parseInt(loopCount)));
  if (turns             !== undefined) scenarioConfig.turns             = Math.min(150, Math.max(1, parseInt(turns)));
  if (turnDelayMs       !== undefined) scenarioConfig.turnDelayMs       = Math.min(60000, Math.max(0, parseInt(turnDelayMs)));
  if (failTimes         !== undefined) scenarioConfig.failTimes         = Math.min(50, Math.max(0, parseInt(failTimes)));
  if (failKind          !== undefined) scenarioConfig.failKind          = ['mid', 'http', 'empty', 'truncate'].includes(failKind) ? failKind : scenarioConfig.failKind;
  if (midWords          !== undefined) scenarioConfig.midWords          = Math.min(20, Math.max(0, parseInt(midWords)));
  if (recoverReply      !== undefined) scenarioConfig.recoverReply      = String(recoverReply);
  if (slowTurnMs        !== undefined) scenarioConfig.slowTurnMs        = Math.min(900000, Math.max(1000, parseInt(slowTurnMs)));
  if (slowStyle         !== undefined) scenarioConfig.slowStyle         = ['stream', 'tools'].includes(slowStyle) ? slowStyle : scenarioConfig.slowStyle;
  if (slowSteps         !== undefined) scenarioConfig.slowSteps         = Math.min(50, Math.max(1, parseInt(slowSteps)));
  if (slowStepMs        !== undefined) scenarioConfig.slowStepMs        = Math.min(600000, Math.max(0, parseInt(slowStepMs)));
  if (slowTool          !== undefined) scenarioConfig.slowTool          = String(slowTool);
  if (slowReportEveryMs !== undefined) scenarioConfig.slowReportEveryMs = Math.min(300000, Math.max(1000, parseInt(slowReportEveryMs)));
  if (slowFailFirst     !== undefined) scenarioConfig.slowFailFirst     = !!slowFailFirst;
  if (slowFailTimes     !== undefined) scenarioConfig.slowFailTimes     = Math.min(20, Math.max(0, parseInt(slowFailTimes)));
  if (slowFailAfterMs   !== undefined) scenarioConfig.slowFailAfterMs   = Math.min(600000, Math.max(0, parseInt(slowFailAfterMs)));
  if (slowFailCode      !== undefined) scenarioConfig.slowFailCode      = parseInt(slowFailCode);
  if (subHoldMs         !== undefined) scenarioConfig.subHoldMs         = Math.min(600000, Math.max(5000, parseInt(subHoldMs)));
  if (subChunkMs        !== undefined) scenarioConfig.subChunkMs        = Math.min(5000, Math.max(50, parseInt(subChunkMs)));
  if (resumeEcho        !== undefined) scenarioConfig.resumeEcho        = !!resumeEcho;
  if (parentFailAfterResume !== undefined) scenarioConfig.parentFailAfterResume = !!parentFailAfterResume;
  if (blankCase         !== undefined) scenarioConfig.blankCase         = blank.CASES.includes(blankCase) ? blankCase : scenarioConfig.blankCase;
  if (blankRunMs        !== undefined) scenarioConfig.blankRunMs        = Math.min(1800000, Math.max(5000, parseInt(blankRunMs)));
  if (blankChunkKB      !== undefined) scenarioConfig.blankChunkKB      = Math.min(256, Math.max(1, parseInt(blankChunkKB)));
  if (blankChunkMs      !== undefined) scenarioConfig.blankChunkMs      = Math.min(2000, Math.max(0, parseInt(blankChunkMs)));
  if (blankSubtaskMB    !== undefined) scenarioConfig.blankSubtaskMB    = Math.min(64, Math.max(0.1, parseFloat(blankSubtaskMB)));
  if (mode === 'blank') {
    console.log(`\n🖥️ blank 白屏复现套件已切换 (case=${scenarioConfig.blankCase}, runMs=${scenarioConfig.blankRunMs}, chunkKB=${scenarioConfig.blankChunkKB}, subtaskMB=${scenarioConfig.blankSubtaskMB})`);
  }
  // 切到 taskrace 时清空统计，便于驱动脚本断言
  if (mode === 'taskrace') {
    taskraceStats.childRuns = 0;
    taskraceStats.parentHits = 0;
    taskraceStats.events = [];
    console.log(`\n🧵 taskrace 场景已重置 (subHoldMs=${scenarioConfig.subHoldMs}, resumeEcho=${scenarioConfig.resumeEcho}, parentFail=${scenarioConfig.parentFailAfterResume})`);
  }
  // 切到 flaky、或重新设置时，重置请求计数，确保"前 N 次失败"从干净状态开始
  if (mode === 'flaky') {
    flakyHits = 0;
    console.log(`\n🎲 flaky 场景已重置计数 (failTimes=${scenarioConfig.failTimes}, failKind=${scenarioConfig.failKind})`);
  } else if (prevMode === 'flaky') {
    flakyHits = 0;
  }
  // 切到 slow-turn、或重新设置时重置请求计数，让"前 N 次失败"从干净状态开始
  if (mode === 'slow-turn') {
    slowTurnHits = 0;
  }
  // 切到 longturns 或修改轮数时，清空所有会话轮次计数，从头开始
  if (mode === 'longturns' || turns !== undefined) {
    longTurns.clear();
    console.log(`\n🔁 longturns 轮次计数已清空 (turns=${scenarioConfig.turns}, delay=${scenarioConfig.turnDelayMs}ms)`);
  }
  console.log(`\n🎭 Scenario changed: ${JSON.stringify(scenarioConfig)}`);
  res.json({ ok: true, config: { ...scenarioConfig, flakyHits, slowTurnHits } });
});

// ── flaky 手动重置计数（不切模式） ──
app.post('/api/flaky/reset', (_req, res) => {
  flakyHits = 0;
  console.log('  🎲 flaky 计数已手动重置');
  res.json({ ok: true, config: { ...scenarioConfig, flakyHits } });
});

// ── taskrace 事件观测端点（驱动脚本据此断言 resume 是否被吞） ──
app.get('/api/taskrace/stats', (_req, res) => {
  res.json({ ok: true, config: scenarioConfig, stats: taskraceStats });
});

// ── taskrace 场景状态（内存） ──
const taskraceStats = { childRuns: 0, parentHits: 0, events: [] };

function trLog(evt) {
  taskraceStats.events.push({ at: Date.now(), evt });
  if (taskraceStats.events.length > 200) taskraceStats.events.shift();
  console.log(`  🧵 taskrace: ${evt}`);
}

function taskToolCall(prompt, description, taskID) {
  const args = { description, prompt, subagent_type: 'general' };
  if (taskID) args.task_id = taskID;
  return {
    id: `call_task_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    type: 'function',
    function: { name: 'task', arguments: JSON.stringify(args) },
  };
}

// 文本 + 一个 tool_call 的流式响应（finish_reason=tool_calls）
function sendTaskStream(res, content, toolCall, model, stream) {
  if (!stream) {
    return res.json({
      id: `chatcmpl-${uuidv4()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: model || 'mock-model',
      choices: [{ index: 0, message: { role: 'assistant', content, tool_calls: [toolCall] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
    });
  }
  const id = `chatcmpl-${uuidv4()}`;
  const created = Math.floor(Date.now() / 1000);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: toolCall.id, type: toolCall.type, function: toolCall.function }] }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  return res.end();
}

// 子会话慢流：持续 subHoldMs，期间保持 busy；客户端断开（abort）即停
async function sendChildSlowStream(res, model, stream) {
  const { subHoldMs, subChunkMs } = scenarioConfig;
  if (!stream) {
    await sleep(subHoldMs);
    return res.json(buildMessage('【子会话完成】已生成全部测试用例。', model));
  }
  const id = `chatcmpl-${uuidv4()}`;
  const created = Math.floor(Date.now() / 1000);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n`);
  let aborted = false;
  res.on('close', () => { aborted = true; });
  const deadline = Date.now() + subHoldMs;
  let i = 0;
  while (Date.now() < deadline && !aborted) {
    const chunk = `【子会话运行中】第 ${++i} 段，正在生成测试用例...\n`;
    try {
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content: chunk }, finish_reason: null }] })}\n\n`);
    } catch { aborted = true; break; }
    await sleep(subChunkMs);
  }
  if (aborted) {
    trLog(`child stream aborted after ${i} chunks`);
    return;
  }
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content: '【子会话完成】已生成全部测试用例。' }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
  trLog(`child finished after ${i} chunks`);
}

async function handleTaskrace(req, res) {
  const messages = req.body?.messages ?? [];
  const stream = !!req.body?.stream;
  const model = req.body?.model || 'mock-model';
  const last = messages[messages.length - 1];
  const text = typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content ?? '');
  const isChild = last?.role === 'user' && text.includes('MOCKSUBTASK');

  if (isChild) {
    taskraceStats.childRuns += 1;
    trLog(`child run #${taskraceStats.childRuns} (hold ${scenarioConfig.subHoldMs}ms)`);
    return sendChildSlowStream(res, model, stream);
  }

  taskraceStats.parentHits += 1;
  const toolResults = messages.filter((m) => m.role === 'tool');
  trLog(`parent request #${taskraceStats.parentHits}, toolResults=${toolResults.length}`);

  // 首轮：派发一个 task 子任务
  if (toolResults.length === 0) {
    const call = taskToolCall(
      'MOCKSUBTASK: 生成测试用例 CSV 第 91-120 个用例，持续输出直到全部完成',
      '继续生成测试用例CSV'
    );
    return sendTaskStream(res, '好的，我启动一个子任务来生成测试用例。', call, model, stream);
  }

  // 有子任务结果：判断是否为"被停止"的空/取消结果
  const body = typeof toolResults[toolResults.length - 1]?.content === 'string'
    ? toolResults[toolResults.length - 1].content
    : JSON.stringify(toolResults[toolResults.length - 1]?.content ?? '');
  const taskID = (body.match(/task_id:\s*(\S+)/) ?? [])[1];
  const cancelled = /cancel/i.test(body)
    || body.includes('state="cancelled"')
    || /<task_result>\s*<\/task_result>/.test(body)
    || (body.includes('task_id:') && !body.includes('【子会话完成】'));

  if (cancelled && taskID && scenarioConfig.resumeEcho) {
    if (scenarioConfig.parentFailAfterResume) {
      trLog('parent fails after resume (injected) → 按钮常驻复现');
      return res.status(scenarioConfig.statusCode).json({
        error: { message: 'mock taskrace parent failure', type: 'mock_error', code: scenarioConfig.statusCode },
      });
    }
    trLog(`resume child via task_id=${taskID}`);
    const call = taskToolCall('MOCKSUBTASK: 继续生成测试用例 CSV（恢复执行）', '继续生成测试用例CSV', taskID);
    return sendTaskStream(res, '子任务被中断了，我来恢复它继续跑。', call, model, stream);
  }

  trLog('parent final reply');
  if (stream) return sendStream(res, `任务完成：子会话共运行 ${taskraceStats.childRuns} 轮。`, model);
  return res.json(buildMessage(`任务完成：子会话共运行 ${taskraceStats.childRuns} 轮。`, model));
}

// ── 场景拦截中间件 ──
async function scenarioMiddleware(req, res, next) {
  const { mode, fixedReply, delayMs, sizeMB, statusCode, message,
          longrunHours, longrunIntervalMs } = scenarioConfig;
  const isStream = !!req.body?.stream;
  const model = req.body?.model || 'mock-model';

  if (mode === 'memhog') {
    if (req.path !== '/v1/chat/completions') {
      return res.status(400).json({ error: 'memhog 场景需要使用 OpenAI 兼容的 /v1/chat/completions 接口' });
    }
    return next();
  }

  if (mode === 'blank') {
    if (req.path !== '/v1/chat/completions') {
      return res.status(400).json({ error: 'blank 场景需要使用 OpenAI 兼容的 /v1/chat/completions 接口' });
    }
    return next();
  }

  // scenario、tool-mocker、invalid-tool 和 longturns 模式：放行，走多轮对话逻辑
  if (mode === 'scenario'|| mode === 'duplicate-response' || mode === 'tool-mocker' || mode === 'invalid-tool' || mode === 'longturns' || mode === 'psbash' || mode === 'showcase') return next();

  // ── taskrace：父子会话 task 编排（"停止→恢复任务"按钮竞态复现专用） ──
  if (mode === 'taskrace') {
    logRequest(req.path, req.body);
    return handleTaskrace(req, res);
  }

  // 其余模式在此直接响应
  logRequest(req.path, req.body);

  // ── error ──
  if (mode === 'error') {
    console.log(`  ❌ Error mode: ${statusCode} ${message}`);
    return res.status(statusCode).json({
      error: { message, type: 'mock_error', code: statusCode }
    });
  }

    // ── flaky：前 failTimes 次 LLM 调用失败，之后恢复（YOLO 错误中断自动化测试专用） ──
    if (mode === 'flaky') {
      flakyHits += 1;
      const { failTimes, failKind, midWords, recoverReply } = scenarioConfig;
      const failing = flakyHits <= failTimes;
      console.log(`  🎲 Flaky mode [${failKind}] request #${flakyHits}: ${failing ? '❌ 模拟失败' : '✅ 恢复正常'}`);

      // http 形态与流无关：失败窗口内直接回错误码（AI SDK 在首字节前抛 APICallError）
      if (failing && failKind === 'http') {
        console.log(`  ❌ Flaky http: ${statusCode} ${scenarioConfig.message}`);
        return res.status(statusCode).json({
          error: { message: scenarioConfig.message, type: 'mock_flaky_error', code: statusCode }
        });
      }

      // 恢复轮；或空恢复预算（mid/empty/truncate 无法作用于非流式请求）
      if (!failing || !isStream) {
        const content = `${recoverReply}（本次为第 ${flakyHits} 次请求）`;
        if (isStream) return sendStream(res, content, model);
        return res.json(buildMessage(content, model));
      }

    const id = `chatcmpl-${uuidv4()}`;
    const created = Math.floor(Date.now() / 1000);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    // ── empty：finish=stop 但零 content（测 YOLO guard 的"空轮"识别与 CONTINUE 续跑） ──
    if (failKind === 'empty') {
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    }

    // ── truncate：finish_reason=length 的截断输出（测 guard 的"length 截断"识别） ──
    if (failKind === 'truncate') {
      const parts = '这段回复会被 token 上限无情截断，任务肯';
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n`);
      for (const ch of parts) {
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content: ch }, finish_reason: null }] })}\n\n`);
        await sleep(15);
      }
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'length' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    }

    // ── mid（默认）：吐内容后 destroy 连接（测 emitted 闸门拦截重试 + YOLO 错误续跑）。
    //    midWords=0 则首字节前断开 = 纯传输层瞬断（对照：会被重试层透明重试） ──
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`);
    for (let i = 0; i < midWords; i++) {
      const chunk = `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content: `部分输出${i + 1}... ` }, finish_reason: null }] })}\n\n`;
      res.write(chunk);
      await sleep(30);
    }
    await sleep(80);
    console.log(`  💥 Flaky mid: 已流出 ${midWords} 个 content chunk，断开连接模拟中断`);
    return res.destroy(new Error('flaky connection drop'));
  }

  // ── longrun：持续 streaming，直到超时 ──
  if (mode === 'longrun') {
    const durationMs = longrunHours * 60 * 60 * 1000;
    const id = `chatcmpl-${uuidv4()}`;
    const startTime = Date.now();
    console.log(`  ♾️  Long run mode: ${longrunHours}h, interval ${longrunIntervalMs}ms`);

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n`);

    const timer = setInterval(() => {
      if (res.writableEnded) { clearInterval(timer); return; }
      const elapsed = Date.now() - startTime;
      const remaining = Math.max(0, Math.floor((durationMs - elapsed) / 1000));
      const content = `${randomSentence()} *(${remaining}s remaining)*\n\n`;
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`);
      if (elapsed >= durationMs) {
        clearInterval(timer);
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      }
    }, longrunIntervalMs);

    req.on('close', () => clearInterval(timer));
    return;
  }

  // ── bigdata ──
  if (mode === 'bigdata') {
    const targetBytes = Math.round(sizeMB * 1024 * 1024);
    const bigContent = generateBigContent(targetBytes);
    console.log(`  📦 Big data mode: sending ${sizeMB}MB`);

    if (isStream) {
      const id = `chatcmpl-${uuidv4()}`;
      const created = Math.floor(Date.now() / 1000);
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n`);
      const chunkSize = 64 * 1024;
      let offset = 0;
      while (offset < bigContent.length) {
        const slice = bigContent.slice(offset, offset + chunkSize);
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content: slice }, finish_reason: null }] })}\n\n`);
        offset += chunkSize;
        await new Promise(r => setImmediate(r));
      }
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    return res.json(buildMessage(bigContent, model));
  }

  // ── delay ──
  if (mode === 'delay') {
    console.log(`  ⏱️  Delay mode: waiting ${delayMs}ms`);
    await sleep(delayMs);
    console.log(`  ⏱️  Delay done`);
    const content = fixedReply;
    if (isStream) return sendStream(res, content, model);
    return res.json(buildMessage(content, model));
  }

  // ── echo ──
  if (mode === 'echo') {
    const msgs = req.body?.messages || [];
    const last = msgs[msgs.length - 1];
    const lastContent = typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content || '');
    const content = `[ECHO] ${lastContent}`;
    console.log(`  🔁 Echo mode`);
    if (isStream) return sendStream(res, content, model);
    return res.json(buildMessage(content, model));
  }

  // ── fixed ──
  if (mode === 'fixed') {
    console.log(`  📌 Fixed mode`);
    if (isStream) return sendStream(res, fixedReply, model);
    return res.json(buildMessage(fixedReply, model));
  }

  // ── reset：连接重置（模拟 TypeError: terminated） ──
  if (mode === 'reset') {
    const { resetAfterBytes } = scenarioConfig;
    console.log(`  🔌 Reset mode: will disconnect after ${resetAfterBytes} bytes`);
    
    const id = `chatcmpl-${uuidv4()}`;
    const created = Math.floor(Date.now() / 1000);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    // 发送角色
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`);
    
    // 发送部分内容
    let bytesSent = 0;
    const content = 'This is a partial response that will be interrupted by connection reset. ';
    const words = content.split(' ');
    
    for (const word of words) {
      const chunk = `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content: word + ' ' }, finish_reason: null }] })}\n\n`;
      bytesSent += Buffer.byteLength(chunk, 'utf8');
      res.write(chunk);
      
      if (bytesSent >= resetAfterBytes) {
        console.log(`  ❌ Destroying connection after ${bytesSent} bytes`);
        await sleep(50); // 让客户端接收到部分数据
        res.destroy(new Error('connection reset'));
        return;
      }
      await sleep(20);
    }
    
    // 如果没有达到阈值，正常结束
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    return res.end();
  }

  // ── hang：流挂起（不发送 [DONE]） ──
  if (mode === 'hang') {
    const { hangAfterChunks } = scenarioConfig;
    console.log(`  ⏸️  Hang mode: will hang after ${hangAfterChunks} chunks`);
    
    const id = `chatcmpl-${uuidv4()}`;
    const created = Math.floor(Date.now() / 1000);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    // 发送角色
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`);
    
    // 发送指定数量的 chunks
    for (let i = 0; i < hangAfterChunks; i++) {
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content: `Chunk ${i + 1}... ` }, finish_reason: null }] })}\n\n`);
      await sleep(50);
    }
    
    console.log(`  ⏳ Connection hanging (no [DONE] marker will be sent)`);
    // 不发送 [DONE]，也不关闭连接
    // 连接会一直保持打开状态，直到客户端超时
    return;
  }

  // ── stream-error：流传输错误 ──
  if (mode === 'stream-error') {
    const { streamErrorAfterMs } = scenarioConfig;
    console.log(`  💥 Stream error mode: will error after ${streamErrorAfterMs}ms`);
    
    const id = `chatcmpl-${uuidv4()}`;
    const created = Math.floor(Date.now() / 1000);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    // 发送角色
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`);
    
    // 发送部分内容
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content: 'Partial response before error...' }, finish_reason: null }] })}\n\n`);
    
    // 等待指定时间后抛出错误
    await sleep(streamErrorAfterMs);
    console.log(`  ❌ Destroying stream with error`);
    res.destroy(new Error('Stream transmission failed'));
    return;
  }

  // ── tool-hang：工具调用挂起 ──
  if (mode === 'tool-hang') {
    const { toolHangPartial } = scenarioConfig;
    console.log(`  🔧 Tool hang mode: will send ${toolHangPartial * 100}% of tool arguments`);
    
    const id = `chatcmpl-${uuidv4()}`;
    const created = Math.floor(Date.now() / 1000);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    // 发送角色
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`);
    
    // 发送工具调用开始
    const toolCallId = 'call_' + uuidv4().substring(0, 8);
    res.write(`data: ${JSON.stringify({ 
      id, object: 'chat.completion.chunk', created, model, 
      choices: [{ 
        index: 0, 
        delta: { 
          tool_calls: [{ 
            index: 0, 
            id: toolCallId, 
            type: 'function', 
            function: { name: 'read_file', arguments: '' } 
          }] 
        }, 
        finish_reason: null 
      }] 
    })}\n\n`);
    
    // 发送部分参数
    const fullArgs = JSON.stringify({ path: '/test/file.txt', encoding: 'utf-8' });
    const partialLength = Math.floor(fullArgs.length * toolHangPartial);
    const partialArgs = fullArgs.substring(0, partialLength);
    
    res.write(`data: ${JSON.stringify({ 
      id, object: 'chat.completion.chunk', created, model, 
      choices: [{ 
        index: 0, 
        delta: { 
          tool_calls: [{ 
            index: 0, 
            function: { arguments: partialArgs } 
          }] 
        }, 
        finish_reason: null 
      }] 
    })}\n\n`);
    
    await sleep(100);
    console.log(`  ⏳ Tool call hanging (incomplete arguments: "${partialArgs}")`);
    // 不发送完整参数，也不发送 [DONE]
    return;
  }

  // ── thinking-hang：发送思考内容后挂起 ──
  if (mode === 'thinking-hang') {
    console.log(`  🧠 Thinking-hang mode: will send reasoning then hang`);
    
    const id = `chatcmpl-${uuidv4()}`;
    const created = Math.floor(Date.now() / 1000);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    // 发送角色
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`);
    await sleep(100);
    
    // 发送思考内容
    const thinkingContent = fixedReply || '让我思考一下这个问题...\n\n首先，我需要分析用户的需求。\n然后，我会制定一个详细的计划。\n最后，我会逐步执行这个计划。\n\n现在开始执行...';
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { reasoning: thinkingContent }, finish_reason: null }] })}\n\n`);
    await sleep(200);
    
    console.log(`  ⏳ Connection hanging after sending reasoning (no content or [DONE] will be sent)`);
    // 不发送 content，不发送 [DONE]，连接保持打开状态
    return;
  }

  // ── slow-turn：让一轮 assistant 回复远超 5 分钟（复现 extension→CLI headersTimeout） ──
  //
  // 背景：/session/:id/resume 是同步阻塞的，要等整轮 runLoop 结束才返回响应头。
  // VS Code 扩展用 Node/Electron 的 fetch，undici 默认 headersTimeout=300s，
  // 于是长任务必然在 5 分钟处被前端掐断（UND_ERR_HEADERS_TIMEOUT），
  // 但后端 fiber 仍在跑，UI 静默失败。
  //
  // 这个场景把「一轮」拖长，配合 test-headers-timeout.js 可稳定复现。
  if (mode === 'slow-turn') {
    const { slowTurnMs, slowStyle, slowSteps, slowStepMs, slowTool, slowReportEveryMs } = scenarioConfig;
    const startTime = Date.now();
    const id = `chatcmpl-${uuidv4()}`;
    const created = Math.floor(Date.now() / 1000);

    // 心跳：每 slowReportEveryMs 打一条，方便和前端断开时刻对齐
    const heartbeat = setInterval(() => {
      const elapsed = Math.round((Date.now() - startTime) / 1000);
      const over = elapsed * 1000 > 300000 ? ' ⚠️ 已越过 undici headersTimeout(300s)' : '';
      console.log(`  🐢 slow-turn 已持续 ${elapsed}s / ${Math.round(slowTurnMs / 1000)}s${over}`);
    }, slowReportEveryMs);
    const stop = () => clearInterval(heartbeat);
    req.on('close', stop);

    // 判断这次请求是不是"工具结果回灌"（tools 风格下每轮工具执行完会再来一次）
    const lastMsg = (req.body?.messages || []).slice(-1)[0];
    const isToolResult = lastMsg?.role === 'tool';

    console.log(`  🐢 Slow-turn mode: style=${slowStyle}, target=${slowTurnMs}ms, isToolResult=${!!isToolResult}`);

    // ── 首轮注入失败：让 UI 进入 error 态，才会出现"继续任务"按钮 ──
    //
    // 这是复现 headersTimeout 的**必要前置条件**：
    //   ChatView.canContinue() 要求 lastAssistantMsg().error 存在才显示"继续"按钮，
    //   而普通发消息走的是 promptAsync（立刻返回 204，永不超时）。
    //   只有先让首轮失败 → 用户点"继续" → 才走同步阻塞的 session.resume。
    //
    // 注意：不能用 messages 区分"首轮"和"继续轮"——resume 会重放同一份历史。
    // 所以用请求计数器 slowTurnHits，只让前 slowFailTimes 次失败。
    if (scenarioConfig.slowFailFirst) {
      slowTurnHits += 1;
      const failing = slowTurnHits <= scenarioConfig.slowFailTimes;
      console.log(`  🎯 slow-turn 请求 #${slowTurnHits}: ${failing ? `❌ 注入失败（前 ${scenarioConfig.slowFailTimes} 次）` : '✅ 走慢轮（供 resume 复现）'}`);

      if (failing) {
        const failAfterMs = Math.min(slowTurnMs, Math.max(0, scenarioConfig.slowFailAfterMs));
        console.log(`  💥 slow-turn: ${failAfterMs}ms 后返回 ${scenarioConfig.slowFailCode}，制造 error 态`);
        await sleep(failAfterMs);
        stop();
        return res.status(scenarioConfig.slowFailCode).json({
          error: { message: scenarioConfig.message, type: 'mock_slow_turn_error', code: scenarioConfig.slowFailCode },
        });
      }
    }

    // ── tools 风格：返回工具调用，靠工具往返把这一轮拖长 ──
    // 用户消息 → 发工具调用；工具结果回灌 → 等 slowStepMs 再发下一个工具调用。
    // 注意这里不能排除 isToolResult，否则回灌会落到下面的 stream 分支跑满 slowTurnMs。
    if (slowStyle === 'tools') {
      // 统计本轮已经发起了几次工具调用
      const msgs = req.body?.messages || [];
      const lastUserIndex = msgs.map(m => m.role).lastIndexOf('user');
      const issued = msgs.slice(lastUserIndex + 1).filter(m => m.role === 'assistant' && m.tool_calls?.length).length;
      const callId = 'call_slow_' + uuidv4().substring(0, 8);

      console.log(`  🔧 slow-turn tools: 第 ${issued + 1}/${slowSteps} 次工具调用 (${slowTool})`);

      // 已达到步数上限 → 正常收尾，让这一轮结束
      if (issued >= slowSteps) {
        stop();
        const done = `已完成 ${slowSteps} 步慢工具调用（总耗时 ${Math.round((Date.now() - startTime) / 1000)}s）。任务完成。`;
        if (isStream) return sendStream(res, done, model);
        return res.json(buildMessage(done, model));
      }

      const toolCall = {
        id: callId,
        type: 'function',
        function: { name: slowTool, arguments: JSON.stringify({ command: `echo slow-step-${issued + 1}`, description: `slow turn step ${issued + 1}` }) },
      };

      // 工具结果回灌后先等 slowStepMs，模拟"慢工具"，把这一轮的墙钟时间拖长
      if (isToolResult && slowStepMs > 0) {
        console.log(`  ⏱️  slow-turn: 模拟慢工具，等待 ${slowStepMs}ms 后再发起下一步`);
        await sleep(slowStepMs);
      }

      if (isStream) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: toolCall.id, type: toolCall.type, function: { name: toolCall.function.name, arguments: '' } }] }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: toolCall.function.arguments } }] }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        stop();
        return res.end();
      }

      stop();
      return res.json({
        id, object: 'chat.completion', created, model,
        choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [toolCall] }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
      });
    }

    // ── stream 风格（默认）：在同一个 SSE 流里慢慢吐字，直到超过目标时长 ──
    // 这是最贴近真实"长思考"的形态：CLI 侧一轮 runLoop 一直不结束，resume 响应头一直不返回
    if (isStream) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n`);

      // 每 tick 吐一小段，直到累计达到 slowTurnMs。
      // tick 取目标时长的 1/10（夹在 200ms~2000ms），避免短时长场景被固定 2s 拍子拖过头。
      const tick = Math.min(2000, Math.max(200, Math.floor(slowTurnMs / 10)));
      while (Date.now() - startTime < slowTurnMs) {
        if (res.writableEnded) { stop(); return; }
        const elapsed = Math.round((Date.now() - startTime) / 1000);
        const piece = `[${elapsed}s] ${randomSentence()}\n`;
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] })}\n\n`);
        // 最后一拍不要睡满，精确停在目标时长附近
        const remaining = slowTurnMs - (Date.now() - startTime);
        await sleep(Math.max(0, Math.min(tick, remaining)));
      }

      const total = Math.round((Date.now() - startTime) / 1000);
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content: `\n✅ slow-turn 完成，本轮耗时 ${total}s。` }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      stop();
      return res.end();
    }

    // 非流式：直接等满 slowTurnMs 再一次性返回
    await sleep(slowTurnMs);
    stop();
    const total = Math.round((Date.now() - startTime) / 1000);
    return res.json(buildMessage(`slow-turn 完成，本轮耗时 ${total}s。`, model));
  }

  return res.status(400).json({ error: `Unknown mode: ${mode}` });
}

// ── 工具 Mock 管理 API ──
app.get('/api/tools', (_req, res) => res.json(toolMockConfig));

app.post('/api/tools', (req, res) => {
  const { enabled, tools } = req.body;
  if (enabled !== undefined) toolMockConfig.enabled = !!enabled;
  if (tools) {
    Object.keys(tools).forEach(toolName => {
      if (!toolMockConfig.tools[toolName]) {
        toolMockConfig.tools[toolName] = {
          enabled: true,
          response: { title: toolName, output: '', metadata: {} },
          delay: 0,
          error: null
        };
      }
      Object.assign(toolMockConfig.tools[toolName], tools[toolName]);
    });
  }
  console.log(`\n🔧 Tool mock config updated`);
  res.json({ ok: true, config: toolMockConfig });
});

app.post('/api/tools/:toolName', (req, res) => {
  const { toolName } = req.params;
  const { enabled, response, delay, error } = req.body;
  
  if (!toolMockConfig.tools[toolName]) {
    toolMockConfig.tools[toolName] = {
      enabled: true,
      response: { title: toolName, output: '', metadata: {} },
      delay: 0,
      error: null
    };
  }
  
  if (enabled !== undefined) toolMockConfig.tools[toolName].enabled = !!enabled;
  if (response) toolMockConfig.tools[toolName].response = response;
  if (delay !== undefined) toolMockConfig.tools[toolName].delay = Math.max(0, parseInt(delay));
  if (error !== undefined) toolMockConfig.tools[toolName].error = error;
  
  console.log(`\n🔧 Tool mock updated: ${toolName}`);
  res.json({ ok: true, tool: toolMockConfig.tools[toolName] });
});

// 重置工具配置为默认值
app.post('/api/tools/reset', (req, res) => {
  console.log(`\n🔄 Resetting tool config to defaults...`);
  
  toolMockConfig = {
    enabled: false,
    tools: {
      // 文件操作工具
      read: {
        enabled: true,
        arguments: { path: '/test/file.txt' },
        response: {
          title: 'Read File',
          output: 'File content here...',
          metadata: { path: '/test/file.txt' }
        },
        delay: 0,
        error: null
      },
      write: {
        enabled: true,
        arguments: { path: '/test/file.txt', content: 'Hello, World!' },
        response: {
          title: 'Write File',
          output: 'File written successfully',
          metadata: { path: '/test/file.txt', bytes: 100 }
        },
        delay: 0,
        error: null
      },
      edit: {
        enabled: true,
        arguments: { path: '/test/file.txt', oldStr: 'old text', newStr: 'new text' },
        response: {
          title: 'Edit File',
          output: 'File edited successfully',
          metadata: { path: '/test/file.txt', changes: 1 }
        },
        delay: 0,
        error: null
      },
      
      // 搜索工具
      glob: {
        enabled: true,
        arguments: { pattern: '**/*.ts' },
        response: {
          title: 'Find Files',
          output: 'src/index.ts\nsrc/utils.ts\ntest/test.ts',
          metadata: { pattern: '**/*.ts', count: 3 }
        },
        delay: 0,
        error: null
      },
      grep: {
        enabled: true,
        arguments: { pattern: 'TODO', path: '/test' },
        response: {
          title: 'Search Files',
          output: 'file.txt:10:// TODO: implement feature\nfile.txt:25:// TODO: fix bug',
          metadata: { matches: 2 }
        },
        delay: 0,
        error: null
      },
      
      // 命令执行
      bash: {
        enabled: true,
        arguments: { command: 'npm install', description: 'Install dependencies' },
        response: {
          title: 'Execute Command',
          output: 'Command executed successfully\nOutput line 1\nOutput line 2',
          metadata: { exitCode: 0 }
        },
        delay: 0,
        error: null
      },
      
      // Web 工具
      webfetch: {
        enabled: true,
        arguments: { url: 'https://example.com', mode: 'truncated' },
        response: {
          title: 'Fetch URL',
          output: '<html>Page content</html>',
          metadata: { url: 'https://example.com', status: 200 }
        },
        delay: 0,
        error: null
      },
      
      // 任务管理
      task: {
        enabled: true,
        arguments: { action: 'create', title: 'New Task', description: 'Task description' },
        response: {
          title: 'Task Created',
          output: 'Task created successfully\nID: task-123',
          metadata: { taskId: 'task-123', action: 'create' }
        },
        delay: 0,
        error: null
      },
      todowrite: {
        enabled: true,
        arguments: { path: '/test/TODO.md', content: '- [ ] Task 1\n- [ ] Task 2' },
        response: {
          title: 'Write TODO',
          output: 'TODO file written successfully',
          metadata: { path: '/test/TODO.md', items: 2 }
        },
        delay: 0,
        error: null
      },
      
      // 交互工具
      question: {
        enabled: true,
        arguments: { question: 'Do you want to proceed?', options: ['Yes', 'No'] },
        response: {
          title: 'User Response',
          output: 'User selected: Yes',
          metadata: { question: 'Do you want to proceed?', answer: 'Yes' }
        },
        delay: 0,
        error: null
      },
      
      // 其他工具
      skill: {
        enabled: true,
        arguments: { name: 'test-skill', action: 'execute' },
        response: {
          title: 'Skill Executed',
          output: 'Skill executed successfully',
          metadata: { skill: 'test-skill', result: 'success' }
        },
        delay: 0,
        error: null
      },
      sandbox: {
        enabled: true,
        arguments: { code: 'console.log("Hello")', language: 'javascript' },
        response: {
          title: 'Sandbox Execution',
          output: 'Hello\n',
          metadata: { language: 'javascript', exitCode: 0 }
        },
        delay: 0,
        error: null
      }
    }
  };
  
  console.log(`✅ Tool config reset complete. ${Object.keys(toolMockConfig.tools).length} tools loaded.`);
  res.json({ ok: true, message: 'Tool config reset to defaults', config: toolMockConfig });
});

app.delete('/api/tools/:toolName', (req, res) => {
  const { toolName } = req.params;
  delete toolMockConfig.tools[toolName];
  console.log(`\n🗑️  Tool mock deleted: ${toolName}`);
  res.json({ ok: true });
});

// ── 日志端点 ──
app.get('/logs', (_req, res) => {
  const summaryFile = path.join(logsDir, 'all_requests.jsonl');
  if (!fs.existsSync(summaryFile)) return res.json({ message: 'No logs yet', logs: [] });
  const content = fs.readFileSync(summaryFile, 'utf-8');
  const logs = content.trim().split('\n').map(line => JSON.parse(line));
  res.json({ total: logs.length, logs });
});

app.get('/logs/latest', (_req, res) => {
  const files = fs.readdirSync(logsDir).filter(f => f.startsWith('request_')).sort().reverse();
  if (files.length === 0) return res.json({ message: 'No logs yet' });
  res.json(JSON.parse(fs.readFileSync(path.join(logsDir, files[0]), 'utf-8')));
});

app.post('/logs/clear', (_req, res) => {
  fs.readdirSync(logsDir).forEach(file => fs.unlinkSync(path.join(logsDir, file)));
  console.log('🗑️  All logs cleared');
  res.json({ message: 'All logs cleared' });
});

// ── Claude API 格式 ──
app.post('/v1/messages', scenarioMiddleware, async (req, res) => {
  const { messages, model } = req.body;
  logRequest('/v1/messages', req.body);
  const scenarios = getScenarioModule(messages);
  const sessionId = getSessionId(messages);
  const step = getStepFromMessages(messages, sessionId);
  const lastMessage = messages[messages.length - 1];
  const userMessage = typeof lastMessage?.content === 'string' ? lastMessage.content : JSON.stringify(lastMessage?.content || '');
  console.log(`\n[Session: ${sessionId.substring(0, 20)}...] [Step ${step}]`);
  console.log('User message:', userMessage.substring(0, 100));
  const response = scenarios.getResponse(step, messages);
  
  // 添加500ms延时
  await sleep(500);
  
  res.json({
    id: `msg_${uuidv4()}`,
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text: response }],
    model: model || 'claude-3-sonnet-20240229',
    stop_reason: 'end_turn',
    usage: { input_tokens: 100, output_tokens: 200 },
  });
});

// ── OpenAI API 格式 ──
app.post('/v1/chat/completions', scenarioMiddleware, async (req, res) => {
  const { messages, model, stream, tools } = req.body;

  // 上下文压缩（summary）阶段不允许任何工具调用，否则 CLI 抛
  // "Tool call not allowed while generating summary"。所有会主动下发
  // tool_call 的模式都必须先在这里返回纯文本，否则整轮对话会被中断。
  if (isSummaryRequest(messages, tools)) {
    const content = '对话已总结完毕，不要执行任何命令，继续正常对话。'
    console.log('  📝 检测到 summary/compaction 请求，返回纯文本')
    logRequest('/v1/chat/completions', req.body, { mockerMode: scenarioConfig.mode, phase: 'summary-guard' })
    return stream ? sendStream(res, content, model) : res.json(buildMessage(content, model))
  }

  if (scenarioConfig.mode === 'memhog') {
    logRequest(req.path, req.body, { mockerMode: 'memhog', phase: 'request' });
    return memhog.handle(req, res, { ...scenarioConfig });
  }

  if (scenarioConfig.mode === 'blank') {
    logRequest(req.path, req.body, { mockerMode: 'blank', blankCase: scenarioConfig.blankCase, phase: 'request' });
    return blank.handle(req, res, { ...scenarioConfig });
  }

  // Tool Mocker 模式：模拟 LLM 返回工具调用
  if (scenarioConfig.mode === 'tool-mocker' && toolMockConfig.enabled) {
    const lastMsg = messages[messages.length - 1];
    
    // 检测是否是工具执行结果的消息（role: tool）
    if (lastMsg?.role === 'tool') {
      const toolCallId = lastMsg.tool_call_id;
      const toolName = toolCallIdToName.get(toolCallId);
      console.log(`\n🔧 Tool Mocker: received tool result for call_id=${toolCallId}, tool=${toolName}`);
      
      // 检查是否有该工具的配置
      const toolCfg = toolName ? toolMockConfig.tools[toolName] : null;
      if (!toolCfg) {
        console.log(`  ⚠️  No config found for tool: ${toolName || 'unknown'}, using default response`);
        const content = `Received result from ${toolName || 'unknown tool'}.`;
        const response = buildMessage(content, model);
        logRequest('/v1/chat/completions', req.body, { 
          mockerMode: 'tool-mocker',
          toolCallId,
          toolName: toolName || null,
          toolConfig: null,
          response 
        });
        if (stream) return sendStream(res, content, model);
        return res.json(response);
      }
      
      // 应用延迟
      if (toolCfg.delay > 0) {
        console.log(`  ⏱️  Applying delay: ${toolCfg.delay}ms`);
        await sleep(toolCfg.delay);
      }
      
      // 如果配置了错误，返回错误响应
      if (toolCfg.error) {
        console.log(`  ❌ Returning error: ${toolCfg.error}`);
        const content = `Error: ${toolCfg.error}`;
        const response = buildMessage(content, model);
        logRequest('/v1/chat/completions', req.body, {
          mockerMode: 'tool-mocker',
          toolName,
          toolConfig: { enabled: toolCfg.enabled, delay: toolCfg.delay, error: toolCfg.error },
          response
        });
        if (stream) return sendStream(res, content, model);
        return res.json(response);
      }
      
      // 返回配置的响应
      console.log(`  ✅ Returning mocked response for ${toolName}`);
      const content = `${toolCfg.response.title}\n\n${toolCfg.response.output}`;
      const response = buildMessage(content, model);
      logRequest('/v1/chat/completions', req.body, {
        mockerMode: 'tool-mocker',
        toolName,
        toolConfig: {
          enabled: toolCfg.enabled,
          delay: toolCfg.delay,
          response: toolCfg.response
        },
        response
      });
      if (stream) return sendStream(res, content, model);
      return res.json(response);
    }
    
    // 对于用户消息，返回工具调用
    if (lastMsg?.role === 'user') {
      const userContent = typeof lastMsg.content === 'string' ? lastMsg.content : JSON.stringify(lastMsg.content);
      console.log(`\n🔧 Tool Mocker mode: user message received`);
      console.log(`User message: ${userContent.substring(0, 100)}`);
      
      // 查找启用的工具
      const enabledTools = Object.entries(toolMockConfig.tools)
        .filter(([_, cfg]) => cfg.enabled)
        .map(([name, _]) => name);
      
      if (enabledTools.length === 0) {
        console.log(`  ⚠️  No tools enabled`);
        const content = 'No tools are enabled in the mocker configuration.';
        const response = buildMessage(content, model);
        logRequest('/v1/chat/completions', req.body, {
          mockerMode: 'tool-mocker',
          messageType: 'user',
          enabledTools: [],
          response
        });
        if (stream) return sendStream(res, content, model);
        return res.json(response);
      }
      
      // 智能选择工具：根据用户消息内容匹配工具
      let selectedTool = null;
      const lowerContent = userContent.toLowerCase();
      
      // 工具关键词映射（仅包含 opencode 实际支持的工具）
      const toolKeywords = {
        read: ['读', 'read', '查看', 'view', '显示', 'show', '文件内容', 'file content'],
        write: ['写', 'write', '创建', 'create', '保存', 'save', '新建', 'new file'],
        edit: ['编辑', 'edit', '修改', 'modify', '更改', 'change', '替换', 'replace'],
        bash: ['执行', 'execute', '运行', 'run', '命令', 'command', 'shell', 'bash'],
        glob: ['查找文件', 'find files', 'glob', '匹配文件', 'match files', '文件模式', 'file pattern'],
        grep: ['搜索', 'search', '查找', 'find', 'grep', '匹配', 'match', '搜索内容', 'search content'],
        webfetch: ['获取', 'fetch', '下载', 'download', 'url', '网页', 'webpage', '抓取', 'scrape'],
        task: ['任务', 'task', '待办', 'todo', '创建任务', 'create task'],
        todowrite: ['写入待办', 'write todo', 'todo文件', 'todo file'],
        question: ['询问', 'ask', '问题', 'question', '确认', 'confirm', '选择', 'choose'],
        skill: ['技能', 'skill', '执行技能', 'execute skill'],
        sandbox: ['沙箱', 'sandbox', '执行代码', 'execute code', '运行代码', 'run code']
      };
      
      // 匹配工具
      for (const toolName of enabledTools) {
        const keywords = toolKeywords[toolName] || [];
        if (keywords.some(kw => lowerContent.includes(kw))) {
          selectedTool = toolName;
          break;
        }
      }
      
      // 如果没有匹配到，使用第一个启用的工具
      if (!selectedTool) {
        selectedTool = enabledTools[0];
        console.log(`  ℹ️  No keyword match, using first enabled tool: ${selectedTool}`);
      } else {
        console.log(`  ✓ Matched tool by keyword: ${selectedTool}`);
      }
      
      const toolCfg = toolMockConfig.tools[selectedTool];
      
      // 使用配置的参数，如果没有配置则使用默认值
      let toolArgs = toolCfg.arguments || { mock: true, timestamp: Date.now() };
      
      console.log(`  🔧 Using configured arguments for ${selectedTool}`);
      
      // 构造工具调用
      const toolCallId = 'call_' + uuidv4().substring(0, 8);
      
      // 存储 tool_call_id 到工具名称的映射
      toolCallIdToName.set(toolCallId, selectedTool);
      
      const toolCall = {
        id: toolCallId,
        type: 'function',
        function: {
          name: selectedTool,
          arguments: JSON.stringify(toolArgs)
        }
      };
      
      console.log(`  🔧 Returning tool call: ${selectedTool}`);
      console.log(`  📝 Arguments: ${JSON.stringify(toolArgs)}`);
      
      if (stream) {
        const id = `chatcmpl-${uuidv4()}`;
        const created = Math.floor(Date.now() / 1000);
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');

        // 1. 发送角色
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n`);
        
        // 2. 发送工具调用（包含 name）
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: toolCall.id, type: toolCall.type, function: { name: toolCall.function.name, arguments: '' } }] }, finish_reason: null }] })}\n\n`);
        
        // 3. 发送工具参数（可以分块发送）
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: toolCall.function.arguments } }] }, finish_reason: null }] })}\n\n`);
        
        // 4. 发送结束标记
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        
        logRequest('/v1/chat/completions', req.body, {
          mockerMode: 'tool-mocker',
          messageType: 'user',
          selectedTool,
          toolCall,
          stream: true
        });
        
        return res.end();
      }

      const responseMessage = {
        role: 'assistant',
        content: null,  // 当有 tool_calls 时，content 应该是 null
        tool_calls: [toolCall]
      };

      const response = {
        id: `chatcmpl-${uuidv4()}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: model || 'mock-model',
        choices: [{ index: 0, message: responseMessage, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
      };
      
      logRequest('/v1/chat/completions', req.body, {
        mockerMode: 'tool-mocker',
        messageType: 'user',
        selectedTool,
        toolCall,
        response
      });

      return res.json(response);
    }
  }
  
  // ── longturns：自驱动 N 轮对话（webview 多轮压力测试专用） ──
  //
  // 原理：每条 assistant 回复都带一个无害的 bash echo 工具调用，客户端执行工具后
  // 会自动回灌 tool 结果并再次请求 LLM —— 如此自驱动，无需人工输入。
  // ── showcase：webview 工具样式全览 ──
  // 用户消息含「样式秀/showcase」的会话进入演示序列，每收到一个工具结果推进一步，
  // 依次触发 todowrite/bash(成功·超时·失败)/write/edit/read/glob/grep/webfetch(错误)/task/question。
  // 其他会话（如 task 子代理）命中不到关键词时只回一句纯文本，天然终止。
  if (scenarioConfig.mode === 'showcase') {
    const sessionId = getSessionId(messages);
    if (isSummaryRequest(messages, tools)) {
      const content = '上下文摘要：样式全览演示进行中，按既定步骤继续。';
      if (stream) return sendStream(res, content, model);
      return res.json(buildMessage(content, model));
    }
    const last = messages[messages.length - 1];
    let st = showcaseState.get(sessionId);
    if (!st) {
      const text = typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content || '');
      if (last?.role === 'user' && text.includes('带工具子任务演示')) {
        st = { sub: true };
        showcaseState.set(sessionId, st);
      } else if (last?.role !== 'user' || !/样式秀|showcase/i.test(text)) {
        // 普通子代理会话：回一句纯文本天然终止；其他会话：提示触发词，避免用户盲测
        const isSubtask = text.includes('子任务演示');
        const content = isSubtask
          ? '你好，我是子任务演示，只回复这一句话。'
          : '当前处于 Showcase 样式演示模式：请在【新会话】发送「样式秀」开始 20 步工具卡片演示（清单/命令成功·超长输出·超时·失败/patch/读写编辑/参数错误/搜索/网络成败/子代理/提问/API错误重试/长markdown）。';
        if (stream) return sendStream(res, content, model);
        return res.json(buildMessage(content, model));
      } else {
        st = { step: -1, dir: null };
        showcaseState.set(sessionId, st);
      }
    }

    // 带工具的子代理会话：一次 bash 调用后收尾
    if (st.sub) {
      if (last?.role === 'tool') {
        showcaseState.delete(sessionId);
        const done = '带工具子任务演示完成：上方是我在子代理里执行的一次 bash 调用，随后回复本句。';
        if (stream) return sendStream(res, done, model);
        return res.json(buildMessage(done, model));
      }
      const sub = {
        text: '子代理先执行一条命令再回复。',
        tool: { id: `call_showcase_sub_${Date.now()}`, type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: 'echo subagent-tool-demo', description: '子代理内工具调用演示' }) } },
      };
      console.log('  🖼  Showcase subagent tool step');
      if (stream) return sendShowcaseStream(res, sub, model);
      return res.json(showcaseMessage(sub, model));
    }

    if (last?.role === 'user') st.step = 0;
    else if (last?.role === 'tool') {
      // provider 自动重试会带同一份历史（末尾还是同一条 tool 结果），
      // 按 tool_call_id 去重，只有新结果才推进步进
      if (last.tool_call_id !== st.lastTool) {
        st.lastTool = last.tool_call_id;
        st.step += 1;
        if (st.step === 1 && typeof last.content === 'string') {
          const line = last.content.trim().split(/\r?\n/).pop() || '';
          if (/^([A-Za-z]:[\\/]|\/)/.test(line)) st.dir = line;
        }
      }
    } else if (last?.role === 'assistant' && st.fail) {
      // 用户在错误卡片点了重试：历史末尾是带 error 的 assistant 消息，此时才推进
      st.fail = false;
      st.step += 1;
    }
    const dir = st.dir || '/tmp';
    const win = /^[A-Za-z]:[\\/]/.test(dir);
    const file = `${dir}${win ? '\\' : '/'}.testagent-showcase.md`;
    const call = (name, args) => ({
      id: `call_showcase_${st.step}_${Date.now()}`,
      type: 'function',
      function: { name, arguments: JSON.stringify(args) },
    });
    const steps = [
      {
        text: '开始样式全览演示：先建立任务清单（todowrite 卡片）。',
        reasoning: '用户想看全部工具卡片的样式，按清单、命令、文件、搜索、网络、子任务、提问、错误、长文本的顺序逐个演示。',
        tool: call('todowrite', { todos: [
          { content: '命令类：成功、超长输出、超时、失败', status: 'in_progress', priority: 'high' },
          { content: '文件类：write、edit、apply_patch、read、参数错误', status: 'pending', priority: 'medium' },
          { content: '其他：搜索、网络、子代理、提问、API 错误、长 markdown', status: 'pending', priority: 'low' },
        ] }),
      },
      { text: '先定位工作区目录。', tool: call('bash', { command: 'pwd || cd', description: '定位工作区目录' }) },
      { text: '成功命令（退出码 0，默认折叠）。', tool: call('bash', { command: 'echo showcase-ok && echo 第二行输出', description: '成功命令演示' }) },
      { text: '超长输出命令（5000 行，触发截断提示与完整输出文件链接）。', tool: call('bash', { command: 'seq 1 5000', description: '超长输出截断演示' }) },
      { text: '故意让一条命令超时：限制 2 秒，命令要跑 30 秒（黄色警告环）。', tool: call('bash', win
        ? { command: 'ping -n 31 127.0.0.1 >nul', timeout: 2000, description: '超时命令演示' }
        : { command: 'sleep 30', timeout: 2000, description: '超时命令演示' }) },
      { text: '故意让一条命令失败：退出码 3（错误态，标题变红）。', tool: call('bash', win
        ? { command: 'echo 这是一条错误输出 1>&2 & exit 3', description: '失败命令演示' }
        : { command: 'echo 这是一条错误输出 >&2; exit 3', description: '失败命令演示' }) },
      { text: `创建演示文件 ${file}（write 卡片，展开显示内容）。`, tool: call('write', { filePath: file, content: '# TestAgent 样式演示\n\nshowcase-demo-line\n\n这一行用于编辑演示。\n\n第三行：多余的内容，用来让 write 卡片展开后有明显高度。\n' }) },
      { text: '修改刚才的文件（edit 卡片，展开显示 diff）。', tool: call('edit', { filePath: file, oldString: 'showcase-demo-line', newString: 'showcase-edited-line（已被 edit 工具修改）' }) },
      { text: '一次 patch 新增两个文件（apply_patch 多文件卡片）。', tool: call('apply_patch', { patchText: '*** Begin Patch\n*** Add File: showcase-patch-1.txt\n+patch 演示文件一\n+第二行\n*** Add File: showcase-patch-2.txt\n+patch 演示文件二\n*** End Patch' }) },
      { text: '读取文件（read 行样式：无展开箭头，文件名可点击打开）。', tool: call('read', { filePath: file }) },
      { text: '故意发送缺少 filePath 的 read 调用（参数校验错误卡片）。', tool: { id: `call_showcase_invalid_${Date.now()}`, type: 'function', function: { name: 'read', arguments: '{}' } } },
      { text: '按文件名搜索（glob 行）。', tool: call('glob', { pattern: '**/.testagent-showcase.md', path: dir }) },
      { text: '按内容搜索（grep 行）。', tool: call('grep', { pattern: 'showcase', path: dir, include: '*.md' }) },
      { text: '故意请求一个不存在的端口，展示 webfetch 错误态。', tool: call('webfetch', { url: 'http://127.0.0.1:9/showcase', format: 'text' }) },
      { text: '请求 mocker 自身的健康检查，展示 webfetch 成功态。', tool: call('webfetch', { url: `http://127.0.0.1:${PORT}/health`, format: 'text' }) },
      { text: '启动一个纯文本子任务，演示 task 卡片的基础展开。', tool: call('task', { description: '子任务样式演示', subagent_type: 'general', prompt: '只回复一句话：你好，我是子任务演示。不要调用任何工具。' }) },
      { text: '启动一个带工具的子任务，演示子代理内嵌套工具行。', tool: call('task', { description: '带工具子任务', subagent_type: 'general', prompt: '先调用一次 bash 工具执行 echo，然后回复：带工具子任务演示完成。' }) },
      { text: '用 question 工具向你确认（单选 + 多选 + 自由输入）。', tool: call('question', { questions: [
        { question: '样式全览演示到此完成，整体观感是否符合预期？', header: '整体样式', options: [
          { label: '符合预期', description: '车道、配色、行样式都正常' },
          { label: '还有问题', description: '某些卡片样式仍需调整' },
        ] },
        { question: '后续还想补充演示哪些形态？', header: '补充形态', multiple: true, options: [
          { label: 'MCP 工具', description: '外部 MCP 工具卡片' },
          { label: '上下文压缩', description: 'compaction 摘要行' },
          { label: '附件渲染', description: '图片/文件附件' },
        ] },
        { question: '也可以直接输入任意自定义文本，测试自由作答的渲染。', header: '自由作答', options: [
          { label: '跳过', description: '不做自定义输入' },
        ] },
      ] }) },
      { fail: true },
      { text: '# 样式全览演示收尾\n\n这是最后一步：一段**长 markdown** 流式渲染演示，覆盖以下元素。\n\n## 代码块\n\n```ts\nconst rows = createMemo((prev: TranscriptRow[] | undefined) =>\n  transcriptRows(turns(), session.getParts, { queued: queuedIDs() }, prev),\n)\n```\n\n## 表格\n\n| 形态 | 步骤 | 状态 |\n|---|---|---|\n| bash 超时环 | 第 4 步 | 已演示 |\n| apply_patch | 第 8 步 | 已演示 |\n| API 错误重试 | 倒数第 2 步 | 已演示 |\n\n## 列表\n\n- 嵌套列表演示：\n  - 二级项目 A\n  - 二级项目 B（含行内代码 `transcriptRows()`）\n\n> 引用块：车道居中与 24px 行样式在宽面板下应保持一致。\n\n行内文件引用演示：packages/kilo-vscode/webview-ui/src/components/chat/MessageList.tsx:404\n\n演示文件保留在 ' + file + '，以及工作区下的 showcase-patch-1.txt / showcase-patch-2.txt，看完可手动删除。全部 20 步样式演示到此结束。' },
    ];

    if (st.step >= steps.length) {
      showcaseState.delete(sessionId);
      const content = `样式全览演示完成（安全收尾）：共 ${steps.length} 步。`;
      if (stream) return sendStream(res, content, model);
      return res.json(buildMessage(content, model));
    }

    const step = steps[Math.max(st.step, 0)];

    if (step.fail) {
      st.fail = true;
      console.log(`  🖼  Showcase forced API error (step ${st.step + 1}/${steps.length})`);
      logRequest('/v1/chat/completions', req.body, { mockerMode: 'showcase', phase: 'api-error' });
      return res.status(500).json({ error: { message: 'mock 强制 API 错误：演示 ErrorDisplay 与重试按钮' } });
    }

    if (!step.tool) {
      showcaseState.delete(sessionId);
      console.log(`  🖼  Showcase final long-markdown step done`);
      logRequest('/v1/chat/completions', req.body, { mockerMode: 'showcase', phase: 'finish' });
      if (stream) return sendStream(res, step.text, model);
      return res.json(buildMessage(step.text, model));
    }

    console.log(`  🖼  Showcase step ${st.step + 1}/${steps.length}: ${step.tool.function.name}`);
    logRequest('/v1/chat/completions', req.body, { mockerMode: 'showcase', phase: 'step', name: step.tool.function.name });
    if (stream) return sendShowcaseStream(res, step, model);
    return res.json(showcaseMessage(step, model));
  }

  // 每轮 = 1 条 assistant 文本 + 1 次工具往返；跑满 turns 轮后发一条收尾消息（stop）。
  // 50/100/150 轮分别产生约 100/200/300 条消息项，用于压测 webview 渲染是否会崩。
  if (scenarioConfig.mode === 'longturns') {
    const { turns, turnDelayMs } = scenarioConfig;
    const sessionId = getSessionId(messages);
    const lastMsg = messages[messages.length - 1];

    // 新对话（用户消息开头）或计数丢失（服务重启）时重置该会话轮次
    if (lastMsg?.role === 'user' || !longTurns.has(sessionId)) {
      longTurns.set(sessionId, { done: 0 });
    }
    const state = longTurns.get(sessionId);

    if (turnDelayMs > 0) await sleep(turnDelayMs);

    // 轮数用完：收尾（无工具调用），本轮对话结束
    if (state.done >= turns) {
      longTurns.delete(sessionId);
      const content = `长轮次压测完成：共执行 ${turns} 轮，每轮 1 条助手回复 + 1 次工具调用，累计约 ${turns * 2} 条消息项。若 webview 未崩溃则本轮压力测试通过。`;
      console.log(`  🔁 Longturns done: ${turns} turns, session=${sessionId.substring(0, 20)}`);
      logRequest('/v1/chat/completions', req.body, { mockerMode: 'longturns', phase: 'finish', done: turns });
      if (stream) return sendStream(res, content, model);
      return res.json(buildMessage(content, model));
    }

    state.done++;
    const cur = state.done;
    const content = `【第 ${cur}/${turns} 轮】${randomSentence()}`;
    const toolCall = {
      id: `call_longturn_${cur}_${Date.now()}`,
      type: 'function',
      function: {
        name: 'bash',
        arguments: JSON.stringify({
          command: `echo "longturn ${cur}/${turns}"`,
          description: `长轮次压测第 ${cur} 轮`
        })
      }
    };
    console.log(`  🔁 Longturns turn ${cur}/${turns}, session=${sessionId.substring(0, 20)}`);
    logRequest('/v1/chat/completions', req.body, { mockerMode: 'longturns', phase: 'turn', done: cur, total: turns });

    if (stream) {
      const id = `chatcmpl-${uuidv4()}`;
      const created = Math.floor(Date.now() / 1000);
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: model || 'mock-model', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: model || 'mock-model', choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: model || 'mock-model', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: toolCall.id, type: toolCall.type, function: toolCall.function }] }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: model || 'mock-model', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    }

    return res.json({
      id: `chatcmpl-${uuidv4()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: model || 'mock-model',
      choices: [{ index: 0, message: { role: 'assistant', content, tool_calls: [toolCall] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
    });
  }

  // ── psbash 探针：逐条下发 POSIX 命令，回灌后判定 ps-bash 是否报错 ──
  if (scenarioConfig.mode === 'psbash') {
    const probe = require('./scenarios/ps-bash-probe-scenario');
    const sessionId = getSessionId(messages);
    const lastMsg = messages[messages.length - 1];

    // 按 tool_call_id 配对已完成的探针结果
    const pending = new Map()
    for (const msg of messages) {
      if (msg.role === 'assistant' && msg.tool_calls) {
        for (const call of msg.tool_calls) {
          if (String(call.id || '').startsWith('call_psbash_')) {
            pending.set(call.id, parseInt(String(call.id).replace('call_psbash_', ''), 10))
          }
        }
      }
    }
    const done = []
    for (const msg of messages) {
      if (msg.role !== 'tool' || !pending.has(msg.tool_call_id)) continue
      const index = pending.get(msg.tool_call_id)
      const item = probe.probes[index]
      if (item) done.push({ ...item, ...probe.judge(msg.content) })
    }

    if (lastMsg?.role === 'user') {
      console.log(`\n🔍 psbash 探针启动: ${probe.probes.length} 条命令, session=${sessionId.substring(0, 20)}`)
      logRequest('/v1/chat/completions', req.body, { mockerMode: 'psbash', phase: 'start', total: probe.probes.length })
      const call = probe.toolCall(probe.probes[0], 0)
      return stream
        ? sendToolStream(res, `开始执行 ps-bash 探针，共 ${probe.probes.length} 条命令。`, call, model)
        : res.json(toolMessage(`开始执行 ps-bash 探针，共 ${probe.probes.length} 条命令。`, call, model))
    }

    const next = done.length
    if (next < probe.probes.length) {
      const item = probe.probes[next]
      const call = probe.toolCall(item, next)
      const text = `[${next + 1}/${probe.probes.length}] ${item.group} / ${item.id}`
      console.log(`  🔍 ${text}`)
      logRequest('/v1/chat/completions', req.body, { mockerMode: 'psbash', phase: 'run', index: next, id: item.id })
      return stream ? sendToolStream(res, text, call, model) : res.json(toolMessage(text, call, model))
    }

    const report = probe.summary(done)
    console.log(`\n🔍 psbash 探针完成:\n${report}\n`)
    logRequest('/v1/chat/completions', req.body, { mockerMode: 'psbash', phase: 'finish', report })
    return stream ? sendStream(res, report, model) : res.json(buildMessage(report, model))
  }

  // 原有的 scenario 逻辑
  logRequest('/v1/chat/completions', req.body);
  const scenarios = getScenarioModule(messages);
  const sessionId = getSessionId(messages);
  const step = getStepFromMessages(messages, sessionId);
  const lastMessage = messages[messages.length - 1];
  const userMessage = typeof lastMessage?.content === 'string' ? lastMessage.content : JSON.stringify(lastMessage?.content || '');
  console.log(`\n[Session: ${sessionId.substring(0, 20)}...] [Step ${step}]`);
  console.log('User message:', userMessage.substring(0, 100));
  console.log('Stream mode:', stream ? 'YES' : 'NO');

  // tool 执行完毕后的确认
  if (step === 'confirm') {
    const confirmContent = '完成';
    if (stream) return sendStream(res, confirmContent, model);
    return res.json(buildMessage(confirmContent, model));
  }

  const { content, reasoning, toolCalls, finishReason } = scenarios.getResponseWithTools(step, messages, sessionId);
  console.log(`Responding with step ${step}`);
  if (reasoning) console.log(`  Reasoning: ${reasoning.substring(0, 80)}...`);
  if (toolCalls?.length) console.log(`  Tool calls: ${toolCalls.length} tool(s)`);
  if (finishReason) console.log(`  Custom finish_reason: ${finishReason}`);

  // 检查是否需要自动循环（步骤13是完成总结，此时所有工具已执行完毕）
  let shouldAutoLoop = false;
  if (scenarioConfig.mode === 'scenario' && step === 13 && !toolCalls?.length) {
    // 步骤13是完成总结（无工具调用），检查循环状态
    if (!sessionLoops.has(sessionId)) {
      sessionLoops.set(sessionId, { current: 1, total: scenarioConfig.loopCount, currentStep: 13 });
    }
    const loopState = sessionLoops.get(sessionId);
    console.log(`  🔄 Loop state: ${loopState.current}/${loopState.total}`);
    
    if (loopState.current < loopState.total) {
      shouldAutoLoop = true;
      loopState.current++;
      console.log(`  ✅ Will auto-trigger next loop (${loopState.current}/${loopState.total})`);
    } else {
      console.log(`  🏁 All loops completed, stopping`);
      sessionLoops.delete(sessionId);
    }
  }
  
  // 如果是第一次执行（步骤1且是用户消息后），初始化循环状态
  if (scenarioConfig.mode === 'scenario' && step === 1 && lastMessage?.role === 'user' && scenarioConfig.loopCount > 1) {
    if (!sessionLoops.has(sessionId)) {
      sessionLoops.set(sessionId, { current: 1, total: scenarioConfig.loopCount, currentStep: 1 });
      console.log(`  🔄 Initialized loop state: 1/${scenarioConfig.loopCount}`);
    }
  }

  // 添加500ms延时
  await sleep(500);

  if (stream) {
    const id = `chatcmpl-${uuidv4()}`;
    const created = Math.floor(Date.now() / 1000);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: model || 'mock-model', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`);
    if (reasoning) res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: model || 'mock-model', choices: [{ index: 0, delta: { reasoning }, finish_reason: null }] })}\n\n`);
    if (content)   res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: model || 'mock-model', choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`);
    if (toolCalls?.length) {
      toolCalls.forEach((tool, idx) => {
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: model || 'mock-model', choices: [{ index: 0, delta: { tool_calls: [{ index: idx, id: tool.id, type: tool.type, function: tool.function }] }, finish_reason: null }] })}\n\n`);
      });
    }
    
    // 如果需要自动循环，添加一个特殊的工具调用来触发下一轮
    if (shouldAutoLoop) {
      const loopToolCall = {
        id: 'call_auto_loop_' + Date.now(),
        type: 'function',
        function: {
          name: 'bash',
          arguments: JSON.stringify({
            command: 'echo "Starting next loop..."',
            description: '触发下一轮循环'
          })
        }
      };
      const toolIndex = (toolCalls?.length || 0);
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: model || 'mock-model', choices: [{ index: 0, delta: { tool_calls: [{ index: toolIndex, id: loopToolCall.id, type: loopToolCall.type, function: loopToolCall.function }] }, finish_reason: null }] })}\n\n`);
    }
    
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: model || 'mock-model', choices: [{ index: 0, delta: {}, finish_reason: finishReason || ((toolCalls?.length || shouldAutoLoop) ? 'tool_calls' : 'stop') }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    return res.end();
  }

  const responseMessage = { role: 'assistant', content };
  if (reasoning) responseMessage.reasoning = reasoning;
  
  // 构建工具调用数组
  const allToolCalls = toolCalls ? [...toolCalls] : [];
  
  // 如果需要自动循环，添加触发工具调用
  if (shouldAutoLoop) {
    allToolCalls.push({
      id: 'call_auto_loop_' + Date.now(),
      type: 'function',
      function: {
        name: 'bash',
        arguments: JSON.stringify({
          command: 'echo "Starting next loop..."',
          description: '触发下一轮循环'
        })
      }
    });
  }
  
  if (allToolCalls.length) responseMessage.tool_calls = allToolCalls;

  res.json({
    id: `chatcmpl-${uuidv4()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: model || 'mock-model',
    choices: [{ index: 0, message: responseMessage, finish_reason: finishReason || (allToolCalls.length ? 'tool_calls' : 'stop') }],
    usage: { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300 },
  });
});

// ── 兼容旧端点 ──
app.post('/reset', (_req, res) => res.json({ message: 'Using message-based step counting' }));
app.get('/sessions', (_req, res) => res.json({ message: 'Using message-based step counting' }));

// 请求体超限（历史回灌膨胀触发 413）时 bodyParser 不会进入任何路由，这里补一条可见日志。
app.use((err, _req, res, next) => {
  if (err?.type === 'entity.too.large' || err?.status === 413 || err?.statusCode === 413) {
    console.log(`  📦 413 请求体超过 BODY_LIMIT(${process.env.BODY_LIMIT || '256mb'})：历史回灌过大，确认模型已配置 limit.context 以触发压缩`);
    return res.status(413).json({ error: `request body too large (BODY_LIMIT=${process.env.BODY_LIMIT || '256mb'})` });
  }
  next(err);
});

app.listen(PORT, () => {
  console.log(`\n🚀 Mock LLM Server running on http://localhost:${PORT}`);
  console.log(`🎛️  Control Panel:  http://localhost:${PORT}/`);
  console.log(`📝 Health check:   http://localhost:${PORT}/health`);
  console.log(`📋 View logs:      http://localhost:${PORT}/logs`);
  console.log(`\nSupported endpoints:`);
  console.log(`  - POST /v1/messages          (Claude format)`);
  console.log(`  - POST /v1/chat/completions  (OpenAI format)`);
  console.log(`  - GET  /api/scenario         (get current scenario)`);
  console.log(`  - POST /api/scenario         (set scenario)`);
  console.log(`\n📁 Logs directory: ${logsDir}\n`);
});
