import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pendingCancellations, pendingPlans, planStatus } from '../src/control/plan-delivery.js';
import { acceptPlanReceipt } from '../src/control/plan-receipts.js';
import { acceptPlanReceiptBatch } from '../src/control/plan-reconcile.js';
import { publishCancellation, publishPlan } from '../src/control/plan-release.js';
import { activateDuePlans, listPlans } from '../src/panel/activation.js';
import { currentDisplay } from '../src/panel/display.js';
import { receiveCancellation, receivePlan } from '../src/panel/plan-inbox.js';
import { receiveCancellationsPage, receivePlansPage } from '../src/panel/plan-page.js';
import { exportPlanReceipts } from '../src/panel/plan-receipt-export.js';
import { receiveEnvelope } from '../src/panel/inbox.js';
import { fingerprint } from '../src/wire/signing.js';
import { at, code, emit, queued, setup, signed } from './support.js';

const planCommand = (overrides = {}) => ({
  requestId: 'plan-request',
  planId: 'switch-plan',
  issuer: 'desk',
  audience: { kind: 'segment', id: 'hill' },
  topic: 'detour',
  issuedAt: at(0),
  commitDeadline: at(10),
  effectiveAt: at(20),
  expiresAt: at(40),
  action: 'show',
  notice: { heading: '改道东侧', message: '双入口切换，请走东侧通道。', severity: 'caution' },
  ...overrides
});

function seedTopic(ctx) {
  emit(ctx, { expiresAt: at(20) });
  const [alphaEnv] = queued(ctx);
  const [betaEnv] = queued(ctx, 'beta');
  receiveEnvelope(ctx.panel('alpha'), alphaEnv, ctx.keys.alpha.privateKey, at(1));
  receiveEnvelope(ctx.panel('beta'), betaEnv, ctx.keys.beta.privateKey, at(1));
}

function publishSwitch(ctx, overrides = {}, now = at(2)) {
  const command = planCommand(overrides);
  return publishPlan(ctx.control, command, ctx.keys[command.issuer].privateKey, now);
}

const cancelCommand = () => ({
  requestId: 'cancel-request', planId: 'switch-plan', issuer: 'desk',
  audience: { kind: 'segment', id: 'hill' }, topic: 'detour', issuedAt: at(5)
});

test('预约计划在生效前只形成准备，不改变屏端前沿', t => {
  const ctx = setup(t);
  seedTopic(ctx);
  assert.deepEqual(publishSwitch(ctx), { planId: 'switch-plan', recipients: 2, replayed: false });
  const north = ctx.panel('alpha');
  const alphaPage = pendingPlans(ctx.control, 'alpha', at(3));
  assert.equal(alphaPage.items.length, 1);
  const { receipt, replayed } = receivePlan(north, alphaPage.items[0].envelope, ctx.keys.alpha.privateKey, at(4));
  assert.equal(replayed, false);
  assert.equal(receipt.body.state, 'prepared');
  const replay = receivePlan(north, alphaPage.items[0].envelope, ctx.keys.alpha.privateKey, at(5));
  assert.deepEqual(replay.receipt, receipt);
  assert.equal(replay.replayed, true);
  assert.equal(currentDisplay(north, at(6)).topics[0].sequence, 1);
  assert.equal(listPlans(north, at(6)).plans[0].state, 'prepared');
  const imported = acceptPlanReceipt(ctx.control, receipt, at(8));
  assert.deepEqual(imported, { state: 'prepared', receivedAt: at(8), replayed: false });
  assert.deepEqual(pendingPlans(ctx.control, 'alpha', at(7)).items, []);
  assert.equal(planStatus(ctx.control, 'switch-plan', at(9)).stations[0].state, 'prepared');
});

test('截止前取消的计划永不激活，屏端重启后仍保留取消并继续旧指示', t => {
  const ctx = setup(t, { durable: true });
  emit(ctx, { expiresAt: at(30) });
  receiveEnvelope(ctx.panel('alpha'), queued(ctx)[0], ctx.keys.alpha.privateKey, at(1));
  publishSwitch(ctx);
  let north = ctx.panel('alpha');
  const key = ctx.keys.alpha.privateKey;
  const plan = pendingPlans(ctx.control, 'alpha', at(3)).items[0].envelope;
  receivePlan(north, plan, key, at(4));
  assert.deepEqual(publishCancellation(ctx.control, cancelCommand(), ctx.keys.desk.privateKey, at(5)),
    { planId: 'switch-plan', recipients: 2, replayed: false });
  const cancellation = pendingCancellations(ctx.control, 'alpha', at(6)).items[0].envelope;
  const cancelled = receiveCancellation(north, cancellation, key, at(7));
  assert.equal(cancelled.receipt.body.state, 'cancelled');
  assert.deepEqual(receiveCancellation(north, cancellation, key, at(8)),
    { ...cancelled, replayed: true });
  ctx.close(north);
  north = ctx.panel('alpha');
  assert.deepEqual(activateDuePlans(north, at(21), key), []);
  assert.equal(listPlans(north, at(21)).plans[0].state, 'cancelled');
  const cancelledDisplay = currentDisplay(north, at(21)).topics[0];
  assert.equal(cancelledDisplay.state, 'visible');
  assert.equal(cancelledDisplay.sequence, 1);
  acceptPlanReceipt(ctx.control, cancelled.receipt, at(9));
  const status = planStatus(ctx.control, 'switch-plan', at(21));
  assert.equal(status.stations.find(item => item.station === 'alpha').state, 'cancelled');
});

test('生效时刻有依据的屏切入新指示，无依据的屏显示中性提示', t => {
  const ctx = setup(t);
  seedTopic(ctx);
  publishSwitch(ctx);
  const north = ctx.panel('alpha');
  const south = ctx.panel('beta');
  const plan = pendingPlans(ctx.control, 'alpha', at(3)).items[0].envelope;
  const prepared = receivePlan(north, plan, ctx.keys.alpha.privateKey, at(4));
  assert.deepEqual(activateDuePlans(north, at(19), ctx.keys.alpha.privateKey), []);
  const switched = activateDuePlans(north, at(20), ctx.keys.alpha.privateKey);
  assert.equal(switched[0].receipt.body.state, 'activated');
  assert.equal(switched[0].receipt.body.observedAt, at(20));
  const northDisplay = currentDisplay(north, at(20));
  assert.equal(northDisplay.topics[0].notice.heading, '改道东侧');
  assert.equal(listPlans(north, at(20)).plans[0].state, 'activated');
  const southDisplay = currentDisplay(south, at(20));
  assert.equal(southDisplay.topics[0].state, 'expired');
  assert.equal(southDisplay.topics[0].notice, null);
  assert.deepEqual(planStatus(ctx.control, 'switch-plan', at(20)).counts,
    { awaiting: 0, prepared: 0, cancelled: 0, activated: 0, neutral: 2 });
  acceptPlanReceipt(ctx.control, switched[0].receipt, at(22));
  const after = planStatus(ctx.control, 'switch-plan', at(23));
  assert.deepEqual(after.stations.map(item => [item.station, item.state]),
    [['alpha', 'activated'], ['beta', 'neutral']]);
});

test('收到计划但生效时刻依据不足的屏显示中性提示', t => {
  const ctx = setup(t);
  seedTopic(ctx);
  publishSwitch(ctx);
  const north = ctx.panel('alpha');
  const key = ctx.keys.alpha.privateKey;
  const plan = pendingPlans(ctx.control, 'alpha', at(3)).items[0].envelope;
  receivePlan(north, plan, key, at(4));
  ctx.control.prepare('DELETE FROM plan_deliveries WHERE station = ?').run('alpha');
  const display = currentDisplay(north, at(20));
  assert.equal(display.topics[0].state, 'neutral');
  assert.equal(display.topics[0].notice.severity, 'information');
  assert.equal(listPlans(north, at(20)).plans[0].state, 'neutral');
});

test('生效时刻之后迟到的计划包不能补办生效，迟到准备收据被拒绝', t => {
  const ctx = setup(t);
  seedTopic(ctx);
  publishSwitch(ctx);
  const south = ctx.panel('beta');
  const plan = pendingPlans(ctx.control, 'beta', at(3)).items[0].envelope;
  assert.throws(() => receivePlan(south, plan, ctx.keys.beta.privateKey, at(20)),
    code('outside_plan_window'));
  assert.deepEqual(listPlans(south, at(21)).plans, []);
  const fakePrepared = signed('plan-receipt', {
    version: 1, station: 'beta', topic: 'detour', planId: 'switch-plan',
    planDigest: fingerprint(plan), observedAt: at(20),
    state: 'prepared', commitDeadline: at(10), effectiveAt: at(20)
  }, ctx.keys.beta);
  assert.throws(() => acceptPlanReceipt(ctx.control, fakePrepared, at(21)), code('late_preparation'));
  const laterStill = signed('plan-receipt', {
    version: 1, station: 'beta', topic: 'detour', planId: 'switch-plan',
    planDigest: fingerprint(plan), observedAt: at(24),
    state: 'prepared', commitDeadline: at(10), effectiveAt: at(20)
  }, ctx.keys.beta);
  assert.throws(() => acceptPlanReceipt(ctx.control, laterStill, at(25)), code('late_preparation'));
  const status = planStatus(ctx.control, 'switch-plan', at(22));
  assert.equal(status.stations.find(item => item.station === 'beta').state, 'neutral');
});

test('截止后拒绝取消，取消先于计划到达时后到计划只取回取消收据', t => {
  const ctx = setup(t);
  seedTopic(ctx);
  publishSwitch(ctx);
  const north = ctx.panel('alpha');
  const key = ctx.keys.alpha.privateKey;
  const plan = pendingPlans(ctx.control, 'alpha', at(3)).items[0].envelope;
  publishCancellation(ctx.control, cancelCommand(), ctx.keys.desk.privateKey, at(5));
  const cancellation = pendingCancellations(ctx.control, 'alpha', at(6)).items[0].envelope;
  receiveCancellation(north, cancellation, key, at(7));
  const latePlanArrival = receivePlan(north, plan, key, at(8));
  assert.equal(latePlanArrival.receipt.body.state, 'cancelled');
  assert.equal(latePlanArrival.replayed, true);
  assert.throws(() => receiveCancellation(north, cancellation, key, at(12)),
    code('outside_cancel_window'));
  assert.throws(() => publishCancellation(ctx.control, {
    ...cancelCommand(), requestId: 'late-cancel', issuedAt: at(10)
  }, ctx.keys.desk.privateKey, at(10)), code('outside_cancel_window'));
  assert.deepEqual(listPlans(north, at(20)).plans, []);
});

test('预约校验：时间次序、主题归属、授权与重复标识', t => {
  const ctx = setup(t);
  seedTopic(ctx);
  assert.throws(() => publishSwitch(ctx, { effectiveAt: at(40), expiresAt: at(35) }),
    code('invalid_input'));
  assert.throws(() => publishSwitch(ctx, { topic: 'unknown-topic' }), code('unknown_topic'));
  assert.throws(() => publishSwitch(ctx, { issuer: 'other' }), code('topic_scope_conflict'));
  publishSwitch(ctx);
  assert.throws(() => publishSwitch(ctx, { requestId: 'plan-request', action: 'clear', notice: null }),
    code('request_conflict'));
  assert.throws(() => publishSwitch(ctx, { planId: 'switch-plan', requestId: 'second-plan-request' }),
    code('plan_conflict'));
  assert.deepEqual(publishSwitch(ctx, {}, at(3)),
    { planId: 'switch-plan', recipients: 2, replayed: true });
  assert.throws(() => publishPlan(ctx.control, planCommand({ requestId: 'late-plan' }),
    ctx.keys.desk.privateKey, at(10)), code('outside_plan_window'));
});

test('激活收据只能由生效时刻之后产生，批次归账隔离迟到与伪造项', t => {
  const ctx = setup(t);
  seedTopic(ctx);
  publishSwitch(ctx);
  const north = ctx.panel('alpha');
  const key = ctx.keys.alpha.privateKey;
  const plan = pendingPlans(ctx.control, 'alpha', at(3)).items[0].envelope;
  const prepared = receivePlan(north, plan, key, at(4));
  const early = signed('plan-receipt',
    { ...prepared.receipt.body, state: 'activated', observedAt: at(19) }, ctx.keys.alpha);
  assert.throws(() => acceptPlanReceipt(ctx.control, early, at(19)), code('plan_receipt_conflict'));
  acceptPlanReceipt(ctx.control, prepared.receipt, at(8));
  const switched = activateDuePlans(north, at(20), key)[0].receipt;
  const wrongStation = signed('plan-receipt', switched.body, ctx.keys.beta);
  const batch = acceptPlanReceiptBatch(ctx.control, {
    station: 'alpha', items: [wrongStation, switched, prepared.receipt]
  }, at(21));
  assert.deepEqual(batch.rejected.map(item => [item.index, item.code]),
    [[0, 'invalid_signature'], [2, 'plan_receipt_conflict']]);
  assert.deepEqual(batch.accepted.map(item => [item.index, item.state]), [[1, 'activated']]);
  assert.deepEqual(acceptPlanReceipt(ctx.control, switched, at(24)),
    { state: 'activated', receivedAt: at(21), replayed: true });
});

test('计划收据按观察顺序导出，重启后准备结果可恢复并按时激活', t => {
  const ctx = setup(t, { durable: true });
  seedTopic(ctx);
  publishSwitch(ctx);
  let north = ctx.panel('alpha');
  const key = ctx.keys.alpha.privateKey;
  const plan = pendingPlans(ctx.control, 'alpha', at(3)).items[0].envelope;
  receivePlan(north, plan, key, at(4));
  ctx.close(north);
  north = ctx.panel('alpha');
  assert.equal(listPlans(north, at(5)).plans[0].state, 'prepared');
  const switched = activateDuePlans(north, at(20), key);
  assert.equal(switched[0].receipt.body.state, 'activated');
  const exports = exportPlanReceipts(north, { since: at(0), limit: 10 });
  assert.deepEqual(exports.receipts.items.map(item => item.body.state), ['activated']);
  ctx.close(north);
  north = ctx.panel('alpha');
  assert.equal(currentDisplay(north, at(21)).topics[0].state, 'visible');
  assert.equal(currentDisplay(north, at(21)).topics[0].notice.heading, '改道东侧');
});

test('预约页面接收隔离篡改项，激活幂等且重复激活不产生新收据', t => {
  const ctx = setup(t);
  seedTopic(ctx);
  publishSwitch(ctx);
  const north = ctx.panel('alpha');
  const key = ctx.keys.alpha.privateKey;
  const page = pendingPlans(ctx.control, 'alpha', at(3));
  const tampered = structuredClone(page);
  tampered.items[0].envelope.body.notice.heading = '未签发的切换';
  const result = receivePlansPage(north, tampered, key, at(4));
  assert.deepEqual(result.rejected.map(item => item.code), ['invalid_signature']);
  assert.deepEqual(result.receipts.items, []);
  const valid = receivePlansPage(north, page, key, at(5));
  assert.equal(valid.receipts.items[0].body.state, 'prepared');
  const first = activateDuePlans(north, at(20), key);
  assert.equal(first.length, 1);
  assert.deepEqual(activateDuePlans(north, at(21), key), []);
  assert.equal(listPlans(north, at(21)).plans[0].state, 'activated');
});

test('取消页面接收在截止前生效，截止后队列不再提供', t => {
  const ctx = setup(t);
  seedTopic(ctx);
  publishSwitch(ctx);
  const north = ctx.panel('alpha');
  const key = ctx.keys.alpha.privateKey;
  receivePlan(north, pendingPlans(ctx.control, 'alpha', at(3)).items[0].envelope, key, at(4));
  publishCancellation(ctx.control, cancelCommand(), ctx.keys.desk.privateKey, at(5));
  const page = pendingCancellations(ctx.control, 'alpha', at(6));
  const result = receiveCancellationsPage(north, page, key, at(7));
  assert.equal(result.receipts.items[0].body.state, 'cancelled');
  assert.deepEqual(pendingCancellations(ctx.control, 'alpha', at(11)).items, []);
  assert.equal(listPlans(north, at(20)).plans[0].state, 'cancelled');
});

test('清屏类预约激活后主题呈现 cleared，到期后仍保持清屏', t => {
  const ctx = setup(t);
  seedTopic(ctx);
  publishSwitch(ctx, { action: 'clear', notice: null, expiresAt: at(30) });
  const north = ctx.panel('alpha');
  const key = ctx.keys.alpha.privateKey;
  receivePlan(north, pendingPlans(ctx.control, 'alpha', at(3)).items[0].envelope, key, at(4));
  activateDuePlans(north, at(20), key);
  const at20 = currentDisplay(north, at(20));
  assert.equal(at20.topics[0].state, 'cleared');
  assert.equal(at20.topics[0].notice, null);
  const at31 = currentDisplay(north, at(31));
  assert.equal(at31.topics[0].state, 'cleared');
});

test('预约收据导出支持主题过滤与游标分页', t => {
  const ctx = setup(t);
  seedTopic(ctx);
  publishSwitch(ctx);
  const north = ctx.panel('alpha');
  const key = ctx.keys.alpha.privateKey;
  receivePlan(north, pendingPlans(ctx.control, 'alpha', at(3)).items[0].envelope, key, at(4));
  activateDuePlans(north, at(20), key);
  const filtered = exportPlanReceipts(north, { topic: 'other-topic' });
  assert.deepEqual(filtered.receipts.items, []);
  const firstPage = exportPlanReceipts(north, { limit: 1 });
  assert.equal(firstPage.receipts.items[0].body.state, 'activated');
  assert.equal(firstPage.next, null);
});
