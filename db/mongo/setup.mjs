import { MongoClient } from 'mongodb';

const uri = process.env.MONGODB_URI;
const dbName = process.env.MONGODB_DB_NAME || "ironledger";

if (!uri) { console.error("Missing MONGODB_URI"); process.exit(1); }

const client = new MongoClient(uri, { serverSelectionTimeoutMS: 3000 });

async function setup() {
  try {
    await client.connect();
    const db = client.db(dbName);

    const collections = [
      {
        name: 'raw_intakes',
        validator: { $jsonSchema: { bsonType: "object", required: ["tenant_id", "intake_id", "source_kind", "sha256", "byte_size", "status", "created_at", "expires_at"], properties: { tenant_id: { bsonType: "string" }, intake_id: { bsonType: "string" }, source_kind: { enum: ["xlsx", "xlsm", "csv", "webhook"] }, sha256: { bsonType: "string", pattern: "^[a-f0-9]{64}$" }, byte_size: { bsonType: ["int", "long"], minimum: 0 }, status: { enum: ["pending", "processing", "completed", "failed"] }, created_at: { bsonType: "date" }, expires_at: { bsonType: "date" } } } }
      },
      {
        name: 'webhook_delivery_logs',
        validator: { $jsonSchema: { bsonType: "object", required: ["tenant_id", "delivery_id", "event_id", "attempt", "created_at", "expires_at"], properties: { tenant_id: { bsonType: "string" }, delivery_id: { bsonType: "string" }, event_id: { bsonType: "string" }, attempt: { bsonType: "int", minimum: 1 }, http_status: { bsonType: ["int", "null"] }, duration_ms: { bsonType: "int", minimum: 0 }, error_code: { bsonType: ["string", "null"] }, created_at: { bsonType: "date" }, expires_at: { bsonType: "date" } } } }
      }
    ];

    for (const c of collections) {
      try {
        await db.createCollection(c.name, { validator: c.validator, validationLevel: "strict" });
      } catch (e) {
        if (e.code === 48) await db.command({ collMod: c.name, validator: c.validator, validationLevel: "strict" });
        else throw e;
      }
    }

    const rawIntakes = db.collection('raw_intakes');
    await rawIntakes.createIndex({ expires_at: 1 }, { expireAfterSeconds: 0, name: 'ttl_raw_intakes_expires_at' });
    await rawIntakes.createIndex({ tenant_id: 1, intake_id: 1 }, { unique: true, name: 'ux_raw_intakes_tenant_intake' });
    await rawIntakes.createIndex({ tenant_id: 1, created_at: -1 }, { name: 'ix_raw_intakes_tenant_created' });

    const webhookLogs = db.collection('webhook_delivery_logs');
    await webhookLogs.createIndex({ expires_at: 1 }, { expireAfterSeconds: 0, name: 'ttl_webhook_logs_expires_at' });
    await webhookLogs.createIndex({ tenant_id: 1, delivery_id: 1 }, { unique: true, name: 'ux_webhook_logs_tenant_delivery' });
    await webhookLogs.createIndex({ tenant_id: 1, event_id: 1, attempt: 1 }, { name: 'ix_webhook_logs_tenant_event_attempt' });

    console.log("MongoDB setup complete.");

  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  } finally {
    await client.close();
  }
}

setup();
