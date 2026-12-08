import { installedConfig } from '../storage.js';
import { count, id, requireThat, utc } from '../wire/values.js';
import { findStation } from './directory.js';

function pageOptions({ after = 0, limit = 50 } = {}) {
  count(after, 'after', 0);
  count(limit, 'limit', 1, 256);
  return { after, limit };
}

export function pendingPlans(db, station, now, options = {}) {
  utc(now, 'now');
  const { after, limit } = pageOptions(options);
  findStation(installedConfig(db), station);
  const rows = db.prepare(`
    SELECT d.ordinal, d.envelope
    FROM plan_deliveries d
    JOIN plans p ON p.plan_id = d.plan_id
    LEFT JOIN plan_receipts a ON a.plan_delivery = d.ordinal
    LEFT JOIN plan_cancellations c ON c.plan_id = d.plan_id AND c.station = d.station
    WHERE d.station = ? AND d.ordinal > ? AND a.plan_delivery IS NULL
      AND c.plan_id IS NULL
      AND p.issued_at <= ? AND ? < p.effective_at
    ORDER BY d.ordinal LIMIT ?
  `).all(station, after, now, now, limit + 1);
  const page = rows.slice(0, limit);
  return {
    station,
    items: page.map(row => ({ cursor: row.ordinal, envelope: JSON.parse(row.envelope) })),
    next: rows.length > limit ? page.at(-1).ordinal : null
  };
}

export function pendingCancellations(db, station, now, options = {}) {
  utc(now, 'now');
  const { after, limit } = pageOptions(options);
  findStation(installedConfig(db), station);
  const rows = db.prepare(`
    SELECT d.ordinal, c.envelope
    FROM plan_cancellations c
    JOIN plans p ON p.plan_id = c.plan_id
    JOIN plan_deliveries d ON d.plan_id = c.plan_id AND d.station = c.station
    LEFT JOIN plan_receipts a ON a.plan_delivery = d.ordinal
    WHERE c.station = ? AND d.ordinal > ?
      AND (a.plan_delivery IS NULL OR a.state <> 'cancelled')
      AND c.issued_at <= ? AND ? < p.commit_deadline
    ORDER BY d.ordinal LIMIT ?
  `).all(station, after, now, now, limit + 1);
  const page = rows.slice(0, limit);
  return {
    station,
    items: page.map(row => ({ cursor: row.ordinal, envelope: JSON.parse(row.envelope) })),
    next: rows.length > limit ? page.at(-1).ordinal : null
  };
}

export function planStatus(db, planId, now) {
  id(planId, 'planId');
  utc(now, 'now');
  installedConfig(db);
  const plan = db.prepare('SELECT * FROM plans WHERE plan_id = ?').get(planId);
  requireThat(plan, 'unknown_plan', `No plan ${planId}`);
  const rows = db.prepare(`
    SELECT d.station, p.effective_at, a.state AS receipt_state, a.observed_at, a.received_at,
      c.plan_id AS cancelled_plan
    FROM plan_deliveries d
    JOIN plans p ON p.plan_id = d.plan_id
    LEFT JOIN plan_receipts a ON a.plan_delivery = d.ordinal
    LEFT JOIN plan_cancellations c ON c.plan_id = d.plan_id AND c.station = d.station
    WHERE d.plan_id = ? ORDER BY d.station
  `).all(planId);
  const counts = { awaiting: 0, prepared: 0, cancelled: 0, activated: 0, neutral: 0 };
  const stations = rows.map(row => {
    let entry;
    if (row.receipt_state === 'cancelled' || (row.cancelled_plan && row.receipt_state !== 'activated')) {
      entry = {
        station: row.station, state: 'cancelled',
        observedAt: row.observed_at ?? null, receivedAt: row.received_at ?? null
      };
    } else if (row.receipt_state === 'activated') {
      entry = { station: row.station, state: 'activated', observedAt: row.observed_at, receivedAt: row.received_at };
    } else if (row.receipt_state === 'prepared') {
      entry = { station: row.station, state: 'prepared', observedAt: row.observed_at, receivedAt: row.received_at };
    } else {
      entry = {
        station: row.station,
        state: now >= row.effective_at ? 'neutral' : 'awaiting',
        observedAt: null, receivedAt: null
      };
    }
    counts[entry.state] += 1;
    return entry;
  });
  return {
    planId,
    topic: plan.topic,
    action: plan.action,
    commitDeadline: plan.commit_deadline,
    effectiveAt: plan.effective_at,
    expiresAt: plan.expires_at,
    counts,
    stations
  };
}
