/**
 * 进程内 DSH 通道：让内嵌桥接不经过 HTTP 也能调用宿主 API / 订阅事件流。
 *
 * 为什么必须这么做（DSH 0.3.0-rc.1 桌面版实测）：
 *   · 桌面版新增了「浏览器访问」策略：只有 Electron 渲染进程（带 x-dsh-desktop-renderer
 *     头）能访问 Host 的 Web 服务，其它本机进程一律 403 "Browser access is disabled"；
 *   · 即便放行浏览器，`/api/remote.mux` 也只接受 Token Provider 通过 `/connect?token=`
 *     换出的 v2 API Cookie（或桌面版私有的 dsh-desktop-session）。launch token 只存在
 *     宿主进程内存里，插件拿不到；桌面 secret 走 Electron 私有 IPC，插件同样拿不到。
 *   于是「用离线铸造的 v1 Cookie 连 HTTP API」这条路在新版桌面端整体失效：一元 RPC 401、
 *   事件流 403，QQ 表现为「消息有、回复没有」。
 *
 * 桥接本来就跑在 DSH 宿主进程内（插件内嵌启动），所以正确的通道是宿主自己的服务：
 *   · 一元 RPC：`connection.createSharedFetchHandler('/api')` —— 这就是 HTTP `/api/*`
 *     路由背后的同一份处理器，信封（client-request → server-response）与结果编码完全一致；
 *   · 流：`typertGateway.wireStream.open(...)` —— `/api/remote.mux` 的 WebSocket 用的
 *     也是它，`$events` / `session/follow` 产出的值与 mux 帧里的 `value` 逐个对应；
 *   · Peer：`connection.createPeer({ principal:{kind:'owner'}, interactions:'answer' })`
 *     —— 与 `/connect` 下发的 API Peer 同级，`$events` 与 `$events/result` 都要求这一项。
 *
 * 老版本 DSH（没有 typertGateway / createSharedFetchHandler）返回 available()=false，
 * 桥接继续走原来的 HTTP + 铸造 Cookie 路径，行为不变。
 */

const API_CHANNEL = '/api';

/** 立即结束的上行流：桥接用到的流（$events / session/follow）都不读上行。 */
function emptyUplink() {
  return (async function* empty() {})();
}

/** 宿主服务的惰性读取：服务可能在插件 apply 之后才就绪，不能在这里缓存成常量。 */
function readService(ctx, name) {
  try {
    if (typeof ctx?.get === 'function') return ctx.get(name);
    return ctx?.[name];
  } catch {
    return undefined;
  }
}

/**
 * 建立进程内通道。
 *
 * @param options.ctx - 插件 Context（要能读到 connection / typertGateway）。
 * @param options.log - 诊断日志（可选）。
 * @returns {{ available: () => boolean, call: Function, openStream: Function, dispose: Function }}
 */
export function createHostDshTransport({ ctx, log = () => {} } = {}) {
  let peer = null;
  let fetchHandler = null;
  let disposed = false;

  function connection() {
    return readService(ctx, 'connection');
  }

  function gateway() {
    return readService(ctx, 'typertGateway');
  }

  /** owner + answer：与 /connect 换出的 API Peer 同级；$events 与回执都需要它。 */
  function ensurePeer() {
    if (disposed) return null;
    if (peer && !peer.signal?.aborted) return peer;
    const conn = connection();
    if (!conn || typeof conn.createPeer !== 'function') return null;
    try {
      peer = conn.createPeer({ principal: { kind: 'owner' }, interactions: 'answer' });
    } catch (error) {
      log('进程内通道创建 Peer 失败：', String(error?.message ?? error).slice(0, 160));
      peer = null;
    }
    return peer;
  }

  function ensureFetchHandler() {
    if (disposed) return null;
    if (fetchHandler) return fetchHandler;
    const conn = connection();
    if (!conn || typeof conn.createSharedFetchHandler !== 'function') return null;
    try {
      fetchHandler = conn.createSharedFetchHandler(API_CHANNEL);
    } catch (error) {
      log('进程内通道创建 /api 处理器失败：', String(error?.message ?? error).slice(0, 160));
      fetchHandler = null;
    }
    return fetchHandler;
  }

  /** 通道是否可用：三件套（Peer、/api 处理器、wireStream）缺一不可。 */
  function available() {
    if (disposed) return false;
    return Boolean(ensurePeer() && ensureFetchHandler() && gateway()?.wireStream?.open);
  }

  /**
   * 一元 RPC：与 POST /api/<endpoint> 等价。
   *
   * @param endpoint - 斜杠形式端点（session/list、session/prompt…）。
   * @param payload - 已按方法包装好的 `{ args: {...} }`。
   * @param signal - 取消信号。
   * @returns `{ type:'server-response', rpcId, result }` 的解析结果。
   */
  async function call(endpoint, payload, signal) {
    const handler = ensureFetchHandler();
    const scope = ensurePeer();
    if (!handler || !scope) throw new Error('DSH 进程内通道不可用：connection 服务缺失');
    // rpcId 由这里生成：handler 会把它原样回显在 server-response 里，桥接侧据此校验配对。
    const rpcId = globalThis.crypto?.randomUUID
      ? globalThis.crypto.randomUUID()
      : `host-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const request = new Request(`http://dsh.invalid${API_CHANNEL}/${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload }),
      ...(signal === undefined ? {} : { signal }),
    });
    const response = await handler.fetch(request, scope);
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      const error = new Error(
        `进程内 RPC 失败：${endpoint} HTTP ${response.status}${text ? `（${text.slice(0, 120)}）` : ''}`
      );
      error.path = `${API_CHANNEL}/${endpoint}`;
      error.httpStatus = response.status;
      throw error;
    }
    return response.json();
  }

  /**
   * 打开一条流，并把值按 mux 帧的形状回调出去。
   *
   * 帧形状与 /api/remote.mux 完全一致：`{type:'item', streamId, value}`、
   * `{type:'end', streamId}`、`{type:'error', streamId, error}`。
   * 这样 dsh-client 里的帧分发逻辑（session/follow、$events、重连重放）可以原样复用。
   *
   * @param streamId - 调用方分配的流 id（只在本次连接内唯一）。
   * @param endpoint - `$events` / `session/follow` / `session/control`。
   * @param payload - 已包装的 `{ args: {...} }`。
   * @param signal - 取消信号（由 dsh-client 的 mux 连接持有）。
   * @param emit - 帧回调。
   */
  function openStream(streamId, endpoint, payload, signal, emit) {
    const service = gateway();
    const scope = ensurePeer();
    if (!service?.wireStream?.open || !scope) {
      emit({
        type: 'error',
        streamId,
        error: { code: 'gateway/service-unavailable', message: 'typertGateway 不可用' },
      });
      return;
    }
    const run = async () => {
      try {
        const values = await service.wireStream.open(endpoint, payload, emptyUplink(), scope, signal);
        for await (const value of values) {
          if (signal?.aborted) break;
          emit({ type: 'item', streamId, value });
        }
        emit({ type: 'end', streamId });
      } catch (error) {
        // 主动取消不是失败：按正常结束上报，让上层走「重连并重放」而不是记一条错误。
        if (signal?.aborted) {
          emit({ type: 'end', streamId });
          return;
        }
        emit({
          type: 'error',
          streamId,
          error: {
            code: String(error?.code ?? error?.name ?? 'gateway/stream-failed'),
            message: String(error?.message ?? error ?? 'stream failed'),
          },
        });
      }
    };
    void run();
  }

  /** 释放 Peer：插件卸载 / 桥接重载时调用，避免 in-process Peer 泄漏。 */
  async function dispose() {
    disposed = true;
    const current = peer;
    peer = null;
    fetchHandler = null;
    try { await current?.dispose?.(); } catch { /* 释放失败不影响卸载 */ }
  }

  return { available, call, openStream, dispose };
}
