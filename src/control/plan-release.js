import { write, installedConfig } from '../storage.js';
import {
  assertCancellationWindow,
  parseCancellationDispatch,
  parsePlanDispatch,
  WIRE_VERSION
} from '../wire/messages.js';
import { fingerprint, signBody, signer } from '../wire/signing.js';
import { requireThat, utc } from '../wire/values.js';
import { resolveAudience } from './directory.js';

function topicScope(db, command) {
  const topic = db.prepare('SELECT * FROM topics WHERE topic = ?').get(command.topic);
  requireThat(topic, 'unknown_topic', 'A planned switch needs an existing topic with a current notice');
  requireThat(topic.issuer === command.issuer && topic.audience_kind === command.audience.kind
    && topic.audience_id === command.audience.id,
  'topic_scope_conflict', 'The plan must keep the topic issuer and audience');
  return topic;
}

function previousPlanRequest(db, requestId, digest) {
  const row = db.prepare('SELECT plan_id, request_digest FROM plans WHERE request_id = ?').get(requestId);
  if (!row) {
    return null;
  }
  requireThat(row.request_digest === digest, 'request_conflict',
    `Request ${requestId} is already bound to different content`);
  const { recipients } = db.prepare(
    'SELECT count(*) AS recipients FROM plan_deliveries WHERE plan_id = ?'
  ).get(row.plan_id);
  return { planId: row.plan_id, recipients, replayed: true };
}

export function publishPlan(db, value, privateKey, now) {
  const command = parsePlanDispatch(value);
  utc(now, 'now');
  const directory = installedConfig(db);
  const target = resolveAudience(directory, command.issuer, command.audience);
  const key = signer(privateKey, target.issuer.publicKey);
  const digest = fingerprint(command);
  return write(db, () => {
    const existing = previousPlanRequest(db, command.requestId, digest);
    if (existing) {
      return existing;
    }
    topicScope(db, command);
    requireThat(now >= command.issuedAt && now < command.commitDeadline,
      'outside_plan_window', 'A plan must be published before its commit deadline');
    requireThat(!db.prepare('SELECT 1 FROM plans WHERE plan_id = ?').get(command.planId),
      'plan_conflict', `Plan ${command.planId} already exists`);
    db.prepare(`
      INSERT INTO plans VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(command.planId, command.requestId, digest, command.topic, command.issuer,
      command.audience.kind, command.audience.id, command.issuedAt, command.commitDeadline,
      command.effectiveAt, command.expiresAt, command.action);
    const insert = db.prepare(`
      INSERT INTO plan_deliveries(plan_id, station, envelope_digest, envelope) VALUES (?, ?, ?, ?)
    `);
    for (const station of target.stations) {
      const envelope = signBody('plan', {
        version: WIRE_VERSION,
        planId: command.planId,
        issuer: command.issuer,
        audience: command.audience,
        station: station.id,
        segment: target.segment,
        topic: command.topic,
        issuedAt: command.issuedAt,
        commitDeadline: command.commitDeadline,
        effectiveAt: command.effectiveAt,
        expiresAt: command.expiresAt,
        action: command.action,
        notice: command.notice
      }, key);
      insert.run(command.planId, station.id, fingerprint(envelope), JSON.stringify(envelope));
    }
    return { planId: command.planId, recipients: target.stations.length, replayed: false };
  });
}

function loadPlan(db, command) {
  const plan = db.prepare('SELECT * FROM plans WHERE plan_id = ?').get(command.planId);
  requireThat(plan, 'unknown_plan', `No plan ${command.planId}`);
  requireThat(plan.topic === command.topic && plan.issuer === command.issuer
    && plan.audience_kind === command.audience.kind && plan.audience_id === command.audience.id,
  'plan_scope_conflict', 'The cancellation does not match the plan scope');
  return plan;
}

export function publishCancellation(db, value, privateKey, now) {
  const command = parseCancellationDispatch(value);
  utc(now, 'now');
  const directory = installedConfig(db);
  const target = resolveAudience(directory, command.issuer, command.audience);
  const key = signer(privateKey, target.issuer.publicKey);
  const digest = fingerprint(command);
  return write(db, () => {
    const plan = loadPlan(db, command);
    const priorCancellation = db.prepare(
      'SELECT request_digest FROM plan_cancellations WHERE request_id = ? LIMIT 1'
    ).get(command.requestId);
    const priorPlanRequest = db.prepare('SELECT 1 FROM plans WHERE request_id = ?').get(command.requestId);
    requireThat(!priorPlanRequest, 'request_conflict',
      `Request ${command.requestId} is already bound to different content`);
    if (priorCancellation) {
      requireThat(priorCancellation.request_digest === digest, 'request_conflict',
        `Request ${command.requestId} is already bound to different content`);
      const { recipients } = db.prepare(
        'SELECT count(*) AS recipients FROM plan_cancellations WHERE plan_id = ?'
      ).get(command.planId);
      return { planId: command.planId, recipients, replayed: true };
    }
    requireThat(command.issuedAt >= plan.issued_at && command.issuedAt < plan.commit_deadline,
      'outside_cancel_window', 'A cancellation must be issued before the commit deadline');
    assertCancellationWindow(
      { issuedAt: command.issuedAt, commitDeadline: plan.commit_deadline, effectiveAt: plan.effective_at },
      now
    );
    const deliveries = db.prepare(
      'SELECT station, envelope_digest FROM plan_deliveries WHERE plan_id = ? ORDER BY station'
    ).all(command.planId);
    const insert = db.prepare(`
      INSERT INTO plan_cancellations VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const delivery of deliveries) {
      const station = target.stations.find(item => item.id === delivery.station);
      requireThat(station, 'plan_scope_conflict', 'Plan recipients do not match the cancellation audience');
      const envelope = signBody('cancellation', {
        version: WIRE_VERSION,
        planId: command.planId,
        issuer: command.issuer,
        audience: command.audience,
        station: delivery.station,
        segment: target.segment,
        topic: command.topic,
        issuedAt: command.issuedAt,
        commitDeadline: plan.commit_deadline,
        effectiveAt: plan.effective_at,
        planDigest: delivery.envelope_digest
      }, key);
      insert.run(command.planId, delivery.station, command.requestId, digest,
        fingerprint(envelope), JSON.stringify(envelope), command.issuedAt);
    }
    return { planId: command.planId, recipients: deliveries.length, replayed: false };
  });
}
