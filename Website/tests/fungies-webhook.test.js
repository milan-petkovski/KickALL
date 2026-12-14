const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const {
    handler,
    _test: {
        verifyFungiesSignature,
        normalizeEventType,
        resolvePlanTier,
        extractEntityData,
        buildProfilePayload,
        recordDeadLetterPayment,
        sendDiscordAlert
    }
} = require('../netlify/functions/fungies-webhook');

test('Fungies Webhook - verifyFungiesSignature', () => {
    const secret = 'sec_test_secret_key_123';
    const rawBody = JSON.stringify({ event: 'subscription_created', data: { id: 'sub_123' } });

    const expectedHex = crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
    const signatureWithPrefix = `sha256_${expectedHex}`;

    // Valid signatures
    assert.equal(verifyFungiesSignature(rawBody, signatureWithPrefix, secret), true);
    assert.equal(verifyFungiesSignature(rawBody, expectedHex, secret), true);

    // Invalid signatures
    assert.equal(verifyFungiesSignature(rawBody, 'sha256_invalid_hash', secret), false);
    assert.equal(verifyFungiesSignature(rawBody, signatureWithPrefix, 'wrong_secret'), false);
    assert.equal(verifyFungiesSignature('tampered_body', signatureWithPrefix, secret), false);
});

test('Fungies Webhook - normalizeEventType', () => {
    assert.equal(normalizeEventType({ event: 'subscription_created' }), 'subscription_created');
    assert.equal(normalizeEventType({ event_type: 'PAYMENT_SUCCESS' }), 'payment_success');
    assert.equal(normalizeEventType({ type: 'Subscription_Cancelled' }), 'subscription_cancelled');
    assert.equal(normalizeEventType({}), '');
});

test('Fungies Webhook - resolvePlanTier', () => {
    // Pro
    assert.deepEqual(resolvePlanTier('bedbc1aa-e5ef-4402-9a6b-e7236823a40d'), { tier: 'pro', period: 'monthly' });
    assert.deepEqual(resolvePlanTier('87a918a2-aa51-4ae2-a25e-26fbb1463116'), { tier: 'pro', period: 'monthly' });
    assert.deepEqual(resolvePlanTier('16459e35-8c70-4cdc-b158-d1f492e5628f'), { tier: 'pro', period: 'yearly' });
    assert.deepEqual(resolvePlanTier('62d7b40f-45a0-413a-b967-d38ac97c4872'), { tier: 'pro', period: 'monthly' });

    // Elite
    assert.deepEqual(resolvePlanTier('6478510e-150f-4069-9ac4-7c918c97f676'), { tier: 'elite', period: 'monthly' });
    assert.deepEqual(resolvePlanTier('f66a25f4-53b5-4cd7-9012-5454f4761d47'), { tier: 'elite', period: 'yearly' });
    assert.deepEqual(resolvePlanTier('5fef2ac1-1f21-4f3c-a3cc-16a4bde51807'), { tier: 'elite', period: 'yearly' });

    // Unknown
    assert.deepEqual(resolvePlanTier('unknown_id'), { tier: 'free', period: null });
    assert.deepEqual(resolvePlanTier(null), { tier: 'free', period: null });
});

test('Fungies Webhook - extractEntityData', () => {
    const payload = {
        event: 'subscription_created',
        data: {
            client_reference_id: 'user_supabase_abc_123',
            customer_email: 'tester@example.com',
            offer_id: '87a918a2-aa51-4ae2-a25e-26fbb1463116',
            subscription_id: 'sub_xyz_999'
        }
    };

    const extracted = extractEntityData(payload);
    assert.equal(extracted.clientReferenceId, 'user_supabase_abc_123');
    assert.equal(extracted.customerEmail, 'tester@example.com');
    assert.equal(extracted.offerId, '87a918a2-aa51-4ae2-a25e-26fbb1463116');
    assert.equal(extracted.subscriptionId, 'sub_xyz_999');
});

test('Fungies Webhook - buildProfilePayload', () => {
    const activePro = buildProfilePayload('pro', 'monthly', 'active');
    assert.equal(activePro.plan, 'pro');
    assert.equal(activePro.plan_tier, 'pro');
    assert.equal(activePro.subscription_status, 'active');
    assert.equal(activePro.plan_period, 'monthly');

    const cancelledElite = buildProfilePayload('elite', 'yearly', 'canceled');
    assert.equal(cancelledElite.plan, 'free');
    assert.equal(cancelledElite.plan_tier, 'free');
    assert.equal(cancelledElite.subscription_status, 'canceled');
    assert.equal(cancelledElite.plan_period, null);
});

test('Fungies Webhook - handler rejects non-POST and invalid signatures', async () => {
    process.env.FUNGIES_WEBHOOK_SECRET = 'sec_mock_test';
    // Rejects GET
    const getRes = await handler({ httpMethod: 'GET' });
    assert.equal(getRes.statusCode, 405);

    // Rejects Invalid signature
    const postRes = await handler({
        httpMethod: 'POST',
        headers: { 'x-fngs-signature': 'sha256_fake' },
        body: JSON.stringify({ event: 'payment_success' })
    });
    assert.equal(postRes.statusCode, 401);
});

test('Fungies Webhook - handler accepts valid signed webhook', async () => {
    const secret = 'sec_test_mock_secret';
    process.env.FUNGIES_WEBHOOK_SECRET = secret;
    delete process.env.SUPABASE_URL; // Simulated mode without live DB

    const body = JSON.stringify({
        event: 'payment_success',
        data: {
            client_reference_id: 'user_456',
            offer_id: '87a918a2-aa51-4ae2-a25e-26fbb1463116'
        }
    });

    const expectedHex = crypto.createHmac('sha256', secret).update(body, 'utf8').digest('hex');

    const res = await handler({
        httpMethod: 'POST',
        headers: { 'x-fngs-signature': `sha256_${expectedHex}` },
        body
    });

    assert.equal(res.statusCode, 200);
    const parsedBody = JSON.parse(res.body);
    assert.equal(parsedBody.received, true);
    assert.equal(parsedBody.simulated, true);
    assert.equal(parsedBody.planTier, 'pro');
    assert.equal(parsedBody.clientReferenceId, 'user_456');
});

test('Fungies Webhook - Odbija preveliki payload (>100KB) sa statusom 413', async () => {
    const hugeBody = 'x'.repeat(105000);
    const res = await handler({
        httpMethod: 'POST',
        headers: {},
        body: hugeBody
    });

    assert.equal(res.statusCode, 413);
    const parsed = JSON.parse(res.body);
    assert.equal(parsed.error, 'Payload too large');
});

test('Fungies Webhook - recordDeadLetterPayment vraća false za nepostojeće parametre', async () => {
    const result = await recordDeadLetterPayment('', '', { userId: '123' });
    assert.equal(result, false);
});

test('Fungies Webhook - sendDiscordAlert bez URL-a vraća false i ne blokira rad', async () => {
    const result = await sendDiscordAlert('', { userId: 'user_test', plan: 'pro' });
    assert.equal(result, false);
});

test('Fungies Webhook - podrška za rotaciju tajnih ključeva (comma-separated secrets)', () => {
    const rotatingSecrets = 'new_fungies_sec_2026, old_fungies_sec_2025';
    const payload = JSON.stringify({ event: 'subscription_created', data: { id: 'sub_rot_1' } });

    // Potpis kreiran sa novim ključem
    const hexNew = crypto.createHmac('sha256', 'new_fungies_sec_2026').update(payload, 'utf8').digest('hex');
    assert.equal(verifyFungiesSignature(payload, `sha256_${hexNew}`, rotatingSecrets), true);

    // Potpis kreiran sa starim ključem
    const hexOld = crypto.createHmac('sha256', 'old_fungies_sec_2025').update(payload, 'utf8').digest('hex');
    assert.equal(verifyFungiesSignature(payload, `sha256_${hexOld}`, rotatingSecrets), true);

    // Potpis sa trećim nepoznatim ključem
    const hexFake = crypto.createHmac('sha256', 'fake_sec').update(payload, 'utf8').digest('hex');
    assert.equal(verifyFungiesSignature(payload, `sha256_${hexFake}`, rotatingSecrets), false);
});

test('Fungies Webhook - nepoznat događaj bez plaćenog offerId ne spušta korisnika na free', async () => {
    const secret = 'sec_ignore_test';
    process.env.FUNGIES_WEBHOOK_SECRET = secret;
    process.env.SUPABASE_URL = 'https://mock.supabase.co';
    process.env.SUPABASE_SERVICE_KEY = 'mock_service_key';

    const origFetch = global.fetch;
    let fetchCalled = false;
    global.fetch = async () => {
        fetchCalled = true;
        throw new Error('DB ne sme biti pozvan za nepoznat događaj');
    };

    try {
        const body = JSON.stringify({
            event: 'customer_updated',
            data: { client_reference_id: 'user_pro_123' }
        });
        const hex = crypto.createHmac('sha256', secret).update(body, 'utf8').digest('hex');
        const res = await handler({
            httpMethod: 'POST',
            headers: { 'x-fngs-signature': `sha256_${hex}` },
            body
        });
        assert.equal(res.statusCode, 200);
        const parsed = JSON.parse(res.body);
        assert.equal(parsed.ignored, true);
        assert.equal(fetchCalled, false);
    } finally {
        global.fetch = origFetch;
        delete process.env.SUPABASE_URL;
        delete process.env.SUPABASE_SERVICE_KEY;
    }
});

test('Fungies Webhook - Dead Letter Queue i Discord alert rade kada je bot nedostupan', async () => {
    const secret = 'sec_dlq_test';
    process.env.FUNGIES_WEBHOOK_SECRET = secret;
    process.env.SUPABASE_URL = 'https://mock.supabase.co';
    process.env.SUPABASE_SERVICE_KEY = 'mock_service_key';
    process.env.RENDER_BOT_API_BASE = 'https://mock-bot.onrender.com';
    process.env.INTERNAL_API_SECRET = 'primary_secret, old_secret';
    process.env.DISCORD_WEBHOOK_URL = 'https://discord.com/api/webhooks/mock';

    const origFetch = global.fetch;
    let dlqPayload = null;
    let discordCalled = false;

    global.fetch = async (url, options = {}) => {
        const u = String(url);
        if (u.includes('/rest/v1/user_profiles') && (!options.method || options.method === 'GET')) {
            return { ok: true, status: 200, json: async () => [{ id: 'user_dlq_1', email: 'test@kickall.app' }] };
        }
        if (u.includes('/rest/v1/user_profiles') && options.method === 'PATCH') {
            return { ok: true, status: 200, text: async () => '[]' };
        }
        if (u.includes('/api/internal/subscription-sync')) {
            assert.equal(options.headers['X-Internal-Token'], 'primary_secret');
            return { ok: false, status: 503, text: async () => 'Service Unavailable' };
        }
        if (u.includes('/rest/v1/payment_dead_letter_queue')) {
            dlqPayload = JSON.parse(options.body);
            return { ok: true, status: 201, text: async () => '' };
        }
        if (u.includes('discord.com/api/webhooks')) {
            discordCalled = true;
            return { ok: true, status: 204, text: async () => '' };
        }
        return { ok: false, status: 404, text: async () => '' };
    };

    try {
        const body = JSON.stringify({
            id: 'evt_dlq_99',
            event: 'subscription_created',
            data: {
                client_reference_id: 'user_dlq_1',
                customer_email: 'test@kickall.app',
                offer_id: '87a918a2-aa51-4ae2-a25e-26fbb1463116'
            }
        });
        const hex = crypto.createHmac('sha256', secret).update(body, 'utf8').digest('hex');
        const res = await handler({
            httpMethod: 'POST',
            headers: { 'x-fngs-signature': `sha256_${hex}` },
            body
        });
        assert.equal(res.statusCode, 200);
        const parsed = JSON.parse(res.body);
        assert.equal(parsed.botNotified, false);
        assert.ok(dlqPayload, 'DLQ zapis mora biti upisan u Supabase');
        assert.equal(dlqPayload.event_type, 'subscription_created');
        assert.equal(dlqPayload.user_id, 'user_dlq_1');
        assert.equal(discordCalled, true);
    } finally {
        global.fetch = origFetch;
        delete process.env.SUPABASE_URL;
        delete process.env.SUPABASE_SERVICE_KEY;
        delete process.env.RENDER_BOT_API_BASE;
        delete process.env.INTERNAL_API_SECRET;
        delete process.env.DISCORD_WEBHOOK_URL;
    }
});
