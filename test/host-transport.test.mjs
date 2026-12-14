/**
 * 进程内 DSH 通道（backend/lib/host-dsh-transport.js）回归。
 *
 * 背景：DSH 0.3.0-rc.1 桌面版把「非 Electron 渲染进程」的 HTTP 全部关掉，
 * /api/remote.mux 也只认 /connect 换出的 v2 API Cookie。内嵌桥接必须改走宿主服务：
 *   一元 RPC → connection.createSharedFetchHandler('/api')
 *   事件流   → typertGateway.wireStream.open(...)
 * 这里用假宿主钉住三件事：信封与 HTTP 完全一致、流帧与 mux 帧同形、
 * NodeApiClient 在 transport 模式下不再发任何网络请求。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHostDshTransport } from '../backend/lib/host-dsh-transport.js';
import { NodeApiClient } from '../src/dsh-client.js';

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** 假宿主：/api 处理器 + wireStream + createPeer。 */
function createFakeHost({ failWith = null, streamValues = {} } = {}) {
  const rpcCalls = [];
  const opened = [];
  const peers = [];
  const fetchHandler = {
    async fetch(request) {
      if (failWith) return new Response('not found', { status: failWith });
      const body = await request.json();
      rpcCalls.push({ url: request.url, body });
      if (body.method === 'boom/now') throw new Error('handler blew up');
      return jsonResponse({
        type: 'server-response',
        rpcId: body.rpcId,
        result: { ok: true, value: { method: body.method, args: body.payload?.args ?? null } },
      });
    },
  };
  const gateway = {
    wireStream: {
      async open(endpoint, payload, uplink, peer, signal) {
        opened.push({ endpoint, payload, peer, signal });
        const values = streamValues[endpoint];
        if (!values) throw Object.assign(new Error(`no stream ${endpoint}`), { code: 'gateway/lookup-not-found' });
        return (async function* stream() {
          for (const value of values) yield value;
          // 服务端流是长连接：一直挂着，直到取消信号到来。
          await new Promise((resolve) => {
            if (signal?.aborted) { resolve(); return; }
            signal?.addEventListener('abort', resolve, { once: true });
          });
        })();
      },
    },
  };
  const connection = {
    createPeer(options) {
      const controller = new AbortController();
      const peer = {
        id: `peer-${peers.length + 1}`,
        principal: options.principal,
        interactions: options.interactions,
        signal: controller.signal,
        dispose: async () => { controller.abort(); },
      };
      peers.push(peer);
      return peer;
    },
    createSharedFetchHandler: () => fetchHandler,
  };
  const services = { connection, typertGateway: gateway };
  const ctx = { get: (name) => services[name] };
  return { ctx, rpcCalls, opened, peers, services };
}

test('进程内通道：服务缺失时 available()=false，调用直接报错', async () => {
  const transport = createHostDshTransport({ ctx: { get: () => undefined } });
  assert.equal(transport.available(), false);
  await assert.rejects(() => transport.call('session/list', { args: { _request: {} } }), /进程内通道不可用/);
});

test('进程内通道：一元 RPC 的信封与 HTTP /api 完全一致', async () => {
  const host = createFakeHost();
  const transport = createHostDshTransport({ ctx: host.ctx });
  assert.equal(transport.available(), true);
  const full = await transport.call('session/list', { args: { _request: { limit: 5 } } });
  assert.equal(full.type, 'server-response');
  assert.equal(full.result.ok, true);
  assert.deepEqual(full.result.value.args, { _request: { limit: 5 } });
  const call = host.rpcCalls[0];
  assert.equal(call.body.type, 'client-request');
  assert.equal(call.body.method, 'session/list');
  assert.equal(call.url, 'http://dsh.invalid/api/session/list');
  // Peer 必须是 owner + answer：$events 与 $events/result 都靠这一项。
  assert.equal(host.peers[0].principal.kind, 'owner');
  assert.equal(host.peers[0].interactions, 'answer');
});

test('进程内通道：处理器返回非 2xx 时带 httpStatus，上层可识别协议不兼容', async () => {
  const host = createFakeHost({ failWith: 404 });
  const transport = createHostDshTransport({ ctx: host.ctx });
  await assert.rejects(() => transport.call('session/list', { args: {} }), (error) => {
    assert.equal(error.httpStatus, 404);
    assert.match(error.message, /HTTP 404/);
    return true;
  });
});

test('进程内通道：openStream 把流值映射成 mux 帧，异常映射成 error 帧', async () => {
  const host = createFakeHost({ streamValues: { '$events': [{ type: 'ready', clientId: 'c1' }] } });
  const transport = createHostDshTransport({ ctx: host.ctx });
  const frames = [];
  const controller = new AbortController();
  transport.openStream('s1', '$events', { args: {} }, controller.signal, (frame) => frames.push(frame));
  for (let i = 0; i < 50 && frames.length === 0; i += 1) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(frames[0], { type: 'item', streamId: 's1', value: { type: 'ready', clientId: 'c1' } });

  const failed = [];
  transport.openStream('s2', 'session/follow', { args: {} }, controller.signal, (frame) => failed.push(frame));
  for (let i = 0; i < 50 && failed.length === 0; i += 1) await new Promise((r) => setTimeout(r, 5));
  assert.equal(failed[0].type, 'error');
  assert.equal(failed[0].error.code, 'gateway/lookup-not-found');
  controller.abort();
});

test('NodeApiClient + transport：RPC/事件流/回执全部走进程内，不发网络请求', async () => {
  const host = createFakeHost({
    streamValues: {
      '$events': [
        { type: 'ready', clientId: 'client-1' },
        {
          type: 'waterfall', event: 'user-questions/request', eventId: 'ev-1',
          agentId: 'sess-1', request: { questions: [{ id: 'q1', text: '继续吗' }] },
        },
      ],
      'session/follow': [
        { type: 'snapshot', projections: {}, records: [] },
        { type: 'event', event: { type: 'turn/start', data: { turn: 1 } } },
      ],
    },
  });
  const transport = createHostDshTransport({ ctx: host.ctx });
  // 端口指向 9（discard）：只要还碰网络就一定失败，能证明全程走进程内。
  const api = new NodeApiClient('http://127.0.0.1:9', 2000, { transport });

  const listed = await api.callUnary('session/list', {});
  assert.equal(listed.result.ok, true);
  assert.equal(host.rpcCalls.at(-1).body.method, 'session/list');

  const controller = new AbortController();
  const iterator = api.events.mux({}, controller.signal)[Symbol.asyncIterator]();
  const nextFrame = async () => {
    const timer = setTimeout(() => controller.abort(new Error('timeout')), 2000);
    try {
      return await iterator.next();
    } finally {
      clearTimeout(timer);
    }
  };

  // $events：waterfall → 提问帧
  const question = await nextFrame();
  assert.equal(question.done, false);
  assert.equal(question.value.payload.type, 'question/requested');
  assert.equal(question.value.payload.sessionId, 'sess-1');
  assert.equal(question.value.payload.clientId, 'client-1');
  assert.deepEqual(question.value.payload.questions, [{ id: 'q1', text: '继续吗' }]);

  // follow 之后才会打开 session/follow 流：快照单独成一帧（只喂 token 账本），
  // 随后的事件帧才走 session/event。
  api.events.follow('sess-1');
  const snapshot = await nextFrame();
  assert.equal(snapshot.value.payload.type, 'session/snapshot');
  assert.equal(snapshot.value.payload.sessionId, 'sess-1');
  const event = await nextFrame();
  assert.equal(event.value.payload.type, 'session/event');
  assert.equal(event.value.payload.sessionId, 'sess-1');
  assert.equal(event.value.payload.event.type, 'turn/start');
  assert.deepEqual(host.opened.map((item) => item.endpoint), ['$events', 'session/follow']);

  // 回执走 $events/result，参数形状与 HTTP 路径一致
  await api.respond({ clientId: 'client-1', eventId: 'ev-1', outcome: { kind: 'result', value: 'ok' } });
  const receipt = host.rpcCalls.at(-1).body;
  assert.equal(receipt.method, '$events/result');
  assert.deepEqual(receipt.payload.args, {
    clientId: 'client-1', eventId: 'ev-1', outcome: { kind: 'result', value: 'ok' },
  });

  controller.abort();
  await iterator.return?.();
  // 重连/停机时，上一条连接打开的流必须一并取消：否则进程内模式会叠加出多份
  // $events / session/follow（同一条消息被处理多次，QQ 上表现为重复回复）。
  assert.equal(host.opened.every((item) => item.signal.aborted), true);
});

test('NodeApiClient + transport：ensureAuth 不再需要 Cookie', async () => {
  const host = createFakeHost();
  const transport = createHostDshTransport({ ctx: host.ctx });
  const api = new NodeApiClient('http://127.0.0.1:9', 2000, { transport });
  assert.equal(api.hasAuth(), true);
  assert.equal(await api.ensureAuth(), 'in-process');
});
