/**
 * 跨平台近况摘要：把各平台最近的事件从统一 inbox 里读出来，注入到每个平台的人设提示里。
 *
 * 为什么需要：记忆卡要等整理器把 inbox 合并进卡，才有跨平台内容；整理器默认关闭时
 * （省 token），QQ 和抖音就会「各聊各的」，记忆卡里也看不到刚发生的事。
 * 这里直接读 inbox 的最近 N 条做一份短摘要，保证四个平台立刻能看到彼此最近说过什么。
 *
 * 隐私：公开平台（抖音群聊 / B站 / 贴吧）只带公开事件，QQ 私聊细节不出现；
 * 管理员自己的 QQ 私聊才给全量。
 */
import fs from 'node:fs';

const DEFAULT_SINCE_MS = 12 * 3600_000;
const MAX_BYTES = 256 * 1024;

function labelOf(conversationKey = '') {
  const key = String(conversationKey);
  if (key.startsWith('douyin:')) return '抖音';
  if (key.startsWith('pet')) return '桌宠';
  if (key.startsWith('bili') || key.startsWith('group:bili')) return 'B站';
  if (key.startsWith('private:') || key.startsWith('group:')) return 'QQ';
  return '';
}

/** 北京时间（UTC+8）的月-日 时:分。和 dayKey 同一口径，不依赖运行环境时区。 */
function stamp(iso) {
  try {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    const bj = new Date(date.getTime() + 8 * 3600_000);
    const md = `${String(bj.getUTCMonth() + 1).padStart(2, '0')}-${String(bj.getUTCDate()).padStart(2, '0')}`;
    return `${md} ${String(bj.getUTCHours()).padStart(2, '0')}:${String(bj.getUTCMinutes()).padStart(2, '0')}`;
  } catch { return ''; }
}

/**
 * @param {{inboxFile: string, limit?: number, includePrivate?: boolean, excludePlatform?: string,
 *          sinceMs?: number, sinceAt?: number, maxChars?: number, now?: number, maxAgeHours?: number}} options
 *   sinceAt：绝对时间水位（毫秒）。用于「本会话上次注入到哪儿」——只给新增事件，
 *            避免每 6 小时把同一段近况重放一遍，让她反复提同一个话题。
 */
export function recentCrossPlatformDigest({
  inboxFile,
  limit = 12,
  includePrivate = false,
  excludePlatform = '',
  sinceMs = DEFAULT_SINCE_MS,
  sinceAt = 0,
  maxChars = 1600,
  now = Date.now(),
  maxAgeHours = 0,
} = {}) {
  try {
    if (!inboxFile || !fs.existsSync(inboxFile)) return '';
    const stat = fs.statSync(inboxFile);
    const readBytes = Math.min(stat.size, MAX_BYTES);
    const buffer = Buffer.alloc(readBytes);
    const fd = fs.openSync(inboxFile, 'r');
    try { fs.readSync(fd, buffer, 0, readBytes, stat.size - readBytes); } finally { fs.closeSync(fd); }
    const lines = buffer.toString('utf8').split(String.fromCharCode(10)).filter(Boolean);
    if (stat.size > readBytes) lines.shift(); // 第一行可能被截断
    const ageCutoff = now - Math.max(sinceMs, maxAgeHours ? maxAgeHours * 3600_000 : 0);
    const cutoff = Math.max(ageCutoff, Number(sinceAt) || 0);
    const events = [];
    for (const line of lines) {
      let item;
      try { item = JSON.parse(line); } catch { continue; }
      const at = Date.parse(item.at ?? '');
      if (!Number.isFinite(at) || at < cutoff || at > now + 60_000) continue;
      // 她自己的发言永远不算「近况」：事实模式下本来就不写；旧聊天流水模式下
      // 如果把她自己问过的「吃没吃饭」也读回来，等于让她照着复读自己。
      if (item.isSelf) continue;
      const platform = labelOf(item.conversationKey || item.platform || '');
      if (!platform || (excludePlatform && platform === excludePlatform)) continue;
      const isPrivate = item.private === true || String(item.conversationKey || '').startsWith('private:');
      if (!includePrivate && isPrivate) continue;
      const who = String(item.sender || '?').slice(0, 20);
      const text = String(item.text || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      if (!text) continue;
      // 过滤抖音卡片/JSON 载荷这类没有阅读价值的原始内容
      if (/^[\[{]/.test(text) || /"(?:aweType|activity_schema|author_id)"/.test(text)) continue;
      events.push({ at, platform, who, text, isSelf: false });
    }
    if (!events.length) return '';
    const tail = events.slice(-Math.max(1, limit));
    // 带日期：早上聊过的事到了晚上还显示「12:30」会像刚刚发生，模型就会再问一遍。
    const body = tail.map((event) => `[${stamp(new Date(event.at).toISOString())}] ${event.platform} ${event.who}：${event.text}`).join('\n');
    const header = includePrivate
      ? '【跨平台近况（QQ/抖音/桌宠/B站 最近发生的事；中括号里是发生日期和时间，旧事不要当刚发生）】'
      : '【跨平台近况（公开平台最近发生的事；中括号里是发生日期和时间，旧事不要当刚发生）】';
    return `${header}\n${body}`.slice(0, maxChars);
  } catch {
    return '';
  }
}
