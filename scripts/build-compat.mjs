// Writes docs/compatibility.md from data/catalog.json: one line per product, with the ways it can be connected.
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const cat = JSON.parse(fs.readFileSync(path.join(root, 'data/catalog.json'), 'utf8'));
const ROUTE = {
  memory: (v) => (v === 'direct' ? '读记忆（MCP）' : '读记忆（经它驱动的编程工具）'),
  openai: () => '伙伴：OpenAI 兼容接口',
  a2a: () => '伙伴：A2A',
  acp: (v) => (v === 'yes' ? '把本应用加为它的 ACP 智能体' : '把本应用加为它的 ACP 智能体（未写明是否接受）'),
  agui: () => '把本应用加为它的 AG-UI 智能体',
  command: () => '伙伴：本机命令',
  http: () => '伙伴：HTTP 接口',
  source: (v) => (v === 'http' ? '读它的 MCP 工具（网络地址）' : v === 'stdio' ? '读它的 MCP 工具（本机命令）' : '读它的 MCP 工具（两种都行）'),
  webhook: () => '发给它的 Webhook',
  email: () => '给它发邮件',
  via: (v) => `通过它背后的引擎（${cat.items.find((e) => e.id === v)?.name ?? v}）`,
};
const WHY = { closed: '封闭产品，没有公开接口', ended: '已停止服务', waitlist: '还没公开发布', undocumented: '公开资料没写接入方式' };
const STATUS = { active: '在运营', 'in-development': '开发中', waitlist: '排队中', unknown: '不明', ended: '已停止' };

const yes = cat.items.filter((e) => Object.keys(e.routes).length);
const no = cat.items.filter((e) => !Object.keys(e.routes).length);
const counts = {};
for (const e of yes) for (const k of Object.keys(e.routes)) counts[k] = (counts[k] ?? 0) + 1;
const esc = (s) => String(s).replaceAll('|', '\\|');

const lines = [
  '# 兼容清单',
  '',
  `产品清单取自 ${cat.source}，读于 ${cat.read_on}。共 ${cat.count} 个产品：${yes.length} 个现在能接入，${no.length} 个暂时接不了。`,
  '',
  '这份清单由 `node scripts/build-compat.mjs` 从 `data/catalog.json` 生成，要改请改那个数据文件。接入方式来自各产品的公开介绍和文档，没有逐个用真实账号验证；实际接入时以该产品当前的文档为准。',
  '',
  '## 各种接法的数量',
  '',
  '| 接法 | 产品数 |',
  '| --- | --- |',
  ...Object.keys(ROUTE).filter((k) => counts[k]).map((k) => `| ${ROUTE[k](k === 'memory' ? 'direct' : k === 'acp' ? 'yes' : k === 'source' ? 'both' : '').replace(/（.*?）/, '')} | ${counts[k]} |`),
  '',
  '## 能接入的产品',
  '',
  '最后一列是这个产品已经写好的「适配描述」条数：有的话，接入时地址、请求格式这些会自动填好，你只补自己的编号和密钥。',
  '',
  '| 产品 | 状态 | 能怎么接 | 适配描述 |',
  '| --- | --- | --- | --- |',
  ...yes.map((e) => `| ${esc(e.name)} | ${STATUS[e.status] ?? e.status} | ${Object.entries(e.routes).map(([k, v]) => ROUTE[k](v)).join('；')}${(e.recipes ?? []).some((r) => r.route === 'source' && r.config.oauth) ? '（它的 MCP 要在它的网站上登录）' : ''} | ${(e.recipes ?? []).length || ''} |`),
  '',
  '## 暂时接不了的产品',
  '',
  '这些产品没有程序能用的入口。它们仍然可以用「一键转交」：Socivia 把要说的话准备好，你复制过去，再把回答贴回来。',
  '',
  '| 产品 | 状态 | 原因 |',
  '| --- | --- | --- |',
  ...no.map((e) => `| ${esc(e.name)} | ${STATUS[e.status] ?? e.status} | ${WHY[e.why_none] ?? ''}${e.note ? `。${e.note.zh}` : ''} |`),
  '',
];
fs.writeFileSync(path.join(root, 'docs/compatibility.md'), lines.join('\n'));
console.log(`docs/compatibility.md: ${yes.length} connectable, ${no.length} not`);
