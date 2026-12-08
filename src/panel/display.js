import { installedConfig, write } from '../storage.js';
import { id, utc } from '../wire/values.js';
import { advanceClock } from './clock.js';

const neutralNotice = {
  heading: '指示切换中',
  message: '本通道指示正在交接，请听从现场值守员引导。',
  severity: 'information'
};

function describeHead(row, now, standbyTopics) {
  let state = 'visible';
  if (row.action === 'clear') {
    state = 'cleared';
  } else if (row.expires_at <= now) {
    state = 'expired';
  }
  const standby = standbyTopics.has(row.topic);
  return {
    topic: row.topic,
    sequence: row.sequence,
    issuer: row.issuer,
    digest: row.digest,
    state: standby && state === 'expired' ? 'neutral' : state,
    expiresAt: row.expires_at,
    notice: state === 'visible'
      ? JSON.parse(row.notice)
      : standby && state === 'expired' ? neutralNotice : null
  };
}

function activatedTopicRows(db) {
  const map = new Map();
  for (const row of db.prepare(`
    SELECT p.topic, p.plan_id, p.action, p.notice, p.expires_at, a.activated_at
    FROM activations a JOIN plans p ON p.plan_digest = a.plan_digest
  `).all()) {
    const current = map.get(row.topic);
    if (!current || row.activated_at > current.activated_at) {
      map.set(row.topic, row);
    }
  }
  return map;
}

function pendingNeutralTopics(db, now) {
  const set = new Set();
  const localDue = db.prepare(`
    SELECT p.topic
    FROM plans p
    JOIN plan_observations o ON o.plan_digest = p.plan_digest
    LEFT JOIN activations a ON a.plan_digest = p.plan_digest
    LEFT JOIN plan_cancellations c ON c.plan_digest = p.plan_digest
    WHERE a.plan_digest IS NULL AND c.plan_digest IS NULL
      AND o.state = 'prepared' AND p.effective_at <= ?
  `).all(now);
  for (const row of localDue) {
    set.add(row.topic);
  }
  return set;
}

function describeActivated(row, now) {
  const expired = now >= row.expires_at;
  return {
    topic: row.topic,
    planId: row.plan_id,
    state: row.action === 'clear' ? 'cleared' : expired ? 'expired' : 'visible',
    expiresAt: row.expires_at,
    activatedAt: row.activated_at,
    notice: row.action === 'show' && !expired ? JSON.parse(row.notice) : null
  };
}

export function currentDisplay(db, now, topic) {
  utc(now, 'now');
  const { station } = installedConfig(db);
  if (topic !== undefined) {
    id(topic, 'topic');
  }
  return write(db, () => {
    advanceClock(db, now);
    const heads = topic === undefined
      ? db.prepare('SELECT * FROM heads ORDER BY topic').all()
      : db.prepare('SELECT * FROM heads WHERE topic = ?').all(topic);
    const activated = activatedTopicRows(db);
    const standbyTopics = pendingNeutralTopics(db, now);
    const topics = [];
    const seen = new Set();
    for (const row of heads) {
      if (activated.has(row.topic)) {
        continue;
      }
      topics.push(describeHead(row, now, standbyTopics));
      seen.add(row.topic);
    }
    for (const [name, row] of activated) {
      if (topic === undefined || topic === name) {
        topics.push(describeActivated(row, now));
        seen.add(name);
      }
    }
    for (const name of standbyTopics) {
      if (!seen.has(name) && (topic === undefined || topic === name)) {
        topics.push({
          topic: name,
          state: 'neutral',
          notice: neutralNotice
        });
      }
    }
    topics.sort((left, right) => left.topic < right.topic ? -1 : Number(left.topic > right.topic));
    return { station: station.id, topics };
  });
}
