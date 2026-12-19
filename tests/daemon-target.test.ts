import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { WebSocketServer } from 'ws';
import { PaseoHost, resolveDaemonTarget } from '../server/paseo.ts';

const supervisor = { pid: 4242, startedAt: '2026-12-18T00:00:00.000Z', listen: '127.0.0.1:6767', serverId: 'srv' };

async function fixture(t: TestContext) {
  // unix 套接字路径在 macOS 上限 103 字节，固定放 /tmp 下。
  const home = await mkdtemp('/tmp/pc-');
  t.after(() => rm(home, { recursive: true, force: true }));
  const write = (name: string, value: unknown) =>
    writeFile(join(home, name), typeof value === 'string' ? value : JSON.stringify(value));
  return { home, write, socket: join(home, 'o.sock') };
}

const workerRecord = (ownerEndpoint: string, overrides: object = {}) => ({
  pid: process.pid,
  supervisorPid: supervisor.pid,
  serverId: supervisor.serverId,
  ownerEndpoint,
  startedAt: '2026-12-19T14:23:06.779Z',
  ...overrides,
});

async function exitedPid() {
  const child = spawn(process.execPath, ['-e', '']);
  await once(child, 'exit');
  return child.pid!;
}

test('旧版 supervisor 无 local-credential 时经 worker 发布的所有者套接字连接且不带凭据', async (t) => {
  const { home, write, socket } = await fixture(t);
  await write('paseo.pid', supervisor);
  await write('worker-owner-endpoint.json', workerRecord(socket));
  const http = createServer();
  const server = new WebSocketServer({ server: http, path: '/ws' });
  t.after(() => new Promise((done) => { server.close(); http.close(done); }));
  await new Promise<void>((done) => http.listen(socket, done));
  const hello = new Promise<Record<string, unknown>>((resolve) => {
    server.on('connection', (ws) => {
      ws.once('message', (data) => {
        resolve(JSON.parse(String(data)));
        ws.close();
      });
    });
  });
  const host = new PaseoHost({ home });
  t.after(() => host.close());
  const attempt = host.catalog().catch(() => undefined);
  const message = await Promise.race([
    hello,
    attempt.then(() => assert.fail('未通过所有者套接字发起连接')),
  ]);
  assert.equal(JSON.stringify(message).includes('localCredential'), false);
  await attempt;
});

test('paseo.pid 自带 ownerEndpoint 时优先使用，忽略 worker 记录与 local-credential', async (t) => {
  const { home, write } = await fixture(t);
  await write('paseo.pid', { ...supervisor, ownerEndpoint: '/tmp/new.sock' });
  await write('worker-owner-endpoint.json', workerRecord('/tmp/worker.sock'));
  await write('local-credential', 'stale');
  const target = await resolveDaemonTarget(home);
  assert.equal(target.address, 'unix:///tmp/new.sock');
  assert.equal(await target.credential(), undefined);
});

test('worker 记录不属于当前 supervisor、进程已退出或格式损坏时回退 TCP 与 local-credential', async (t) => {
  const cases = [
    ['supervisor 不符', workerRecord('/tmp/w.sock', { supervisorPid: 1 })],
    ['serverId 不符', workerRecord('/tmp/w.sock', { serverId: 'other' })],
    ['进程已退出', workerRecord('/tmp/w.sock', { pid: await exitedPid() })],
    ['JSON 损坏', '{'],
  ] as const;
  for (const [name, record] of cases) {
    await t.test(name, async (t) => {
      const { home, write } = await fixture(t);
      await write('paseo.pid', supervisor);
      await write('worker-owner-endpoint.json', record);
      await write('local-credential', 'token\n');
      const target = await resolveDaemonTarget(home);
      assert.equal(target.address, supervisor.listen);
      assert.equal(await target.credential(), 'token');
    });
  }
});

test('worker 记录或 supervisor 锁在握手前变化时判定 daemon 已重启', async (t) => {
  const changes = [
    ['worker 重启', 'worker-owner-endpoint.json', workerRecord('/tmp/w.sock', { startedAt: '2026-12-20T00:00:00.000Z' })],
    ['worker 记录撤回', 'worker-owner-endpoint.json', '{'],
    ['supervisor 重启', 'paseo.pid', { ...supervisor, pid: 4343 }],
  ] as const;
  for (const [name, file, value] of changes) {
    await t.test(name, async (t) => {
      const { home, write } = await fixture(t);
      await write('paseo.pid', supervisor);
      await write('worker-owner-endpoint.json', workerRecord('/tmp/w.sock'));
      const target = await resolveDaemonTarget(home);
      assert.equal(target.address, 'unix:///tmp/w.sock');
      await write(file, value);
      await assert.rejects(target.credential(), /Paseo daemon 已重启/);
    });
  }
});
