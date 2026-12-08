import { parseArgs } from 'node:util';
import { auditControl } from './control/audit.js';
import { deliveryBacklog } from './control/backlog.js';
import { initControl, openControl } from './control/database.js';
import { listReleases, pendingDeliveries, releaseStatus } from './control/delivery.js';
import { panelProvisioning } from './control/directory.js';
import { exportEvidence, verifyEvidence } from './control/evidence.js';
import { pendingCancellations, pendingPlans, planStatus } from './control/plan-delivery.js';
import { acceptPlanReceipt } from './control/plan-receipts.js';
import { acceptPlanReceiptBatch } from './control/plan-reconcile.js';
import { publishCancellation, publishPlan } from './control/plan-release.js';
import { acceptReceiptBatch } from './control/reconcile.js';
import { acceptReceipt } from './control/receipts.js';
import { publishRelease } from './control/release.js';
import { stationView } from './control/station-view.js';
import { activateDuePlans, listPlans } from './panel/activation.js';
import { initPanel, openPanel } from './panel/database.js';
import { currentDisplay } from './panel/display.js';
import { panelHistory, panelObservation } from './panel/history.js';
import { receiveEnvelope } from './panel/inbox.js';
import { receivePage } from './panel/page.js';
import { receiveCancellation, receivePlan } from './panel/plan-inbox.js';
import { receiveCancellationsPage, receivePlansPage } from './panel/plan-page.js';
import { exportPlanReceipts } from './panel/plan-receipt-export.js';
import { exportReceipts } from './panel/receipt-export.js';
import { createKeyDirectory } from './keys.js';
import { installedConfig } from './storage.js';
import { readJson, readPrivateKey } from './wire/json-file.js';
import { requireThat } from './wire/values.js';

const commands = {
  'key-create': [null, 'directory', '', args => createKeyDirectory(args.directory)],
  'control-init': [openControl, 'input', '', (args, db) => initControl(db, args.input)],
  'control-backlog': [openControl, '', 'now segment limit', (a, db) => deliveryBacklog(db, a.now, a)],
  'control-audit': [openControl, '', 'topic', (a, db) => auditControl(db, a.topic)],
  'panel-profile': [openControl, 'station', '', (args, db) => panelProvisioning(installedConfig(db), args.station)],
  'notice-publish': [openControl, 'input key', 'now', (a, db) => publishRelease(db, a.input, a.key, a.now)],
  'plan-publish': [openControl, 'input key', 'now', (a, db) => publishPlan(db, a.input, a.key, a.now)],
  'plan-cancel': [openControl, 'input key', 'now', (a, db) => publishCancellation(db, a.input, a.key, a.now)],
  'station-pending': [openControl, 'station', 'now after limit', (a, db) => pendingDeliveries(db, a.station, a.now, a)],
  'station-plans': [openControl, 'station', 'now after limit', (a, db) => pendingPlans(db, a.station, a.now, a)],
  'station-cancellations': [openControl, 'station', 'now after limit', (a, db) => pendingCancellations(db, a.station, a.now, a)],
  'plan-status': [openControl, 'plan', 'now', (a, db) => planStatus(db, a.plan, a.now)],
  'station-status': [openControl, 'station', 'now', (a, db) => stationView(db, a.station, a.now)],
  'notice-status': [openControl, 'topic sequence', 'now', (a, db) => releaseStatus(db, a.topic, a.sequence, a.now)],
  'notice-history': [openControl, 'topic', '', (a, db) => listReleases(db, a.topic)],
  'receipt-import': [openControl, 'input', 'now', (a, db) => acceptReceipt(db, a.input, a.now)],
  'receipts-import': [openControl, 'input', 'now', (a, db) => acceptReceiptBatch(db, a.input, a.now)],
  'plan-receipt-import': [openControl, 'input', 'now', (a, db) => acceptPlanReceipt(db, a.input, a.now)],
  'plan-receipts-import': [openControl, 'input', 'now', (a, db) => acceptPlanReceiptBatch(db, a.input, a.now)],
  'evidence-export': [openControl, 'topic sequence station', '', (a, db) => exportEvidence(db, a.topic, a.sequence, a.station)],
  'evidence-verify': [null, 'directory input', '', a => verifyEvidence(readJson(a.directory), a.input)],
  'panel-init': [openPanel, 'input', '', (a, db) => initPanel(db, a.input)],
  'panel-receive': [openPanel, 'input key', 'now', (a, db) => receiveEnvelope(db, a.input, a.key, a.now)],
  'panel-page': [openPanel, 'input key', 'now', (a, db) => receivePage(db, a.input, a.key, a.now)],
  'panel-plan-receive': [openPanel, 'input key', 'now', (a, db) => receivePlan(db, a.input, a.key, a.now)],
  'panel-cancel-receive': [openPanel, 'input key', 'now', (a, db) => receiveCancellation(db, a.input, a.key, a.now)],
  'panel-plan-page': [openPanel, 'input key', 'now', (a, db) => receivePlansPage(db, a.input, a.key, a.now)],
  'panel-cancel-page': [openPanel, 'input key', 'now', (a, db) => receiveCancellationsPage(db, a.input, a.key, a.now)],
  'panel-activate': [openPanel, 'key', 'now', (a, db) => activateDuePlans(db, a.now, a.key)],
  'panel-plans': [openPanel, '', 'now topic', (a, db) => listPlans(db, a.now)],
  'panel-display': [openPanel, '', 'now topic', (a, db) => currentDisplay(db, a.now, a.topic)],
  'panel-export-receipts': [openPanel, '', 'since before after limit topic', (a, db) => exportReceipts(db, a)],
  'panel-export-plan-receipts': [openPanel, '', 'since before after limit topic', (a, db) => exportPlanReceipts(db, a)],
  'panel-history': [openPanel, 'topic', 'after limit', (a, db) => panelHistory(db, a.topic, a)],
  'panel-observation': [openPanel, 'digest', '', (a, db) => panelObservation(db, a.digest)]
};

function fields(list) {
  return list ? list.split(' ') : [];
}

function commandFields(spec) {
  const [open, required, optional] = spec;
  return {
    required: [...(open ? ['db'] : []), ...fields(required)],
    optional: fields(optional)
  };
}

function printHelp() {
  process.stdout.write('廊道信报\n');
  for (const [name, spec] of Object.entries(commands)) {
    const flags = commandFields(spec);
    const usage = [...flags.required.map(key => `--${key} <值>`), ...flags.optional.map(key => `[--${key} <值>]`)];
    process.stdout.write(`node src/cli.js ${name} ${usage.join(' ')}\n`);
  }
}

function optionsFor(spec, flags) {
  const { required, optional } = commandFields(spec);
  const options = Object.fromEntries([...required, ...optional].map(key => [key, { type: 'string', multiple: true }]));
  const { values } = parseArgs({ args: flags, options });
  for (const key of required) {
    requireThat(values[key]?.[0], 'usage', `缺少 --${key}`);
  }
  const result = Object.create(null);
  for (const [key, valuesForKey] of Object.entries(values)) {
    requireThat(valuesForKey.length === 1, 'usage', `--${key} 只能指定一次`);
    const [value] = valuesForKey;
    if (['after', 'limit', 'sequence'].includes(key)) {
      requireThat(/^\d+$/u.test(value), 'usage', `--${key} 需要十进制整数`);
      result[key] = Number(value);
    } else if (key === 'input') {
      result[key] = readJson(value);
    } else if (key === 'key') {
      result[key] = readPrivateKey(value);
    } else {
      result[key] = value;
    }
  }
  if (optional.includes('now') && result.now === undefined) {
    result.now = new Date().toISOString();
  }
  return result;
}

function main(args) {
  const [name, ...flags] = args;
  if (name === undefined || name === '--help') {
    printHelp();
    return;
  }
  requireThat(Object.hasOwn(commands, name), 'usage', `未知命令 ${name}`);
  const spec = commands[name];
  const [open, , , run] = spec;
  const values = optionsFor(spec, flags);
  const db = open?.(values.db);
  try {
    process.stdout.write(JSON.stringify(run(values, db)) + '\n');
  } finally {
    db?.close();
  }
}

try {
  main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(JSON.stringify({ error: error.code ?? 'internal_error', message: error.message }) + '\n');
  process.exitCode = 1;
}
