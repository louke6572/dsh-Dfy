/**
 * 能力槽 / 功能模块接口（组件化迁移 #11）。
 *
 * 从 backend/lib/index.js 的 apply(ctx) 闭包里原样搬出：
 *   · /capabilities   能力契约测试、切换、统计
 *   · /modules        设置栏位模块启停（停用 qq 会停桥、停用 douyin 会停观看）
 *
 * 路由分发与全局鉴权/只读降级仍在 index.js。
 */
export function createModuleRoutes(deps) {
  const {
    capabilityRegistry, moduleList, readUnified, saveUnified,
    readJsonBody, json, douyinStop, stopBridge, pluginLog,
    // 只桌宠模式：新依赖都做成可选，旧测试/独立复用时缺了也不至于整页 500。
    isPetOnly = (config) => config?.petOnly === true,
    stopSchedulerNow, retireScheduler, startSchedulerNow, douyinImStop, astrbotStop,
    scheduleDouyinImResume,
    // 桌宠目的引擎（可选依赖：旧测试/独立复用时没有就跳过）
    petPurpose = null,
  } = deps || {};

  const required = {
    capabilityRegistry, moduleList, readUnified, saveUnified,
    readJsonBody, json, douyinStop, stopBridge, pluginLog,
  };
  for (const [name, value] of Object.entries(required)) {
    if (value === undefined || value === null) throw new TypeError(`module-routes 缺少依赖：${name}`);
  }

  // ── 能力槽接口（设置 → 模块中心）────────────────────────────────────────
  // GET  = 当前能力清单 / 健康状况 / 最近事件；POST = 切换、只做契约测试、清空统计。
  // 切换会立刻写回合体层配置（capabilities.slots），所以「安装后自动配置好」不依赖前端保存按钮。
  async function handleCapabilities(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    if (method === 'GET') {
      json(res, 200, capabilityRegistry.snapshot());
      return;
    }
    if (method !== 'POST') {
      json(res, 405, { ok: false, code: 'CAPABILITY_METHOD', error: '只支持 GET / POST' });
      return;
    }
    const body = await readJsonBody(req);
    const action = String(body.action ?? 'switch');
    if (action === 'switch') {
      const capability = String(body.capability ?? '').trim();
      const provider = String(body.provider ?? '').trim();
      const result = await capabilityRegistry.switchTo(capability, provider, { test: body.test !== false });
      json(res, result.ok ? 200 : 400, { ...capabilityRegistry.snapshot(), switch: result });
      return;
    }
    if (action === 'test') {
      const capability = String(body.capability ?? '').trim();
      const provider = String(body.provider ?? '').trim();
      const result = await capabilityRegistry.runContract(capability, provider);
      json(res, 200, { ...capabilityRegistry.snapshot(), contract: result });
      return;
    }
    if (action === 'reset-stats') {
      json(res, 200, capabilityRegistry.resetStats());
      return;
    }
    json(res, 400, { ok: false, code: 'CAPABILITY_ACTION', error: `未知操作：${action}` });
  }

  // ── 功能模块接口（设置 → 模块中心）──────────────────────────────────────
  // 每个设置栏位是一个模块：停用后导航立刻隐藏、对应接口前缀返回 410。
  // 状态存在 unified.modules，切换立即保存，不依赖设置页的总保存按钮。
  async function handleModules(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    if (method === 'GET') {
      const config = readUnified().config;
      json(res, 200, { ok: true, modules: moduleList(config), petOnly: isPetOnly(config) });
      return;
    }
    if (method !== 'POST') {
      json(res, 405, { ok: false, code: 'MODULE_METHOD', error: '只支持 GET / POST' });
      return;
    }
    const body = await readJsonBody(req);

    // ── 只桌宠模式总闸 ───────────────────────────────────────────────────
    // 打开：立刻停掉 QQ 桥、抖音（浏览器/私信）、AstrBot 与 B站 生物钟；
    // 后台定时器各自在 tick 时读配置，所以不用重启，也不会再自动拉起。
    // 关闭：恢复 B站 生物钟；QQ 桥交给 2 分钟自愈轮询按原启动偏好拉起。
    if (typeof body.petOnly === 'boolean') {
      saveUnified({ petOnly: body.petOnly });
      if (body.petOnly) {
        try { await stopBridge?.(); } catch (error) { pluginLog('[petOnly] 停 QQ 桥失败：', error?.message ?? error); }
        try { await douyinStop?.(); } catch (error) { pluginLog('[petOnly] 停抖音失败：', error?.message ?? error); }
        try { await douyinImStop?.(); } catch (error) { pluginLog('[petOnly] 停抖音私信失败：', error?.message ?? error); }
        try { astrbotStop?.(); } catch (error) { pluginLog('[petOnly] 停 AstrBot 失败：', error?.message ?? error); }
        // 用 retire 而不是 stop：除了清定时器，还要取消在途的 DSH 回合；
        // 否则刚打开只桌宠模式，B站 这一轮仍可能把消息发出去（PITFALLS #62）。
        try {
          if (retireScheduler) await retireScheduler();
          else stopSchedulerNow?.();
        } catch (error) { pluginLog('[petOnly] 停生物钟失败：', error?.message ?? error); }
      } else {
        try { startSchedulerNow?.(); } catch (error) { pluginLog('[petOnly] 恢复生物钟失败：', error?.message ?? error); }
      }
      const config = readUnified().config;
      pluginLog(`[petOnly] ${body.petOnly ? '已开启（只桌宠）' : '已关闭（恢复集成）'}`);
      json(res, 200, { ok: true, modules: moduleList(config), petOnly: isPetOnly(config) });
      return;
    }

    const id = String(body.id ?? '').trim();
    const enabled = body.enabled === true;
    if (!moduleList({}).some((item) => item.id === id)) {
      json(res, 400, { ok: false, code: 'MODULE_UNKNOWN', error: `未知模块：${id}` });
      return;
    }
    saveUnified({ modules: { [id]: enabled } });
    if (id === 'douyin') {
      // 停用：连观看一起收掉，避免「页面关了浏览器还在跑」。
      // 启用：长连接若仍在（私信服务在进程内保持登录），补一次自动恢复；
      // 停用期间 douyin-im 的消息处理自己会按模块开关丢弃，不会回复。
      try {
        if (!enabled) await douyinStop();
        else scheduleDouyinImResume?.();
      } catch (error) { pluginLog('[module] 抖音运行时切换失败：', error?.message ?? error); }
    }
    if (!enabled && id === 'qq') {
      // 模块停用只停当前桥（防止两个大脑同时回 QQ），**不改 platforms.start**：
      // 启动偏好由设置页的「随插件自动启动 QQ」控制，重新启用模块即自动恢复。
      try { await stopBridge(); } catch (error) { pluginLog('[module] 停 QQ 桥失败：', error?.message ?? error); }
    }
    if (id === 'bili') {
      // B站 模块停用必须真的停生物钟 + 取消在途回合；否则页面没了、后台还在发动态。
      // 重新启用时按 platforms.start / petOnly 重新判断要不要启动。
      try {
        if (!enabled) {
          if (retireScheduler) await retireScheduler();
          else stopSchedulerNow?.();
        } else {
          startSchedulerNow?.();
        }
      } catch (error) { pluginLog('[module] B站生物钟切换失败：', error?.message ?? error); }
    }
    if (id === 'pet') {
      // 桌宠模块停用后，目的引擎不能再定时生成/投递主动消息。
      try {
        if (!enabled) petPurpose?.stop?.();
        else petPurpose?.start?.();
      } catch (error) { pluginLog('[module] 桌宠目的引擎切换失败：', error?.message ?? error); }
    }
    pluginLog(`[module] ${id} → ${enabled ? '启用' : '停用'}`);
    const config = readUnified().config;
    json(res, 200, { ok: true, modules: moduleList(config), petOnly: isPetOnly(config) });
  }

  return { handleCapabilities, handleModules };
}
