import { installedConfig, write } from '../storage.js';
import { readPlanReceipt } from '../wire/messages.js';
import { fingerprint, verifySigned } from '../wire/signing.js';
import { requireThat, utc } from '../wire/values.js';
import { findStation } from './directory.js';

function matchingPlanDelivery(db, body) {
  const row = db.prepare(`
    SELECT d.ordinal, d.envelope_digest, p.plan_id, p.commit_deadline, p.effective_at, p.expires_at
    FROM plan_deliveries d JOIN plans p ON p.plan_id = d.plan_id
    WHERE d.station = ? AND p.plan_id = ?
  `).get(body.station, body.planId);
  requireThat(row && row.envelope_digest === body.planDigest,
    'unknown_plan_delivery', 'Receipt does not identify an issued plan envelope for this station');
  return row;
}

export function acceptPlanReceipt(db, document, now) {
  utc(now, 'now');
  const receipt = readPlanReceipt(document);
  const { body } = receipt;
  const station = findStation(installedConfig(db), body.station);
  verifySigned('plan-receipt', receipt, station.publicKey);
  const digest = fingerprint(receipt);
  return write(db, () => {
    const delivery = matchingPlanDelivery(db, body);
    const old = db.prepare('SELECT digest, state, received_at FROM plan_receipts WHERE plan_delivery = ?')
      .get(delivery.ordinal);
    if (old) {
      if (old.digest === digest) {
        return { state: body.state, receivedAt: old.received_at, replayed: true };
      }
      const progression = old.state === 'prepared' && body.state === 'activated';
      requireThat(progression, 'plan_receipt_conflict',
        'A different plan receipt was already recorded for this plan and station');
    }
    requireThat(body.observedAt <= now, 'future_receipt',
      'Observation cannot be later than receipt ingestion');
    requireThat(body.commitDeadline === delivery.commit_deadline
      && body.effectiveAt === delivery.effective_at,
    'plan_receipt_conflict', 'Receipt times do not match the stored plan');
    if (body.state === 'prepared') {
      requireThat(body.observedAt < delivery.effective_at,
        'late_preparation',
        'A preparation observed at or after the effective time cannot back a switch');
    } else if (body.state === 'cancelled') {
      requireThat(body.observedAt <= delivery.commit_deadline,
        'outside_cancel_window', 'A cancellation receipt must be observed by the commit deadline');
      const cancellation = db.prepare(`
        SELECT 1 FROM plan_cancellations WHERE plan_id = ? AND station = ?
      `).get(delivery.plan_id, body.station);
      requireThat(cancellation, 'unknown_cancellation',
        'Cancellation receipt has no matching issued cancellation');
    } else {
      requireThat(body.observedAt >= delivery.effective_at,
        'plan_receipt_conflict', 'An activation receipt cannot predate the effective time');
    }
    if (old) {
      db.prepare(`
        UPDATE plan_receipts SET digest = ?, state = ?, observed_at = ?, received_at = ?, document = ?
        WHERE plan_delivery = ?
      `).run(digest, body.state, body.observedAt, now, JSON.stringify(receipt), delivery.ordinal);
    } else {
      db.prepare('INSERT INTO plan_receipts VALUES (?, ?, ?, ?, ?, ?)').run(
        delivery.ordinal, digest, body.state, body.observedAt, now, JSON.stringify(receipt)
      );
    }
    return { state: body.state, receivedAt: now, replayed: false };
  });
}
