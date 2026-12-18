/**
 * dsh-memzone — 分区记忆区
 *
 * 布局：
 *   <root>\_rules.md                      全局守则，所有会话共用一份
 *   <root>\_errors\global.md              跨会话的报错与解决方式
 *   <cwd>\.dsh-memzone\sess-<session>.md  单会话记忆文件，跟着工作区走
 *   <cwd>\.dsh-memzone\_notes.md          工作区细则，按需读，不注入（可选）
 *
 *   <root> 默认 ~/.dsh/memzones，可用 DSH_MEMZONE_ROOT 覆盖。
 *
 * 行为：
 *   1) 读：每个 agent 创建时，把「守则 + 本会话 INDEX 段」注入该 agent 的上下文，
 *      并在该 agent 作用域注册 mem_search / mem_read 两个工具。
 *   2) 写：监听 session/event，积累本轮的 U/A，在 turn/end 追加成 `### T<n>` 块，
 *      并重算 INDEX 段。只追加块、只重写 INDEX，BLOCKS 正文永不改写。
 *
 * 已实测成立的事实（别推翻）：
 *   - agent/created 的 payload 是 {...payload, agent}，不是 agent 本身（dsh-agent/lib/index.js:359 fused）。
 *   - agent.inject(message) 只收一条完整 UserMessage，不收数组（dsh-agent-loop/lib/index.js:578）。
 *   - session/event 在插件根 ctx 上能收到，签名是 (session, event)，
 *     event = {type, seq, time, data}。2026-12-09 08:01:56 实测写入了 T560。
 *   - agent/status + 游标回填那套（v3）会重写历史并污染编号，已废弃，别再加回来。
 *
 * 为什么不生成词表：无分词器的中文 2-gram 全是跨字碎片
 *   （实测 `现在如果按照我的想法去改进这个插件` → `在如·果按·按照`），噪声比没有更糟。
 *
 * 自检日志：%TEMP%\dsh-memzone.log
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

export const name = 'dsh-memzone';
export const inject = ['systemPrompt'];

// 记忆区根目录：只放「全局」的东西（守则、跨工作区错误记忆），
// 会话记忆不再集中在这里，而是跟着工作区走（见 ZONE_DIR_NAME）。
// 默认 ~/.dsh/memzones，可用 DSH_MEMZONE_ROOT 覆盖。
const ROOT = process.env.DSH_MEMZONE_ROOT || path.join(os.homedir(), '.dsh', 'memzones');
const LOG = path.join(os.tmpdir(), 'dsh-memzone.log');
// 全局守则：所有会话共用一份，不再按工作区分。
const RULES_FILE = path.join(ROOT, '_rules.md');
// 工作区内的记忆目录名：<cwd>/.dsh-memzone/
const ZONE_DIR_NAME = '.dsh-memzone';
const MAX_RULES = 8000;
const MAX_INDEX = 8000;
const RECENT = 12;
const U_HEAD = 62;
const A_HEAD = 42;
// 分数下限。2 字词命中 1 次只有 4 分（c × len²），阈值定高了短查询会全线漏查。
// 宁可多报——"没有"是更贵的错误，判有没有要看正文，不看命中数。
const MIN_SCORE = 4;

const BLOCKS_MARK = '\n## BLOCKS';
// 块头两种：老块 `### T559 [关键词标签]`、新块 `### T568 [2026-12-11]`。
// 后面必须紧跟 `@@U@@` 或 `@@A@@` 才算真块头——否则回复正文里贴的格式示例会被当成块。
// 实测踩过：示例行 `### T557 [2026-12-09]` 让块数虚增，编号还撞车。
// 注意有的轮次只有回应没有提问，块里没有 `@@U@@`，所以两种标记都要认。
const HEAD_RE = /^### T(\d+)(?: \[([^\]]*)\])?\r?\n@@[UA]@@/gm;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// ---- 全局错误记忆 ----
// 跨会话共用一个文件，不受「工作区是否配置了 _rules.md」限制：报错经验对任何会话都有用。
const ERR_DIR = path.join(ROOT, '_errors');
const ERR_FILE = path.join(ERR_DIR, 'global.md');
const ERR_BLOCKS_MARK = '\n## BLOCKS';
// 块头必须紧跟一个 @@XXX@@ 字段行，否则正文里贴的格式示例会被当成块头（与 T 块同一个坑）。
const ERR_HEAD_RE = /^### E(\d+)(?: \[([^\]]*)\])?\r?\n@@([A-Z]+)@@/gm;
const ERR_FIELD_RE = /^@@([A-Z]+)@@[ \t]?(.*)$/gm;
const ERR_INDEX_MAX = 6000;
const ERR_RAW_MAX = 900;
const ERR_FIX_MAX = 1400;
const ERR_SIG_MAX = 200;
const ERR_STEPS_MAX = 900;
const ERR_TRIED_MAX = 600;
const ERR_SEARCH_LIMIT = 3;

function today() {
  const d = new Date();
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// 正文里出现块标记会破坏解析：行首 `### T` 和 `@@U@@`/`@@A@@` 都要转义。
function sanitizeBody(s) {
  return String(s || '')
    .replace(/^### T/gm, '\\### T')
    .replace(/@@U@@/g, '\\@@U@@')
    .replace(/@@A@@/g, '\\@@A@@');
}

function log(line) {
  try {
    fs.appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`, 'utf8');
  } catch {
    /* 日志失败不影响主流程 */
  }
}

/* ---------- 路径与身份 ---------- */

// agent/created 的 payload 是 {...payload, agent}，不是 agent 本身。
function agentOf(event) {
  if (!event) return null;
  if (event.session || typeof event.inject === 'function') return event;
  return event.agent || null;
}

function sessionOf(agent) {
  return (agent && agent.session) || null;
}

// 会话的 cwd。`session.header.cwd` 是"创建会话时的工作目录"，但它是可选字段
// （老会话、没传 cwd 的会话都可能为空），`session.meta.cwd` 是同一信息的存储副本。
// 取不到时必须返回 null：以前这里 fallback 到 process.cwd()，那个值是 DSH 进程的
// 启动目录，于是别的工作区的会话把记忆写进了 `--C-Users-...-.dsh-qqbot-workspace--`。
// 写错分区比没有记忆更糟——出错的数据会被当成真的。
function cwdOf(agent) {
  const s = sessionOf(agent);
  const raw =
    (s && (s.cwd || (s.header && s.header.cwd) || (s.meta && s.meta.cwd))) || (agent && agent.cwd) || '';
  if (!raw) return null;
  try {
    return path.resolve(String(raw));
  } catch {
    return null;
  }
}

function sessionIdOf(agent) {
  const s = sessionOf(agent);
  return (s && (s.id || s.sessionId)) || (agent && (agent.sessionId || agent.id)) || null;
}

// agent.inject(message) 只收一条完整 UserMessage。
// kind:'memzone' 是自证标记：写入侧靠它把注入内容挡在记忆之外。
// 不能用 kind:'user'——那样注入内容会和真人发言混在一起，只能靠 form 区分，
// 而 harness 自己的 boundary/alias 消息同样没有 form，会被误记。
function userMessage(text) {
  return {
    id: crypto.randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'memzone', form: 'instructions' },
  };
}

/* ---------- 读：注入 ---------- */

function readIfExists(file, limit) {
  try {
    if (!fs.existsSync(file)) return null;
    const text = fs.readFileSync(file, 'utf8');
    return text.length > limit ? `${text.slice(0, limit)}\n…（已截断）` : text;
  } catch {
    return null;
  }
}

// 只注入 INDEX 段：`## BLOCKS` 之后是逐轮全文（本会话 340 KB），
// 按字符截断会把它整段拖进上下文，白白烧 token。
function readIndex(file, limit) {
  const whole = readIfExists(file, 8 * 1024 * 1024);
  if (whole === null) return null;
  const cut = whole.indexOf(BLOCKS_MARK);
  const text = (cut > 0 ? whole.slice(0, cut) : whole.slice(0, limit)).trim();
  return text.length > limit ? `${text.slice(0, limit)}\n…（索引已截断）` : text;
}

function buildContext(zoneDir, sessionId, rules, index) {
  const sessFile = sessionId ? path.join(zoneDir, `sess-${sessionId}.md`) : '<会话文件>';
  const parts = [];
  parts.push('## 记忆区');
  parts.push('');
  parts.push(`本工作区记忆目录：\`${zoneDir}\``);
  parts.push(`本会话记忆文件：\`${sessFile}\``);
  parts.push('每个会话一个文件；当前会话的 INDEX 段已附在下文，全文在同一文件的 BLOCKS 段。');
  parts.push('检索：用 `mem_search` 工具（找 T 号），再用 `mem_read` 取该轮全文。');
  // 只列本工作区有哪些别的会话，不注入它们的内容。
  const others = listOtherSessions(zoneDir, sessionId);
  if (others.length) {
    parts.push('');
    parts.push('### 本工作区其它会话（内容未注入，需要时用 scope:zone 检索）');
    for (const o of others.slice(0, 10)) {
      parts.push(`- \`${o.short}\`  ${o.blocks} 块 / 末轮 ${o.date || '?'} / ${o.shortId}`);
    }
    if (others.length > 10) parts.push(`- …另有 ${others.length - 10} 个`);
  }
  if (rules) {
    parts.push('');
    parts.push('## 工作守则');
    parts.push('');
    parts.push(rules.trim());
  }
  if (index) {
    parts.push('');
    parts.push('## 本会话记忆索引');
    parts.push('');
    parts.push(index.trim());
  }
  return parts.join('\n');
}

/* ---------- 写 ---------- */

function textOf(message) {
  const blocks = (message && message.content) || [];
  const parts = [];
  for (const b of blocks) if (b && b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
  return parts.join('\n').trim();
}

function firstLine(body, mark, limit) {
  const i = body.indexOf(mark);
  if (i < 0) return '';
  let rest = body.slice(i + mark.length);
  const nl = rest.indexOf('\n');
  if (nl >= 0) rest = rest.slice(0, nl);
  return rest.trim().replace(/\s+/g, ' ').slice(0, limit);
}

// 只解析块头与首句，不切块正文——拼回时才能保证 BLOCKS 字节不变。
function parse(file) {
  const text = fs.readFileSync(file, 'utf8');
  const cut = text.indexOf(BLOCKS_MARK);
  if (cut < 0) return { items: [], blocksText: '' };
  const blocksText = text.slice(cut);
  const heads = [...blocksText.matchAll(HEAD_RE)];
  const items = heads.map((m, i) => {
    const start = m.index;
    const end = i + 1 < heads.length ? heads[i + 1].index : blocksText.length;
    const body = blocksText.slice(start, end);
    const bracket = m[2] || '';
    return {
      n: Number(m[1]),
      date: DATE_RE.test(bracket) ? bracket : '',
      u: firstLine(body, '@@U@@', U_HEAD),
      a: firstLine(body, '@@A@@', A_HEAD),
    };
  });
  return { items, blocksText };
}

function buildIndexText(sessionId, items) {
  const lines = [];
  lines.push(`# 会话记忆 ${sessionId || ''}`.trim());
  lines.push('');
  const last = items.length ? items[items.length - 1].n : 0;
  lines.push(`## INDEX（本会话：${items.length} 块 / 末轮 T${last}）`);
  lines.push('');
  lines.push(`### 最近 ${RECENT} 轮（U=用户 A=回应首句）`);
  for (const it of items.slice(-RECENT)) {
    const stamp = it.date ? `${it.date.slice(5)} ` : '';
    lines.push(`- T${it.n} ${stamp}U: ${it.u} ↳ A: ${it.a}`);
  }
  lines.push('');
  lines.push('---');
  return lines.join('\n');
}

function appendBlock(file, u, a) {
  const ub = sanitizeBody(u);
  const ab = sanitizeBody(a);
  if (!ub && !ab) return null;
  const { items, blocksText } = parse(file);
  const n = (items.length ? items[items.length - 1].n : 0) + 1;
  const block = `${blocksText.endsWith('\n') ? '' : '\n'}\n### T${n} [${today()}]\n@@U@@ ${ub}\n@@A@@ ${ab}\n`;
  fs.appendFileSync(file, block, 'utf8');
  return { n };
}

function rebuildIndex(file, sessionId) {
  const { items, blocksText } = parse(file);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${buildIndexText(sessionId, items)}${blocksText}`, 'utf8');
  fs.renameSync(tmp, file);
}

/* ---------- 检索 ---------- */

// 本工作区内的其它会话（不含当前会话），只读块数与末轮日期，不读正文。
function listOtherSessions(zoneDir, selfId) {
  let names = [];
  try {
    names = fs.readdirSync(zoneDir).filter((f) => /^sess-.+\.md$/.test(f) && !f.endsWith('.tmp'));
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    const sid = name.replace(/^sess-/, '').replace(/\.md$/, '');
    if (selfId && sid === selfId) continue;
    const full = path.join(zoneDir, name);
    let blocks = 0;
    let date = '';
    let bytes = 0;
    try {
      bytes = fs.statSync(full).size;
      const txt = fs.readFileSync(full, 'utf8');
      const cut = txt.indexOf(BLOCKS_MARK);
      if (cut > 0) {
        const bs = txt.slice(cut);
        const hs = [...bs.matchAll(HEAD_RE)];
        blocks = hs.length;
        const last = hs.length ? hs[hs.length - 1] : null;
        if (last && DATE_RE.test(last[2] || '')) date = last[2];
      }
    } catch {
      continue;
    }
    out.push({
      file: full,
      short: name.length > 26 ? `${name.slice(0, 18)}…${name.slice(-6)}` : name,
      // 去掉 "session-" 前缀再截 8 位，否则每个会话的前 8 位都是 "session-"，毫无区分度。
      shortId: sid.replace(/^session-/, '').slice(0, 8),
      sid,
      blocks,
      date,
      bytes,
    });
  }
  out.sort((a, b) => b.bytes - a.bytes);
  return out;
}

// 查询切词：拉丁词(≥2) + 中文 2-gram。不做同义词，够用。
function queryTerms(q) {
  const raw = String(q || '').toLowerCase();
  const terms = new Set();
  for (const w of raw.split(/[^a-z0-9]+/)) if (w.length >= 2) terms.add(w);
  for (const run of raw.replace(/[^\u4e00-\u9fff]+/g, ' ').split(/\s+/)) {
    if (!run) continue;
    if (run.length <= 2) terms.add(run);
    else for (let i = 0; i + 2 <= run.length; i++) terms.add(run.slice(i, i + 2));
  }
  return [...terms];
}

function searchBlocks(file, query, limit) {
  const text = fs.readFileSync(file, 'utf8');
  const cut = text.indexOf(BLOCKS_MARK);
  if (cut < 0) return [];
  const blocks = text.slice(cut);
  const heads = [...blocks.matchAll(HEAD_RE)];
  const terms = queryTerms(query);
  if (!terms.length) return [];

  // 用户写了具体的拉丁词（如 zzz、comfyui），那就是他要找的东西之一：
  // 命中就加倍奖励，但不作为硬门槛——否则"纹理压缩 ComfyUI"这种关键词没全中的真命中会被干掉。
  const latin = terms.filter((t) => /^[a-z0-9]/.test(t));
  const cjk = terms.filter((t) => /[\u4e00-\u9fff]/.test(t));

  const scored = [];
  let latinHit = false;
  for (let i = 0; i < heads.length; i++) {
    const start = heads[i].index;
    const end = i + 1 < heads.length ? heads[i + 1].index : blocks.length;
    const body = blocks.slice(start, end);
    const lower = body.toLowerCase();
    const hits = [];
    let score = 0;
    let localLatin = false;
    for (const t of terms) {
      const c = lower.split(t).length - 1;
      if (c > 0) {
        score += c * t.length * t.length;
        hits.push(t);
        if (t.length > 2 && /^[a-z0-9]/.test(t)) {
          latinHit = true;
          localLatin = true;
        }
      }
    }
    if (localLatin) score += 30; // 具体标识符命中，给固定奖励
    if (score > 0) scored.push({ i, n: Number(heads[i][1]), score, hits, body });
  }
  // 纯拉丁查询（没有任何中文）一个都没命中 → 查不到。这是最容易被"泛词假装命中"骗的场景。
  if (latin.length && !cjk.length && !latinHit) return [];
  scored.sort((a, b) => b.score - a.score);
  return scored.filter((h) => h.score >= MIN_SCORE).slice(0, limit);
}

function countBlocks(file) {
  const text = fs.readFileSync(file, 'utf8');
  const cut = text.indexOf(BLOCKS_MARK);
  if (cut < 0) return 0;
  return [...text.slice(cut).matchAll(HEAD_RE)].length;
}

function bodyOf(file, turn) {
  const text = fs.readFileSync(file, 'utf8');
  const cut = text.indexOf(BLOCKS_MARK);
  if (cut < 0) return null;
  const blocks = text.slice(cut);
  const heads = [...blocks.matchAll(HEAD_RE)];
  for (let i = 0; i < heads.length; i++) {
    if (Number(heads[i][1]) !== turn) continue;
    const end = i + 1 < heads.length ? heads[i + 1].index : blocks.length;
    return blocks.slice(heads[i].index, end).trim();
  }
  return null;
}

/* ---------- 全局错误记忆：签名与归一化 ---------- */

// 报错原文 → 可比较的签名。同一错误在两次会话里出现的路径、行号、端口、耗时都不一样，
// 不把它们抹平，跨会话匹配永远是零命中。
const ERR_LOOK =
  /(error|exception|traceback|failed|failure|cannot|can't|unable|denied|refused|tim(?:e|ed) out|not found|no such|invalid|unexpected|undefined|null|exit code|ENOENT|EACCES|EPERM|EADDRINUSE|ECONNREFUSED|SyntaxError|TypeError|ReferenceError|RangeError|ERR_|失败|错误|异常|找不到|不存在|超时|拒绝|报错)/i;
const ERR_BARE_EXIT_RE = /^\[exit code: \d+\]$/i;

// PowerShell 错误模板里的固定行。跨错误几乎完全相同（只有括号内容变），
// 拿它当身份会让"文件不存在""命令未找到"这些完全不同的失败合并成同一个坑。
const ERR_NOISE_RE = /^(?:\+\s*(?:CategoryInfo|FullyQualifiedErrorId)\b|At line:\d+|^\s*\+)/i;

// 错误行：优先选"像错误"的那一行。工具输出常常前面是命令回显、后面是修复建议，
// 真正的错误夹在中间，取首行会拿到一句无关的废话。
function errLineOf(text) {
  const lines = String(text || '')
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const clean = lines.filter((l) => !ERR_NOISE_RE.test(l));
  const hit = clean.find((l) => ERR_LOOK.test(l));
  if (hit) return hit.replace(/\s+/g, ' ').slice(0, ERR_SIG_MAX);
  const first = clean[0] || '';
  // 长输出里一条像错误的行都找不到：多半是把测试输出、日志正文当成了报错。
  // 这种情况下硬记一条只会往索引里灌垃圾——只有短输出才认为"整段就是错误本身"。
  if (!first || clean.length > 6 || first.length > 200) return '';
  return first.replace(/\s+/g, ' ').slice(0, ERR_SIG_MAX);
}

// 匹配键：只留错误的"身份"，抹掉路径/数字/十六进制地址。也不带工具名和命令——
// 同一个坑换个工具踩到，还是同一个坑。
function errKeyOf(body) {
  return String(body || '')
    .replace(/^\[[^\]]*\]\s*/, '')
    .toLowerCase()
    .replace(/0x[0-9a-f]+/g, '<hex>')
    .replace(/[a-z]:\\[^\s"'`,;。)]+/gi, '<path>')
    .replace(/(?:^|[\s"'(])\/(?:[\w.@+-]+\/)+[\w.@+-]*/g, ' <path>')
    .replace(/\b\d+(?:\.\d+)?(?:ms|s|kb|mb|gb|px)?\b/gi, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

// 签名的展示形态 `[工具] 错误行`；裸退出码没有信息量，把命令带上才有区分度。
function errSignature(text, toolName, cmdHint) {
  const line = errLineOf(text);
  const tool = String(toolName || 'tool').replace(/[^\w.-]/g, '').slice(0, 20) || 'tool';
  const cmd = String(cmdHint || '').replace(/\s+/g, ' ').trim().slice(0, 24);
  const bare = ERR_BARE_EXIT_RE.test(line);
  const keyBody = bare && cmd ? `${cmd} ${line}` : line;
  return { sig: `[${tool}] ${line}`.slice(0, ERR_SIG_MAX + 24), key: errKeyOf(keyBody) };
}

// 从工具参数里挑一个能代表"这次在干什么"的词：命令首词、文件名、查询词。
function cmdHintOf(argsJson) {
  let args = null;
  try {
    args = JSON.parse(argsJson);
  } catch {
    return '';
  }
  if (!args || typeof args !== 'object') return '';
  const v = args.command ?? args.cmd ?? args.query ?? args.file_path ?? args.path ?? args.url ?? args.keyword;
  if (typeof v !== 'string') return '';
  const first = v.trim().split(/\s+/)[0] || '';
  return first.split(/[\\/]/).pop().slice(0, 24);
}

function argBrief(argsJson) {
  let args = null;
  try {
    args = JSON.parse(String(argsJson || ''));
  } catch {
    return '';
  }
  if (!args || typeof args !== 'object') return '';
  const v = args.command ?? args.cmd ?? args.query ?? args.file_path ?? args.path ?? args.url ?? args.keyword;
  if (typeof v === 'string') {
    const s = v.replace(/\s+/g, ' ').trim();
    const first = s.split(' ')[0] || '';
    // 命令首词就是"在干什么"。`$x=...` 这种赋值前缀没有信息量，往后取一个词。
    const word = /^[$@]?\w+=/.test(first) ? s.split(' ')[1] || first : first;
    return word.length > 26 ? `${word.slice(0, 26)}…` : word;
  }
  return Object.keys(args).slice(0, 3).join(',');
}

/* ---------- 全局错误记忆：存储 ---------- */

function readErrText() {
  try {
    return fs.readFileSync(ERR_FILE, 'utf8');
  } catch {
    return '';
  }
}

// 块内字段：每个 `@@KEY@@` 到下一个 `@@KEY@@` 或块尾都属于它。允许换行，
// 这样 @@RAW@@ / @@FIX@@ 能存多行而不用转义缩进。
function parseErrFields(body) {
  const ms = [...body.matchAll(ERR_FIELD_RE)];
  const out = [];
  for (let i = 0; i < ms.length; i++) {
    const from = ms[i].index + ms[i][0].length;
    const to = i + 1 < ms.length ? ms[i + 1].index : body.length;
    const first = String(ms[i][2] || '').trim();
    const rest = body.slice(from, to).trim();
    out.push({ key: ms[i][1], text: [first, rest].filter(Boolean).join('\n').trim() });
  }
  return out;
}

function parseErrFile() {
  const text = readErrText();
  const cut = text.indexOf(ERR_BLOCKS_MARK);
  if (cut < 0) return { items: [], blocksText: '', text };
  const blocksText = text.slice(cut);
  const heads = [...blocksText.matchAll(ERR_HEAD_RE)];
  const items = heads.map((m, i) => {
    const start = m.index;
    const end = i + 1 < heads.length ? heads[i + 1].index : blocksText.length;
    const body = blocksText.slice(start, end);
    const it = { n: Number(m[1]), date: DATE_RE.test(m[2] || '') ? m[2] : '', ctx: '', steps: '', errs: [], body };
    let cur = null;
    for (const f of parseErrFields(body)) {
      if (f.key === 'CTX') it.ctx = f.text;
      else if (f.key === 'STEPS') it.steps = f.text;
      else if (f.key === 'ERR') {
        cur = { sig: f.text, key: errKeyOf(f.text), raw: '', tried: '', fix: '', use: 0 };
        it.errs.push(cur);
      } else if (!cur) continue;
      else if (f.key === 'RAW') cur.raw = f.text;
      else if (f.key === 'TRIED') cur.tried = f.text;
      else if (f.key === 'FIX') cur.fix = f.text;
      else if (f.key === 'USE') cur.use = Number(f.text) || 0;
    }
    return it;
  });
  return { items, blocksText, text };
}

function errStats(items) {
  let errs = 0;
  let solved = 0;
  for (const it of items) {
    for (const e of it.errs) {
      errs++;
      if (e.fix) solved++;
    }
  }
  return { blocks: items.length, errs, solved, open: errs - solved };
}

// 每轮都要取一次统计喂给 system prompt，整文件重解析太贵；mtime+size 没变就复用。
let errStatsCache = { key: '', stats: { blocks: 0, errs: 0, solved: 0, open: 0 } };

function errStatsCached() {
  try {
    const st = fs.statSync(ERR_FILE);
    const key = `${st.mtimeMs}:${st.size}`;
    if (key !== errStatsCache.key) {
      errStatsCache = { key, stats: errStats(parseErrFile().items) };
    }
    return errStatsCache.stats;
  } catch {
    return { blocks: 0, errs: 0, solved: 0, open: 0 };
  }
}

function buildErrIndexText(items) {
  const s = errStats(items);
  const lines = [];
  lines.push('# 全局错误记忆（所有会话共用）');
  lines.push('');
  lines.push(`## INDEX（${s.blocks} 块 / ${s.errs} 条报错 / ${s.solved} 已解决 / ${s.open} 未解决）`);
  lines.push('');
  for (const it of items) {
    for (const e of it.errs) {
      const mark = e.fix ? '✓' : '·';
      const use = e.use ? ` ×${e.use}` : '';
      lines.push(`- E${it.n}${mark}${use} ${e.sig}`.slice(0, 190));
    }
  }
  lines.push('');
  lines.push('---');
  return lines.join('\n');
}

// 字段内容里的行首块头/字段标记会破坏解析，转义掉。
function sanitizeErrField(s) {
  return String(s || '')
    .replace(/^### [TE]\d/gm, '\\###')
    .replace(/^@@[A-Z]+@@/gm, '\\@@');
}

function errBlockText(n, date, entry) {
  const out = [`### E${n} [${date}]`];
  if (entry.ctx) out.push(`@@CTX@@ ${sanitizeErrField(entry.ctx).replace(/\s*\n\s*/g, ' · ')}`);
  if (entry.steps) out.push(`@@STEPS@@ ${sanitizeErrField(entry.steps).replace(/\s*\n\s*/g, ' ; ')}`);
  for (const e of entry.errs) {
    out.push(`@@ERR@@ ${sanitizeErrField(e.sig).replace(/\s*\n\s*/g, ' ')}`);
    if (e.raw) out.push(`@@RAW@@ ${sanitizeErrField(e.raw)}`);
    if (e.tried) out.push(`@@TRIED@@ ${sanitizeErrField(e.tried)}`);
    if (e.fix) out.push(`@@FIX@@ ${sanitizeErrField(e.fix)}`);
    if (e.use) out.push(`@@USE@@ ${e.use}`);
  }
  return `${out.join('\n')}\n`;
}

function ensureErrFile() {
  if (fs.existsSync(ERR_FILE)) return;
  fs.mkdirSync(ERR_DIR, { recursive: true });
  fs.writeFileSync(ERR_FILE, `${buildErrIndexText([])}\n## BLOCKS\n`, 'utf8');
}

function errBlockRange(blocksText, index) {
  const heads = [...blocksText.matchAll(ERR_HEAD_RE)];
  if (index < 0 || index >= heads.length) return null;
  return {
    start: heads[index].index,
    end: index + 1 < heads.length ? heads[index + 1].index : blocksText.length,
  };
}

// 追加一块并重写索引。块的插入点永远是文件尾，历史块字节不动。
// 块之间不留空行：空行由谁负责、rewrite 时算不算进块区间，定不清楚就会越写越胖。
function appendErrBlock(entry) {
  ensureErrFile();
  const { items, blocksText } = parseErrFile();
  const n = (items.length ? items[items.length - 1].n : 0) + 1;
  fs.appendFileSync(ERR_FILE, `${blocksText.endsWith('\n') ? '' : '\n'}${errBlockText(n, today(), entry)}`, 'utf8');
  rebuildErrIndex();
  return n;
}

// 批量重写：一次 parse、一次写、一次重建索引，改几个块都是这个成本。
// 检索命中 K 条块时，逐块调单个版本就是 K 次全文件读写——这是节流的主要目标。
function rewriteErrBlocks(ns, mutate) {
  const want = new Set(ns);
  if (!want.size) return [];
  const { items, blocksText, text } = parseErrFile();
  const heads = [...blocksText.matchAll(ERR_HEAD_RE)];
  const cut = text.indexOf(ERR_BLOCKS_MARK);
  const head = cut < 0 ? '' : text.slice(0, cut);
  let out = '';
  let cursor = 0;
  const touched = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!want.has(it.n)) continue;
    const start = heads[i].index;
    const end = i + 1 < heads.length ? heads[i + 1].index : blocksText.length;
    mutate(it);
    out += `${blocksText.slice(cursor, start)}${errBlockText(it.n, it.date || today(), it)}`;
    cursor = end;
    touched.push(it.n);
  }
  if (!touched.length) return [];
  out += blocksText.slice(cursor);
  const tmp = `${ERR_FILE}.tmp`;
  fs.writeFileSync(tmp, `${head}${out}`, 'utf8');
  fs.renameSync(tmp, ERR_FILE);
  rebuildErrIndex();
  return touched;
}

// 只替换命中的那一块，其余块原样拼回——和 T 块的 rebuild 同一原则。
function rewriteErrBlock(n, mutate) {
  return rewriteErrBlocks([n], mutate).length ? true : null;
}

function rebuildErrIndex() {
  const { items, blocksText, text } = parseErrFile();
  if (!text) return;
  const next = `${buildErrIndexText(items)}${blocksText}`;
  if (next === text) return;
  const tmp = `${ERR_FILE}.tmp`;
  fs.writeFileSync(tmp, next, 'utf8');
  fs.renameSync(tmp, ERR_FILE);
}

/* ---------- 全局错误记忆：匹配 ---------- */

// 精确 key 优先，其次按词命中比例打分。比例门槛随签名长度放松：
// 长报错能命中的独特词就那么几个，死守绝对分值会把真命中筛掉。
function searchErrs(queryText, toolHint, limit) {
  const { items } = parseErrFile();
  const probe = errSignature(queryText, toolHint || '', '');
  const terms = queryTerms(String(queryText || '').slice(0, 2000));
  const tool = String(toolHint || '').toLowerCase();
  const out = [];
  for (const it of items) {
    for (const e of it.errs) {
      let score = 0;
      const why = [];
      if (probe.key && e.key === probe.key) {
        score += 1000;
        why.push('key');
      } else if (probe.key && probe.key.length > 12 && (probe.key.includes(e.key) || e.key.includes(probe.key))) {
        score += 400;
        why.push('sub');
      }
      const body = `${e.sig}\n${e.raw}`.toLowerCase();
      let hit = 0;
      for (const t of terms) {
        const c = body.split(t).length - 1;
        if (c > 0) {
          hit++;
          score += Math.min(3, c) * t.length * t.length;
        }
      }
      if (hit) why.push(`${hit}/${terms.length}`);
      if (tool && it.ctx.toLowerCase().includes(tool)) score += 20;
      if (!score) continue;
      const ratio = terms.length ? hit / terms.length : 1;
      if (score >= 400 || (score >= 12 && ratio >= 0.26)) {
        out.push({ n: it.n, date: it.date, e, ctx: it.ctx, steps: it.steps, score, why });
      }
    }
  }
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, limit);
}

// 写入前的去重查询：只用 key 和子串，不走模糊打分——
// 重复写入是永久的，漏了下次 record 还能补。两个方向的代价不对称。
// items 可传入：一轮里多条报错时，整文件只解析一次。
function findSameErr(key, items) {
  if (!key) return null;
  const list = items || parseErrFile().items;
  for (const it of list) {
    for (const e of it.errs) if (e.key === key) return { n: it.n, e, it };
  }
  if (key.length > 12) {
    for (const it of list) {
      for (const e of it.errs) {
        if (!e.key) continue;
        if (e.key.includes(key) || key.includes(e.key)) return { n: it.n, e, it };
      }
    }
  }
  return null;
}

/* ---------- 全局错误记忆：复用计数节流 ---------- */
// 实装说明（v1.2.0）：@@USE@@ 增量只进内存（useDelta），turn/end 时 flushUseDelta()
// 一次批量落盘。search 从"每次命中 2 读写 + 1 次索引重建"降到"0 次写盘"。
// 实测 1000 块 / 329 KB：10 次 search 共 54 ms（纯读），轮末一次落盘 15 ms；
// 旧行为同样是 10 次 search 要付约 150 ms 的写盘，还会让 errStatsCached 的
// mtime 键每轮失效、下一轮重新全量解析。

// key -> 尚未落盘的 @@USE@@ 增量。
// 原来命中一条已解决的块就立刻重写文件，一次 search 命中 3 条 = 3 次全文件读写 +
// 3 次索引重建，而 errStatsCached 的 mtime 键每次还都失效。
// @@USE@@ 只是个参考值，攒到轮末一次写就够；进程崩溃丢计数可以接受。
const useDelta = new Map();

function bumpUse(key) {
  if (!key) return;
  useDelta.set(key, (useDelta.get(key) || 0) + 1);
}

function pendingUse(key) {
  return useDelta.get(key) || 0;
}

// 轮末统一落盘：有增量的块一次改完，rewriteErrBlocks 内部只写一遍文件。
function flushUseDelta() {
  if (!useDelta.size) return 0;
  const pending = new Map(useDelta);
  const { items } = parseErrFile();
  const targets = new Map(); // n -> [{key, d}]
  for (const it of items) {
    for (const e of it.errs) {
      const d = pending.get(e.key);
      if (!d) continue;
      if (!targets.has(it.n)) targets.set(it.n, []);
      targets.get(it.n).push({ key: e.key, d });
    }
  }
  useDelta.clear();
  if (!targets.size) return 0;
  rewriteErrBlocks([...targets.keys()], (it) => {
    for (const t of targets.get(it.n) || []) {
      const target = it.errs.find((x) => x.key === t.key);
      if (target) target.use = (target.use || 0) + t.d;
    }
  });
  log(`use flushed blocks=${targets.size}`);
  return targets.size;
}

/* ---------- 全局错误记忆：会话侧缓冲 ---------- */

// sid -> { calls: [{callId,name,args,ok,out}], errs: [{sig,key,raw}] }
// 只保留当前轮，turn/end 用完即弃：这块内存不该跟着会话无限长。
const errBuf = new Map();
// callId -> 工具名。tool/result 只带 callId，名字在 tool/call 里。
const callNames = new Map();
// key -> { steps, turn }：报错轮的轨迹。解决往往发生在下一轮，
// 那时本轮的 buffer 早就清了，不存一份就拼不出"从报错轮到解决轮"。
const errTrail = new Map();
const ERR_TRAIL_MAX = 200;

function ensureErrBuf(sid) {
  if (!errBuf.has(sid)) errBuf.set(sid, { calls: [], errs: [] });
  return errBuf.get(sid);
}

const EXIT_CODE_RE = /\[exit code: ([1-9]\d*)\]/;

// 这些工具的输出是"别处的内容"，里面出现 Error 字样很可能是被读的文件本身，
// 不能当成本次调用失败。只有它们自己报错（isError / 非零退出）才算。
const CONTENT_TOOLS = new Set([
  'read',
  'read_image',
  'grep',
  'glob',
  'web_fetch',
  'web_search',
  'mem_read',
  'mem_search',
  'error_memory',
]);

// 行首的典型错误形态。非零退出和 isError 之外，工具常常只是把错误的 stderr 原样吐出来，
// 这时候没有别的信号可用。最后一支是 PowerShell 的 `<Cmdlet> : <原因>` 格式——
// 它的非终止错误不设 $LASTEXITCODE，退出码可能还是 0。
const ERR_STRONG_RE =
  /^(?:Uncaught\s+)?(?:[A-Z][A-Za-z]*(?:Error|Exception)|Error|Exception)\b|^(?:fatal:|Traceback\s|npm ERR!|error TS\d+:|ENOENT:|EACCES:|EPERM:|EADDRINUSE:)|^[\w-]+ : .*\b(?:cannot|not found|does not exist|is not recognized|denied|failed)\b/im;

// 判定报错：isError 是硬信号，非零退出和行首错误形态是软信号。
// 工具明明失败了还不记，等于把最常踩的坑漏掉。
function isBadResult(isError, text, toolName) {
  if (isError) return true;
  const s = String(text || '');
  if (EXIT_CODE_RE.test(s)) return true;
  if (CONTENT_TOOLS.has(String(toolName || ''))) {
    // 读取类工具的输出是"别处的内容"，整篇扫会把日志里的 Error 全记成自己的坑。
    // 只认开头就报错、且短得像一条错误的那种（文件不存在、路径写错）。
    return s.length < 2000 && ERR_STRONG_RE.test(s.split('\n').slice(0, 3).join('\n'));
  }
  return ERR_STRONG_RE.test(s);
}

function ctxLineOf(sid, turn, calls) {
  const counts = new Map();
  for (const c of calls) counts.set(c.name, (counts.get(c.name) || 0) + 1);
  const tools = [...counts.entries()].map(([k, v]) => `${k}×${v}`).join(' ');
  const short = String(sid || '').replace(/^session-/, '').slice(0, 8);
  return [`turn=${turn ?? '?'}`, `sess=${short || '?'}`, tools ? `tools: ${tools}` : '']
    .filter(Boolean)
    .join(' · ')
    .slice(0, 300);
}

// 同一步骤反复重试是常态（改参数、再试），不合并的话轨迹里全是同一行，
// 真正有用的"最后一次成功的那步"会被挤到截断之外。
function stepsLineOf(calls) {
  // 记忆工具自己的调用不算踩坑过程；报错之前的无关调用也只是背景，
  // 从第一个失败调用的前一条开始记，才看得出"做了什么导致它炸"。
  const usable = calls.filter((c) => c.name !== 'error_memory');
  if (!usable.length) return '';
  const firstBad = usable.findIndex((c) => c.ok === false);
  const from = firstBad > 0 ? firstBad - 1 : 0;
  const seq = usable.slice(from);
  // 一轮里调用很多时，报错现场在头、解法在尾，中间全是无关操作。
  // 只取前 16 条会把真正救场的那几步截掉——两头各留一些，中间打省略号。
  const picked = seq.length <= 16 ? seq : [...seq.slice(0, 2), null, ...seq.slice(-12)];
  const items = [];
  const seen = new Map();
  for (const c of picked) {
    if (!c) {
      items.push({ key: '…', n: 1, out: '' });
      continue;
    }
    const st = c.ok === null || c.ok === undefined ? '…' : c.ok ? 'ok' : 'ERR';
    const key = `${c.name}(${argBrief(c.args)}) → ${st}`;
    const hit = seen.get(key);
    if (hit) {
      hit.n++;
      continue;
    }
    const item = { key, n: 1, out: !c.ok && c.out ? String(c.out).replace(/\s+/g, ' ').slice(0, 70) : '' };
    seen.set(key, item);
    items.push(item);
  }
  return items
    .map((p) => `${p.key}${p.n > 1 ? ` ×${p.n}` : ''}${p.out ? `: ${p.out}` : ''}`)
    .join(' ; ')
    .slice(0, ERR_STEPS_MAX);
}

function rememberTrail(key, calls, turn) {
  if (!key) return;
  const steps = stepsLineOf(calls);
  if (!steps) return;
  if (errTrail.size > ERR_TRAIL_MAX) {
    const oldest = errTrail.keys().next().value;
    if (oldest !== undefined) errTrail.delete(oldest);
  }
  errTrail.set(key, { steps, turn: turn ?? null });
}

// 一轮结束：本轮新出现的报错，全局没有同 key 的才落块。
// 同一轮里相同的报错只留一个标签（errs 已按 key 去过重），不同的报错各占一个标签。
function flushErrBuf(sid, turn) {
  const buf = errBuf.get(sid);
  errBuf.delete(sid);
  if (!buf || !buf.errs.length) return 0;
  const fresh = [];
  const list = parseErrFile().items;
  const patches = new Map(); // n -> [{key, tried}]：本轮要补进老块的轨迹，攒完一次写
  for (const e of buf.errs) {
    const same = findSameErr(e.key, list);
    if (same) {
      // 已经记过：不新增块，也不覆盖已有结论。未解决的只补尝试轨迹，免得下次从零试。
      if (!same.e.fix) {
        const tried = stepsLineOf(buf.calls);
        if (tried && !same.e.tried.includes(tried.slice(0, 40))) {
          if (!patches.has(same.n)) patches.set(same.n, []);
          patches.get(same.n).push({ key: same.e.key, tried });
        }
        rememberTrail(e.key, buf.calls, turn);
        recordErrEvent({ kind: 'auto-tried', sid, n: same.n, sig: e.sig.slice(0, 80) });
      }
      continue;
    }
    fresh.push(e);
    rememberTrail(e.key, buf.calls, turn);
  }
  // 一轮里踩到多条老报错时逐条 rewrite 就是多次全量重写，合并成一次。
  if (patches.size) {
    rewriteErrBlocks([...patches.keys()], (it) => {
      for (const p of patches.get(it.n) || []) {
        const target = it.errs.find((x) => x.key === p.key) || it.errs[0];
        if (target && !target.tried.includes(p.tried.slice(0, 40))) {
          target.tried = `${target.tried ? `${target.tried}\n` : ''}${p.tried}`.slice(-ERR_TRIED_MAX);
        }
      }
    });
  }
  if (!fresh.length) return 0;
  const n = appendErrBlock({
    ctx: ctxLineOf(sid, turn, buf.calls),
    steps: stepsLineOf(buf.calls),
    errs: fresh.map((e) => ({ sig: e.sig, raw: e.raw.slice(0, ERR_RAW_MAX), tried: '', fix: '' })),
  });
  recordErrEvent({ kind: 'auto-block', sid, n, errs: fresh.length, sig: fresh[0].sig.slice(0, 80) });
  log(`err block E${n} sid=${sid} errs=${fresh.length}`);
  return n;
}

/* ---------- 全局错误记忆：工具 ---------- */

function renderHit(h, showAll) {
  const lines = [];
  const state = h.e.fix ? '已解决' : '未解决';
  // 显示"文件里的值 + 本轮还没落盘的增量"，模型看到的数才是准的。
  const total = (h.e.use || 0) + pendingUse(h.e.key);
  const use = total ? ` · 复用 ${total} 次` : '';
  lines.push(`--- E${h.n} [${state}]${use} score=${h.score} (${h.why.join(' ')})`);
  lines.push(`@@ERR@@ ${h.e.sig}`);
  if (showAll) {
    if (h.ctx) lines.push(`@@CTX@@ ${h.ctx}`);
    if (h.e.raw) lines.push(`@@RAW@@ ${h.e.raw.slice(0, 600)}`);
  }
  if (h.e.fix) {
    lines.push(`@@FIX@@ ${h.e.fix}`);
  } else {
    // 未解决时，最有用的信息是"已经试过什么"，免得下次从零重走。
    const seen = h.e.tried || h.steps || '';
    if (seen) {
      lines.push(`@@TRIED@@ ${seen.slice(0, 500)}`);
      lines.push('（记过但还没解决。上面是试过、没用的路子，别再重走一遍。）');
    } else {
      lines.push('（记过，但还没有解决方式。）');
    }
  }
  return lines.join('\n');
}

function registerErrorTool(agentCtx, sid) {
  const tools = agentCtx && agentCtx.tools;
  if (!tools || typeof tools.register !== 'function') {
    log(`error tool: tools unavailable sid=${sid}`);
    return;
  }

  tools.register({
    name: 'error_memory',
    description:
      '遇到报错先查这里：按报错文本匹配全局错误记忆（跨会话共用），命中就返回当时的解决方式，照着做；没命中就自己解决。' +
      '解决之后用 action:record 写回，同一报错已有记录时不会重复写入。action:list 看全部已记报错。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['search', 'record', 'list'],
          description: 'search=匹配并取解决方式（默认）；record=解决后写回；list=列出已记报错',
        },
        error: { type: 'string', description: '报错原文或关键几行。search / record 必填' },
        tool: { type: 'string', description: '出错的是哪个工具，如 pwsh、read；能提高匹配准度' },
        solution: { type: 'string', description: 'record 必填：实际管用的解决方式，具体到命令或改哪一行' },
        context: { type: 'string', description: 'record 可选：出错场景，如命令、文件、参数' },
        tried: { type: 'string', description: 'record 可选：试过但没用的做法，避免下次重走' },
        full: { type: 'boolean', description: 'search 时连原始报错和上下文一起返回，默认只给解决方式' },
      },
      required: [],
    },
    output: { schema: OUT_SCHEMA, render: renderText },
    execute: async (args) => {
      try {
        const a = args || {};
        const action = a.action === 'record' || a.action === 'list' ? a.action : 'search';
        const errText = String(a.error || '').trim();

        if (action === 'list') {
          const { items } = parseErrFile();
          const s = errStats(items);
          recordErrEvent({ kind: 'list', sid, blocks: s.blocks, errs: s.errs });
          if (!s.errs) return { ok: true, text: '全局错误记忆还是空的。' };
          const lines = [`全局错误记忆 ${s.blocks} 块 / ${s.errs} 条报错（✓已解决 ${s.solved} / 未解决 ${s.open}）：`];
          for (const it of items) {
            for (const e of it.errs) {
              const c = (e.use || 0) + pendingUse(e.key);
              lines.push(`- E${it.n}${e.fix ? '✓' : '·'}${c ? ` ×${c}` : ''} ${e.sig}`.slice(0, 220));
            }
          }
          return { ok: true, text: lines.join('\n').slice(0, ERR_INDEX_MAX) };
        }

        if (action === 'search') {
          if (!errText) return { ok: false, text: 'error 为空：把报错原文贴进来' };
          const t0 = Date.now();
          const hits = searchErrs(errText, a.tool, ERR_SEARCH_LIMIT);
          if (!hits.length) {
            recordErrEvent({
              kind: 'search',
              sid,
              query: errText.replace(/\s+/g, ' ').slice(0, 80),
              hits: 0,
              ms: Date.now() - t0,
            });
            return {
              ok: true,
              text: `没匹配到已知报错（全局记忆里共 ${errStats(parseErrFile().items).errs} 条，都对不上）。自己解决；解决后用 action:record 写回来。`,
            };
          }
          // 只给第一名计数：模型默认照匹配度最高的那条做。把 2、3 名也算上，
          // 会让"跟高分方案共用几个泛词"的条目白捡复用次数。
          // 只累在内存里，turn/end 一次性落盘——在这里写文件就是每次 search 一次全量重写。
          if (hits[0] && hits[0].e.fix) bumpUse(hits[0].e.key);
          recordErrEvent({
            kind: 'search',
            sid,
            query: errText.replace(/\s+/g, ' ').slice(0, 80),
            hits: hits.length,
            top: `E${hits[0].n}`,
            score: hits[0].score,
            ms: Date.now() - t0,
          });
          return {
            ok: true,
            text: `${hits.length} 条命中，按匹配度排。标了解决方式的直接照做：\n\n${hits.map((h) => renderHit(h, !!a.full)).join('\n\n')}`,
          };
        }

        // action === 'record'
        const solution = String(a.solution || '').trim();
        if (!errText) return { ok: false, text: 'error 为空：把报错原文贴进来' };
        if (!solution) return { ok: false, text: 'solution 为空：写下真正管用的解决方式' };
        const tRec = Date.now();
        const probe = errSignature(errText, a.tool, cmdHintOf(JSON.stringify({ command: String(a.context || '') })));
        const fix = solution.slice(0, ERR_FIX_MAX);
        const tried = String(a.tried || '').trim().slice(0, ERR_TRIED_MAX);
        const buf = errBuf.get(sid);
        // 用户给的场景 + 自动抓的轮号/工具统计，两个都要：一个说明"在做什么"，一个说明"在哪一轮"。
        const ctxUser = String(a.context || '').trim().slice(0, 200);
        const ctxAuto = buf ? ctxLineOf(sid, turnOf.get(sid), buf.calls) : '';
        const ctx = [ctxUser, ctxAuto].filter(Boolean).join(' · ').slice(0, 300);
        // 块要覆盖"报错轮 → 解决轮"：报错轮的轨迹存在 errTrail，解决轮的就是当前 buffer。
        const trail = errTrail.get(probe.key);
        const stepsOwn = buf ? stepsLineOf(buf.calls) : '';
        const steps = [trail && trail.steps, stepsOwn && stepsOwn !== (trail && trail.steps) ? stepsOwn : '']
          .filter(Boolean)
          .join(' → ')
          .slice(0, ERR_STEPS_MAX);

        const same = findSameErr(probe.key);
        if (same) {
          // 去重规则：这条报错已经有解决方式，就什么都不写。同一个坑不需要第二份笔记。
          if (same.e.fix) {
            errTrail.delete(probe.key);
            recordErrEvent({
              kind: 'record',
              sid,
              result: 'dedup',
              n: same.n,
              sig: same.e.sig.slice(0, 80),
              ms: Date.now() - tRec,
            });
            return { ok: true, text: `已存在 E${same.n}（同样报错，已有解决方式），本次不重复写入。` };
          }
          rewriteErrBlock(same.n, (it) => {
            const target =
              it.errs.find((x) => x.key === same.e.key) || it.errs.find((x) => errKeyOf(x.sig) === probe.key) || it.errs[0];
            if (!target) return;
            if (tried) target.tried = `${target.tried ? `${target.tried}\n` : ''}${tried}`.slice(-ERR_TRIED_MAX);
            target.fix = fix;
            // 解决那一刻的调用轨迹才说明是哪一步救了场。
            if (steps && !it.steps.includes(steps.slice(0, 40))) {
              it.steps = `${it.steps ? `${it.steps} ; ` : ''}→ ${steps}`.slice(0, ERR_STEPS_MAX);
            }
          });
          errTrail.delete(probe.key);
          recordErrEvent({ kind: 'record', sid, result: 'resolve', n: same.n, sig: probe.sig.slice(0, 80), ms: Date.now() - tRec });
          log(`err resolve E${same.n} sid=${sid}`);
          return { ok: true, text: `已把解决方式写进 E${same.n}（没有新增块）。` };
        }

        const n = appendErrBlock({ ctx, steps, errs: [{ sig: probe.sig, raw: errText.slice(0, ERR_RAW_MAX), tried, fix }] });
        errTrail.delete(probe.key);
        recordErrEvent({ kind: 'record', sid, result: 'new', n, sig: probe.sig.slice(0, 80), ms: Date.now() - tRec });
        log(`err record E${n} sid=${sid} new=1`);
        return { ok: true, text: `新建 E${n}，已记下报错与解决方式。` };
      } catch (error) {
        return { ok: false, text: `错误记忆操作失败：${error && error.message ? error.message : String(error)}` };
      }
    },
  });

  log(`error tool registered sid=${sid}`);
}

/* ---------- UI 数据接口 ---------- */


// 工具调用日志：环形缓冲，供 Web UI 读取。不进 session log（那是模型可见的），只给面板看。
const UI_LOG_MAX = 300;
const uiLog = [];
const turnOf = new Map(); // sid -> 当前 turn 号，给日志标轮次
// sessionId -> { zoneDir, rulesPath, file }。放模块级：UI 路由的 zoneSnapshot 要用，
// 之前留在 apply 闭包里导致 /memzone/state 报 "zones is not defined"。
const zones = new Map();

function recordUi(entry) {
  uiLog.push({ t: Date.now(), turn: turnOf.get(entry.sid) ?? null, ...entry });
  if (uiLog.length > UI_LOG_MAX) uiLog.splice(0, uiLog.length - UI_LOG_MAX);
}

// 错误记忆自己的事件流：工具调用 + 自动落块/补轨迹。
// 和分区记忆的 uiLog 分开——两者的读者、频率、字段都不一样，混在一起面板没法看。
const ERR_EVENT_MAX = 200;
const errEvents = [];

function recordErrEvent(entry) {
  errEvents.push({ t: Date.now(), turn: turnOf.get(entry.sid) ?? null, ...entry });
  if (errEvents.length > ERR_EVENT_MAX) errEvents.splice(0, errEvents.length - ERR_EVENT_MAX);
}

// 面板快照：全局区不分工作区，所以不进 zoneSnapshot，由路由层单独合并。
function errorSnapshot() {
  const { items, text } = parseErrFile();
  const s = errStats(items);
  const out = {
    path: ERR_FILE,
    dir: ERR_DIR,
    exists: fs.existsSync(ERR_FILE),
    bytes: Buffer.byteLength(text, 'utf8'),
    chars: text.length,
    blocks: s.blocks,
    errs: s.errs,
    solved: s.solved,
    open: s.open,
    list: [],
    log: errEvents.slice().reverse(),
  };
  // 最新的块排前面：面板是用来"看看刚才记了什么"的，不是翻历史。
  for (const it of items.slice(-40).reverse()) {
    out.list.push({
      n: it.n,
      date: it.date,
      ctx: it.ctx.slice(0, 200),
      steps: it.steps.slice(0, 400),
      errs: it.errs.map((e) => ({
        sig: e.sig,
        fix: e.fix.slice(0, 600),
        tried: e.tried.slice(0, 300),
        raw: e.raw.slice(0, 300),
        use: (e.use || 0) + pendingUse(e.key),
      })),
    });
  }
  return out;
}

function fileInfo(file) {
  try {
    const st = fs.statSync(file);
    const txt = fs.readFileSync(file, 'utf8');
    const cut = txt.indexOf(BLOCKS_MARK);
    const blocks = cut >= 0 ? [...txt.slice(cut).matchAll(HEAD_RE)] : [];
    const last = blocks.length ? blocks[blocks.length - 1] : null;
    return {
      exists: true,
      path: file,
      bytes: st.size,
      mtime: st.mtimeMs,
      chars: txt.length,
      indexChars: cut >= 0 ? cut : txt.length,
      blocks: blocks.length,
      lastBlock: last ? Number(last[1]) : null,
      lastDate: last && DATE_RE.test(last[2] || '') ? last[2] : '',
    };
  } catch {
    return { exists: false, path: file, bytes: 0, chars: 0, indexChars: 0, blocks: 0, lastBlock: null, lastDate: '' };
  }
}

// 一次会话状态快照：本会话 + 本区全部会话 + 工具日志。
function zoneSnapshot(sessionId) {
  const out = { zoneDir: '', rules: null, session: null, sessions: [], log: uiLog.slice(-120) };
  // 必须按会话号精确匹配。这里曾经有个 `|| [...zones.values()][0]` 兜底，
  // 结果是查不到自己的会话会看到另一个工作区的数据——路径、块数全是别人的。
  const info = sessionId ? [...zones.values()].find((z) => z.file.includes(sessionId)) : [...zones.values()][0];
  if (!info) return out;
  out.zoneDir = info.zoneDir;
  try {
    // 守则是全局一份，不在工作区目录里。
    if (fs.existsSync(RULES_FILE)) {
      const st = fs.statSync(RULES_FILE);
      const txt = fs.readFileSync(RULES_FILE, 'utf8');
      out.rules = { path: RULES_FILE, bytes: st.size, chars: txt.length };
    }
    const notesPath = path.join(info.zoneDir, '_notes.md');
    if (fs.existsSync(notesPath)) {
      const st = fs.statSync(notesPath);
      out.notes = { path: notesPath, bytes: st.size };
    }
  } catch {
    /* 忽略 */
  }
  if (sessionId) {
    const self = path.join(info.zoneDir, `sess-${sessionId}.md`);
    out.session = { id: sessionId, ...fileInfo(self) };
  }
  for (const o of listOtherSessions(info.zoneDir, sessionId)) {
    out.sessions.push({
      id: o.sid,
      shortId: o.shortId,
      ...fileInfo(o.file),
    });
  }
  if (out.session) out.sessions.unshift({ id: sessionId, shortId: sessionId.replace(/^session-/, '').slice(0, 8), ...out.session });
  return out;
}

const json = (res, code, value) => {
  const body = JSON.stringify(value);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
};

// 打开文件夹：Windows 用 explorer，macOS open，Linux xdg-open。
function openFolder(dir) {
  try {
    const cmd = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    const child = spawn(cmd, [dir], { detached: true, stdio: 'ignore' });
    child.unref();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error && error.message ? error.message : String(error) };
  }
}

/* ---------- 工具注册 ---------- */

const OUT_SCHEMA = {
  type: 'object',
  properties: { ok: { type: 'boolean' }, text: { type: 'string' } },
  required: ['ok', 'text'],
};

const renderText = (_args, value) => [
  { type: 'text', text: String(value && value.text ? value.text : '') },
];

function registerMemoryTools(agentCtx, sid, file) {
  const tools = agentCtx && agentCtx.tools;
  if (!tools || typeof tools.register !== 'function') {
    log(`tools unavailable sid=${sid}`);
    return;
  }
  const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);
  const zoneDir = path.dirname(file);

  // self = 本会话；zone = 本工作区所有会话（跨工作区永远不可达：路径只在 zoneDir 内取）。
  const resolveTargets = (scope) => {
    if (scope !== 'zone') return [{ file, tag: 'self', sid }];
    const others = listOtherSessions(zoneDir, sid).map((o) => ({ file: o.file, tag: o.shortId, sid: o.sid }));
    return [{ file, tag: 'self', sid }, ...others];
  };

  tools.register({
    name: 'mem_search',
    description:
      '在记忆区里检索历史对话。返回命中轮次（T 编号）及前后各一轮的片段。' +
      'scope:self（默认）只查本会话；scope:zone 查本工作区所有会话（跨工作区不可达）。' +
      '需要历史决定、参数、结论时先查，不要凭印象编；查不到就说查不到。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索词，中文或英文，可用空格分隔多个' },
        limit: { type: 'number', description: '返回多少个命中块，默认 5' },
        scope: { type: 'string', enum: ['self', 'zone'], description: 'self=本会话（默认）；zone=本工作区所有会话' },
      },
      required: ['query'],
    },
    output: { schema: OUT_SCHEMA, render: renderText },
    execute: async (args) => {
      try {
        const query = String((args && args.query) || '').trim();
        const limit = Math.max(1, Math.min(20, Number((args && args.limit) || 5)));
        const scope = args && args.scope === 'zone' ? 'zone' : 'self';
        if (!query) return { ok: false, text: 'query 为空' };

        const targets = resolveTargets(scope).filter((t) => fs.existsSync(t.file));
        if (!targets.length) return { ok: false, text: '没有可查的记忆文件' };

        const merged = [];
        let total = 0;
        const t0 = Date.now();
        for (const t of targets) {
          const n = countBlocks(t.file);
          total += n;
          // 按文件规模归一化：不然 561 块的会话永远压过 3 块的会话，
          // 跨会话检索就名存实亡。同一文件内排序不受影响（除以同一常数）。
          const norm = Math.sqrt(Math.max(1, n));
          for (const h of searchBlocks(t.file, query, limit * 2)) {
            merged.push({ ...h, tag: t.tag, file: t.file, rank: h.score / norm });
          }
        }
        merged.sort((a, b) => b.rank - a.rank);
        const hits = merged.slice(0, limit);
        if (!hits.length) {
          const where = scope === 'zone' ? `本工作区 ${targets.length} 个会话` : '本会话';
          recordUi({ tool: 'mem_search', sid, query, scope, hits: 0, total, ms: Date.now() - t0, tag: '' });
          return { ok: true, text: `查询「${query}」在${where}无命中。记忆里没有，不要编。` };
        }
        recordUi({
          tool: 'mem_search',
          sid,
          query,
          scope,
          hits: hits.length,
          total,
          ms: Date.now() - t0,
          tag: hits[0].tag,
          top: `T${hits[0].n}`,
          score: hits[0].score,
        });

        const lines = [`查询「${query}」scope=${scope} 命中 ${hits.length}/${total}：`];
        for (const h of hits) {
          lines.push('');
          lines.push(`--- [${h.tag}] T${h.n} score=${h.score} 命中: ${h.hits.join(' ')}`);
          lines.push(clip(h.body.replace(/\n+/g, ' '), 700));
          const prev = bodyOf(h.file, h.n - 1);
          if (prev) lines.push(`[邻 T${h.n - 1}] ${clip(prev.replace(/\n+/g, ' '), 220)}`);
          const next = bodyOf(h.file, h.n + 1);
          if (next) lines.push(`[邻 T${h.n + 1}] ${clip(next.replace(/\n+/g, ' '), 220)}`);
        }
        return { ok: true, text: lines.join('\n') };
      } catch (error) {
        return { ok: false, text: `检索失败：${error && error.message ? error.message : String(error)}` };
      }
    },
  });

  tools.register({
    name: 'mem_read',
    description:
      '按轮号读取记忆块的完整原文（mem_search 拿到 T 号之后用它取准确内容）。' +
      '默认读本会话；要读别的会话就传 session（该会话 id 的前 8 位，从注入清单或 mem_search 的 [标签] 取）。',
    parameters: {
      type: 'object',
      properties: {
        turns: { type: 'array', items: { type: 'number' }, description: '轮号数组，如 [558,559]' },
        session: { type: 'string', description: '目标会话 id 前缀；省略即本会话' },
      },
      required: ['turns'],
    },
    output: { schema: OUT_SCHEMA, render: renderText },
    execute: async (args) => {
      try {
        const turns = (args && Array.isArray(args.turns) ? args.turns : [])
          .map(Number)
          .filter(Number.isFinite)
          .slice(0, 10);
        if (!turns.length) return { ok: false, text: 'turns 为空' };

        let target = file;
        const want = String((args && args.session) || '').trim();
        if (want) {
          const hit = listOtherSessions(zoneDir, sid).find((o) => o.sid.startsWith(want) || o.shortId === want);
          if (!hit) return { ok: false, text: `本工作区找不到会话「${want}」` };
          target = hit.file;
        }
        if (!fs.existsSync(target)) return { ok: false, text: `记忆文件不存在：${target}` };

        const parts = [];
        const t0 = Date.now();
        for (const t of turns) {
          const body = bodyOf(target, t);
          parts.push(body === null ? `--- T${t} 不存在` : body);
        }
        recordUi({
          tool: 'mem_read',
          sid,
          turns,
          session: want || 'self',
          found: parts.filter((x) => !x.includes('不存在')).length,
          chars: parts.join('').length,
          ms: Date.now() - t0,
        });
        return { ok: true, text: parts.join('\n\n') };
      } catch (error) {
        return { ok: false, text: `读取失败：${error && error.message ? error.message : String(error)}` };
      }
    },
  });

  log(`tools registered sid=${sid}`);
}

/* ---------- 插件入口 ---------- */

export function apply(ctx) {
  log('apply start');

  ctx.systemPrompt.section({
    name: 'memzone-pointer',
    order: 1000,
    text: () =>
      '本机启用了分区记忆区（dsh-memzone）。需要历史决定、参数或结论时，先看注入的会话索引再检索，不要凭印象编；查不到就说查不到。' +
      '从境外源下载或安装（npm / pip / GitHub / 镜像站 / 模型权重）时，先判断要不要走 clash 代理：' +
      '直连超时、龟速、TLS 被重置基本都是没走代理，先切代理再试，别硬等或原地重复重试。',
  });

  // 报错经验的全局区。这条规则要每轮都在场，否则模型遇到报错的第一反应还是自己乱试。
  ctx.systemPrompt.section({
    name: 'error-memory-pointer',
    order: 1010,
    text: () => {
      const s = errStatsCached();
      const head =
        '遇到工具报错或非零退出（`[exit code: N]`），先调 `error_memory` 匹配已知解决方案再排查，别在同一个坑上重新试错。';
      return s.errs
        ? `${head}全局错误记忆已有 ${s.errs} 条报错、其中 ${s.solved} 条有解决方案。`
        : `${head}解决后用 action:record 写回，下次直接命中。`;
    },
  });

  const buffers = new Map(); // sessionId -> { u, a, real }
  const liveAgents = new Map(); // sessionId -> 最近一次 agent/created 的 agent
  // sessionId -> compactionId：本次压缩的 shadowedSeqs 里确实压掉了一条 memzone 注入。
  // 只在 compaction/end 成功且 surface 里不再有 memzone 消息时补注入。
  const pendingCompact = new Map();

  const isMemzoneUserEvent = (ev) =>
    !!(
      ev &&
      ev.type === 'user/message' &&
      ev.data &&
      ev.data.source &&
      ev.data.source.kind === 'memzone'
    );

  // compaction/summary 的 shadowedSeqs 给的是被压掉的 seq；拿 eventAt 回查事件本身。
  const shadowedHasMemzone = (session, seqs) => {
    if (!session || typeof session.eventAt !== 'function' || !Array.isArray(seqs)) return false;
    for (const seq of seqs) {
      if (isMemzoneUserEvent(session.eventAt(seq))) return true;
    }
    return false;
  };

  // 压缩后 surface 可能还留着旧注入（比如它在保留区里），那种情况不补。
  const surfaceHasMemzone = (session) => {
    const nodes =
      session && session.surface && Array.isArray(session.surface.nodes) ? session.surface.nodes : [];
    if (!session || typeof session.eventAt !== 'function') return false;
    for (const seq of nodes) {
      if (isMemzoneUserEvent(session.eventAt(seq))) return true;
    }
    return false;
  };

  // 每个会话创建时就把自己的记忆目录建好，放在工作区根下（<cwd>/.dsh-memzone/）。
  // 不再要求先放 `_rules.md`：守则改成全局一份，记忆本身没有理由要人工开启。
  // 建不出来（只读目录、权限不足）就跳过并记日志——不能悄悄写去别处。
  const zoneFor = (agent) => {
    const sid = sessionIdOf(agent);
    if (!sid) return null;
    const cwd = cwdOf(agent);
    if (!cwd) {
      log(`skip: no cwd sid=${sid}`);
      return null;
    }
    const zoneDir = path.join(cwd, ZONE_DIR_NAME);
    if (!fs.existsSync(zoneDir)) {
      try {
        fs.mkdirSync(zoneDir, { recursive: true });
        log(`zone created ${zoneDir}`);
      } catch (error) {
        log(`skip: zone mkdir failed ${zoneDir} ${error && error.message ? error.message : String(error)}`);
        return null;
      }
    }
    const info = { zoneDir, cwd, rulesPath: RULES_FILE, file: path.join(zoneDir, `sess-${sid}.md`) };
    zones.set(sid, info);
    return info;
  };

  ctx.on('agent/created', (event) => {
    try {
      const agent = agentOf(event);
      if (!agent) {
        log('skip: no agent on payload');
        return;
      }
      const sid = sessionIdOf(agent);
      if (sid) liveAgents.set(sid, agent);
      // 全局错误记忆与工作区配置无关：报错经验对任何会话都有用，所以先注册。
      registerErrorTool(agent.ctx, sid);
      const info = zoneFor(agent);
      if (!info) return;
      // 工具/zone 每次 agent 创建都要就位，注入则不是——注入是一条 user message，
      // 进了会话历史就永久留着。会话恢复时 agent 会重建，再注入就多一份：
      // 实测同一会话被注入了 3 次（3 次开会话），上下文里躺着 3 份守则。
      // surface 里有消息 = 不是全新会话 = 历史里那份还在。
      registerMemoryTools(agent.ctx, sid, info.file);
      const nodes =
        agent.session && agent.session.surface && Array.isArray(agent.session.surface.nodes)
          ? agent.session.surface.nodes.length
          : 0;
      if (nodes > 0) {
        log(`skip inject: session already has ${nodes} surface nodes sid=${sid}`);
        return;
      }
      const rules = readIfExists(info.rulesPath, MAX_RULES);
      const index = fs.existsSync(info.file) ? readIndex(info.file, MAX_INDEX) : null;
      const text = buildContext(info.zoneDir, sid, rules, index);
      agent.inject(userMessage(text));
      log(
        `injected agent=${sid || '?'} rules=${!!rules} index=${!!index} chars=${text.length}`
      );
    } catch (error) {
      log(`inject failed: ${error && error.message ? error.message : String(error)}`);
    }
  });

  // SessionEvent = { type, seq, time, data }；监听器参数顺序按 Cordis 分发，用形状挑。
  const isEvent = (v) =>
    v && typeof v === 'object' && typeof v.type === 'string' && v.data && typeof v.data === 'object';

  // session 事件里混着 harness 自己塞的合成消息（dcp-boundary、alias、压缩占位），
  // 它们没有 form 也没有可辨识的 kind，只能按内容前缀挡。
  const SYNTHETIC_RE = /^(?:<dcp-boundary|alias m\d+=|<用户原文>|<user_message>|\[dcp-)/;

  let seen = 0;

  ctx.on('session/event', (...args) => {
    try {
      const event = args.find(isEvent);
      if (!event) {
        if (seen < 3) log(`session/event: no event in args (${args.length} args)`);
        return;
      }
      const session = args.find((v) => v && typeof v === 'object' && !isEvent(v) && (v.id || v.messages));
      const sid = (session && (session.id || session.sessionId)) || null;
      if (!sid) return;

      if (seen < 3) {
        seen++;
        log(`session/event #${seen} type=${event.type} sid=${sid}`);
      }

      // ---- 全局错误记忆：与分区配置无关，任何会话都收 ----
      if (event.type === 'turn/start') {
        turnOf.set(sid, event.data && event.data.turn);
      } else if (event.type === 'tool/call') {
        const d = event.data || {};
        const cid = String(d.callId || '');
        const toolName = String(d.name || 'tool');
        if (callNames.size > 400) callNames.clear();
        if (cid) callNames.set(cid, toolName);
        const eb = ensureErrBuf(sid);
        if (eb.calls.length > 80) eb.calls.splice(0, eb.calls.length - 80);
        eb.calls.push({ callId: cid, name: toolName, args: String(d.arguments || '').slice(0, 600), ok: null, out: '' });
      } else if (event.type === 'tool/result') {
        const d = event.data || {};
        const msg = d.message || {};
        const cid = String(msg.toolCallId || '');
        const toolName = callNames.get(cid) || (d.error && d.error.name) || 'tool';
        callNames.delete(cid);
        const out = textOf(msg);
        const eb = ensureErrBuf(sid);
        const call = cid ? eb.calls.find((c) => c.callId === cid) : null;
        const bad = isBadResult(!!msg.isError, out, toolName);
        if (call) {
          call.ok = !bad;
          call.out = out.slice(0, 400);
        }
        // 记忆工具自己返回的"参数为空"不算踩坑，记进去只会污染索引。
        if (bad && toolName !== 'error_memory') {
          const { sig, key } = errSignature(out, toolName, call ? cmdHintOf(call.args) : '');
          if (key && !eb.errs.some((e) => e.key === key)) {
            eb.errs.push({ sig, key, raw: out.slice(0, ERR_RAW_MAX) });
          }
        }
      } else if (event.type === 'turn/end') {
        // 先把攒着的复用计数落盘，再落报错块——顺序无所谓，但都要在轮的边界上做。
        flushUseDelta();
        flushErrBuf(sid, event.data && event.data.turn);
      }

      // ---- 分区记忆：没拿到 cwd 或目录建不出来的会话走不到这里 ----
      const info = zones.get(sid);
      if (!info) return;

      // ---- 压缩后补 rules（只在注入确实被压掉时） ----
      if (event.type === 'compaction/summary') {
        const cid = String((event.data && event.data.compactionId) || '');
        if (cid && shadowedHasMemzone(session, event.data && event.data.shadowedSeqs)) {
          pendingCompact.set(sid, cid);
          log(`compaction shadowed memzone injection sid=${sid} cid=${cid}`);
        }
        return;
      }
      if (event.type === 'compaction/end') {
        const d = event.data || {};
        const cid = String(d.compactionId || '');
        const marked = pendingCompact.get(sid);
        pendingCompact.delete(sid);
        if (d.error || !cid || marked !== cid) return;
        if (surfaceHasMemzone(session)) {
          log(`skip rules re-inject: memzone message survives sid=${sid}`);
          return;
        }
        const agent =
          (ctx.agents && typeof ctx.agents.get === 'function' && ctx.agents.get(sid)) ||
          liveAgents.get(sid);
        if (!agent || typeof agent.inject !== 'function') {
          log(`skip rules re-inject: no agent sid=${sid}`);
          return;
        }
        const rules = readIfExists(info.rulesPath, MAX_RULES);
        if (!rules || !rules.trim()) {
          log(`skip rules re-inject: rules missing sid=${sid}`);
          return;
        }
        const text = `## 工作守则\n\n${rules.trim()}`;
        agent.inject(userMessage(text));
        log(`re-injected rules after compaction sid=${sid} cid=${cid} chars=${text.length}`);
        return;
      }

      if (event.type === 'turn/start') return;

      if (event.type === 'user/message') {
        const msg = event.data;
        if (!msg) return;
        const src = msg.source || {};
        if (src.kind === 'memzone' || src.form) return; // 本插件注入的内容
        const u = textOf(msg);
        if (!u) return;
        if (SYNTHETIC_RE.test(u)) return; // harness 的合成消息
        if (!buffers.has(sid)) buffers.set(sid, { u: '', a: '', real: false });
        const buf = buffers.get(sid);
        buf.u = u;
        buf.real = true; // 本轮有真人发言，才值得单独成块
        return;
      }

      if (event.type === 'assistant/message') {
        const a = textOf(event.data && event.data.message);
        if (!a) return;
        if (!buffers.has(sid)) buffers.set(sid, { u: '', a: '', real: false });
        buffers.get(sid).a = a; // 多 step 只留最后一段非空文本
        return;
      }

      if (event.type === 'turn/end') {
        const buf = buffers.get(sid);
        buffers.delete(sid);
        // 只有回应、没有真人发言的轮次（定时任务、goal 续跑、纯系统轮）不成块，
        // 否则记忆里会堆满没有上下文来源的片段。
        if (!buf || !buf.real) return;
        if (!fs.existsSync(info.file)) {
          fs.writeFileSync(info.file, `${buildIndexText(sid, [])}\n## BLOCKS\n`, 'utf8');
        }
        const wrote = appendBlock(info.file, buf.u, buf.a);
        rebuildIndex(info.file, sid);
        log(
          `block ${wrote ? `T${wrote.n}` : 'skipped'} sid=${sid} turn=${event.data && event.data.turn} u=${buf.u.length} a=${buf.a.length}`
        );
      }
    } catch (error) {
      log(`write failed: ${error && error.message ? error.message : String(error)}`);
    }
  });

  // ---- Web UI 数据接口 ----
  // 只读快照 + 打开文件夹。菜单面板通过 fetch 调这两个路由。
  ctx.inject(['webServer'], (child) => {
    child.effect(() => {
      const d1 = child.webServer.register({
        kind: 'exact',
        path: '/memzone/state',
        handler: (req, res) => {
          try {
            const url = new URL(req.url || '/', 'http://localhost');
            const snap = zoneSnapshot(url.searchParams.get('session') || '');
            // 错误记忆跨工作区共享，与本会话的 zone 无关，单独挂上去。
            try {
              snap.errors = errorSnapshot();
            } catch {
              snap.errors = null;
            }
            json(res, 200, snap);
          } catch (error) {
            json(res, 500, { error: error && error.message ? error.message : String(error) });
          }
        },
      });
      const d2 = child.webServer.register({
        kind: 'exact',
        path: '/memzone/open',
        handler: (req, res) => {
          try {
            const url = new URL(req.url || '/', 'http://localhost');
            const dir = url.searchParams.get('dir') || '';
            if (!dir || !fs.existsSync(dir)) {
              json(res, 400, { ok: false, error: 'directory not found' });
              return;
            }
            json(res, 200, openFolder(dir));
          } catch (error) {
            json(res, 500, { ok: false, error: error && error.message ? error.message : String(error) });
          }
        },
      });
      log('web routes registered: /memzone/state /memzone/open');
      return () => {
        d1();
        d2();
      };
    });
  });
}
