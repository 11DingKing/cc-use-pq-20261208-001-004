import { installedConfig, write } from '../storage.js';
import { WIRE_VERSION } from '../wire/messages.js';
import { signBody, signer } from '../wire/signing.js';
import { utc } from '../wire/values.js';
import { advanceClock } from './clock.js';

function activationReceipt(plan, now, key) {
  return signBody('plan-receipt', {
    version: WIRE_VERSION,
    station: plan.station_id,
    topic: plan.topic,
    planId: plan.plan_id,
    planDigest: plan.plan_digest,
    observedAt: now,
    state: 'activated',
    commitDeadline: plan.commit_deadline,
    effectiveAt: plan.effective_at
  }, key);
}

export function activateDuePlans(db, now, privateKey) {
  utc(now, 'now');
  const config = installedConfig(db);
  const key = signer(privateKey, config.station.publicKey);
  return write(db, () => {
    advanceClock(db, now);
    const due = db.prepare(`
      SELECT p.*, o.state AS observed_state
      FROM plans p
      JOIN plan_observations o ON o.plan_digest = p.plan_digest
      LEFT JOIN activations a ON a.plan_digest = p.plan_digest
      LEFT JOIN plan_cancellations c ON c.plan_digest = p.plan_digest
      WHERE a.plan_digest IS NULL AND c.plan_digest IS NULL
        AND o.state = 'prepared' AND p.effective_at <= ?
    `).all(now);
    if (due.length === 0) {
      return [];
    }
    const activated = [];
    for (const plan of due) {
      const receipt = activationReceipt({ ...plan, station_id: config.station.id }, now, key);
      db.prepare('INSERT INTO activations VALUES (?, ?, ?)').run(
        plan.plan_digest, now, JSON.stringify(receipt)
      );
      db.prepare('UPDATE plan_observations SET state = ?, observed_at = ?, receipt = ? WHERE plan_digest = ?')
        .run('activated', now, JSON.stringify(receipt), plan.plan_digest);
      activated.push({ planId: plan.plan_id, receipt });
    }
    return activated;
  });
}

function describePlan(plan, now) {
  const state = plan.activated_at !== null
    ? 'activated'
    : plan.cancelled_at !== null
      ? 'cancelled'
      : now >= plan.effective_at
        ? 'neutral'
        : 'prepared';
  return {
    planId: plan.plan_id,
    topic: plan.topic,
    digest: plan.plan_digest,
    state,
    action: plan.action,
    commitDeadline: plan.commit_deadline,
    effectiveAt: plan.effective_at,
    expiresAt: plan.expires_at,
    observedAt: plan.observed_at,
    activatedAt: plan.activated_at,
    notice: state === 'activated' && plan.action === 'show' ? JSON.parse(plan.notice) : null
  };
}

export function listPlans(db, now) {
  utc(now, 'now');
  const { station } = installedConfig(db);
  const rows = write(db, () => {
    advanceClock(db, now);
    return db.prepare(`
      SELECT p.plan_digest, p.plan_id, p.topic, p.action, p.commit_deadline, p.effective_at,
        p.expires_at, p.notice, o.observed_at, a.activated_at, c.observed_at AS cancelled_at
      FROM plans p
      JOIN plan_observations o ON o.plan_digest = p.plan_digest
      LEFT JOIN activations a ON a.plan_digest = p.plan_digest
      LEFT JOIN plan_cancellations c ON c.plan_digest = p.plan_digest
      ORDER BY p.effective_at, p.plan_id
    `).all();
  });
  return { station: station.id, plans: rows.map(plan => describePlan(plan, now)) };
}
