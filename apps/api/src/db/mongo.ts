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

export async function getLedgerEventsCollection(): Promise<Collection<MongoLedgerEventDoc>> {
  const col = getMongoDb().collection<MongoLedgerEventDoc>(LEDGER_EVENTS_COLLECTION);
  if (!indexPromise) {
    indexPromise = col
      .createIndex({ tenantId: 1, createdAt: -1 }, { name: 'idx_tenant_created_at' })
      .then(() => undefined)
      .catch((err) => {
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