import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const scenario = JSON.parse(readFileSync(new URL('../fixtures/scenario.json', import.meta.url), 'utf8'));
const cli = new URL('../src/cli.js', import.meta.url);
const root = mkdtempSync(join(tmpdir(), 'corridor-acceptance-'));
const time = minute => `2026-12-08T09:${String(minute).padStart(2, '0')}:00.000Z`;

function run(command, ...arguments_) {
  const result = spawnSync(process.execPath, [cli.pathname, command, ...arguments_], { encoding: 'utf8' });
  if (result.error) {
    throw result.error;
  }
  assert.equal(result.status, 0, `${command}: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

function file(name, content) {
  const path = join(root, name + '.json');
  writeFileSync(path, JSON.stringify(content));
  return path;
}

function identity(id) {
  const dir = join(root, id);
  const publicPath = join(dir, 'public.json');
  const privatePath = join(dir, 'private.pkcs8');
  if (existsSync(privatePath)) {
    const { publicKey } = JSON.parse(readFileSync(publicPath, 'utf8'));
    return { id, publicKey, secret: privatePath };
  }
  const paths = run('key-create', '--directory', dir);
  const { publicKey } = JSON.parse(readFileSync(paths.publicPath, 'utf8'));
  return { id, publicKey, secret: paths.privatePath };
}

function demo() {
  const stationKeys = new Map();
  const segments = scenario.segments.map(segment => ({
    id: segment.id,
    stations: segment.stations.map(id => {
      const station = identity(id);
      stationKeys.set(id, station.secret);
      return { id, publicKey: station.publicKey };
    })
  }));
  const source = identity(scenario.issuer.id);
  const controlDb = ['--db', join(root, 'control.sqlite')];
  const directory = file('directory', {
    segments,
    issuers: [{ ...scenario.issuer, publicKey: source.publicKey }]
  });
  run('control-init', ...controlDb, '--input', directory);
  const panelDb = {};
  for (const station of segments[0].stations) {
    const profile = run('panel-profile', ...controlDb, '--station', station.id);
    panelDb[station.id] = ['--db', join(root, station.id + '.sqlite')];
    run('panel-init', ...panelDb[station.id], '--input', file(station.id + '-profile', profile));
  }

  const topic = 'ridge-detour';
  const target = ['--topic', topic];
  const at = minute => ['--now', time(minute)];
  const command = {
    issuer: source.id,
    audience: { kind: 'segment', id: 'ridge' },
    topic,
    expiresAt: time(55)
  };
  function publish(requestId, minute, action, notice) {
    return run('notice-publish', ...controlDb, '--key', source.secret, ...at(minute),
      '--input', file(requestId, { ...command, requestId, issuedAt: time(minute), action, notice }));
  }
  function pending(station, minute) {
    return run('station-pending', ...controlDb, '--station', station, ...at(minute));
  }
  function receive(station, page, minute) {
    return run('panel-page', ...panelDb[station], ...at(minute), '--key', stationKeys.get(station),
      '--input', file(station + '-page', page));
  }
  function upload(receipts, minute) {
    return run('receipts-import', ...controlDb, ...at(minute), '--input', file('receipts', receipts));
  }

  const first = publish('first-release', 0, 'show', scenario.firstNotice);
  const update = publish('updated-release', 5, 'show', scenario.updatedNotice);
  assert.deepEqual([first.recipients, update.sequence], [2, 2]);
  assert.deepEqual(pending('visitor-centre', 6).items, []);
  const offline = 'north-gate';
  const live = 'village-square';
  const bridge = pending(offline, 6);
  assert.equal(bridge.items.length, 2);
  const readNewest = receive(offline, { ...bridge, items: [bridge.items[1]] }, 8);
  assert.equal(readNewest.receipts.items[0].body.outcome, 'applied');
  const late = receive(offline, { ...bridge, items: [bridge.items[0]] }, 9);
  assert.equal(late.receipts.items[0].body.outcome, 'superseded');
  assert.equal(upload(late.receipts, 10).accepted.length, 1);
  assert.deepEqual(receive(offline, { ...bridge, items: [bridge.items[1]] }, 11).receipts, readNewest.receipts);

  const view = run('panel-display', ...panelDb[offline], ...at(12));
  assert.equal(view.topics[0].notice.severity, 'closure');
  const evidence = run('evidence-export', ...controlDb, ...target, '--sequence', '1', '--station', offline);
  const proof = run('evidence-verify', '--directory', directory, '--input', file('evidence', evidence));
  assert.deepEqual([proof.state, proof.headSequence], ['superseded', 2]);
  assert.equal(upload(readNewest.receipts, 13).accepted[0].replayed, false);

  const clear = publish('clear-release', 15, 'clear', null);
  const onlinePage = pending(live, 16);
  const tampered = structuredClone(onlinePage);
  tampered.items[0].envelope.body.notice.heading = '未经签发的内容';
  const onlineResult = receive(live, tampered, 17);
  assert.deepEqual(onlineResult.rejected.map(item => item.code), ['invalid_signature']);
  assert.equal(onlineResult.receipts.items.length, 2);
  const uploadResult = upload(onlineResult.receipts, 18);
  assert.equal(uploadResult.accepted.length, 2);
  assert.equal(upload(onlineResult.receipts, 19).accepted.every(item => item.replayed), true);
  const status = run('notice-status', ...controlDb, ...target, '--sequence', String(clear.sequence), ...at(20));
  assert.deepEqual(status.counts, { pending: 1, expired: 0, applied: 1, superseded: 0 });
  const liveDisplay = run('panel-display', ...panelDb[live], ...at(20));
  assert.equal(liveDisplay.topics[0].state, 'cleared');
  const offlineStatus = run('station-status', ...controlDb, '--station', offline, ...at(20)).topics[0];
  assert.deepEqual([offlineStatus.desiredSequence, offlineStatus.confirmedSequence], [3, 2]);
  const audit = run('control-audit', ...controlDb);
  assert.deepEqual(audit, { ok: true, releases: 3, deliveries: 6, issues: [] });
  process.stdout.write(JSON.stringify({ topic, clearCounts: status.counts, deliveryEvidence: proof.state,
    affectedDisplay: liveDisplay.topics[0].state, audit }) + '\n');
}

function scheduledSwitchDemo() {
  const stationKeys = new Map();
  const segments = scenario.segments.map(segment => ({
    id: segment.id,
    stations: segment.stations.map(id => {
      const station = identity(id);
      stationKeys.set(id, station.secret);
      return { id, publicKey: station.publicKey };
    })
  }));
  const source = identity(scenario.issuer.id);
  const controlDb = ['--db', join(root, 'plan-control.sqlite')];
  const directory = file('plan-directory', {
    segments,
    issuers: [{ ...scenario.issuer, publicKey: source.publicKey }]
  });
  run('control-init', ...controlDb, '--input', directory);
  const panelDb = {};
  const ridgeStations = segments[0].stations;
  for (const station of ridgeStations) {
    const profile = run('panel-profile', ...controlDb, '--station', station.id);
    panelDb[station.id] = ['--db', join(root, 'plan-' + station.id + '.sqlite')];
    run('panel-init', ...panelDb[station.id], '--input', file('plan-' + station.id + '-profile', profile));
  }
  const [north, south] = ridgeStations.map(station => station.id);
  const topic = 'ridge-detour';
  const at = minute => ['--now', time(minute)];
  const base = {
    issuer: source.id,
    audience: { kind: 'segment', id: 'ridge' },
    topic,
    expiresAt: time(40)
  };
  run('notice-publish', ...controlDb, '--key', source.secret, ...at(0),
    '--input', file('plan-base-notice', { ...base, requestId: 'base', issuedAt: time(0),
      action: 'show', notice: scenario.firstNotice }));
  for (const station of [north, south]) {
    const page = run('station-pending', ...controlDb, '--station', station, ...at(1));
    run('panel-page', ...panelDb[station], ...at(1), '--key', stationKeys.get(station),
      '--input', file('plan-base-page-' + station, page));
  }
  const planInput = {
    requestId: 'switch-request', planId: 'ridge-switch', issuer: source.id,
    audience: { kind: 'segment', id: 'ridge' }, topic,
    issuedAt: time(2), commitDeadline: time(10), effectiveAt: time(20), expiresAt: time(40),
    action: 'show', notice: scenario.updatedNotice
  };
  const published = run('plan-publish', ...controlDb, '--key', source.secret, ...at(2),
    '--input', file('switch-request', planInput));
  assert.deepEqual(published, { planId: 'ridge-switch', recipients: 2, replayed: false });
  const northPlanPage = run('station-plans', ...controlDb, '--station', north, ...at(3));
  assert.equal(northPlanPage.items.length, 1);
  const northPrepared = run('panel-plan-page', ...panelDb[north], ...at(4),
    '--key', stationKeys.get(north), '--input', file('north-plan-page', northPlanPage));
  assert.equal(northPrepared.receipts.items[0].body.state, 'prepared');
  const beforeStatus = run('plan-status', ...controlDb, '--plan', 'ridge-switch', ...at(5));
  assert.equal(beforeStatus.counts.awaiting, 2);
  run('plan-receipts-import', ...controlDb, ...at(6),
    '--input', file('north-plan-receipts', northPrepared.receipts));
  const importedStatus = run('plan-status', ...controlDb, '--plan', 'ridge-switch', ...at(6));
  assert.equal(importedStatus.counts.prepared, 1);
  const southPlanPage = run('station-plans', ...controlDb, '--station', south, ...at(6));
  const southPrepared = run('panel-plan-page', ...panelDb[south], ...at(6),
    '--key', stationKeys.get(south), '--input', file('south-plan-page', southPlanPage));
  assert.equal(southPrepared.receipts.items[0].body.state, 'prepared');
  run('plan-receipts-import', ...controlDb, ...at(7),
    '--input', file('south-plan-receipts', southPrepared.receipts));
  const cancelInput = {
    requestId: 'cancel-request', planId: 'ridge-switch', issuer: source.id,
    audience: { kind: 'segment', id: 'ridge' }, topic, issuedAt: time(7)
  };
  run('plan-cancel', ...controlDb, '--key', source.secret, ...at(7),
    '--input', file('cancel-request', cancelInput));
  const northCancellationPage = run('station-cancellations', ...controlDb, '--station', north, ...at(8));
  const northCancelled = run('panel-cancel-page', ...panelDb[north], ...at(8),
    '--key', stationKeys.get(north), '--input', file('north-cancel-page', northCancellationPage));
  assert.equal(northCancelled.receipts.items[0].body.state, 'cancelled');
  run('plan-receipts-import', ...controlDb, ...at(9),
    '--input', file('north-cancel-receipts', northCancelled.receipts));
  const lateCancel = run('station-cancellations', ...controlDb, '--station', north, ...at(11));
  assert.deepEqual(lateCancel.items, []);
  const activated = run('panel-activate', ...panelDb[south], '--key', stationKeys.get(south), ...at(20));
  assert.equal(activated[0].receipt.body.state, 'activated');
  run('plan-receipts-import', ...controlDb, ...at(21),
    '--input', file('south-activated-receipts', { station: south, items: activated.map(item => item.receipt) }));
  const southDisplay = run('panel-display', ...panelDb[south], ...at(21));
  assert.equal(southDisplay.topics[0].notice.heading, scenario.updatedNotice.heading);
  const finalStatus = run('plan-status', ...controlDb, '--plan', 'ridge-switch', ...at(22));
  assert.deepEqual(finalStatus.counts,
    { awaiting: 0, prepared: 0, cancelled: 1, activated: 1, neutral: 0 });
  const northPlans = run('panel-plans', ...panelDb[north], ...at(22));
  assert.equal(northPlans.plans[0].state, 'cancelled');
  const northDisplay = run('panel-display', ...panelDb[north], ...at(22));
  assert.equal(northDisplay.topics[0].state, 'visible');
  const southPlans = run('panel-plans', ...panelDb[south], ...at(22));
  assert.equal(southPlans.plans[0].state, 'activated');
  process.stdout.write(JSON.stringify({ scheduledSwitch: finalStatus.counts,
    northDisplay: northDisplay.topics[0].state,
    southDisplay: southDisplay.topics[0].state }) + '\n');
}

try {
  demo();
  scheduledSwitchDemo();
} finally {
  rmSync(root, { recursive: true, force: true });
}
