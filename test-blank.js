// blank 白屏复现套件协议自测：验证 4 个子场景的响应形态，不打开 webview。
// 用法：node test-blank.js [服务地址，默认 http://localhost:3100]
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Script } = require('node:vm');

const base = process.argv[2] || 'http://localhost:3100';
const tools = [{ type: 'function', function: { name: 'task', parameters: { type: 'object', properties: {} } } }];

async function setScenario(body) {
  const res = await fetch(`${base}/api/scenario`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`设置场景失败：${res.status} ${await res.text()}`);
  return res.json();
}

async function chat(messages, stream = true) {
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'mock-model', messages, tools, stream }),
  });
  if (!res.ok) throw new Error(`chat 请求失败：${res.status} ${await res.text()}`);
  const raw = await res.text();
  if (!stream) return { json: JSON.parse(raw) };
  const frames = raw.split('\n\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)));
  const content = frames.map((f) => f.choices?.[0]?.delta?.content ?? '').join('');
  const toolCalls = frames.flatMap((f) => f.choices?.[0]?.delta?.tool_calls ?? []);
  const finish = frames.at(-1)?.choices?.[0]?.finish_reason;
  return { content, toolCalls, finish, frames };
}

async function main() {
  // 面板包含 blank 配置
  const html = await (await fetch(base)).text();
  new Script(html.match(/<script>([\s\S]*?)<\/script>/)[1]);
  assert.ok(html.includes('id="cfg-blank"'), '控制面板缺少 blank 配置');

  // 非法 blankCase 被拒绝
  const bad = await fetch(`${base}/api/scenario`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'blank', blankCase: 'nope' }),
  });
  assert.equal(bad.status, 400, '非法 blankCase 应被拒绝');

  // ── links：10 种链接探针齐全 ──
  await setScenario({ mode: 'blank', blankCase: 'links' });
  const links = await chat([{ role: 'user', content: `链接测试 ${randomUUID()}` }]);
  for (const probe of ['https://example.com', 'mailto:', 'tel:', './docs', './README.md', 'custom-protocol://', '#sec-anchor', '裸 URL']) {
    assert.ok(links.content.includes(probe), `links 场景缺少探针：${probe}`);
  }
  assert.equal(links.finish, 'stop');

  // ── notify：短时长流式，正常收尾（触发 busy→idle 通知链路） ──
  await setScenario({ mode: 'blank', blankCase: 'notify', blankRunMs: 6000, blankChunkMs: 50 });
  const notify = await chat([{ role: 'user', content: `通知测试 ${randomUUID()}` }]);
  assert.ok(notify.content.includes('blank/notify 完成'), 'notify 场景未正常收尾');
  assert.ok(notify.content.includes('```ts'), 'notify 场景缺少代码块渲染负载');
  assert.equal(notify.finish, 'stop');

  // ── hidden：附加大块随机文本 ──
  await setScenario({ mode: 'blank', blankCase: 'hidden', blankRunMs: 6000, blankChunkKB: 16, blankChunkMs: 10 });
  const hidden = await chat([{ role: 'user', content: `隐藏期测试 ${randomUUID()}` }]);
  assert.ok(hidden.content.length > 64 * 1024, `hidden 输出量不足：${hidden.content.length}`);
  assert.equal(hidden.finish, 'stop');

  // ── subtask：父派发 task → 子大输出 → 父收尾 ──
  await setScenario({ mode: 'blank', blankCase: 'subtask', blankSubtaskMB: 0.5, blankChunkKB: 64, blankChunkMs: 0 });
  const sid = randomUUID();
  const parent1 = await chat([{ role: 'user', content: `子任务大输出 ${sid}` }]);
  const call = parent1.toolCalls[0]?.function;
  assert.ok(call && call.name === 'task', 'subtask 父会话未派发 task 工具');
  assert.ok(call.arguments.includes('MOCKBLOAT'), 'subtask task 参数缺少 MOCKBLOAT 标记');

  const child = await chat([
    { role: 'user', content: JSON.parse(call.arguments).prompt },
  ]);
  assert.ok(child.content.length >= 0.5 * 1024 * 1024, `subtask 子会话输出不足：${child.content.length}`);
  assert.ok(child.content.includes('【子会话完成】'), 'subtask 子会话未输出完成标记');
  assert.equal(child.finish, 'stop');

  const parent2 = await chat([
    { role: 'user', content: `子任务大输出 ${sid}` },
    { role: 'assistant', content: call.name, tool_calls: [{ id: parent1.toolCalls[0].id, type: 'function', function: call }] },
    { role: 'tool', tool_call_id: parent1.toolCalls[0].id, content: child.content.slice(-200) },
  ]);
  assert.ok(parent2.content.includes('子任务已完成'), 'subtask 父会话未收尾');
  assert.equal(parent2.finish, 'stop');

  // 非流式路径（notify）
  const plain = await chat([{ role: 'user', content: `非流式 ${randomUUID()}` }], false);
  assert.ok(plain.json.choices[0].message.content, '非流式 subtask 收尾无内容');

  console.log('✅ blank 场景自测全部通过（links / notify / hidden / subtask）');
}

main().catch((err) => { console.error('❌ 自测失败：', err.message); process.exit(1); });
