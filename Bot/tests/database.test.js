const test = require('node:test');
const assert = require('node:assert/strict');
const state = require('../src/state');
const {
    ucitajUserPlan,
    evidentirajPoruku,
    smanjiPoruku,
    proveriIResetujMesec,
    proveriIResetujDan
} = require('../src/database');
const { dobijTrenutniDan } = require('../src/utils');

test('Database - ucitajUserPlan vraća free plan po default-u kad nema Supabase klijenta', async () => {
    const chatroomId = 'test_db_room_1';
    const limits = await ucitajUserPlan(null, chatroomId);
    
    assert.ok(limits);
    assert.equal(limits.name, 'FREE');
    assert.equal(limits.maxCustomCommands, 50);

    const channelState = state.getChannelState(chatroomId);
    assert.equal(channelState.userPlan, 'free');
});

test('Database - evidentirajPoruku uvećava broj poruka na leaderboard-u (i mesečnom i dnevnom) i dodeljuje XP/poene', () => {
    const chatroomId = 'test_db_room_2';
    const channelState = state.getChannelState(chatroomId);
    channelState.first_interaction_bonus = 0;
    channelState.lastPointEarned = {};

    evidentirajPoruku(chatroomId, 'DbTester', 'Ovo je važeća poruka za testiranje');

    const user = channelState.leaderboard['dbtester'];
    assert.ok(user);
    assert.equal(user.username, 'DbTester');
    assert.equal(user.count, 1);

    const dailyUser = channelState.leaderboardDaily['dbtester'];
    assert.ok(dailyUser);
    assert.equal(dailyUser.username, 'DbTester');
    assert.equal(dailyUser.count, 1);

    if (channelState.leaderboardSaveTimer) {
        clearTimeout(channelState.leaderboardSaveTimer);
        channelState.leaderboardSaveTimer = null;
    }
});

test('Database - smanjiPoruku smanjuje count na leaderboard-u bez padanja u minus', () => {
    const chatroomId = 'test_db_room_3';
    const channelState = state.getChannelState(chatroomId);
    channelState.leaderboard['dbtester2'] = { username: 'DbTester2', count: 5 };
    channelState.leaderboardDaily['dbtester2'] = { username: 'DbTester2', count: 5 };

    smanjiPoruku(chatroomId, 'DbTester2', 2);
    assert.equal(channelState.leaderboard['dbtester2'].count, 3);
    assert.equal(channelState.leaderboardDaily['dbtester2'].count, 3);

    // Oduzmi više nego što ima
    smanjiPoruku(chatroomId, 'DbTester2', 10);
    assert.equal(channelState.leaderboard['dbtester2'].count, 0);
    assert.equal(channelState.leaderboardDaily['dbtester2'].count, 0);

    if (channelState.leaderboardSaveTimer) {
        clearTimeout(channelState.leaderboardSaveTimer);
        channelState.leaderboardSaveTimer = null;
    }
});

test('Database - proveriIResetujMesec detektuje promenu meseca i resetuje leaderboard', () => {
    const chatroomId = 'test_db_room_4';
    const channelState = state.getChannelState(chatroomId);
    channelState.tekuciMesecLeaderboarda = '2020-01';
    channelState.leaderboard = { 'stari': { username: 'Stari', count: 100 } };

    proveriIResetujMesec(chatroomId);

    // Leaderboard mora biti očišćen jer je novi mesec
    assert.deepEqual(channelState.leaderboard, {});

    if (channelState.leaderboardSaveTimer) {
        clearTimeout(channelState.leaderboardSaveTimer);
        channelState.leaderboardSaveTimer = null;
    }
});

test('Database - proveriIResetujDan detektuje promenu dana i resetuje dnevni leaderboard', () => {
    const chatroomId = 'test_db_room_5';
    const channelState = state.getChannelState(chatroomId);
    channelState.tekuciDanLeaderboarda = '2020-01-01';
    channelState.leaderboardDaily = { 'staridan': { username: 'StariDan', count: 50 } };

    proveriIResetujDan(chatroomId);

    // Dnevni leaderboard mora biti očišćen jer je novi dan
    assert.deepEqual(channelState.leaderboardDaily, {});
    assert.equal(channelState.tekuciDanLeaderboarda, dobijTrenutniDan());

    if (channelState.leaderboardSaveTimer) {
        clearTimeout(channelState.leaderboardSaveTimer);
        channelState.leaderboardSaveTimer = null;
    }
});

test('Utils - dobijTrenutniDan vraća validan ISO YYYY-MM-DD format', () => {
    const dan = dobijTrenutniDan();
    assert.match(dan, /^\d{4}-\d{2}-\d{2}$/);
});

test('Database - prelaz godine (12-2025 -> novi mesec) resetuje leaderboard, watchtime i ekonomiju u memoriji', () => {
    const chatroomId = 'test_db_rollover_year';
    const channelState = state.getChannelState(chatroomId);
    channelState.tekuciMesecLeaderboarda = '12-2025';
    channelState.leaderboard = { 'gledalac1': { username: 'Gledalac1', count: 42 } };
    channelState.leaderboardDeltas = { 'gledalac1': 5 };
    channelState.leaderboardDirty = true;
    channelState.watchtime = { 'gledalac1': { display_name: 'Gledalac1', minutes: 180 } };
    channelState.watchtimeDeltas = { 'gledalac1': 10 };
    channelState.watchtimeDirty = true;
    channelState.economy = { 'gledalac1': { username: 'Gledalac1', xp: 2500, level: 5, coins: 900 } };
    channelState.economyDeltas = new Set(['gledalac1']);
    channelState.economyDirty = true;
    channelState.lastAnnouncedLevel = { 'gledalac1': 5 };

    proveriIResetujMesec(chatroomId);

    assert.deepEqual(channelState.leaderboard, {});
    assert.deepEqual(channelState.leaderboardDeltas, {});
    assert.equal(channelState.leaderboardDirty, false);
    assert.deepEqual(channelState.watchtime, {});
    assert.deepEqual(channelState.watchtimeDeltas, {});
    assert.equal(channelState.watchtimeDirty, false);
    assert.deepEqual(channelState.economy, {});
    assert.equal(channelState.economyDeltas.size, 0);
    assert.equal(channelState.economyDirty, false);
    assert.deepEqual(channelState.lastAnnouncedLevel, {});
});

test('Database - proveriIResetujDan resetuje i dnevni leaderboard i dnevni watchtime', () => {
    const chatroomId = 'test_db_rollover_day';
    const channelState = state.getChannelState(chatroomId);
    channelState.tekuciDanLeaderboarda = '2025-12-31';
    channelState.leaderboardDaily = { 'gledalac2': { username: 'Gledalac2', count: 15 } };
    channelState.leaderboardDailyDeltas = { 'gledalac2': 3 };
    channelState.watchtimeDaily = { 'gledalac2': { display_name: 'Gledalac2', minutes: 65 } };
    channelState.watchtimeDailyDeltas = { 'gledalac2': 5 };

    proveriIResetujDan(chatroomId);

    assert.deepEqual(channelState.leaderboardDaily, {});
    assert.deepEqual(channelState.leaderboardDailyDeltas, {});
    assert.deepEqual(channelState.watchtimeDaily, {});
    assert.deepEqual(channelState.watchtimeDailyDeltas, {});
    assert.equal(channelState.tekuciDanLeaderboarda, dobijTrenutniDan());
});

test('Watchtime - watchtimeTick automatski resetuje stari dan i mesec preko ponoći bez chat poruka', async () => {
    const watchtime = require('../src/watchtime');
    const chatroomId = 'test_wt_midnight_rollover';
    const channelState = state.getChannelState(chatroomId);
    channelState.isStreamLive = true;
    channelState.tekuciMesecLeaderboarda = '12-2025';
    channelState.tekuciDanLeaderboarda = '2025-12-31';
    channelState.watchtime = { 'nocnastrimer': { display_name: 'NocnaStrimer', minutes: 300 } };
    channelState.watchtimeDaily = { 'nocnastrimer': { display_name: 'NocnaStrimer', minutes: 90 } };
    channelState.watchtimeLastSeen = { 'nocnastrimer': Date.now() };
    channelState.watchtimeTickCounter = 0;

    await watchtime.watchtimeTick(chatroomId);

    // Posle ponoći stari minuti su obrisani i upisan je samo 1 novi minut za novi dan/mesec
    assert.equal(channelState.watchtime['nocnastrimer'].minutes, 1);
    assert.equal(channelState.watchtimeDaily['nocnastrimer'].minutes, 1);
    assert.equal(channelState.tekuciDanLeaderboarda, dobijTrenutniDan());

    if (channelState.economySaveTimer) {
        clearTimeout(channelState.economySaveTimer);
        channelState.economySaveTimer = null;
    }
});
