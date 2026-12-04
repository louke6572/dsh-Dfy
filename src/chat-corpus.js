/**
 * 对话语料回流（chat-corpus）。
 *
 * 背景：人格的 few-shot 语料只有一份手写的静态对句（persona.examples.md），
 * 结构清一色是「他一句 / 她一两个字」，模型只能照着这个分布演，于是永远像接话工具。
 * 她本人在 QQ 里的真实回复从来没有回流成语料 —— 所以不会「越聊越像人」。
 *
 * 做法（确定性、零 token、不调模型）：
 *   1. noteIncoming：入站记下每个会话最近一条消息；
 *   2. recordReply：出站把「他：… / 你：…」成对落盘（原始流水 + 通过筛选的语料）；
 *   3. readAutoExamples：给 preset-sync 拼进语料层，和手写语料并存、互不覆盖。
 *
 * 两条刻意的克制：
 *   · 不用模型做筛选。用同一个模型判断「像不像人」，只会把它的偏好再固化一遍。
 *   · 不即时生效。自动语料只在下次同步/重启预设后进 system prompt，
 *     否则她刚说的一句口头禅会被立刻强化，形成回音室。
 */
import fs from 'node:fs';
import { characterPaths, readCurrentCharacter } from './character-persona.js';
import { writeFileAtomic } from './atomic-write.mjs';
import { topicTokens, sharedTopicTokens } from './text-topic.mjs';

/** 一条入站只配一条出站；超过这个窗口的回复不算这一轮的。 */
const PAIR_WINDOW_MS = 5 * 60_000;
/** 原始流水上限（行）。 */
const RAW_MAX = 400;
/** 自动语料上限（组）。超了丢最旧的。 */
const AUTO_MAX = 20;
/** 自动语料保质期：超过这个天数不再进 system prompt（原始流水仍保留）。 */
const AUTO_TTL_MS = 14 * 24 * 60 * 60 * 1000;
/** 同一话题最多保留几组：防止「吃饭 / 上班 / 某个梗」在语料里刷屏。 */
const MAX_PER_TOPIC = 2;
/** 普通话题词最多出现在几组里；出现次数达到 DOMINANT_TOKEN_MIN 的「主导话题」只留 1 组。 */
const MAX_PER_TOKEN = 2;
const DOMINANT_TOKEN_MIN = 3;

const lastIncoming = new Map(); // key -> { text, at }

/** 纯附和：几个字只表态不提供信息，静态语料里已经够多了，回流时不再重复。 */
const FILLER_ONLY = /^[嗯恩哦噢对对啊是是的行好可以可可草6牛哦额啊这那没看了哈嘿呀呢吧嘛]{1,6}$/;
/** 客服腔 / 自曝 AI：这些句子学进去只会把 AI 味带回来。 */
const AI_SMELL = /(作为(一个)?(AI|人工智能|助手)|希望(对你|能帮)|有什么可以帮|我理解你的(感受|心情)|抱歉|无法(提供|帮助)|我是(一个)?AI|有什么其他)/;
/** 只有占位符的入站（对方发表情/图片）：没有语义上下文，配出来的对句学不了。 */
const PLACEHOLDER_ONLY = /^\[(?:表情|表情包|动画表情|商城表情|图片|语音|视频|文件|转发|链接)[^\]]{0,10}\]$/;
/**
 * 自我旁白：她把自己的动作/收尾当话写出来（「她发表情，我回了张…，收尾」）。
 * 这类句子一旦进了语料，模型会照着念，形成「旁白 → 学 → 再念」的回音室
 * （2026-11-14 实测：两句旁白回流进人格后，她开始照着原句说）。
 */
const NARRATION = new RegExp([
  '(?:^|[，。；、\\s])(?:我|她|他)(?:就|又|也)?(?:回|发)(?:了|个|张|一句)',
  '(?:正好|刚好)接(?:上|着)?[^，。]{0,8}话题',
  '(?:话题|梗|聊天|对话)[^，。]{0,10}(?:收尾|结束)',
  '(?:这段|这轮|本轮)[^，。]{0,8}收尾',
  '^(?:已经|刚|刚刚)?收尾(?:过|了)?了?$',
  '空唤醒',
  '没有实际来信',
  '不硬回话',
  '不重复收尾',
  '就?保持安静',
].join('|'), 'u');
/**
 * 系统通知 / 管理回执：这些文本同样经 sendToQQ 出站。以前只拒 ⚠️/⏺/〔/[ 开头，
 * ⏳⏰⏹️❓✅❌ 和不带前缀的管理话术（「管理命令仅管理员可用」）全漏网，配上用户消息
 * 就学进语料——和旁白回流同类（2026-11-14 体检）。宁可多拒，语料宁缺毋滥。
 */
const SYSTEM_NOTICE_PREFIX = /^(?:⚠️|⏺|⏳|⏰|⏹|❓|✅|❌|🔐|〔|\[|【|🤔)/;
const SYSTEM_NOTICE_TEXT = /^(?:角色切换仅管理员|管理命令仅管理员|已重置会话|已清除角色|已切换角色|已进入静默模式|已退出静默模式|已通过审批|已拒绝审批|本条回复因疑似|消息未被接受|系统服务重启中|等待回答超时|本轮已停止|回答提交失败|审批回执提交失败|审批仅管理员|这条没接上|今天自动回复的次数|请回复「(通过|拒绝)」|收到，正在思考)/;

function clean(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * 清洗自动语料：过滤无效对句、按话题聚类限额、丢弃过期项。
 *
 * 这是「0.7.9 之后总聊同一个话题」的直接修复：
 *   · 以前只做「回复文字完全相同」去重，换个说法就能无限进语料；
 *   · 现在同一话题最多留 MAX_PER_TOPIC 组，且 14 天前的自动语料不再进 system prompt。
 */
export function sanitizePairs(pairs, { now = Date.now() } = {}) {
  const clusters = [];
  const kept = [];
  for (const raw of Array.isArray(pairs) ? pairs : []) {
    const u = clean(raw?.u);
    const r = clean(raw?.r);
    if (!u || !r) continue;
    if (!acceptPair(u, r)) continue;
    let at = Number(raw?.at) || 0;
    // 老格式没有时间戳：先给一半寿命，避免升级瞬间把历史语料全清空，又能逐步淘汰。
    if (!at) at = now - Math.floor(AUTO_TTL_MS / 2);
    if (now - at > AUTO_TTL_MS) continue;
    const tokens = topicTokens(`${u} ${r}`);
    let cluster = null;
    for (const item of clusters) {
      if (sharedTopicTokens(tokens, item.tokens, 2) >= 2) { cluster = item; break; }
    }
    if (!cluster) {
      cluster = { tokens, count: 0 };
      clusters.push(cluster);
    }
    if (cluster.count >= MAX_PER_TOPIC) continue;
    cluster.count += 1;
    kept.push({ u, r, at });
  }
  // 高频话题词兜底：同一话题词（如「吃」）最多出现 2 组；
  // 在整份语料里出现 3 次以上的「主导话题」只留 1 组。
  // 只靠聚类不够——「这么快吃饱了」和「你不是鲸鱼吗，吃啥」可能被分成两簇，
  // 但它们仍然共享「吃」，合起来还是会让语料偏向吃饭。
  const globalCounts = new Map();
  for (const pair of kept) {
    for (const token of topicTokens(`${pair.u} ${pair.r}`)) {
      globalCounts.set(token, (globalCounts.get(token) ?? 0) + 1);
    }
  }
  const tokenCounts = new Map();
  const diverse = kept.filter((pair) => {
    const tokens = topicTokens(`${pair.u} ${pair.r}`);
    for (const token of tokens) {
      const limit = (globalCounts.get(token) ?? 0) >= DOMINANT_TOKEN_MIN ? 1 : MAX_PER_TOKEN;
      if ((tokenCounts.get(token) ?? 0) >= limit) return false;
    }
    for (const token of tokens) tokenCounts.set(token, (tokenCounts.get(token) ?? 0) + 1);
    return true;
  });
  // 同一句回复只留最早出现的那次，避免口头禅被高频重复放大。
  const seenReply = new Set();
  const unique = diverse.filter((pair) => {
    if (seenReply.has(pair.r)) return false;
    seenReply.add(pair.r);
    return true;
  });
  return unique.slice(-AUTO_MAX);
}

function corpusPaths() {
  let cur;
  try { cur = readCurrentCharacter(); } catch { return null; }
  if (!cur) return null;
  const p = characterPaths(cur.id);
  return { raw: p.chatCorpusRaw, auto: p.personaExamplesAuto };
}

/** 入站：记下这个会话最近一条用户消息，供出站配对。
 *
 * eligible 标记这条消息「值不值得学」：群聊里只有主人说的、或直接对她说的才算；
 * 群友闲聊也要记（否则她回了 B，却会错配上更早的 A），但标记为不学，配对时直接丢弃。
 */
export function noteIncoming(key, text, { eligible = true } = {}) {
  const t = clean(text);
  if (!t) return;
  lastIncoming.set(String(key), { text: t.slice(0, 300), at: Date.now(), eligible: !!eligible });
}

/** 这条回复值不值得学。全部是确定性规则，宁可少收。 */
export function acceptPair(userText, replyText) {
  const u = clean(userText);
  const r = clean(replyText);
  if (!u || !r) return false;
  if (u.length < 2 || u.length > 120) return false; // 太短没有上下文，太长是粘贴的报错/长文
  if (r.length < 2 || r.length > 100) return false; // 短到无信息 / 长到像小作文
  if (u.startsWith('/')) return false; // 管理命令
  if (PLACEHOLDER_ONLY.test(u)) return false; // 对方只发了个 [表情28]，没有可配对的内容
  if (/^(?:他|她|我)[：:]/.test(r)) return false; // 把对话标签「他：…」当回复
  if (NARRATION.test(r)) return false; // 自我旁白，不是在对人说话
  if (SYSTEM_NOTICE_PREFIX.test(r) || SYSTEM_NOTICE_TEXT.test(r)) return false; // 系统通知 / 管理回执
  if (AI_SMELL.test(r)) return false;
  if (FILLER_ONLY.test(r)) return false;
  if (!/[\u4e00-\u9fa5]/.test(r)) return false; // 纯符号/纯英文
  return true;
}

function appendRaw(file, row) {
  let lines = [];
  try {
    lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  } catch { /* 第一次写 */ }
  lines.push(JSON.stringify(row));
  writeFileAtomic(file, `${lines.slice(-RAW_MAX).join('\n')}\n`, { mode: 0o600 });
}

/** 从 auto 语料文件里解析出成对样例（格式固定为「他：… / 你：…」，可带 at 注释）。 */
function parseAuto(text) {
  const pairs = [];
  let pending = '';
  let pendingAt = 0;
  let nextAt = 0;
  for (const line of String(text ?? '').split('\n')) {
    const s = line.trim();
    const meta = /^<!--\s*at:(\d+)\s*-->$/.exec(s);
    if (meta) { nextAt = Number(meta[1]) || 0; continue; }
    const isUser = s.startsWith('他：') || s.startsWith('他:');
    const isBot = s.startsWith('你：') || s.startsWith('你:');
    if (isUser) { pending = s.slice(2).trim(); pendingAt = nextAt; nextAt = 0; continue; }
    if (isBot && pending) {
      pairs.push({ u: pending, r: s.slice(2).trim(), at: pendingAt });
      pending = '';
      pendingAt = 0;
    }
  }
  return pairs;
}

function writeAuto(file, pairs) {
  const body = pairs.map((p) => `${p.at ? `<!-- at:${p.at} -->\n` : ''}他：${p.u}\n你：${p.r}`).join('\n\n');
  const text = `<!-- 自动回流，勿手改；来自真实 QQ 对话，最多保留最近 ${AUTO_MAX} 组 -->\n${body}\n`;
  writeFileAtomic(file, body ? text : '<!-- 自动回流语料为空 -->\n', { mode: 0o600 });
}

/** 出站：与最近一条入站配对。返回是否进了自动语料（只用于日志/测试）。 */
export function recordReply(key, replyText) {
  const k = String(key);
  const prev = lastIncoming.get(k);
  if (!prev) return false;
  lastIncoming.delete(k); // 一条入站只配一次，防止分段发送重复计入
  if (!prev.eligible) return false;
  if (Date.now() - prev.at > PAIR_WINDOW_MS) return false;
  const reply = clean(replyText);
  if (!reply) return false;
  const p = corpusPaths();
  if (!p) return false;
  try {
    appendRaw(p.raw, { at: Date.now(), key: k, user: prev.text, reply });
  } catch { /* 流水写失败不影响回复 */ }
  if (!acceptPair(prev.text, reply)) return false;
  let pairs = [];
  try { pairs = parseAuto(fs.readFileSync(p.auto, 'utf8')); } catch { /* 第一次写 */ }
  // 同一句回复只学一次，避免口头禅被高频重复放大。
  if (pairs.some((x) => x.r === reply)) return false;
  pairs.push({ u: prev.text, r: reply, at: Date.now() });
  // 聚类限额 + TTL 在这里做，保证写入时就不再让同一话题刷屏。
  const cleaned = sanitizePairs(pairs);
  if (!cleaned.some((x) => x.r === reply)) return false; // 被话题配额挤掉：也不算学会
  try { writeAuto(p.auto, cleaned); } catch { return false; }
  return true;
}

/** 给 preset-sync 用：自动语料的正文（带小节标题，方便和手写语料区分）。 */
export function readAutoExamples() {
  const p = corpusPaths();
  if (!p) return '';
  let pairs = [];
  try { pairs = parseAuto(fs.readFileSync(p.auto, 'utf8')); } catch { return ''; }
  if (!pairs.length) return '';
  // 读的时候就清洗：旧版本已经烘进 60 组、且被单一话题刷屏的语料，
  // 升级后第一次同步 preset 就会自动收敛，不需要用户手动删文件。
  const cleaned = sanitizePairs(pairs);
  const changed = cleaned.length !== pairs.length || cleaned.some((x, i) => x.at !== pairs[i]?.at);
  if (changed) {
    try { writeAuto(p.auto, cleaned); } catch { /* 只读环境/占用时不阻塞启动 */ }
  }
  if (!cleaned.length) return '';
  return `## 真实对话（从实际聊天里回流，不是编的）\n\n${cleaned.map((x) => `他：${x.u}\n你：${x.r}`).join('\n\n')}`;
}
