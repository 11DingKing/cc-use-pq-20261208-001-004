import { installedConfig } from '../storage.js';
import { planReceiptInBatch, readReceiptBatch } from '../wire/bundle.js';
import { DispatchError, utc } from '../wire/values.js';
import { findStation } from './directory.js';
import { acceptPlanReceipt } from './plan-receipts.js';

export function acceptPlanReceiptBatch(db, input, now) {
  const batch = readReceiptBatch(input);
  utc(now, 'now');
  findStation(installedConfig(db), batch.station);
  const accepted = [];
  const rejected = [];
  for (const [index, document] of batch.items.entries()) {
    try {
      const receipt = planReceiptInBatch(document, batch.station);
      accepted.push({ index, planId: receipt.body.planId, ...acceptPlanReceipt(db, receipt, now) });
    } catch (error) {
      if (!(error instanceof DispatchError)) {
        throw error;
      }
      rejected.push({ index, code: error.code, message: error.message });
    }
  }
  return { accepted, rejected };
}
