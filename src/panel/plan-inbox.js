import { write, installedConfig } from '../storage.js';
import {
  assertCancellationWindow,
  assertPlanWindow,
  readCancellationEnvelope,
  readPlanEnvelope,
  WIRE_VERSION
} from '../wire/messages.js';
import { fingerprint, signBody, signer, verifySigned } from '../wire/signing.js';
import { requireThat, utc } from '../wire/values.js';
import { advanceClock } from './clock.js';

function checkPlanRecipient(envelope, config, context) {
  const { body } = envelope;
  requireThat(body.station === config.station.id && body.segment === config.station.segment,
    'wrong_recipient', 'Envelope is addressed to a different station or segment');
  const issuer = config.issuers.find(item => item.id === body.issuer);
  requireThat(issuer, 'untrusted_issuer', 'The panel has no pinned key for the issuer');
  verifySigned(context, envelope, issuer.publicKey);
}

function planReceipt(body, digest, now, state, key) {
  return signBody('plan-receipt', {
    version: WIRE_VERSION,
    station: body.station,
    topic: body.topic,
    planId: body.planId,
    planDigest: digest,
    observedAt: now,
    state,
    commitDeadline: body.commitDeadline,
    effectiveAt: body.effectiveAt
  }, key);
}

export function receivePlan(db, input, privateKey, now) {
  utc(now, 'now');
  const envelope = readPlanEnvelope(input);
  const { body } = envelope;
  const config = installedConfig(db);
  checkPlanRecipient(envelope, config, 'plan');
  const key = signer(privateKey, config.station.publicKey);
  const digest = fingerprint(envelope);
  return write(db, () => {
    const replay = db.prepare('SELECT receipt FROM plan_observations WHERE plan_digest = ?').get(digest);
    if (replay) {
      return { receipt: JSON.parse(replay.receipt), replayed: true };
    }
    const other = db.prepare('SELECT plan_digest FROM plans WHERE plan_id = ?')
      .get(body.planId);
    requireThat(!other, 'plan_conflict', 'This plan id is bound to different content');
    advanceClock(db, now);
    assertPlanWindow(body, now);
    const tombstone = db.prepare('SELECT receipt FROM plan_cancellations WHERE plan_digest = ?').get(digest);
    if (tombstone) {
      return { receipt: JSON.parse(tombstone.receipt), replayed: true };
    }
    const receipt = planReceipt(body, digest, now, 'prepared', key);
    db.prepare(`
      INSERT INTO plans VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(digest, body.planId, body.topic, body.issuer, body.audience.kind, body.audience.id,
      body.issuedAt, body.commitDeadline, body.effectiveAt, body.expiresAt, body.action,
      body.notice && JSON.stringify(body.notice), JSON.stringify(envelope));
    db.prepare('INSERT INTO plan_observations VALUES (?, ?, ?, ?)').run(
      digest, 'prepared', now, JSON.stringify(receipt)
    );
    return { receipt, replayed: false };
  });
}

export function receiveCancellation(db, input, privateKey, now) {
  utc(now, 'now');
  const envelope = readCancellationEnvelope(input);
  const { body } = envelope;
  const config = installedConfig(db);
  checkPlanRecipient(envelope, config, 'cancellation');
  const key = signer(privateKey, config.station.publicKey);
  return write(db, () => {
    const oldCancellation = db.prepare('SELECT receipt FROM plan_cancellations WHERE plan_digest = ?')
      .get(body.planDigest);
    advanceClock(db, now);
    assertCancellationWindow(body, now);
    if (oldCancellation) {
      return { receipt: JSON.parse(oldCancellation.receipt), replayed: true };
    }
    const planRow = db.prepare('SELECT * FROM plans WHERE plan_digest = ?').get(body.planDigest);
    requireThat(!planRow || (planRow.plan_id === body.planId && planRow.topic === body.topic),
      'plan_conflict', 'Cancellation references a plan bound to different content');
    if (planRow) {
      const activated = db.prepare('SELECT 1 FROM activations WHERE plan_digest = ?').get(body.planDigest);
      requireThat(!activated, 'plan_already_effective',
        'An activated plan can no longer be cancelled');
      const observation = db.prepare('SELECT state FROM plan_observations WHERE plan_digest = ?')
        .get(body.planDigest);
      requireThat(observation && observation.state === 'prepared',
        'plan_conflict', 'Cancellation requires a stored prepared plan observation');
    }
    const receipt = planReceipt(body, body.planDigest, now, 'cancelled', key);
    if (planRow) {
      db.prepare('INSERT INTO plan_cancellations VALUES (?, ?, ?, ?, ?, ?)').run(
        body.planDigest, body.planId, body.topic, now, JSON.stringify(receipt), JSON.stringify(envelope)
      );
      db.prepare('UPDATE plan_observations SET state = ?, observed_at = ?, receipt = ? WHERE plan_digest = ?')
        .run('cancelled', now, JSON.stringify(receipt), body.planDigest);
    } else {
      db.prepare('INSERT INTO plan_cancellations VALUES (?, ?, ?, ?, ?, ?)').run(
        body.planDigest, body.planId, body.topic, now, JSON.stringify(receipt), JSON.stringify(envelope)
      );
    }
    return { receipt, replayed: false };
  });
}
