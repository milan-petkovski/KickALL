const test = require('node:test');
const assert = require('node:assert/strict');
const autoTimers = require('../src/autoTimers');
const state = require('../src/state');
const channelManager = require('../src/channelManager');
const messenger = require('../src/messenger');

test('AutoTimers - parsira standardne poruke i posebne tajmere iz auto_messages redova bezbedno po stare verzije', () => {
    const serializedSponsor = autoTimers.serializeCustomTimer({
        id: 'tmr_sponsor',
        name: 'Sponzor',
        enabled: true,
        time_enabled: true,
        interval_min_mins: 5,
        interval_max_mins: 15,
        msg_enabled: false,
        message_threshold: 10,
        messages: ['Promo poruka 1', 'Promo poruka 2', 'Promo poruka 1']
    });

    const rows = [
        { message: 'Standardna poruka 1', enabled: true, position: 0 },
        { message: 'Ugašena standardna', enabled: false, position: 1 },
        { message: serializedSponsor, enabled: false, position: 10000 },
        { message: '__KICKOT_TIMER_V1__:{nevalidan_json', enabled: false, position: 10001 }
    ];

    const parsed = autoTimers.parseAutoMessageRows(rows, 50);

    assert.deepEqual(parsed.standardMessages, ['Standardna poruka 1']);
    assert.equal(parsed.customTimers.length, 1);
    assert.equal(parsed.customTimers[0].id, 'tmr_sponsor');
    assert.equal(parsed.customTimers[0].name, 'Sponzor');
    assert.equal(parsed.customTimers[0].enabled, true);
    assert.equal(parsed.customTimers[0].interval_min_mins, 5);
    assert.equal(parsed.customTimers[0].interval_max_mins, 15);
    assert.deepEqual(parsed.customTimers[0].messages, ['Promo poruka 1', 'Promo poruka 2']);
});

test('AutoTimers - poštuje ukupan plan limit poruka preko standardnih i posebnih tajmera', () => {
    const t1 = autoTimers.serializeCustomTimer({
        id: 'tmr_promo',
        name: 'Sponzor',
        enabled: true,
        interval_min_mins: 5,
        interval_max_mins: 15,
        messages: ['Promo 1', 'Promo 2', 'Promo 3', 'Promo 4']
    });

    const rows = [
        { message: 'Std 1', enabled: true, position: 0 },
        { message: 'Std 2', enabled: true, position: 1 },
        { message: 'Std 3', enabled: true, position: 2 },
        { message: t1, enabled: false, position: 10000 }
    ];

    const parsed = autoTimers.parseAutoMessageRows(rows, 5);
    assert.equal(parsed.standardMessages.length, 3);
    assert.deepEqual(parsed.customTimers[0].messages, ['Promo 1', 'Promo 2']);
});

test('AutoTimers - pickNextIntervalMs bira tačan interval kad su min=max i opseg 5-15 min kad su različiti', () => {
    assert.equal(autoTimers.pickNextIntervalMs(10, 10, () => 0.7), 10 * 60 * 1000);
    assert.equal(autoTimers.pickNextIntervalMs(5, 15, () => 0), 5 * 60 * 1000);
    assert.equal(autoTimers.pickNextIntervalMs(5, 15, () => 0.9999999), 15 * 60 * 1000);
    const mid = autoTimers.pickNextIntervalMs(5, 15, () => 0.5);
    assert.ok(mid >= 5 * 60 * 1000 && mid <= 15 * 60 * 1000);
});

test('AutoTimers - poseban tajmer radi nezavisno od standardnih automatskih poruka i šalje samo svoje poruke', () => {
    const now = 1_700_000_000_000;
    const channelState = {
        botActive: true,
        isStreamLive: true,
        isModerator: true,
        porukePosleAnnounce: 7,
        zadnjaAutoPorukaTs: now,
        autoAnnounces: ['Standardna najava'],
        announce_time_enabled: false,
        announce_msg_enabled: false,
        customTimers: [
            autoTimers.normalizeCustomTimer({
                id: 'tmr_sponsor',
                name: 'Sponzor',
                enabled: true,
                time_enabled: true,
                interval_min_mins: 5,
                interval_max_mins: 15,
                msg_enabled: false,
                messages: ['Promo poruka A', 'Promo poruka B']
            })
        ],
        customTimerRuntime: {}
    };

    // Prva provera inicijalizuje timestamp bez trenutnog slanja
    const first = autoTimers.evaluateCustomTimers(channelState, now, () => 0.5);
    assert.equal(first.length, 0);
    const chosenMs = channelState.customTimerRuntime.tmr_sponsor.nextIntervalMs;
    assert.ok(chosenMs >= 5 * 60 * 1000 && chosenMs <= 15 * 60 * 1000);

    // Pre isteka intervala ne šalje ništa
    const tooEarly = autoTimers.evaluateCustomTimers(channelState, now + chosenMs - 1000, () => 0);
    assert.equal(tooEarly.length, 0);

    // Po isteku intervala šalje isključivo promo poruku i ne dira standardni brojač
    const triggered1 = autoTimers.evaluateCustomTimers(channelState, now + chosenMs, () => 0);
    assert.equal(triggered1.length, 1);
    assert.equal(triggered1[0].message, 'Promo poruka A');
    assert.equal(channelState.porukePosleAnnounce, 7);
    assert.equal(channelState.zadnjaAutoPorukaTs, now);

    // Sledeće okidanje ne ponavlja istu poruku zaredom kada postoje 2 poruke
    const nextDelay = channelState.customTimerRuntime.tmr_sponsor.nextIntervalMs;
    const triggered2 = autoTimers.evaluateCustomTimers(channelState, now + chosenMs + nextDelay, () => 0);
    assert.equal(triggered2.length, 1);
    assert.equal(triggered2[0].message, 'Promo poruka B');
});

test('AutoTimers - podržava uslov broja poruka i kombinovani režim (vreme + broj poruka)', () => {
    const now = 1_700_000_000_000;
    const channelState = {
        botActive: true,
        isStreamLive: true,
        isModerator: true,
        customTimers: [
            autoTimers.normalizeCustomTimer({
                id: 'tmr_combo',
                name: 'ComboSponzor',
                enabled: true,
                time_enabled: true,
                interval_min_mins: 5,
                interval_max_mins: 5,
                msg_enabled: true,
                message_threshold: 3,
                messages: ['Combo poruka']
            })
        ],
        customTimerRuntime: {}
    };

    autoTimers.evaluateCustomTimers(channelState, now, () => 0);
    autoTimers.incrementCustomTimerMessages(channelState);
    autoTimers.incrementCustomTimerMessages(channelState);

    // Prošlo 5 min, ali samo 2 poruke (< 3)
    assert.equal(autoTimers.evaluateCustomTimers(channelState, now + 5 * 60 * 1000, () => 0).length, 0);

    // Stiže 3. poruka -> okida i resetuje msgsSinceLast na 0
    autoTimers.incrementCustomTimerMessages(channelState);
    const sent = autoTimers.evaluateCustomTimers(channelState, now + 5 * 60 * 1000, () => 0);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].message, 'Combo poruka');
    assert.equal(channelState.customTimerRuntime.tmr_combo.msgsSinceLast, 0);
});

test('AutoTimers - reconcileTimerRuntime čuva aktivno stanje i prilagođava opseg nakon izmene', () => {
    const existing = {
        tmr_a: { lastSentTs: 12345, msgsSinceLast: 4, lastMsgIdx: 1, nextIntervalMs: 12 * 60 * 1000 },
        tmr_deleted: { lastSentTs: 99999, msgsSinceLast: 2, lastMsgIdx: 0, nextIntervalMs: 5 * 60 * 1000 }
    };

    const timers = [
        autoTimers.normalizeCustomTimer({
            id: 'tmr_a',
            name: 'Sponzor',
            enabled: true,
            interval_min_mins: 5,
            interval_max_mins: 8,
            messages: ['M1', 'M2']
        })
    ];

    const reconciled = autoTimers.reconcileTimerRuntime(timers, existing, () => 0.5);
    assert.equal(reconciled.tmr_deleted, undefined);
    assert.equal(reconciled.tmr_a.lastSentTs, 12345);
    assert.equal(reconciled.tmr_a.msgsSinceLast, 4);
    assert.equal(reconciled.tmr_a.lastMsgIdx, 1);
    assert.ok(reconciled.tmr_a.nextIntervalMs >= 5 * 60 * 1000 && reconciled.tmr_a.nextIntervalMs <= 8 * 60 * 1000);
});

test('AutoTimers - channelManager.pokreniAutoAnnounceTajmer pokreće puls i kada su uključeni samo posebni tajmeri', () => {
    const chatroomId = 'test_custom_timer_room';
    const cs = state.getChannelState(chatroomId);
    cs.botActive = true;
    cs.isStreamLive = true;
    cs.isModerator = true;
    cs.announce_time_enabled = false;
    cs.announce_msg_enabled = false;
    cs.autoAnnounces = [];
    cs.customTimers = [
        autoTimers.normalizeCustomTimer({
            id: 'tmr_only',
            name: 'Sponzor',
            enabled: true,
            time_enabled: true,
            interval_min_mins: 5,
            interval_max_mins: 15,
            messages: ['Samo promo']
        })
    ];

    try {
        channelManager.pokreniAutoAnnounceTajmer(chatroomId);
        assert.ok(cs.autoAnnounceTimer !== null, 'autoAnnounceTimer mora biti pokrenut kada postoji aktivan poseban tajmer');

        // Simuliramo slanje preko proveriAutoAnnounce sa mock-ovanim slanjem
        const sentMessages = [];
        const origSend = messenger.posaljiPoruku;
        messenger.posaljiPoruku = (id, msg) => sentMessages.push({ id, msg });
        try {
            const baseNow = Date.now();
            cs.customTimerRuntime.tmr_only = {
                lastSentTs: baseNow - 20 * 60 * 1000,
                msgsSinceLast: 0,
                lastMsgIdx: -1,
                nextIntervalMs: 10 * 60 * 1000
            };
            channelManager.proveriAutoAnnounce(chatroomId);
            assert.equal(sentMessages.length, 1);
            assert.equal(sentMessages[0].msg, 'Samo promo');
        } finally {
            messenger.posaljiPoruku = origSend;
        }
    } finally {
        if (cs.autoAnnounceTimer) {
            clearInterval(cs.autoAnnounceTimer);
            cs.autoAnnounceTimer = null;
        }
        delete state.channels[chatroomId];
    }
});
