import { MongoClient, type Collection, type Db } from 'mongodb';
import { log } from '../logger.js';

export interface MongoLedgerEventDoc {
  _id: string;
  tenantId: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  payload: Record<string, unknown>;
  createdAt: Date;
  dispatchedAt: Date;
}

const LEDGER_EVENTS_COLLECTION = 'ledger_events';
const LEDGER_EVENT_TTL_SECONDS = 90 * 24 * 60 * 60;
const LEDGER_EVENTS_VALIDATOR = {
  $jsonSchema: {
    bsonType: 'object',
    additionalProperties: false,
    required: [
      '_id',
      'tenantId',
      'aggregateType',
      'aggregateId',
      'eventType',
      'payload',
      'createdAt',
      'dispatchedAt',
    ],
    properties: {
      _id: { bsonType: 'string', minLength: 1 },
      tenantId: { bsonType: 'string', minLength: 1 },
      aggregateType: { bsonType: 'string', minLength: 1 },
      aggregateId: { bsonType: 'string', minLength: 1 },
      eventType: { bsonType: 'string', minLength: 1 },
      payload: { bsonType: 'object' },
      createdAt: { bsonType: 'date' },
      dispatchedAt: { bsonType: 'date' },
    },
  },
};

let client: MongoClient | null = null;
let indexPromise: Promise<void> | null = null;

export function isMongoConfigured(): boolean {
  return Boolean(process.env.MONGODB_URI);
}

function getClient(): MongoClient {
  if (!client) {
    const uri = process.env.MONGODB_URI;
    if (!uri) throw new Error('MONGODB_URI unset');
    client = new MongoClient(uri, {
      maxPoolSize: 5,
      serverSelectionTimeoutMS: 3000,
      socketTimeoutMS: 5000,
    });
  }
  return client;
}

export function getMongoDb(): Db {
  return getClient().db(process.env.MONGODB_DB_NAME || 'ironledger');
}

export async function pingMongo(): Promise<void> {
  await getMongoDb().command({ ping: 1 });
}

async function ensureLedgerEventsSchemaAndIndexes(
  db: Db,
  col: Collection<MongoLedgerEventDoc>
): Promise<void> {
  try {
    await db.createCollection(LEDGER_EVENTS_COLLECTION, {
      validator: LEDGER_EVENTS_VALIDATOR,
      validationLevel: 'strict',
      validationAction: 'error',
    });
  } catch (err) {
    const mongoErr = err as { code?: number; codeName?: string };
    if (mongoErr.code !== 48 && mongoErr.codeName !== 'NamespaceExists') {
      throw err;
    }
    await db.command({
      collMod: LEDGER_EVENTS_COLLECTION,
      validator: LEDGER_EVENTS_VALIDATOR,
      validationLevel: 'strict',
      validationAction: 'error',
    });
  }
  await Promise.all([
    col.createIndex({ tenantId: 1, createdAt: -1 }, { name: 'idx_tenant_created_at' }),
    col.createIndex(
      { aggregateType: 1, aggregateId: 1, createdAt: -1 },
      { name: 'idx_aggregate_lookup' }
    ),
    col.createIndex(
      { dispatchedAt: 1 },
      { name: 'idx_ttl_dispatched_at', expireAfterSeconds: LEDGER_EVENT_TTL_SECONDS }
    ),
  ]);
}

export async function getLedgerEventsCollection(): Promise<Collection<MongoLedgerEventDoc>> {
  const db = getMongoDb();
  const col = db.collection<MongoLedgerEventDoc>(LEDGER_EVENTS_COLLECTION);
  if (!indexPromise) {
    indexPromise = ensureLedgerEventsSchemaAndIndexes(db, col).catch((err) => {
      indexPromise = null;
      throw err;
    });
  }
  await indexPromise;
  return col;
}

export async function closeMongoClient(): Promise<void> {
  const c = client;
  client = null;
  indexPromise = null;
  if (c) {
    try {
      await c.close();
    } catch {
      log('error', 'mongo_close_failed');
    }
  }
}