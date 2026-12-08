import { installedConfig } from '../storage.js';
import { cancellationInPage, planInPage, readDeliveryPage } from '../wire/bundle.js';
import { signer } from '../wire/signing.js';
import { DispatchError, requireThat, utc } from '../wire/values.js';
import { receiveCancellation, receivePlan } from './plan-inbox.js';

function receivePlanPage(db, input, privateKey, now, reader, receiver) {
  const page = readDeliveryPage(input);
  utc(now, 'now');
  const { station } = installedConfig(db);
  requireThat(page.station === station.id, 'wrong_recipient', 'Delivery page is for another station');
  signer(privateKey, station.publicKey);
  const items = [];
  const rejected = [];
  for (const item of page.items) {
    try {
      const envelope = reader(item, station.id);
      items.push(receiver(db, envelope, privateKey, now).receipt);
    } catch (error) {
      if (!(error instanceof DispatchError)) {
        throw error;
      }
      rejected.push({ cursor: item.cursor, code: error.code, message: error.message });
    }
  }
  return { receipts: { station: station.id, items }, rejected };
}

export function receivePlansPage(db, input, privateKey, now) {
  return receivePlanPage(db, input, privateKey, now, planInPage, receivePlan);
}

export function receiveCancellationsPage(db, input, privateKey, now) {
  return receivePlanPage(db, input, privateKey, now, cancellationInPage, receiveCancellation);
}
