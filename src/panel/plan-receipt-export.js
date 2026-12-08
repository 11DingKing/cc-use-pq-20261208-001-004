import { installedConfig } from '../storage.js';
import { count, id, utc } from '../wire/values.js';

export function exportPlanReceipts(db, { since, before, after = 0, limit = 50, topic = null }) {
  const { station } = installedConfig(db);
  if (since !== undefined) {
    utc(since, 'since');
  }
  if (before !== undefined) {
    utc(before, 'before');
  }
  if (topic !== null) {
    id(topic, 'topic');
  }
  count(after, 'after', 0);
  count(limit, 'limit', 1, 256);
  const start = since ?? null;
  const end = before ?? null;
  const rows = db.prepare(`
    SELECT o.rowid AS cursor, o.observed_at AS at, o.receipt, p.topic
    FROM plan_observations o JOIN plans p ON p.plan_digest = o.plan_digest
    WHERE o.rowid > ? AND (? IS NULL OR o.observed_at >= ?)
      AND (? IS NULL OR o.observed_at < ?) AND (? IS NULL OR p.topic = ?)
    ORDER BY o.observed_at, o.rowid LIMIT ?
  `).all(after, start, start, end, end, topic, topic, limit + 1);
  const page = rows.slice(0, limit);
  return {
    receipts: { station: station.id, items: page.map(row => JSON.parse(row.receipt)) },
    next: rows.length > limit ? page.at(-1).cursor : null
  };
}
