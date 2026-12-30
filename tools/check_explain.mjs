import fs from 'fs';
import path from 'path';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../apps/api/package.json', import.meta.url));

// Load .env if present without printing connection string secrets
function loadEnv() {
    try {
        if (fs.existsSync('.env')) {
            const envContent = fs.readFileSync('.env', 'utf8');
            for (const line of envContent.replace(/\r\n/g, '\n').split('\n')) {
                const trimmed = line.trim();
                if (!trimmed || trimmed.startsWith('#')) continue;
                const eqIdx = trimmed.indexOf('=');
                if (eqIdx === -1) continue;
                const key = trimmed.slice(0, eqIdx).trim();
                let val = trimmed.slice(eqIdx + 1).trim();
                if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
                    val = val.slice(1, -1);
                }
                if (key && !process.env[key]) {
                    process.env[key] = val;
                }
            }
        }
    } catch (e) {
        // ignore
    }
}

async function run() {
    loadEnv();
    const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.DATABASE_ADMIN_URL;
    const skipIfNoEnv = process.argv.includes('--skip-if-no-env');

    if (!connectionString) {
        if (skipIfNoEnv) {
            console.log(JSON.stringify({ status: "skipped", reason: "no DATABASE_URL" }, null, 2));
            process.exit(0);
        } else {
            console.error("Error: DATABASE_URL is missing and --skip-if-no-env was not passed.");
            process.exit(1);
        }
    }

    let pg;
    try {
        pg = require('pg');
    } catch (e) {
        console.error("Error: Package 'pg' failed to load:", e.message);
        process.exit(1);
    }

    const { Client } = pg;
    const client = new Client({ connectionString });
    try {
        await client.connect();
    } catch (err) {
        console.error("Error: Could not connect to PostgreSQL database:", err.message);
        process.exit(1);
    }

    const queriesSqlPath = path.join('db', 'postgres', 'explain', 'queries.sql');
    const sqlContent = fs.readFileSync(queriesSqlPath, 'utf8');
    const statements = sqlContent
        .split(/EXPLAIN\s*\(ANALYZE,\s*BUFFERS,\s*FORMAT\s*JSON\)/i)
        .slice(1)
        .map(s => {
            let stmt = 'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + s;
            stmt = stmt.replace(/--.*$/gm, '').trim();
            if (stmt.endsWith(';')) {
                stmt = stmt.slice(0, -1).trim();
            }
            return stmt;
        });

    const testTenantId = '11111111-1111-1111-1111-111111111111';
    const results = [];

    for (let i = 0; i < statements.length; i++) {
        const stmt = statements[i].trim();
        if (!stmt) continue;

        try {
            await client.query('BEGIN');
            await client.query("SELECT set_config('app.tenant_id', $1, true)", [testTenantId]);
            const res = await client.query(stmt, [testTenantId]);
            await client.query('ROLLBACK');

            const queryPlan = res.rows[0]?.['QUERY PLAN'];
            if (!Array.isArray(queryPlan) || queryPlan.length === 0 || typeof queryPlan[0]['Execution Time'] !== 'number' || !queryPlan[0]['Plan']) {
                throw new Error(`Invalid EXPLAIN JSON plan structure on query ${i+1}`);
            }

            const executionTime = queryPlan[0]['Execution Time'];
            const plan = queryPlan[0]['Plan'];
            const sharedHit = plan["Shared Hit Blocks"];
            const sharedRead = plan["Shared Read Blocks"];
            if (typeof sharedHit !== 'number' || typeof sharedRead !== 'number') {
                throw new Error(`Missing Shared Hit/Read Blocks in plan on query ${i+1}`);
            }
            const totalBlocks = sharedHit + sharedRead;
            const nodeType = plan["Node Type"];
            if (typeof nodeType !== 'string') {
                throw new Error(`Missing Node Type in plan on query ${i+1}`);
            }

            if (executionTime >= 250) {
                throw new Error(`Execution time ${executionTime}ms exceeded 250ms threshold on query ${i+1}`);
            }
            if (totalBlocks > 2000) {
                throw new Error(`Buffer blocks ${totalBlocks} (hit: ${sharedHit}, read: ${sharedRead}) exceeded 2000 block threshold on query ${i+1}`);
            }

            results.push({
                queryIndex: i + 1,
                executionTimeMs: executionTime,
                sharedHitBlocks: sharedHit,
                sharedReadBlocks: sharedRead,
                nodeType: nodeType,
                status: "passed"
            });
        } catch (err) {
            try { await client.query('ROLLBACK'); } catch(e){}
            console.error(`EXPLAIN query ${i+1} failed or violated threshold:`, err.message);
            await client.end();
            process.exit(1);
        }
    }

    await client.end();
    console.log(JSON.stringify({ status: "success", explainResults: results }, null, 2));
    process.exit(0);
}

run().catch(err => {
    console.error("EXPLAIN checker error:", err);
    process.exit(1);
});


