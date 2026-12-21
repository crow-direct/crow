import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { price } from './contract.mjs';

export async function serveOrder(order, record) {
  const prefix = '/' + randomBytes(24).toString('hex');
  let authorized, startedWith, pending, result, failure;
  const server = createServer(async (req, res) => {
    const reply = (code, body) =>
      res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    try {
      if (req.method === 'GET' && req.url === prefix + '/jobs/' + order + '/result' && pending) {
        if (failure) return reply(500, { error: 'capture failed' });
        if (!result) return reply(202, { state: 'running' });
        return res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(result);
      }
      if (req.method !== 'POST' || ![prefix + '/quote', prefix + '/jobs'].includes(req.url)) return reply(404, {});
      let input = '';
      for await (const chunk of req) {
        input += chunk;
        if (input.length > 4096) return reply(413, {});
      }
      if (
        req.url === prefix + '/jobs' &&
        startedWith !== undefined &&
        req.headers['idempotency-key'] === authorized &&
        input !== startedWith
      )
        return reply(409, {});
      const { scope, quoteId, commitmentId } = JSON.parse(input);
      if (scope?.order !== order) return reply(409, {});
      if (req.url === prefix + '/quote') return reply(200, { quoteId: order, price });
      if (
        !authorized ||
        authorized !== commitmentId ||
        req.headers['idempotency-key'] !== authorized ||
        quoteId !== order
      ) {
        return reply(403, {});
      }
      startedWith = input;
      pending ??= Promise.resolve()
        .then(() => record(commitmentId))
        .then(
          (bytes) => {
            result = bytes;
          },
          (err) => {
            failure = err;
          },
        );
      return reply(200, { jobId: order });
    } catch {
      return reply(400, {});
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port + prefix;
  return {
    api: { quote: base + '/quote', start: base + '/jobs', result: base + '/jobs/{jobId}/result' },
    authorize(id) {
      if (authorized || !/^0x[0-9a-f]{64}$/.test(id)) throw Error('Expected a single commitment');
      authorized = id;
    },
    get result() {
      if (failure) throw failure;
      return result;
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await pending;
    },
  };
}
