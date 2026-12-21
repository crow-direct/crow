import { amountInTestDollars as money } from './money.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  startLocalWorld,
  startSellerAdapter,
  DEFAULTS,
  makeKeys,
  generatePrivateKey,
  privateKeyToAccount,
} from './crow.mjs';
import { newOrder, inspect, price, fee } from './contract.mjs';
import { serveOrder } from './jobs.mjs';

export const save = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
const quiet = (line) => {
  if (process.env.DEMO_DEBUG === '1') console.error(line);
};

async function readBoth(world, path, pick) {
  const values = await Promise.all(
    world.operators.map(async (url) => {
      const response = await fetch(url + path, { redirect: 'error', signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw Error(path + ' returned ' + response.status);
      return pick(await response.json());
    }),
  );
  assert.equal(values.length, 2);
  assert.deepEqual(values[0], values[1], 'Crow operator views disagree');
  return values[0];
}

export async function deal({ mode, folder, capture, log = console.log }) {
  const { order, template, fingerprint, seal } = newOrder(mode);
  const work = mkdtempSync(join(tmpdir(), 'crow-bench-'));
  const sellerKey = generatePrivateKey();
  const address = privateKeyToAccount(sellerKey).address.toLowerCase();
  const templatePath = join(folder, 'template.json');
  let world, jobs, adapter;
  try {
    save(templatePath, template);
    world = await startLocalWorld();
    const balance = (who) => readBoth(world, '/v1/balances/' + who, (b) => BigInt(b.amount));
    const state = (id) => readBoth(world, '/v1/commitments/' + id, (r) => r.escrowState);
    jobs = await serveOrder(order, async (id) => {
      assert.equal(await state(id), 'Held', 'A funded hold is required before capture');
      log('  Hold confirmed by both local operator views. Reading ' + mode + ' data.');
      const { telemetry, recordedAt } = await capture();
      return seal(telemetry, recordedAt);
    });
    adapter = await startSellerAdapter(
      {
        port: 0,
        template: templatePath,
        sellerApi: jobs.api,
        disclosure: 'public',
        scope: { order: { type: 'string', pattern: '^[0-9a-f]{32}$' } },
        reportSalt: false,
        journal: join(work, 'journal.json'),
        pollMs: 100,
        log: quiet,
        timing: { ...DEFAULTS.timing, deliverWithinSec: 3600 },
      },
      { HOLDBACK_OPERATORS: world.operators.join(','), HOLDBACK_KEY: sellerKey, CROW_RELEASES_URL: 'off' },
    );
    const buyer = await makeKeys(join(work, 'buyer'), {
      operators: world.operators,
      clock: world.now,
      disclosure: 'public',
      log: quiet,
      seller: address,
    });
    const { commitmentId: id } = await buyer.quote(adapter.url + '/quote', { order });
    const offer = await buyer.readOffer(id);
    assert.deepEqual(offer.price, price);
    assert.deepEqual(offer.fees.adjudication, fee);
    assert.deepEqual(offer.fees.operator, { token: 'tUSD', amount: '10000' });
    assert.deepEqual(offer.fees.total, { token: 'tUSD', amount: '6010000' });
    await buyer.testFunds(offer.fees.total.amount);
    await buyer.checkOffer(
      id,
      {
        ...offer,
        seller: address,
        sellerPayoutAddress: address,
        price,
        deliverable: template.deliverable,
        checks: template.checks,
        rubric: template.rubric,
      },
      { timeoutMs: 15000 },
    );
    log('  Checked offer ' + id + ' · ' + money(price.amount) + ' plus fees');
    const before = await balance(address);
    jobs.authorize(id);
    const paid = await buyer.agreeAndFund(id);
    const terms = await readBoth(world, '/v1/commitments/' + id + '/terms', (t) => t);
    save(join(folder, 'terms.json'), terms);
    const stage = () => adapter.deals().find((d) => d.id === id)?.stage;
    for (const end = Date.now() + 45000; !['refused', 'delivered'].includes(stage()); await sleep(100)) {
      if (Date.now() > end) throw Error('Timed out at seller stage ' + stage());
      void jobs.result;
    }
    const candidate = jobs.result;
    const checks = inspect(terms, candidate);
    const delivered = stage() === 'delivered';
    assert.equal(checks.result, delivered ? 'accept' : 'reject');
    const failure = checks.deterministic.filter((c) => !c.passed).map((c) => c.checkId);
    log(
      '  ' +
        (delivered
          ? 'All required checks passed. Encrypted delivery submitted.'
          : 'Seller withheld the candidate (' + failure.join(', ') + '). Advancing the local clock past delivery.'),
    );
    if (!delivered) {
      assert.equal(await state(id), 'Held');
      const advance = Math.ceil((Date.parse(offer.deadlines.deliverBy) - world.now()) / 1000) + 2;
      world.advanceClock(advance);
    }
    const delivery = await buyer.openDelivery(id, { pollMs: 100, timeoutMs: 20000 });
    assert.equal(delivery.outcome, delivered ? 'Released' : 'Refunded');
    assert.equal(await state(id), delivery.outcome);
    const sellerDelta = (await balance(address)) - before;
    assert.equal(sellerDelta, delivered ? BigInt(price.amount) : 0n);
    const returned = await balance(buyer.address);
    assert.equal(returned, delivered ? 0n : BigInt(paid.hold.amount));
    if (delivered) {
      assert.equal(delivery.plaintextSha256, checks.plaintextSha256);
      assert.equal(delivery.work, candidate.toString());
      assert.equal(inspect(terms, Buffer.from(delivery.work)).result, 'accept');
    } else {
      assert.equal(delivery.work, null);
      assert.ok(delivery.receipt.events.some((e) => e.type === 'settlement.reclaimed'));
    }
    writeFileSync(join(folder, delivered ? 'delivery.json' : 'withheld.json'), candidate, { flag: 'wx' });
    const summary = {
      network: 'Crow SimChain',
      mode,
      order,
      fingerprint,
      commitmentId: id,
      outcome: delivery.outcome,
      price,
      hold: paid.hold,
      operatorFee: paid.operatorFee,
      sellerReceived: sellerDelta.toString(),
      buyerReturned: returned.toString(),
      openedByBuyer: delivered,
      checks,
      receipt: delivery.receipt,
    };
    save(join(folder, 'result.json'), summary);
    log('  ' + summary.outcome + ' · seller ' + money(sellerDelta) + ' · buyer recovered ' + money(returned));
    return {
      ...summary,
      telemetry: JSON.parse(candidate).run.telemetry,
      waypoints: template.checks.find((c) => c.id === 'route').waypoints,
    };
  } finally {
    try {
      await adapter?.close();
    } finally {
      try {
        await jobs?.close();
      } finally {
        try {
          await world?.close();
        } finally {
          rmSync(work, { recursive: true, force: true });
        }
      }
    }
  }
}
