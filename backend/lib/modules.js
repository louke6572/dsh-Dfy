/**
 * 功能模块（settings 栏位 = 可启停的模块）。
 *
 * 与能力槽的分工：
 *   · 模块 = 一整块功能（一个设置页 + 它的接口前缀），可在「模块中心」停用/启用；
 *   · 能力槽 = 模块内部某个可替换的实现点（谁来实现 douyin.feed / voice.speak）。
 *
 * 停用是运行期即时生效的：导航立刻隐藏、对应接口前缀返回 410。
 * 默认全部启用；状态存在合体层配置 unified.modules。
 */

// navPage = 设置页左侧导航里的页 id（lib/ui/02-shell.js）。
// id 的顺序必须与 core 的 MODULE_IDS（packages/dsh-dfy-core/src/module-ids.js）一致：
// store 保存时按那份清单裁剪键。module-audit.mjs 会检查两边不漂移。
export const MODULES = [
  { id: 'bili', title: '养鱼（B站）', navPage: 'bili', description: 'B站观看、口味偏好、动态分享与观看历史。' },
  { id: 'tieba', title: '贴吧', navPage: 'tieba', description: '贴吧逛吧、发帖 / 评论 / 点赞 / 签到（BDUSS 登录）。' },
  { id: 'douyin', title: '抖音', navPage: 'douyin', description: '抖音网页版观看、私信与推荐流。', capabilities: ['douyin.feed'] },
  { id: 'qq', title: 'QQ', navPage: 'qq', description: 'QQ 桥接、群策略与防封号闸门。' },
  { id: 'characters', title: '角色与记忆卡', navPage: 'characters', description: '角色卡、人设与人设状态。' },
  { id: 'memory', title: '记忆同步', navPage: 'memory', description: 'QQ⇄B站 记忆同步、记忆卡与身份对齐。' },
  { id: 'pet', title: '桌宠', navPage: 'pet', description: '桌宠、气泡与桌宠用途。' },
  { id: 'voice', title: '语音设置', navPage: 'voice', description: '语音合成、音源与试听。', capabilities: ['voice.speak'] },
];

// 能力 → 所属模块：模块停用后，对应能力也拒绝调用。
export const CAPABILITY_MODULE = {
  'douyin.feed': 'douyin',
  'voice.speak': 'voice',
};

// 路由前缀 → 模块。按顺序匹配，第一条命中生效；没列出的前缀视为核心接口，不受模块开关影响。
const ROUTE_RULES = [
  ['/douyin', 'douyin'],
  ['/tieba', 'tieba'],
  ['/bili/', 'bili'],
  ['/watch-history', 'bili'],
  ['/preferences/scan', 'bili'],
  ['/pet', 'pet'],
  ['/purpose', 'pet'],
  ['/voice', 'voice'],
  ['/characters', 'characters'],
  ['/persona', 'characters'],
  // 记忆卡属于「角色与记忆卡」，不是 QQ⇄B站 的「记忆同步」。
  // 必须先于 /memory 匹配，否则停用记忆同步会顺带把记忆卡接口 410 掉。
  ['/memory-card', 'characters'],
  ['/memory', 'memory'],
  ['/align', 'memory'],
  ['/fish-guard/qq', 'qq'],
  ['/group-policy', 'qq'],
];

// 只桌宠模式额外要关掉的「集成面」前缀。
// 故意不复用 ROUTE_RULES：那些接口不属于某个设置页（停用 QQ 模块时平台页仍要能看），
// 只有「这份安装只要桌宠」时才需要一起关。
const PET_ONLY_EXTRA_RULES = [
  '/qq-runtime',
  '/bridge',
  '/astrbot',
  '/snowluma',
  '/platforms',
  '/platform-hub',
  '/mode',
];

// 只桌宠模式仍然放行的模块接口：这些是桌宠自己要用的配置。
//   · characters / persona：桌宠的角色卡、人设与心情；
//   · voice：桌宠朗读用的音色与试听；
//   · memory-card：角色的长期记忆卡（和 QQ⇄B站 的「记忆同步」是两回事）。
const PET_ONLY_ALLOW_RULES = [
  '/characters',
  '/persona',
  '/voice',
  '/memory-card',
];

export function moduleForPath(pathname, apiPrefix) {
  const rest = String(pathname ?? '').slice(String(apiPrefix).length);
  for (const [prefix, id] of ROUTE_RULES) {
    if (rest.startsWith(prefix)) return id;
  }
  return null;
}

export function isModuleEnabled(config, id) {
  const modules = config?.modules;
  if (!modules || typeof modules !== 'object') return true;
  return modules[id] !== false;
}

/**
 * 只桌宠模式（unified.petOnly）。
 *
 * 和 modules 的分工：modules 是「这个设置页要不要」；petOnly 是「这份安装只要桌宠」，
 * 打开后平台集成（QQ/B站/贴吧/抖音）与记忆同步不再自动启动、后台定时器跳过，
 * 对应接口返回 410。桌宠自己的角色/人设/语音/记忆卡接口保持可用；关掉即恢复。
 */
export function isPetOnly(config) {
  return config?.petOnly === true;
}

/**
 * 只桌宠模式下这个接口是否应当拒绝（410）。
 * 放行：桌宠自身（pet）、核心接口（config / modules / capabilities / overview / logs…）。
 * 拒绝：其它模块的接口 + PET_ONLY_EXTRA_RULES 里的集成面。
 */
export function isPetOnlyBlockedPath(pathname, apiPrefix) {
  const rest = String(pathname ?? '').slice(String(apiPrefix).length);
  // 精确匹配或「前缀 + /」：`/mode` 不能误伤 `/models`。
  const hit = (rules) => rules.some((prefix) => rest === prefix || rest.startsWith(`${prefix}/`));
  if (hit(PET_ONLY_ALLOW_RULES)) return false;
  if (hit(PET_ONLY_EXTRA_RULES)) return true;
  const moduleId = moduleForPath(pathname, apiPrefix);
  return Boolean(moduleId && moduleId !== 'pet');
}

export function moduleList(config) {
  return MODULES.map((item) => ({ ...item, enabled: isModuleEnabled(config, item.id) }));
}
