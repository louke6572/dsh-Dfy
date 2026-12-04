/**
 * 轻量话题指纹（零依赖、纯函数）。
 *
 * 用途：
 *   · 自动回流语料：同一话题最多留几组，避免「吃饭 / 上班 / 某个梗」刷屏；
 *   · 主动搭话：生成前后判断「这句话是不是又在说同一个话题」。
 *
 * 不做分词、不调模型：汉字单字 + 双字 + 英文词已经足够抓住短聊天里的实词。
 * 「我 / 你 / 的 / 了 / 吗」这类虚词会被过滤，避免所有句子都被聚成一类。
 */

const STOP_CHARS = new Set(Array.from(
  '我你他她它你们这那哪的了吗呢啊吧嘛哦呀哈就都也还又很太不没在有个一么什怎谁多少几说想会能要可别让给对和与跟把被从到里上下来去出着过是'
));

/** 单个字就能代表一个话题的高信号词：吃/睡/班/累…… 共享一个也算同话题。 */
const STRONG_TOPIC_CHARS = new Set(Array.from('吃饭饿睡班累病药钱冷热雨雪'));

/** 取一句话的话题词集合（汉字单字 + 双字 + 英文/数字词）。 */
export function topicTokens(text) {
  const raw = String(text ?? '').toLowerCase();
  const out = new Set();
  for (const chunk of raw.match(/[\u4e00-\u9fff]+|[a-z0-9]{2,}/g) ?? []) {
    if (/^[a-z0-9]+$/.test(chunk)) { out.add(chunk); continue; }
    for (const ch of chunk) if (!STOP_CHARS.has(ch)) out.add(ch);
    for (let i = 0; i + 1 < chunk.length; i += 1) {
      const bg = chunk.slice(i, i + 2);
      if (!STOP_CHARS.has(bg[0]) && !STOP_CHARS.has(bg[1])) out.add(bg);
    }
  }
  return out;
}

/** 两句话共享的话题词数量（最多数到 minShared 就提前返回）。 */
export function sharedTopicTokens(a, b, minShared = 2) {
  const left = a instanceof Set ? a : topicTokens(a);
  const right = b instanceof Set ? b : topicTokens(b);
  let shared = 0;
  for (const token of left) {
    if (right.has(token)) {
      shared += 1;
      if (shared >= minShared) return shared;
    }
  }
  return shared;
}

/**
 * 两句话是不是同一话题。
 * 短句（≤40 字）共享 2 个实词就算同话题；长句要求更高，避免巧合。
 */
export function isSameTopic(a, b, { minShared = 2 } = {}) {
  const left = String(a ?? '').trim();
  const right = String(b ?? '').trim();
  if (!left || !right) return false;
  const need = Math.max(2, Math.min(4, minShared + (left.length > 40 || right.length > 40 ? 1 : 0)));
  const leftSet = topicTokens(left);
  const rightSet = topicTokens(right);
  const shared = [];
  for (const token of leftSet) if (rightSet.has(token)) shared.push(token);
  if (shared.length >= need) return true;
  // 「中午吃没吃饭」和「今天吃什么」只共享一个「吃」，但话题就是同一个：
  // 日常关心类的高信号字，共享一个也按同话题处理。
  return shared.some((token) => token.length === 1 && STRONG_TOPIC_CHARS.has(token));
}
