/**
 * 「0.7.9 之后总聊同一个话题」回归：
 *   · 自动语料按话题聚类/限额，旧语料过期；
 *   · 跨平台近况不带自己、带日期、按水位只给新增；
 *   · 记忆召回带日期，且同会话同一条有冷却；
 *   · 主动搭话按实际发过的文本/话题去重。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { sanitizePairs } from '../src/chat-corpus.js';
import { recentCrossPlatformDigest } from '../src/cross-platform-digest.mjs';
import { createMemoryRecall } from '../src/memory-recall.mjs';
import { isRepeatedOutreach, selectPurpose } from '../src/purpose-engine.js';
import { dayKey, beijingClockText } from '../src/day-key.mjs';
import { beijingTimeOnDay, planMorningGreeting } from '../src/greeting-schedule.js';
import { inQuietHours, quietEndAfter } from '../src/purpose-engine.js';
import { localDayStart as guardDayStart } from '../src/token-guard.js';
import { localDayStart as budgetDayStart } from '../src/token-budget.js';
import { loadMemoryCard } from '../packages/dsh-dfy-core/src/memory-card.js';
import { createBiliDynamicsSync } from '../src/bili-dynamics.js';
import { slotOf } from '../packages/dsh-dfy-core/backend/tools/lib/kinds.mjs';

const HOUR = 3600_000;
const DAY = 24 * HOUR;

function tmpFile(name, content = '') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dfy-repeat-'));
  const file = path.join(dir, name);
  fs.writeFileSync(file, content, 'utf8');
  return { dir, file };
}

test('B站动态同步：状态里 seen 丢失时重新建基线，不把历史动态灌进群', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dfy-dynamics-'));
  fs.writeFileSync(path.join(dir, 'bili-dynamics-state.json'), JSON.stringify({
    version: 1, baselineAt: Date.now(), seen: null, lastPollAt: Date.now(),
  }), 'utf8');
  const sync = createBiliDynamicsSync({ stateDir: dir, sendToQQ: async () => true, groups: ['1'], isReady: () => false });
  assert.equal(sync.status().baselineAt, '');
});

test('B站发布时段按北京时间判断（UTC 00:30 = 北京 08:30）', () => {
  assert.equal(slotOf('best', new Date('2026-01-01T00:30:00Z')), true);
  assert.equal(slotOf('game', new Date('2026-01-01T00:30:00Z')), false);
});

test('自动语料：同一话题限额 + 14 天过期', () => {
  const now = Date.now();
  const food = [
    ['又快到饭点了，吃什么呢', '你想想看呗，我刚炫完大白饭加虾干，不饿'],
    ['这么快吃饱了？', '啊，那是pee的，真吃的还没到账'],
    ['晚上饿着干嘛', '晚上再炫一顿呗，正好你夜宵带虾干'],
    ['吃宵夜会长胖的', '你想吃就吃，睡不着我陪你唠'],
    ['你不是鲸鱼吗，吃啥还不知道', '鲸鱼胃口大，这一顿先垫着'],
  ].map(([u, r], i) => ({ u, r, at: now - i * 1000 }));
  const others = [
    ['AI生成不好吗？', '倒不是质量差，一知道是AI那个味儿就没了'],
    ['我刚刚给你换了个音色', '试了下新音色，你听着顺耳不'],
    ['住的地方没有暖气', '窝被窝里就不冷了'],
    ['我回去啦', '行，不搞了，回去早点歇'],
  ].map(([u, r], i) => ({ u, r, at: now - 100_000 - i * 1000 }));
  const old = { u: '明天要考试了', r: '那你早点睡，别熬夜', at: now - 15 * DAY };
  const cleaned = sanitizePairs([...food, ...others, old], { now });
  assert.ok(cleaned.length <= 20);
  const foodLeft = cleaned.filter((p) => /吃|饭|饿|宵|馋|虾|胃/.test(`${p.u}${p.r}`));
  assert.ok(foodLeft.length <= 3, `吃饭话题仍然过多：${foodLeft.length}/${cleaned.length}`);
  assert.ok(!cleaned.some((p) => p.u.includes('明天要考试')), '15 天前的语料应过期');
});

test('跨平台近况：不读自己、带日期、按 sinceAt 只给新增', () => {
  const now = Date.now();
  const lines = [
    { at: new Date(now - 20 * HOUR).toISOString(), conversationKey: 'private:1', sender: '主人', text: '昨天中午没吃饭', private: true },
    { at: new Date(now - 2 * HOUR).toISOString(), conversationKey: 'private:1', sender: '主人', text: '今天中午吃了', private: true },
    { at: new Date(now - 1 * HOUR).toISOString(), conversationKey: 'private:1', sender: '鱼', text: '中午吃没吃饭', private: true, isSelf: true },
  ];
  const { file } = tmpFile('inbox.jsonl', `${lines.map((x) => JSON.stringify(x)).join('\n')}\n`);
  const full = recentCrossPlatformDigest({ inboxFile: file, includePrivate: true, now });
  assert.match(full, /主人：今天中午吃了/);
  assert.doesNotMatch(full, /昨天中午没吃饭/, '12 小时窗口外的旧事不该出现');
  assert.doesNotMatch(full, /她：|鱼：/, '她自己的话不能当近况读回来');
  assert.match(full, /\d{2}-\d{2} \d{2}:\d{2}/, '必须带日期，不能只给时分');

  const incremental = recentCrossPlatformDigest({
    inboxFile: file,
    includePrivate: true,
    now,
    sinceAt: now - 3 * HOUR,
  });
  assert.match(incremental, /今天中午吃了/);
  assert.doesNotMatch(incremental, /昨天中午没吃饭/, 'sinceAt 之前的事件不能重放');

  // 注入的时间戳必须按北京时间，不能用本机时区（CI/云主机是 UTC）。
  const fixed = tmpFile('inbox-bj.jsonl', `${JSON.stringify({
    at: '2026-01-01T16:30:00.000Z', conversationKey: 'private:1', sender: '主人', text: '跨年那晚吃了饺子', private: true,
  })}\n`);
  const bj = recentCrossPlatformDigest({
    inboxFile: fixed.file,
    includePrivate: true,
    now: Date.parse('2026-01-02T00:00:00.000Z'),
    sinceMs: 24 * HOUR,
  });
  assert.match(bj, /\[01-02 00:30\]/, '时间戳应按北京时间显示');
});

test('记忆召回：带日期/清晰度，同一会话 6 小时内不重复', () => {
  const now = Date.now();
  const card = {
    records: [{
      id: 'r-lunch',
      title: '中午没吃饭',
      text: '主人中午忙得没吃饭',
      createdAt: now - 2 * DAY,
      clarity: 'clear',
      importance: 80,
      platform: 'qq',
      scope: 'qq',
    }],
  };
  const { file } = tmpFile('memory-card.json', JSON.stringify(card));
  const recall = createMemoryRecall({ cardFile: file });
  const first = recall.promptBlock('中午吃饭了吗', { platform: 'qq', key: 'private:1', now });
  assert.match(first, /中午没吃饭/);
  assert.match(first, new RegExp(dayKey(now - 2 * DAY)), '注入块必须带发生日期');
  assert.match(first, /\[清楚\]/);
  assert.equal(recall.promptBlock('中午吃饭了吗', { platform: 'qq', key: 'private:1', now: now + HOUR }), '', '6 小时内同一会话不得重复召回');
  assert.match(recall.promptBlock('中午吃饭了吗', { platform: 'qq', key: 'private:1', now: now + 7 * HOUR }), /中午没吃饭/);
});

test('主动搭话：换措辞的同一话题也会被拦，24 小时后放行', () => {
  const now = Date.now();
  const history = [{ outcome: 'sent', at: now - HOUR, text: '中午吃没吃饭', topic: '吃饭', need: 'care' }];
  assert.equal(isRepeatedOutreach('中午吃饭了吗', history, { now }), true);
  assert.equal(isRepeatedOutreach('今天吃什么', history, { now }), true, '只共享「吃」也算同一话题');
  assert.equal(isRepeatedOutreach('今天天气不错', history, { now }), false);
  assert.equal(isRepeatedOutreach('中午吃饭了吗', [{ ...history[0], at: now - 25 * HOUR }], { now }), false);

  const seed = {
    id: 'seed-1',
    kind: 'care',
    need: 'care',
    action: 'ask',
    topic: '吃饭',
    text: '想问问主人中午吃饭了吗',
    sourceId: 'mem:1',
    weight: 1,
  };
  const blocked = selectPurpose({ seeds: [seed], history, now });
  assert.equal(blocked.purpose, null, '24 小时内同一话题不应再次选中');
  const allowed = selectPurpose({ seeds: [seed], history: [{ ...history[0], at: now - 25 * HOUR }], now });
  assert.ok(allowed.purpose, '过了 24 小时应允许重新提');
});

test('当前时间：固定北京时间，不受本机时区影响', () => {
  // 2026-01-01 16:30 UTC = 北京时间 2026-01-02 00:30（周五）
  assert.equal(beijingClockText(Date.parse('2026-01-01T16:30:00.000Z')), '2026-01-02 00:30（周五）');
});

test('安静时段 / 早安排程按北京时间，不随本机时区漂移', () => {
  const now = Date.parse('2026-01-02T00:30:00.000Z'); // 北京 08:30
  assert.equal(beijingTimeOnDay(now, 8, 0), Date.parse('2026-01-02T00:00:00.000Z'));
  const plan = planMorningGreeting({ now, hh: 8, mm: 0 });
  assert.equal(plan.mode, 'catchup', '北京 08:30 应走补发，而不是排到 8 小时后');
  assert.equal(inQuietHours(Date.parse('2026-01-01T16:00:00.000Z'), {
    quietStart: '23:30', quietEnd: '08:30',
  }), true, '北京 00:00 属于安静时段');
  assert.equal(quietEndAfter(Date.parse('2026-01-01T16:00:00.000Z'), {
    quietStart: '23:30', quietEnd: '08:30',
  }), Date.parse('2026-01-02T00:30:00.000Z'), '安静时段结束 = 北京 08:30');
});

test('日额度日界线按北京时间 0 点，不随本机时区漂移', () => {
  const now = Date.parse('2026-01-01T16:30:00.000Z'); // 北京 2026-01-02 00:30
  const expect = Date.parse('2026-01-01T16:00:00.000Z'); // 北京 2026-01-02 00:00
  assert.equal(guardDayStart(now), expect);
  assert.equal(budgetDayStart(now), expect);
});

test('记忆卡损坏：先改名 .corrupt 备份，不能用空卡覆盖现场', () => {
  const { dir, file } = tmpFile('memory-card.json', '{"records":[{"text":');
  assert.equal(loadMemoryCard({ json: file }), null);
  assert.equal(fs.existsSync(file), false, '损坏文件应被移走');
  assert.ok(fs.readdirSync(dir).some((name) => /memory-card\.json\.corrupt-\d+$/.test(name)), '必须留下 .corrupt 备份');
});

test('记忆召回：抖音只读本会话记忆，不把 QQ 私聊/别的会话带进来', () => {
  const now = Date.now();
  const base = { createdAt: now - DAY, importance: 80, clarity: 'clear' };
  const card = {
    records: [
      // QQ 私聊：只在 QQ 私聊可见，不能进抖音任何会话。
      { ...base, id: 'qq-1', text: '主人去医院看病了', conversationKey: 'private:1', platform: 'qq', scope: 'qq' },
      // 抖音 A 会话自己的记忆：只允许 A 召回。
      { ...base, id: 'dy-a', text: '明天要考试了', conversationKey: 'douyin:a', platform: 'qq', scope: 'qq' },
      // 公开记忆：任何平台可见。
      { ...base, id: 'pub-1', text: '我喜欢猫咪', conversationKey: 'bili', platform: 'bili', scope: 'bili' },
    ],
  };
  const { file } = tmpFile('memory-card.json', JSON.stringify(card));
  const recall = createMemoryRecall({ cardFile: file });

  const a = recall.promptBlock('明天考试怎么办', { platform: 'bili', conversationKey: 'douyin:a', key: 'douyin:a', now });
  assert.match(a, /考试/, '本会话的私聊记忆应能召回');
  assert.doesNotMatch(a, /医院/, 'QQ 私聊不能泄漏到抖音会话');

  const b = recall.promptBlock('去医院看病', { platform: 'bili', conversationKey: 'douyin:b', key: 'douyin:b', now });
  assert.doesNotMatch(b, /医院/, '别的抖音会话记忆也不能跨会话召回');

  const c = recall.promptBlock('我喜欢猫咪', { platform: 'bili', conversationKey: 'douyin:b', key: 'douyin:b', now: now + HOUR });
  assert.match(c, /猫咪/, '公开记忆在任何会话都应可见');
});
