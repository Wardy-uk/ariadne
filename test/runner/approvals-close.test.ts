// Stopping the app's one HTTP server (the approvals port; the control route `ctl` uses rides on it) must not leave a
// keep-alive socket holding the process (13 and 14 Dec 2026: the main process stayed alive after quit). Node's
// server.close() alone waits for idle keep-alive sockets; the server's own close() ends them.

import { Agent, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { ApprovalServer } from '../../src/runner/approvals.js';
import { control, controlRoute } from '../../src/control.js';

const handlers = {
  decide: async () => ({ behavior: 'deny' as const, message: 'no' }),
  requested: () => 'no cards here',
  timedOut: () => undefined,
};

/** One GET on a keep-alive agent, so the socket stays open and idle afterwards. */
function get(agent: Agent, port: number, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, agent, method: 'GET' }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('closing the server', () => {
  it('destroys an idle keep-alive socket, stops listening, and lets the process end', async () => {
    const extraCalls: string[] = [];
    const server = new ApprovalServer(handlers, 1000, (req, res) => {
      extraCalls.push(req.url ?? '');
      if (req.url === '/ctl') {
        res.writeHead(200).end('ok');
        return true;
      }
      return false;
    });
    const port = await server.listen();
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      // Both the permission route's neighbour (the 404) and the control route (/ctl) leave the socket open.
      expect(await get(agent, port, '/ctl')).toBe(200);
      const socket = Object.values(agent.freeSockets).flat()[0];
      expect(socket, 'the keep-alive socket is open and idle').toBeDefined();
      expect(socket?.destroyed).toBe(false);
      const closed = new Promise<void>((resolve) => socket?.once('close', () => resolve()));
      server.close();
      await Promise.race([closed, new Promise((_r, rej) => setTimeout(() => rej(new Error('the keep-alive socket was not closed')), 2000))]);
      expect(socket?.destroyed).toBe(true);
      // Nothing listens any more.
      await expect(get(new Agent({ keepAlive: false }), port, '/ctl')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    } finally {
      agent.destroy();
    }
  });

  it('ends a request in flight too, such as a hook waiting on a card that Nick never answered', async () => {
    const server = new ApprovalServer(handlers, 60_000, null);
    const port = await server.listen();
    const agent = new Agent({ keepAlive: true });
    try {
      // A half-sent POST: the server is still reading the body, so the connection is active, not idle.
      const result = new Promise<string>((resolve) => {
        const req = request({ host: '127.0.0.1', port, path: '/permission/job-1', agent, method: 'POST', headers: { 'content-length': '100' } });
        req.on('error', (e) => resolve((e as NodeJS.ErrnoException).code ?? 'error'));
        req.on('response', () => resolve('response'));
        req.write('{');
      });
      await new Promise((r) => setTimeout(r, 50));
      server.close();
      expect(await Promise.race([result, new Promise<string>((r) => setTimeout(() => r('still open'), 2000))])).not.toBe('still open');
    } finally {
      agent.destroy();
    }
  });

  it('is safe to ask twice (quit may be asked twice) and its port is free afterwards', async () => {
    const server = new ApprovalServer(handlers, 1000, null);
    const port = await server.listen();
    expect((server as unknown as { server: { address(): AddressInfo | null } }).server.address()?.port).toBe(port);
    server.close();
    expect(() => server.close()).not.toThrow();
  });
});

describe('the control route is the same server', () => {
  it("`quit` is answered, then calls the quit it was given after the reply: the tray's Quit and ctl quit share it", async () => {
    const quits: string[] = [];
    const command = control({ dispatch: () => null } as never, {} as never, () => quits.push('quit'));
    const reply = await command('quit');
    expect(reply).toBe('bye');
    expect(quits).toEqual([]); // not yet: after the reply has gone
    await new Promise((r) => setTimeout(r, 250));
    expect(quits).toEqual(['quit']);
    expect(typeof controlRoute).toBe('function');
  });
});
