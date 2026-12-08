import { configTable, connect, installConfig } from '../storage.js';
import { fingerprint } from '../wire/signing.js';
import { parseDirectory } from './directory.js';

const schema = configTable + `
  CREATE TABLE topics (
    topic TEXT PRIMARY KEY,
    issuer TEXT NOT NULL,
    audience_kind TEXT NOT NULL,
    audience_id TEXT NOT NULL,
    head_sequence INTEGER NOT NULL CHECK (head_sequence > 0),
    head_issued TEXT NOT NULL,
    head_action TEXT NOT NULL CHECK (head_action IN ('show', 'clear'))
  ) STRICT;

  CREATE TABLE releases (
    topic TEXT NOT NULL REFERENCES topics(topic),
    sequence INTEGER NOT NULL CHECK (sequence > 0),
    request_id TEXT NOT NULL UNIQUE,
    request_digest TEXT NOT NULL,
    issued_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('show', 'clear')),
    PRIMARY KEY (topic, sequence)
  ) STRICT;

  CREATE TABLE deliveries (
    ordinal INTEGER PRIMARY KEY,
    topic TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    station TEXT NOT NULL,
    envelope_digest TEXT NOT NULL UNIQUE,
    envelope TEXT NOT NULL,
    UNIQUE (topic, sequence, station),
    FOREIGN KEY (topic, sequence) REFERENCES releases(topic, sequence)
  ) STRICT;

  CREATE INDEX station_delivery_order ON deliveries(station, ordinal);

  CREATE TABLE receipts (
    delivery INTEGER PRIMARY KEY REFERENCES deliveries(ordinal),
    digest TEXT NOT NULL UNIQUE,
    outcome TEXT NOT NULL CHECK (outcome IN ('applied', 'superseded')),
    head_sequence INTEGER NOT NULL,
    observed_at TEXT NOT NULL,
    received_at TEXT NOT NULL,
    document TEXT NOT NULL
  ) STRICT;

  CREATE TABLE plans (
    plan_id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL UNIQUE,
    request_digest TEXT NOT NULL,
    topic TEXT NOT NULL REFERENCES topics(topic),
    issuer TEXT NOT NULL,
    audience_kind TEXT NOT NULL,
    audience_id TEXT NOT NULL,
    issued_at TEXT NOT NULL,
    commit_deadline TEXT NOT NULL,
    effective_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('show', 'clear'))
  ) STRICT;

  CREATE TABLE plan_deliveries (
    ordinal INTEGER PRIMARY KEY,
    plan_id TEXT NOT NULL REFERENCES plans(plan_id),
    station TEXT NOT NULL,
    envelope_digest TEXT NOT NULL UNIQUE,
    envelope TEXT NOT NULL,
    UNIQUE (plan_id, station)
  ) STRICT;

  CREATE INDEX station_plan_order ON plan_deliveries(station, ordinal);

  CREATE TABLE plan_cancellations (
    plan_id TEXT NOT NULL,
    station TEXT NOT NULL,
    request_id TEXT NOT NULL,
    request_digest TEXT NOT NULL,
    envelope_digest TEXT NOT NULL UNIQUE,
    envelope TEXT NOT NULL,
    issued_at TEXT NOT NULL,
    PRIMARY KEY (plan_id, station)
  ) STRICT;

  CREATE TABLE plan_receipts (
    plan_delivery INTEGER PRIMARY KEY REFERENCES plan_deliveries(ordinal),
    digest TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL CHECK (state IN ('prepared', 'cancelled', 'activated')),
    observed_at TEXT NOT NULL,
    received_at TEXT NOT NULL,
    document TEXT NOT NULL
  ) STRICT;
`;

export function openControl(path) {
  return connect(path, 101, schema);
}

export function initControl(db, document) {
  const directory = parseDirectory(document);
  return installConfig(db, directory, fingerprint(directory));
}
