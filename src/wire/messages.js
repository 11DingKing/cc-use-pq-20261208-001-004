import { choice, count, digestText, id, record, requireThat, text, utc } from './values.js';
import { readSigned } from './signing.js';

export const WIRE_VERSION = 1;
const maximumLifetime = 7 * 24 * 60 * 60 * 1000;
export const receiptOutcomes = ['applied', 'superseded'];
export const planReceiptOutcomes = ['prepared', 'cancelled', 'activated'];

export function parseAudience(value) {
  record(value, ['kind', 'id'], 'audience');
  choice(value.kind, ['station', 'segment'], 'audience.kind');
  id(value.id, 'audience.id');
  return value;
}

function validity(value) {
  utc(value.issuedAt, 'issuedAt');
  utc(value.expiresAt, 'expiresAt');
  const duration = Date.parse(value.expiresAt) - Date.parse(value.issuedAt);
  requireThat(duration > 0 && duration <= maximumLifetime,
    'invalid_input', 'The validity interval must be positive and at most seven days');
}

export function parseDispatch(value) {
  record(value, ['requestId', 'issuer', 'audience', 'topic', 'issuedAt', 'expiresAt', 'action', 'notice'], 'dispatch');
  id(value.requestId, 'requestId');
  id(value.issuer, 'issuer');
  id(value.topic, 'topic');
  parseAudience(value.audience);
  validity(value);
  noticeContent(value);
  return value;
}

function parseEnvelopeBody(value) {
  record(value, [
    'version', 'issuer', 'audience', 'station', 'segment', 'topic', 'sequence',
    'issuedAt', 'expiresAt', 'action', 'notice'
  ], 'notice envelope');
  choice(value.version, [WIRE_VERSION], 'wire version');
  id(value.issuer, 'issuer');
  id(value.station, 'station');
  id(value.segment, 'segment');
  id(value.topic, 'topic');
  count(value.sequence, 'sequence', 1);
  parseAudience(value.audience);
  validity(value);
  noticeContent(value);
  requireThat(value.audience.id === (value.audience.kind === 'station' ? value.station : value.segment),
    'invalid_input', 'Envelope recipient must belong to its declared audience');
}

function parseReceiptBody(value) {
  record(value, [
    'version', 'station', 'topic', 'sequence', 'envelopeDigest', 'observedAt',
    'outcome', 'headSequence', 'headDigest'
  ], 'receipt');
  choice(value.version, [WIRE_VERSION], 'wire version');
  id(value.station, 'station');
  id(value.topic, 'topic');
  count(value.sequence, 'sequence', 1);
  count(value.headSequence, 'headSequence', 1);
  digestText(value.envelopeDigest, 'envelopeDigest');
  digestText(value.headDigest, 'headDigest');
  utc(value.observedAt, 'observedAt');
  choice(value.outcome, receiptOutcomes, 'outcome');
  if (value.outcome === 'applied') {
    requireThat(value.headSequence === value.sequence && value.headDigest === value.envelopeDigest,
      'invalid_input', 'Applied receipt must identify the supplied envelope as the head');
  } else {
    requireThat(value.headSequence > value.sequence && value.headDigest !== value.envelopeDigest,
      'invalid_input', 'Superseded receipt must identify a newer head');
  }
}

export function readEnvelope(value) {
  return readSigned(value, parseEnvelopeBody);
}

export function readReceipt(value) {
  return readSigned(value, parseReceiptBody);
}

export function assertReceivingWindow(body, now) {
  requireThat(now >= body.issuedAt && now < body.expiresAt,
    'outside_validity', 'The envelope is outside its receiving window');
}

export function noticeContent(value) {
  choice(value.action, ['show', 'clear'], 'action');
  if (value.action === 'show') {
    record(value.notice, ['heading', 'message', 'severity'], 'notice');
    text(value.notice.heading, 'notice.heading', 120);
    text(value.notice.message, 'notice.message', 1200);
    choice(value.notice.severity, ['information', 'caution', 'closure'], 'notice.severity');
  } else {
    requireThat(value.notice === null, 'invalid_input', 'A clear command must carry a null notice');
  }
}

function planTiming(value) {
  utc(value.issuedAt, 'issuedAt');
  utc(value.commitDeadline, 'commitDeadline');
  utc(value.effectiveAt, 'effectiveAt');
  utc(value.expiresAt, 'expiresAt');
  requireThat(
    Date.parse(value.issuedAt) < Date.parse(value.commitDeadline)
      && Date.parse(value.commitDeadline) <= Date.parse(value.effectiveAt)
      && Date.parse(value.effectiveAt) < Date.parse(value.expiresAt),
    'invalid_input', 'Plan times must satisfy issuedAt < commitDeadline <= effectiveAt < expiresAt'
  );
  const duration = Date.parse(value.expiresAt) - Date.parse(value.issuedAt);
  requireThat(duration <= maximumLifetime,
    'invalid_input', 'The plan interval must be at most seven days');
}

export function parsePlanDispatch(value) {
  record(value, [
    'requestId', 'planId', 'issuer', 'audience', 'topic', 'issuedAt', 'commitDeadline',
    'effectiveAt', 'expiresAt', 'action', 'notice'
  ], 'plan dispatch');
  id(value.requestId, 'requestId');
  id(value.planId, 'planId');
  id(value.issuer, 'issuer');
  id(value.topic, 'topic');
  parseAudience(value.audience);
  planTiming(value);
  noticeContent(value);
  return value;
}

export function parseCancellationDispatch(value) {
  record(value, ['requestId', 'planId', 'issuer', 'audience', 'topic', 'issuedAt'], 'cancellation dispatch');
  id(value.requestId, 'requestId');
  id(value.planId, 'planId');
  id(value.issuer, 'issuer');
  id(value.topic, 'topic');
  parseAudience(value.audience);
  utc(value.issuedAt, 'issuedAt');
  return value;
}

function parsePlanEnvelopeBody(value) {
  record(value, [
    'version', 'planId', 'issuer', 'audience', 'station', 'segment', 'topic',
    'issuedAt', 'commitDeadline', 'effectiveAt', 'expiresAt', 'action', 'notice'
  ], 'plan envelope');
  choice(value.version, [WIRE_VERSION], 'wire version');
  id(value.planId, 'planId');
  id(value.issuer, 'issuer');
  id(value.station, 'station');
  id(value.segment, 'segment');
  id(value.topic, 'topic');
  parseAudience(value.audience);
  planTiming(value);
  noticeContent(value);
  requireThat(value.audience.id === (value.audience.kind === 'station' ? value.station : value.segment),
    'invalid_input', 'Plan recipient must belong to its declared audience');
}

function parseCancellationEnvelopeBody(value) {
  record(value, [
    'version', 'planId', 'issuer', 'audience', 'station', 'segment', 'topic',
    'issuedAt', 'commitDeadline', 'effectiveAt', 'planDigest'
  ], 'cancellation envelope');
  choice(value.version, [WIRE_VERSION], 'wire version');
  id(value.planId, 'planId');
  id(value.issuer, 'issuer');
  id(value.station, 'station');
  id(value.segment, 'segment');
  id(value.topic, 'topic');
  parseAudience(value.audience);
  utc(value.issuedAt, 'issuedAt');
  utc(value.commitDeadline, 'commitDeadline');
  utc(value.effectiveAt, 'effectiveAt');
  digestText(value.planDigest, 'planDigest');
  requireThat(Date.parse(value.issuedAt) < Date.parse(value.commitDeadline)
    && Date.parse(value.commitDeadline) <= Date.parse(value.effectiveAt),
    'invalid_input', 'Cancellation times must satisfy issuedAt < commitDeadline <= effectiveAt');
  requireThat(value.audience.id === (value.audience.kind === 'station' ? value.station : value.segment),
    'invalid_input', 'Cancellation recipient must belong to its declared audience');
}

function parsePlanReceiptBody(value) {
  record(value, [
    'version', 'station', 'topic', 'planId', 'planDigest', 'observedAt', 'state',
    'commitDeadline', 'effectiveAt'
  ], 'plan receipt');
  choice(value.version, [WIRE_VERSION], 'wire version');
  id(value.station, 'station');
  id(value.topic, 'topic');
  id(value.planId, 'planId');
  digestText(value.planDigest, 'planDigest');
  utc(value.observedAt, 'observedAt');
  utc(value.commitDeadline, 'commitDeadline');
  utc(value.effectiveAt, 'effectiveAt');
  choice(value.state, planReceiptOutcomes, 'state');
}

export function readPlanEnvelope(value) {
  return readSigned(value, parsePlanEnvelopeBody);
}

export function readCancellationEnvelope(value) {
  return readSigned(value, parseCancellationEnvelopeBody);
}

export function readPlanReceipt(value) {
  return readSigned(value, parsePlanReceiptBody);
}

export function assertPlanWindow(body, now) {
  requireThat(now >= body.issuedAt && now < body.effectiveAt,
    'outside_plan_window', 'The plan can only be prepared before its effective time');
}

export function assertCancellationWindow(body, now) {
  requireThat(now >= body.issuedAt && now < body.commitDeadline,
    'outside_cancel_window', 'The plan can no longer be cancelled after the commit deadline');
}
