import { validateUrlAndResolveIp, sendSignedWebhook, encryptWebhookSecret, decryptWebhookSecret } from '../apps/api/dist/services/webhookSender.js';
import assert from 'node:assert';
import http from 'node:http';
import crypto from 'node:crypto';

process.on('uncaughtException', (err) => {
    console.error('UNCAUGHT EXCEPTION:', err);
    process.exit(1);
});
process.on('unhandledRejection', (reason) => {
    console.error('UNHANDLED REJECTION:', reason);
    process.exit(1);
});

async function test() {
    const blocked = [
        'http://example.com', 'https://user:pass@example.com', 'https://127.0.0.1', 'https://0.0.0.0', 
        'https://10.0.0.1', 'https://172.16.0.1', 'https://172.31.255.254', 'https://192.168.1.1', 
        'https://169.254.169.254/latest/meta-data', 'https://100.64.0.1', 'https://2130706433', 
        'https://0177.0.0.1', 'https://0x7f000001', 'https://[::1]', 'https://[::]', 
        'https://[::ffff:127.0.0.1]', 'https://[::ffff:7f00:1]', 'https://[::ffff:169.254.169.254]', 
        'https://[::ffff:a9fe:a9fe]', 'https://[::ffff:172.16.0.1]', 'https://[fe80::1]', 
        'https://[fe90::1]', 'https://[fc00::1]', 'https://[fd12::1]', 'https://[ff02::1]', 
        'https://[64:ff9b::127.0.0.1]', 'https://[2002:7f00:0001::1]'
    ];

    for (const url of blocked) {
        try {
            await validateUrlAndResolveIp(url);
            console.error(`FAILED: ${url} should have been blocked`);
            process.exit(1);
        } catch (e) {
            console.log(`PASSED: ${url} blocked`);
        }
    }

    const server = http.createServer((req, res) => {
        if (req.url === '/redirect') {
            res.writeHead(302, { 'Location': 'http://169.254.169.254/' });
            res.end();
            return;
        }
        if (req.url === '/slow') {
            res.writeHead(200);
            res.write('a');
            setTimeout(() => res.end(), 1000);
            return;
        }
        if (req.url === '/large') {
            res.writeHead(200);
            res.end('a'.repeat(70000));
            return;
        }
        if (req.url === '/error500') {
            res.writeHead(500);
            res.end('internal error');
            return;
        }
        if (req.url === '/inspect') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                host: req.headers['host'],
                eventId: req.headers['x-ironledger-event-id'],
            }));
            return;
        }
        res.writeHead(200);
        res.end('ok');
    });
    
    await new Promise(resolve => server.listen(8080, '127.0.0.1', resolve));

    try {
        process.env.NODE_ENV = 'test';
        process.env.ALLOW_LOOPBACK_TEST_WEBHOOKS = '1';
        
        const res = await sendSignedWebhook('http://127.0.0.1:8080/', 'secret', { foo: 'bar' });
        assert.strictEqual(res.status, 200);
        console.log('PASSED: Signed POST success');

        // Test Host header preservation and X-IronLedger-Event-Id
        const testEventId = crypto.randomUUID();
        const inspectRes = await sendSignedWebhook('http://127.0.0.1:8080/inspect', 'secret', { test: true }, { eventId: testEventId });
        assert.strictEqual(inspectRes.status, 200);
        const inspectData = JSON.parse(inspectRes.body);
        assert.strictEqual(inspectData.host, '127.0.0.1:8080');
        assert.strictEqual(inspectData.eventId, testEventId);
        console.log('PASSED: Host header port preservation and Event ID verified');

        // Test 500 response
        const err500Res = await sendSignedWebhook('http://127.0.0.1:8080/error500', 'secret', {});
        assert.strictEqual(err500Res.status, 500);
        console.log('PASSED: 500 response status handled cleanly');

        // Test AES-256-GCM secret encryption / decryption round-trip
        const testKeyHex = crypto.randomBytes(32).toString('hex');
        process.env.WEBHOOK_ENCRYPTION_KEY = testKeyHex;
        const secretText = 'whsec_secret12345';
        const encrypted = encryptWebhookSecret(secretText);
        assert.ok(encrypted.startsWith('enc:v1:'));
        const decrypted = decryptWebhookSecret(encrypted);
        assert.strictEqual(decrypted, secretText);
        console.log('PASSED: Secret encryption/decryption round-trip');

        try {
            await sendSignedWebhook('http://127.0.0.1:8080/redirect', 'secret', {});
            assert.fail('Should have failed redirect');
        } catch (e) {
            assert.strictEqual(e.message, 'ssrf_redirect_blocked');
            console.log('PASSED: Redirect blocked');
        }

        try {
            await sendSignedWebhook('http://127.0.0.1:8080/slow', 'secret', {}, { timeoutMs: 400 });
            assert.fail('Should have timed out');
        } catch (e) {
            assert.strictEqual(e.message, 'webhook_timeout');
            console.log('PASSED: Timeout enforced');
        }

        try {
            await sendSignedWebhook('http://127.0.0.1:8080/large', 'secret', {}, { maxResponseBytes: 1024 });
            assert.fail('Should have failed large body');
        } catch (e) {
            assert.strictEqual(e.message, 'webhook_response_too_large');
            console.log('PASSED: Large body blocked cleanly');
        }

    } finally {
        server.close();
    }
    
    console.log("All tests passed");
}

test().catch(err => {
    console.error(err);
    process.exit(1);
});
