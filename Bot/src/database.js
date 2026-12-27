const { createClient } = require('@supabase/supabase-js');
const config = require('./config');
const state = require('./state');
const { log, dobijTrenutniMesec, dobijTrenutniDan, sanitizeInput, isValidUsername, runWithLeaderboardLock } = require('./utils');
const autoTimers = require('./autoTimers');

// Inicijalizacija Supabase klijenta sa stabilnim WebSocket opcijama za Realtime CDC
const supabaseOptions = {
    realtime: {
        heartbeatIntervalMs: 15000,
        timeout: 20000,
        params: {
            eventsPerSecond: 10
        }
    },
    auth: {
        persistSession: false,
        autoRefreshToken: false
    }
};

const supabase = (config.SUPABASE_URL && config.SUPABASE_KEY)
    ? createClient(config.SUPABASE_URL, config.SUPABASE_KEY, supabaseOptions)
    : createClient('https://dummy.supabase.co', 'dummy_key', supabaseOptions);
const sbPanels = supabase;
// Uvek koristimo Supabase — nema lokalnih fallbackova
const KORISTI_SUPABASE = true;

// ─── LEADERBOARD ─────────────────────────────────────────────────────────────

async function ucitajLeaderboard(chatroomId) {
    try {
        if (!KORISTI_SUPABASE || String(chatroomId).startsWith('test_')) return;
        const channelState = state.getChannelState(chatroomId);
        if (!channelState) return;
        const channelUsername = channelState.channelUsername || chatroomId;
        const trenutniMesec = dobijTrenutniMesec();
        const trenutniDan = dobijTrenutniDan();

        log('INFO', `[${channelUsername}] Učitavam leaderboard sa Supabase baze...`);
        const { data, error } = await sbPanels
            .from('leaderboard')
            .select('username, display_name, chat')
            .eq('channel_id', chatroomId)
            .eq('month', trenutniMesec);

        if (error) throw error;

        const podaci = {};
        if (data && data.length > 0) {
            data.forEach(row => {
                podaci[row.username.toLowerCase()] = {
                    username: row.display_name,
                    count: row.chat || 0
                };
            });
        }
        channelState.leaderboard = podaci;
        channelState.leaderboardDeltas = {};
        channelState.tekuciMesecLeaderboarda = trenutniMesec;
        channelState.leaderboardDirty = false;
        log('INFO', `[${channelUsername}] Učitan Supabase leaderboard za mesec: ${trenutniMesec} (${Object.keys(podaci).length} aktivnih korisnika)`);

        // Učitavanje dnevnog leaderboard-a
        try {
            const { data: dailyData, error: dailyError } = await sbPanels
                .from('leaderboard_daily')
                .select('username, display_name, chat')
                .eq('channel_id', chatroomId)
                .eq('day', trenutniDan);

            if (dailyError) throw dailyError;

            const podaciDaily = {};
            if (dailyData && dailyData.length > 0) {
                dailyData.forEach(row => {
                    podaciDaily[row.username.toLowerCase()] = {
                        username: row.display_name,
                        count: row.chat || 0
                    };
                });
            }
            channelState.leaderboardDaily = podaciDaily;
            channelState.leaderboardDailyDeltas = {};
            channelState.tekuciDanLeaderboarda = trenutniDan;
            log('INFO', `[${channelUsername}] Učitan dnevni leaderboard za datum: ${trenutniDan} (${Object.keys(podaciDaily).length} korisnika)`);
        } catch (dailyErr) {
            log('WARN', `Dnevni leaderboard nije uspeo da se učita za ${chatroomId}: ${dailyErr.message}`);
            channelState.leaderboardDaily = {};
            channelState.leaderboardDailyDeltas = {};
            channelState.tekuciDanLeaderboarda = trenutniDan;
        }
    } catch (err) {
        log('ERR', `Greška pri učitavanju leaderboarda za ${chatroomId}: ${err.message}`);
        const channelState = state.getChannelState(chatroomId);
        if (channelState) {
            channelState.leaderboard = {};
            channelState.leaderboardDeltas = {};
            channelState.tekuciMesecLeaderboarda = dobijTrenutniMesec();
            channelState.leaderboardDaily = {};
            channelState.leaderboardDailyDeltas = {};
            channelState.tekuciDanLeaderboarda = dobijTrenutniDan();
        }
    }
}

async function sacuvajLeaderboard(chatroomId) {
    const channelState = state.getChannelState(chatroomId);
    if (!channelState || !channelState.leaderboardDirty) return;
    if (!KORISTI_SUPABASE || String(chatroomId).startsWith('test_')) {
        channelState.leaderboardDirty = false;
        channelState.leaderboardDeltas = {};
        channelState.leaderboardDailyDeltas = {};
        return;
    }
    return runWithLeaderboardLock(channelState, async () => {
        try {
            const trenutniMesec = dobijTrenutniMesec();
            const trenutniDan = dobijTrenutniDan();
            const dirtyKeys = Object.keys(channelState.leaderboardDeltas).filter(k => channelState.leaderboardDeltas[k] !== 0);
            const dailyDirtyKeys = Object.keys(channelState.leaderboardDailyDeltas || {}).filter(k => channelState.leaderboardDailyDeltas[k] !== 0);

            if (dirtyKeys.length === 0 && dailyDirtyKeys.length === 0) {
                channelState.leaderboardDirty = false;
                return;
            }

            // 1. Čuvanje mesečnog leaderboard-a
            if (dirtyKeys.length > 0) {
                const { data, error: fetchError } = await sbPanels
                    .from('leaderboard')
                    .select('username, chat, watchtime_minutes')
                    .eq('channel_id', chatroomId)
                    .eq('month', channelState.tekuciMesecLeaderboarda)
                    .in('username', dirtyKeys);

                if (fetchError) throw fetchError;

                const dbMap = {};
                if (data) {
                    data.forEach(row => {
                        dbMap[row.username.toLowerCase()] = row;
                    });
                }

                const rowsToUpsert = dirtyKeys.map(key => {
                    const existing = dbMap[key];
                    const dbChat = existing && existing.chat !== undefined ? existing.chat : 0;
                    const dbWatchtime = existing && existing.watchtime_minutes !== undefined ? existing.watchtime_minutes : ((channelState.watchtime && channelState.watchtime[key]) ? channelState.watchtime[key].minutes : 0);
                    const delta = channelState.leaderboardDeltas[key];
                    const newChat = Math.max(0, dbChat + delta);
                    const mesecStr = channelState.tekuciMesecLeaderboarda || trenutniMesec;
                    const godinaStr = mesecStr.includes('-') ? mesecStr.split('-')[1] : String(new Date().getFullYear());

                    return {
                        channel_id: chatroomId,
                        username: key,
                        display_name: (channelState.leaderboard[key] && channelState.leaderboard[key].display_name) || (channelState.leaderboard[key] && channelState.leaderboard[key].username) || key,
                        chat: newChat,
                        watchtime_minutes: dbWatchtime,
                        month: mesecStr,
                        year: godinaStr,
                        updated_at: new Date().toISOString(),
                        _newChat: newChat
                    };
                });

                const rowsClean = rowsToUpsert.map(({ _newChat, ...r }) => r);
                const { error: upsertError } = await sbPanels
                    .from('leaderboard')
                    .upsert(rowsClean, { onConflict: 'channel_id,username,month' });

                if (upsertError) throw upsertError;

                rowsToUpsert.forEach(row => {
                    const key = row.username;
                    if (channelState.leaderboard[key]) {
                        channelState.leaderboard[key].count = row._newChat;
                    } else {
                        channelState.leaderboard[key] = {
                            username: row.display_name,
                            count: row._newChat
                        };
                    }
                    delete channelState.leaderboardDeltas[key];
                });
            }

            // 2. Čuvanje dnevnog leaderboard-a
            if (dailyDirtyKeys.length > 0) {
                const danStr = channelState.tekuciDanLeaderboarda || trenutniDan;
                const mesecStr = channelState.tekuciMesecLeaderboarda || trenutniMesec;
                const godinaStr = mesecStr.includes('-') ? mesecStr.split('-')[1] : String(new Date().getFullYear());

                const { data: dailyDbData, error: dailyFetchError } = await sbPanels
                    .from('leaderboard_daily')
                    .select('username, chat, watchtime_minutes')
                    .eq('channel_id', chatroomId)
                    .eq('day', danStr)
                    .in('username', dailyDirtyKeys);

                if (!dailyFetchError) {
                    const dailyDbMap = {};
                    if (dailyDbData) {
                        dailyDbData.forEach(row => {
                            dailyDbMap[row.username.toLowerCase()] = row;
                        });
                    }

                    const dailyRowsToUpsert = dailyDirtyKeys.map(key => {
                        const existing = dailyDbMap[key];
                        const dbChat = existing && existing.chat !== undefined ? existing.chat : 0;
                        const dbWatchtime = existing && existing.watchtime_minutes !== undefined ? existing.watchtime_minutes : ((channelState.watchtimeDaily && channelState.watchtimeDaily[key]) ? channelState.watchtimeDaily[key].minutes : 0);
                        const delta = channelState.leaderboardDailyDeltas[key];
                        const newChat = Math.max(0, dbChat + delta);

                        return {
                            channel_id: chatroomId,
                            username: key,
                            display_name: (channelState.leaderboardDaily && channelState.leaderboardDaily[key] && channelState.leaderboardDaily[key].username) || (channelState.leaderboard[key] && channelState.leaderboard[key].display_name) || key,
                            chat: newChat,
                            watchtime_minutes: dbWatchtime,
                            day: danStr,
                            month: mesecStr,
                            year: godinaStr,
                            updated_at: new Date().toISOString(),
                            _newChat: newChat
                        };
                    });

                    const dailyRowsClean = dailyRowsToUpsert.map(({ _newChat, ...r }) => r);
                    const { error: dailyUpsertError } = await sbPanels
                        .from('leaderboard_daily')
                        .upsert(dailyRowsClean, { onConflict: 'channel_id,username,day' });

                    if (!dailyUpsertError) {
                        dailyRowsToUpsert.forEach(row => {
                            const key = row.username;
                            if (channelState.leaderboardDaily && channelState.leaderboardDaily[key]) {
                                channelState.leaderboardDaily[key].count = row._newChat;
                            } else {
                                channelState.leaderboardDaily = channelState.leaderboardDaily || {};
                                channelState.leaderboardDaily[key] = {
                                    username: row.display_name,
                                    count: row._newChat
                                };
                            }
                            delete channelState.leaderboardDailyDeltas[key];
                        });
                    } else {
                        log('WARN', `Greška pri upisu u leaderboard_daily za ${chatroomId}: ${dailyUpsertError.message}`);
                    }
                }
            }

            channelState.leaderboardDirty = false;
            log('INFO', `[${channelState.channelUsername || chatroomId}] Leaderboard uspešno sačuvan na Supabase.`);
        } catch (err) {
            log('ERR', `Greška pri čuvanju leaderboarda za ${chatroomId}: ${err.message}`);
        }
    });
}

function proveriIResetujMesec(chatroomId) {
    const channelState = state.getChannelState(chatroomId);
    if (!channelState) return;
    const trenutniMesec = dobijTrenutniMesec();
    if (channelState.tekuciMesecLeaderboarda && channelState.tekuciMesecLeaderboarda !== trenutniMesec) {
        const stariMesec = channelState.tekuciMesecLeaderboarda;
        log('INFO', `[${channelState.channelUsername || chatroomId}] Novi mesec detektovan tokom rada bota (${stariMesec} -> ${trenutniMesec}). Resetujem mesečni leaderboard, watchtime i ekonomiju.`);

        channelState.leaderboard = {};
        channelState.leaderboardDeltas = {};
        channelState.leaderboardDirty = false;
        channelState.watchtime = {};
        channelState.watchtimeDeltas = {};
        channelState.watchtimeDirty = false;
        channelState.economy = {};
        channelState.economyDeltas = new Set();
        channelState.economyDirty = false;
        channelState.lastAnnouncedLevel = {};
        channelState.tekuciMesecLeaderboarda = trenutniMesec;
    }
}

function proveriIResetujDan(chatroomId) {
    const channelState = state.getChannelState(chatroomId);
    if (!channelState) return;
    const trenutniDan = dobijTrenutniDan();
    if (!channelState.tekuciDanLeaderboarda) {
        channelState.tekuciDanLeaderboarda = trenutniDan;
        channelState.leaderboardDaily = channelState.leaderboardDaily || {};
        channelState.leaderboardDailyDeltas = channelState.leaderboardDailyDeltas || {};
        channelState.watchtimeDaily = channelState.watchtimeDaily || {};
        channelState.watchtimeDailyDeltas = channelState.watchtimeDailyDeltas || {};
    } else if (channelState.tekuciDanLeaderboarda !== trenutniDan) {
        const stariDan = channelState.tekuciDanLeaderboarda;
        log('INFO', `[${channelState.channelUsername || chatroomId}] Novi dan detektovan tokom rada bota (${stariDan} -> ${trenutniDan}). Resetujem dnevni leaderboard i dnevni watchtime.`);

        channelState.leaderboardDaily = {};
        channelState.leaderboardDailyDeltas = {};
        channelState.watchtimeDaily = {};
        channelState.watchtimeDailyDeltas = {};
        channelState.tekuciDanLeaderboarda = trenutniDan;
    }
}

function evidentirajPoruku(chatroomId, username, poruka, isSub = false) {
    if (!poruka || poruka.trim().length < 3) return;
    if (!isValidUsername(username)) {
        log('WARN', `Blokirano evidentiranje poruke za nevalidno korisničko ime: ${username}`);
        return;
    }

    const channelState = state.getChannelState(chatroomId);
    if (!channelState) return;

    const cleanUsername = sanitizeInput(username);
    const key = cleanUsername.toLowerCase();
    const sada = Date.now();
    const zadnji = channelState.lastPointEarned[key] || 0;
    if (sada - zadnji < config.POINT_COOLDOWN_MS) {
        return;
    }

    proveriIResetujMesec(chatroomId);
    proveriIResetujDan(chatroomId);

    // 1. Mesečni brojač
    if (!channelState.leaderboard[key]) {
        channelState.leaderboard[key] = {
            username: cleanUsername,
            count: 0
        };
    }
    channelState.leaderboard[key].count++;
    channelState.leaderboard[key].username = cleanUsername;

    // 2. Dnevni brojač
    channelState.leaderboardDaily = channelState.leaderboardDaily || {};
    channelState.leaderboardDailyDeltas = channelState.leaderboardDailyDeltas || {};
    if (!channelState.leaderboardDaily[key]) {
        channelState.leaderboardDaily[key] = {
            username: cleanUsername,
            count: 0
        };
    }
    channelState.leaderboardDaily[key].count++;
    channelState.leaderboardDaily[key].username = cleanUsername;

    // Dodaj XP i Poene preko economy modula (sa poštovanjem podešavanja, sub statusa i anti-spam validacije)
    const xpPerMsg = channelState.xp_per_msg || 15;
    const pointsPerMsg = channelState.points_per_msg || 5;
    try {
        const economy = require('./economy');
        economy.dodajXP(chatroomId, cleanUsername, xpPerMsg, pointsPerMsg, isSub, poruka);
    } catch (e) {
        channelState.leaderboard[key].xp = (channelState.leaderboard[key].xp || 0) + xpPerMsg;
        channelState.leaderboard[key].points = (channelState.leaderboard[key].points || 0) + pointsPerMsg;
    }

    channelState.leaderboardDeltas[key] = (channelState.leaderboardDeltas[key] || 0) + 1;
    channelState.leaderboardDailyDeltas[key] = (channelState.leaderboardDailyDeltas[key] || 0) + 1;
    channelState.leaderboardDirty = true;
    channelState.lastPointEarned[key] = sada;

    if (!channelState.leaderboardSaveTimer) {
        channelState.leaderboardSaveTimer = setTimeout(() => {
            sacuvajLeaderboard(chatroomId);
            channelState.leaderboardSaveTimer = null;
        }, config.LEADERBOARD_SAVE_INTERVAL_MS);
        if (channelState.leaderboardSaveTimer && typeof channelState.leaderboardSaveTimer.unref === 'function') {
            channelState.leaderboardSaveTimer.unref();
        }
    }
}

function smanjiPoruku(chatroomId, username, iznos) {
    if (!isValidUsername(username)) return;
    const channelState = state.getChannelState(chatroomId);
    if (!channelState) return;

    const cleanUsername = sanitizeInput(username);
    const key = cleanUsername.toLowerCase();
    if (channelState.leaderboard[key]) {
        channelState.leaderboard[key].count = Math.max(0, channelState.leaderboard[key].count - iznos);
        channelState.leaderboard[key].username = cleanUsername;
        channelState.leaderboardDeltas[key] = (channelState.leaderboardDeltas[key] || 0) - iznos;
        channelState.leaderboardDirty = true;
    }
    if (channelState.leaderboardDaily && channelState.leaderboardDaily[key]) {
        channelState.leaderboardDaily[key].count = Math.max(0, channelState.leaderboardDaily[key].count - iznos);
        channelState.leaderboardDaily[key].username = cleanUsername;
        channelState.leaderboardDailyDeltas[key] = (channelState.leaderboardDailyDeltas[key] || 0) - iznos;
        channelState.leaderboardDirty = true;
    }

    if (channelState.leaderboardDirty && !channelState.leaderboardSaveTimer) {
        channelState.leaderboardSaveTimer = setTimeout(() => {
            sacuvajLeaderboard(chatroomId);
            channelState.leaderboardSaveTimer = null;
        }, config.LEADERBOARD_SAVE_INTERVAL_MS);
        if (channelState.leaderboardSaveTimer && typeof channelState.leaderboardSaveTimer.unref === 'function') {
            channelState.leaderboardSaveTimer.unref();
        }
    }
}

// ─── LJUBAV / BRAKOVI ─────────────────────────────────────────────────────────

async function ucitajLjubav(chatroomId) {
    try {
        if (!KORISTI_SUPABASE || String(chatroomId).startsWith('test_')) return;
        const channelState = state.getChannelState(chatroomId);
        if (!channelState) return;
        const channelUsername = channelState.channelUsername || chatroomId;

        log('INFO', `[${channelUsername}] U\u010ditavam ljubavne podatke sa Supabase baze (love_and_marriages)...`);

        const { data, error } = await sbPanels
            .from('love_and_marriages')
            .select('user1, user2, modifier, is_married, married_at, updated_at')
            .eq('channel_id', chatroomId);

        if (error) throw error;

        if (!channelState.loveMetadata) channelState.loveMetadata = {};

        if (data) {
            data.forEach(row => {
                const key = [row.user1.toLowerCase(), row.user2.toLowerCase()].sort().join('::');
                const rawMod = Number(row.modifier || 0);
                if (rawMod === 0 && !row.is_married) {
                    // Ako u bazi postoji zaostali nivelisani zapis na 0% bez braka, ukloni ga
                    Promise.resolve(
                        sbPanels.from('love_and_marriages').delete().eq('channel_id', chatroomId).eq('user1', row.user1).eq('user2', row.user2)
                    ).catch(() => {});
                    return;
                }
                if (row.modifier !== null && row.modifier !== undefined) {
                    channelState.loveModifiers[key] = row.modifier;
                }
                channelState.loveMetadata[key] = {
                    married_at: row.married_at || null,
                    updated_at: row.updated_at || null
                };
                if (row.is_married) {
                    channelState.marriedCouples[key] = {
                        user1: row.user1,
                        user2: row.user2,
                        datum: row.married_at ? new Date(row.married_at).toLocaleDateString('sr-RS') : '—',
                        married_at: row.married_at || null
                    };
                }
            });
        }

        log('INFO', `[${channelUsername}] U\u010ditani ljubavni podaci sa Supabase (${Object.keys(channelState.loveModifiers).length} modifikatora, ${Object.keys(channelState.marriedCouples).length} brakova).`);
    } catch (err) {
        log('ERR', `Gre\u0161ka pri u\u010ditavanju ljubavnih podataka za ${chatroomId}: ${err.message}`);
    }
}

async function sacuvajLjubav(chatroomId) {
    const channelState = state.getChannelState(chatroomId);
    if (!channelState || !channelState.loveDirty) return;
    if (!KORISTI_SUPABASE || String(chatroomId).startsWith('test_')) {
        channelState.loveDirty = false;
        if (channelState.dirtyLoveKeys) channelState.dirtyLoveKeys.clear();
        return;
    }
    try {
        const allKeys = new Set([
            ...Object.keys(channelState.loveModifiers || {}),
            ...Object.keys(channelState.marriedCouples || {})
        ]);

        const keysToSave = (channelState.dirtyLoveKeys && channelState.dirtyLoveKeys.size > 0)
            ? Array.from(channelState.dirtyLoveKeys)
            : Array.from(allKeys);

        const rowsToUpsert = [];
        const keysToDelete = [];

        for (const key of keysToSave) {
            const [u1, u2] = key.split('::');
            const isMarried = !!channelState.marriedCouples[key];
            const rawMod = channelState.loveModifiers[key] ?? 0;
            const clampedMod = Math.max(-100, Math.min(100, Number(rawMod) || 0));

            // Ako se modifikator iznivelisao vremenom na 0% i par nije u braku,
            // zapis se briše iz baze da ne bi opterećivao bazu (pravi se novi ako ponovo pošalju)
            if (clampedMod === 0 && !isMarried) {
                keysToDelete.push({ user1: (u1 || '').toLowerCase(), user2: (u2 || '').toLowerCase(), key });
                continue;
            }

            const existingMeta = channelState.loveMetadata?.[key];
            const marriedAt = isMarried
                ? (channelState.marriedCouples[key]?.married_at || existingMeta?.married_at || new Date().toISOString())
                : null;
            const isDirectlyModified = channelState.dirtyLoveKeys && channelState.dirtyLoveKeys.has(key);
            const updatedAt = isDirectlyModified
                ? new Date().toISOString()
                : (existingMeta?.updated_at || new Date().toISOString());

            if (!channelState.loveMetadata) channelState.loveMetadata = {};
            channelState.loveMetadata[key] = { married_at: marriedAt, updated_at: updatedAt };
            if (isMarried && channelState.marriedCouples[key]) {
                channelState.marriedCouples[key].married_at = marriedAt;
            }

            rowsToUpsert.push({
                channel_id: chatroomId,
                user1: (u1 || '').toLowerCase(),
                user2: (u2 || '').toLowerCase(),
                modifier: clampedMod,
                is_married: isMarried,
                married_at: marriedAt,
                updated_at: updatedAt
            });
        }

        // 1. Obriši zapise koji su se iznivelisali na 0% i nemaju brak
        for (const item of keysToDelete) {
            try {
                await sbPanels
                    .from('love_and_marriages')
                    .delete()
                    .eq('channel_id', chatroomId)
                    .eq('user1', item.user1)
                    .eq('user2', item.user2);
            } catch (delErr) {
                log('ERR', `Greška pri brisanju nivelisanog 0% ljubavnog zapisa (${item.user1} + ${item.user2}): ${delErr.message}`);
            }
            delete channelState.loveModifiers[item.key];
            if (channelState.loveMetadata) delete channelState.loveMetadata[item.key];
        }

        // 2. Sačuvaj aktivne modifikatore i brakove
        if (rowsToUpsert.length > 0) {
            const { error } = await sbPanels
                .from('love_and_marriages')
                .upsert(rowsToUpsert, { onConflict: 'channel_id,user1,user2' });

            if (error) throw error;
        }

        channelState.loveDirty = false;
        if (channelState.dirtyLoveKeys) {
            channelState.dirtyLoveKeys.clear();
        }
        log('INFO', `[${channelState.channelUsername || chatroomId}] Ljubavni podaci uspešno sinhronizovani sa love_and_marriages (sačuvano: ${rowsToUpsert.length}, obrisano 0%: ${keysToDelete.length}).`);
    } catch (err) {
        log('ERR', `Greška pri čuvanju ljubavnih podataka za ${chatroomId}: ${err.message}`);
    }
}

function osigurajCuvanjeLjubavi(chatroomId) {
    if (String(chatroomId).startsWith('test_')) return;
    const channelState = state.getChannelState(chatroomId);
    if (!channelState) return;
    if (!channelState.loveSaveTimer) {
        channelState.loveSaveTimer = setTimeout(() => {
            sacuvajLjubav(chatroomId);
            channelState.loveSaveTimer = null;
        }, config.LOVE_SAVE_INTERVAL_MS);
        if (channelState.loveSaveTimer && typeof channelState.loveSaveTimer.unref === 'function') {
            channelState.loveSaveTimer.unref();
        }
    }
}

/**
 * Periodični oporavak/normalizacija ljubavi ka 0% (svakih 2h pomera modifikator za 1% bliže nuli)
 * - Ako je modifikator pozitivan (>0): smanjuje se za 1%
 * - Ako je modifikator negativan (<0): povećava se za 1% ka nuli
 */
function normalizujLjubavKaNuli() {
    for (const chatroomId of Object.keys(state.channels)) {
        const channelState = state.channels[chatroomId];
        if (!channelState || !channelState.loveModifiers) continue;

        let dirty = false;
        for (const kljuc in channelState.loveModifiers) {
            const val = channelState.loveModifiers[kljuc];
            if (typeof val !== 'number' || val === 0) continue;

            if (val > 0) {
                channelState.loveModifiers[kljuc] = Math.max(0, val - 1);
                if (!channelState.dirtyLoveKeys) channelState.dirtyLoveKeys = new Set();
                channelState.dirtyLoveKeys.add(kljuc);
                dirty = true;
            } else if (val < 0) {
                channelState.loveModifiers[kljuc] = Math.min(0, val + 1);
                if (!channelState.dirtyLoveKeys) channelState.dirtyLoveKeys = new Set();
                channelState.dirtyLoveKeys.add(kljuc);
                dirty = true;
            }
        }

        if (dirty) {
            channelState.loveDirty = true;
            osigurajCuvanjeLjubavi(chatroomId);
        }
    }
}

async function ucitajUserPlan(userId, chatroomId) {
    const channelState = state.getChannelState(chatroomId);
    if (!channelState) return config.PLAN_LIMITS.free;

    if (!KORISTI_SUPABASE || !userId) {
        channelState.userPlan = 'free';
        channelState.subscriptionStatus = 'active';
        channelState.planLimits = config.PLAN_LIMITS.free;
        return config.PLAN_LIMITS.free;
    }

    try {
        const { data, error } = await supabase
            .from('user_profiles')
            .select('plan, subscription_status, ends_at, renews_at')
            .eq('id', userId)
            .maybeSingle();

        if (error) throw error;

        let rawPlan = 'free';
        let subStatus = 'active';

        if (data) {
            rawPlan = (data.plan || 'free').toLowerCase();
            subStatus = (data.subscription_status || 'active').toLowerCase();

            if (subStatus === 'expired' || (subStatus === 'cancelled' && data.ends_at && new Date(data.ends_at) < new Date())) {
                rawPlan = 'free';
            }
        }

        const planKey = (rawPlan.includes('elite') ? 'elite' : (rawPlan.includes('pro') ? 'pro' : 'free'));
        const limits = config.PLAN_LIMITS[planKey] || config.PLAN_LIMITS.free;

        channelState.userId = userId;
        channelState.userPlan = planKey;
        channelState.subscriptionStatus = subStatus;
        channelState.planLimits = limits;
        return limits;
    } catch (err) {
        log('WARN', `Greška pri učitavanju plana za korisnika ${userId}: ${err.message}`);
        // Ne degradiraj postojeći plan na free ako je ovo privremena mrežna greška (npr. Gateway Timeout)
        if (!channelState.userPlan) {
            channelState.userPlan = 'free';
            channelState.subscriptionStatus = 'active';
            channelState.planLimits = config.PLAN_LIMITS.free;
        }
        return channelState.planLimits || config.PLAN_LIMITS.free;
    }
}

async function ucitajCustomKomande(chatroomId) {
    try {
        if (!KORISTI_SUPABASE) return;
        const channelState = state.getChannelState(chatroomId);
        if (!channelState) return;

        const { data, error } = await sbPanels
            .from('custom_commands')
            .select('id, command, response, cooldown, enabled, min_rank, is_default, usage')
            .eq('channel_id', chatroomId);

        if (error) throw error;

        channelState.customCommands = {};
        if (data) {
            const maxCmds = channelState.planLimits?.maxCustomCommands || 50;
            const enabledRows = data.filter(r => r.enabled !== false).slice(0, maxCmds);
            const disabledRows = data.filter(r => r.enabled === false);
            const limitedData = [...enabledRows, ...disabledRows];
            limitedData.forEach(row => {
                const aliases = row.command.split(',').map(c => c.trim().toLowerCase());
                aliases.forEach(alias => {
                    if (alias) {
                        const minCd = channelState.planLimits?.minCooldownMs || 1000;
                        channelState.customCommands[alias] = {
                            id: row.id,
                            usage: row.usage || 0,
                            response: row.response,
                            cooldown: Math.max(row.cooldown || 5000, minCd),
                            min_rank: row.min_rank || 'everyone',
                            is_default: row.is_default || false,
                            enabled: row.enabled !== false
                        };
                    }
                });
            });
        }
    } catch (err) {
        log('ERR', `Greška pri učitavanju custom komandi za ${chatroomId}: ${err.message}`);
    }
}

// Mapiranje svih aliasa ugrađenih komandi na njihov glavni identifikator u bazi (db_match_key)
const BUILTIN_CMD_TO_DB_KEY = {
    // Leaderboard
    'top': 'top', 'leaderboard': 'top',
    'topchat': 'topchat', 'topchatters': 'topchat', 'topporuke': 'topchat', 'topmessages': 'topchat',
    'topwatchtime': 'topwatchtime', 'topwatch': 'topwatchtime', 'toptime': 'topwatchtime',
    'topcoins': 'topcoins', 'toppoeni': 'topcoins', 'toppoints': 'topcoins',
    'toplevel': 'toplevel', 'topxp': 'toplevel',
    'watchtime': 'watchtime', 'sati': 'watchtime', 'time': 'watchtime',
    'chat': 'chat', 'aktivnost': 'chat', 'poruke': 'chat', 'poruka': 'chat', 'messages': 'chat',
    'points': 'points', 'coins': 'points', 'poeni': 'points', 'bal': 'points',
    'me': 'me', 'stats': 'me', 'profil': 'me', 'profile': 'me',
    'resetleaderboard': 'resetleaderboard', 'resetlb': 'resetleaderboard',

    // Ljubav i brakovi
    'love': 'love', 'mrzim': 'love', 'hate': 'love',
    'posaljiljubav': 'posaljiljubav', 'sendlove': 'posaljiljubav',
    'bacihejt': 'bacihejt', 'sendhate': 'bacihejt',
    'vencaj': 'vencaj', 'marry': 'vencaj', 'propose': 'vencaj',
    'razvod': 'razvod', 'divorce': 'razvod',
    'brakovi': 'brakovi', 'brak': 'brakovi', 'vencani': 'brakovi', 'marriages': 'brakovi', 'couples': 'brakovi',
    'prihvati': 'prihvati', 'accept': 'prihvati', 'da': 'prihvati', 'daaa': 'prihvati', 'prihvatam': 'prihvati', 'pristajem': 'prihvati', 'yes': 'prihvati',
    'odbij': 'odbij', 'decline': 'odbij', 'ne': 'odbij', 'odbijam': 'odbij', 'no': 'odbij',
    'cooldown': 'cooldown', 'coldown': 'cooldown', 'cd': 'cooldown',

    // Mini igre
    'duel': 'duel', 'dvoboj': 'duel',
    'roll': 'roll', 'dice': 'roll',
    'iq': 'iq',
    'samar': 'samar', 'slap': 'samar',
    'ruskirulet': 'ruskirulet', 'rr': 'ruskirulet', 'russianroulette': 'ruskirulet',
    'alkotest': 'alkotest', 'alcohol': 'alkotest', 'bac': 'alkotest',
    'rulet': 'roulette', 'roulette': 'roulette',
    'slot': 'slots', 'slots': 'slots',
    'coinflip': 'coinflip', 'piskoglava': 'coinflip', 'gamble': 'coinflip', 'kockaj': 'coinflip', 'flip': 'coinflip',
    'tocak': 'tocak', 'wheel': 'tocak', 'spin': 'tocak',

    // Song request
    'pesma': 'pesma', 'sr': 'pesma', 'song': 'pesma',
    'queue': 'queue', 'songqueue': 'queue', 'redpesama': 'queue',
    'skip': 'skip', 'skipsong': 'skip', 'preskocipesmu': 'skip',

    // Ranking & Ekonomija
    'rank': 'rank', 'level': 'rank', 'xp': 'rank',
    'daily': 'daily', 'dnevna': 'daily',
    'give': 'give', 'dajpoene': 'give', 'givepoints': 'give',
    'store': 'store', 'shop': 'store', 'prodavnica': 'store',
    'redeem': 'redeem', 'kupi': 'redeem', 'buy': 'redeem',

    // Moderacija
    'permit': 'permit', 'dozvoli': 'permit',
    'addcom': 'addcom', 'dodajkomandu': 'addcom',
    'delcom': 'delcom', 'obrisikomandu': 'delcom',
    'pin': 'pin',
    'unpin': 'unpin',
    'setgame': 'setgame',
    'setlive': 'setlive',
    'osvezi': 'osvezi', 'reload': 'osvezi',

    // Ostalo
    'komande': 'komande', 'help': 'komande', 'pomoc': 'komande', 'commands': 'komande',
    'uptime': 'uptime', 'up': 'uptime',
    'followage': 'followage', 'pratim': 'followage',
    'igra': 'igra', 'game': 'igra',
    'info': 'info',
    'cinjenica': 'cinjenica', 'fact': 'cinjenica',
    'vreme': 'vreme', 'vrijeme': 'vreme', 'weather': 'vreme'
};

function evidentirajKoriscenjeKomande(chatroomId, rawCmdName) {
    try {
        if (!KORISTI_SUPABASE || String(chatroomId).startsWith('test_')) return;
        const channelState = state.getChannelState(chatroomId);
        if (!channelState) return;

        const cleanCmd = (rawCmdName || '').toLowerCase().replace(/^!/, '').trim();
        if (!cleanCmd) return;

        const matchKey = BUILTIN_CMD_TO_DB_KEY[cleanCmd] || cleanCmd;

        // Inkrementiraj memorijski delta brojač
        channelState.commandUsageDeltas = channelState.commandUsageDeltas || {};
        channelState.commandUsageDeltas[matchKey] = (channelState.commandUsageDeltas[matchKey] || 0) + 1;

        // Ako je custom komanda učitana u memoriju, ažuriraj lokalno
        if (channelState.customCommands) {
            for (const key of Object.keys(channelState.customCommands)) {
                if (key === cleanCmd || key === matchKey) {
                    channelState.customCommands[key].usage = (channelState.customCommands[key].usage || 0) + 1;
                }
            }
        }

        // Debounced flush u bazu na svakih 15 sekundi radi sprečavanja zagušenja baze pri burstu
        if (!channelState.commandUsageSaveTimer) {
            channelState.commandUsageSaveTimer = setTimeout(() => {
                sacuvajCommandUsage(chatroomId);
                channelState.commandUsageSaveTimer = null;
            }, 15000);
            if (channelState.commandUsageSaveTimer && typeof channelState.commandUsageSaveTimer.unref === 'function') {
                channelState.commandUsageSaveTimer.unref();
            }
        }
    } catch (err) {
        log('WARN', `Greška pri evidentiranju korišćenja komande '${rawCmdName}' za ${chatroomId}: ${err.message}`);
    }
}

async function sacuvajCommandUsage(chatroomId) {
    try {
        if (!KORISTI_SUPABASE || String(chatroomId).startsWith('test_')) return;
        const channelState = state.getChannelState(chatroomId);
        if (!channelState || !channelState.commandUsageDeltas) return;

        const deltas = channelState.commandUsageDeltas;
        const keys = Object.keys(deltas).filter(k => deltas[k] > 0);
        if (keys.length === 0) return;

        // Atomski kloniramo i čistimo delte pre asinhronog rada
        const pendingDeltas = { ...deltas };
        channelState.commandUsageDeltas = {};

        const { data: existingRows, error: searchErr } = await sbPanels
            .from('custom_commands')
            .select('id, usage, command')
            .eq('channel_id', chatroomId);

        if (searchErr) throw searchErr;

        const rows = existingRows || [];
        for (const cmdKey of Object.keys(pendingDeltas)) {
            const delta = pendingDeltas[cmdKey];
            if (delta <= 0) continue;

            const targetRow = rows.find(r => {
                const names = r.command.split(',').map(n => n.trim().toLowerCase());
                return names.some(n => n === cmdKey);
            });

            if (targetRow) {
                const currentUsage = (targetRow.usage || 0) + delta;
                targetRow.usage = currentUsage;
                await sbPanels
                    .from('custom_commands')
                    .update({ usage: currentUsage, updated_at: new Date().toISOString() })
                    .eq('id', targetRow.id);
            } else {
                const userId = channelState.userId || null;
                const { data: inserted } = await sbPanels
                    .from('custom_commands')
                    .insert({
                        channel_id: chatroomId,
                        user_id: userId,
                        command: cmdKey,
                        response: '',
                        cooldown: 5000,
                        min_rank: 'everyone',
                        enabled: true,
                        is_default: true,
                        usage: delta,
                        created_at: new Date().toISOString(),
                        updated_at: new Date().toISOString()
                    })
                    .select('id, usage, command');
                if (inserted && inserted[0]) {
                    rows.push(inserted[0]);
                }
            }
        }
    } catch (err) {
        log('WARN', `Greška pri čuvanju brojača komandi za ${chatroomId}: ${err.message}`);
    }
}

async function ucitajAlerts(chatroomId) {
    try {
        if (!KORISTI_SUPABASE || String(chatroomId).startsWith('test_')) return;
        const channelState = state.getChannelState(chatroomId);
        if (!channelState) return;

        const { data, error } = await sbPanels
            .from('bot_interaction')
            .select('alert_type, enabled, message, min_amount, min_viewers')
            .eq('channel_id', chatroomId);

        if (error) throw error;

        const alerts = {};
        (data || []).forEach(row => {
            alerts[`${row.alert_type}_enabled`] = row.enabled;
            if (row.message !== null && row.message !== undefined) alerts[`${row.alert_type}_message`] = row.message;
            if (row.alert_type === 'kicks') alerts.kicks_min_amount = row.min_amount ?? 0;
            if (row.alert_type === 'host') alerts.host_min_viewers = row.min_viewers ?? 0;
        });
        channelState.alerts_settings = alerts;
        if (alerts.welcome_message) {
            channelState.welcome_message = alerts.welcome_message;
        }
    } catch (err) {
        log('ERR', `Greška pri učitavanju alertova za ${chatroomId}: ${err.message}`);
    }
}

async function ucitajAutoAnnounces(chatroomId) {
    try {
        if (!KORISTI_SUPABASE || String(chatroomId).startsWith('test_')) return;
        const channelState = state.getChannelState(chatroomId);
        if (!channelState) return;

        const { data, error } = await sbPanels
            .from('auto_messages')
            .select('message, enabled, position')
            .eq('channel_id', chatroomId)
            .order('position', { ascending: true });

        if (error) throw error;

        const limits = channelState.planLimits || config.PLAN_LIMITS.free;
        const maxAnnounces = limits.maxAutoAnnounces !== undefined ? limits.maxAutoAnnounces : 5;
        const rows = Array.isArray(data) ? data : [];
        const parsed = autoTimers.parseAutoMessageRows(rows, maxAnnounces);

        channelState.autoAnnounces = parsed.standardMessages;
        channelState.customTimers = parsed.customTimers;
        channelState.customTimerRuntime = autoTimers.reconcileTimerRuntime(
            parsed.customTimers,
            channelState.customTimerRuntime
        );
    } catch (err) {
        log('ERR', `Greška pri učitavanju auto-najava za ${chatroomId}: ${err.message}`);
    }
}

// Guard mapa: sprečava paralelne reload-ove istog kanala
const _botConfigInFlight = new Map();

async function ucitajBotConfig(chatroomId) {
    if (String(chatroomId).startsWith('test_')) return;
    // In-flight guard: ako je reload već u toku za ovaj kanal, sačekaj isti promise
    if (_botConfigInFlight.has(chatroomId)) {
        return _botConfigInFlight.get(chatroomId);
    }

    const loadPromise = (async () => {
        try {
            if (!KORISTI_SUPABASE || String(chatroomId).startsWith('test_')) return;
            const channelState = state.getChannelState(chatroomId);
            if (!channelState) return;

            const { data, error } = await supabase
                .from('bot_config')
                .select('*')
                .eq('channel_id', chatroomId)
                .maybeSingle();

            if (error) throw error;

            if (data) {
                if (data.user_id) {
                    await ucitajUserPlan(data.user_id, chatroomId);
                }

                const limits = channelState.planLimits || config.PLAN_LIMITS.free;

                // Dinamički override u stanju kanala uz poštovanje limita plana
                channelState.PREFIX = data.prefix || '!';
                channelState.COOLDOWN_MS = Math.max(data.cooldown_ms ?? 3000, limits.minCooldownMs || 3000);
                channelState.SPAM_THRESHOLD = data.spam_threshold ?? 3;
                channelState.SPAM_WINDOW_MS = data.spam_window_ms ?? 15000;

                if (data.stream_pin_msg) {
                    channelState.STREAM_START_PIN_MESSAGE = data.stream_pin_msg;
                } else {
                    channelState.STREAM_START_PIN_MESSAGE = '';
                }

                channelState.feature_leaderboard = limits.allowLeaderboard && (data.feature_leaderboard ?? true);
                channelState.feature_watchtime = limits.allowWatchtime && (data.feature_watchtime ?? true);
                channelState.feature_games = limits.allowGambling && (data.feature_games ?? true);
                channelState.feature_love = limits.allowLove && (data.feature_love ?? true);
                channelState.feature_moderation = limits.allowAdvancedModeration && (data.feature_moderation ?? false);
                channelState.feature_autoresponse = data.feature_autoresponse ?? true;
                channelState.feature_songrequest = limits.allowSongRequest && (data.feature_songrequest ?? false);
                channelState.welcome_message = data.welcome_message || '';
                channelState.botActive = data.bot_active || false;
                channelState.announce_interval_mins = data.announce_interval_mins ?? 15;
                channelState.announce_message_threshold = data.announce_message_threshold ?? 30;
                channelState.announce_time_enabled = data.announce_time_enabled ?? true;
                channelState.announce_msg_enabled = data.announce_msg_enabled ?? true;

                // Paralelizujemo ucitajAlerts, ucitajAutoAnnounces i 4 specifične tabele podešavanja radi maksimalne brzine
                const [_alertsRes, _annRes, modRes, mgRes, srRes, rankRes] = await Promise.allSettled([
                    ucitajAlerts(chatroomId),
                    ucitajAutoAnnounces(chatroomId),
                    sbPanels.from('moderation').select('settings').eq('channel_id', chatroomId).eq('type', 'config').maybeSingle(),
                    sbPanels.from('mini_games').select('enabled, max_bet').eq('channel_id', chatroomId).eq('type', 'config').maybeSingle(),
                    sbPanels.from('song_request').select('*').eq('channel_id', chatroomId).eq('type', 'config').maybeSingle(),
                    sbPanels.from('ranking').select('*').eq('channel_id', chatroomId).eq('type', 'config').maybeSingle()
                ]);

                // Moderation
                if (modRes.status === 'fulfilled' && !modRes.value.error && modRes.value.data) {
                    channelState.moderationSettings = modRes.value.data.settings || {};
                } else {
                    channelState.moderationSettings = {};
                }

                // Mini games
                if (mgRes.status === 'fulfilled' && !mgRes.value.error && mgRes.value.data) {
                    channelState.max_gamble_amount = mgRes.value.data.max_bet ?? 5000;
                    channelState.gamble_enabled = mgRes.value.data.enabled ?? true;
                } else {
                    channelState.max_gamble_amount = 5000;
                    channelState.gamble_enabled = true;
                }

                // Song request
                if (srRes.status === 'fulfilled' && !srRes.value.error && srRes.value.data) {
                    const srData = srRes.value.data;
                    channelState.feature_songrequest = srData.enabled ?? false;
                    channelState.songrequest_settings = {
                        request_role: srData.request_role || 'everyone',
                        cost_points: srData.cost_points ?? 0,
                        points_price: srData.cost_points ?? 0,
                        max_duration_seconds: srData.max_duration_seconds ?? 360,
                        queue: Array.isArray(srData.queue) ? srData.queue : []
                    };
                } else {
                    channelState.feature_songrequest = false;
                    channelState.songrequest_settings = { request_role: 'everyone', cost_points: 0, points_price: 0, max_duration_seconds: 360, queue: [] };
                }

                // Ranking
                if (rankRes.status === 'fulfilled' && !rankRes.value.error && rankRes.value.data) {
                    const rankData = rankRes.value.data;
                    channelState.currency_name = rankData.currency_name || 'Koins';
                    channelState.points_per_msg = rankData.points_per_msg ?? 5;
                    channelState.smart_chat_validation = rankData.smart_chat_validation ?? true;
                    channelState.first_interaction_bonus = rankData.first_interaction_bonus ?? 100;
                    channelState.points_per_watchtime = rankData.points_per_watchtime ?? 20;
                    channelState.level_up_announce = rankData.level_up_announce ?? true;
                    channelState.sub_multiplier = rankData.sub_multiplier ?? 2.0;
                    channelState.sub_bonus_per_msg = rankData.sub_bonus_per_msg ?? 10;
                    channelState.points_per_sub = rankData.points_per_sub ?? 1000;
                    channelState.points_per_gift_sub = rankData.points_per_gift_sub ?? 2000;
                    channelState.points_per_100_kicks = rankData.points_per_100_kicks ?? 500;
                    channelState.daily_streak_bonus = rankData.points_daily_streak ?? 150;
                    channelState.host_raid_bonus = rankData.points_per_raid ?? 300;

                    const maxStoreItems = channelState.userPlan === 'free' ? 10 : (channelState.userPlan === 'pro' ? 50 : 999999);
                    const rawStore = Array.isArray(rankData.store_items) ? rankData.store_items : [];
                    channelState.store_items = rawStore.slice(0, maxStoreItems);
                } else if (rankRes.status === 'rejected') {
                    log('ERR', `Greška pri učitavanju ranking podešavanja za ${chatroomId}: ${rankRes.reason?.message}`);
                }

                if (data.channel_name && data.channel_name !== channelState.channelUsername) {
                    channelState.channelUsername = data.channel_name;
                }

                log('INFO', `⚙️ Bot konfiguracija sinhronizovana za @${channelState.channelUsername} (${(channelState.planLimits || config.PLAN_LIMITS.free).name} Plan). Prefix: '${channelState.PREFIX}', Aktivan: ${channelState.botActive}`);

                try {
                    const channelManager = require('./channelManager');
                    if (channelManager && typeof channelManager.pokreniAutoAnnounceTajmer === 'function') {
                        channelManager.pokreniAutoAnnounceTajmer(channelState.realChatroomId || chatroomId);
                    }
                } catch (_) {}
            } else {
                channelState.botActive = false;
                channelState.autoAnnounces = [];
                try {
                    const channelManager = require('./channelManager');
                    if (channelManager && typeof channelManager.pokreniAutoAnnounceTajmer === 'function') {
                        channelManager.pokreniAutoAnnounceTajmer(channelState.realChatroomId || chatroomId);
                    }
                } catch (_) {}
            }
        } catch (err) {
            log('ERR', `Greška pri učitavanju bot konfiguracije za ${chatroomId}: ${err.message}`);
        } finally {
            _botConfigInFlight.delete(chatroomId);
        }
    })();

    _botConfigInFlight.set(chatroomId, loadPromise);
    return loadPromise;
}

async function ucitajSveAktivneKanale() {
    try {
        if (!KORISTI_SUPABASE) return [];
        log('INFO', 'Učitavam sve aktivne kanale iz bot_config tabele...');
        const { data, error } = await supabase
            .from('bot_config')
            .select('*')
            .eq('bot_active', true);

        if (error) throw error;
        return data || [];
    } catch (err) {
        log('ERR', `Greška pri učitavanju svih aktivnih kanala: ${err.message}`);
        return [];
    }
}

async function sacuvajSongQueue(chatroomId, queue) {
    try {
        const channelState = state.getChannelState(chatroomId);
        if (!channelState) return;

        if (!channelState.songrequest_settings) channelState.songrequest_settings = {};
        channelState.songrequest_settings.queue = queue;

        if (KORISTI_SUPABASE && !chatroomId.startsWith('test_')) {
            const { error } = await sbPanels
                .from('song_request')
                .upsert({
                    channel_id: chatroomId,
                    type: 'config',
                    enabled: channelState.feature_songrequest ?? true,
                    request_role: channelState.songrequest_settings.request_role || 'everyone',
                    cost_points: channelState.songrequest_settings.cost_points ?? 0,
                    max_duration_seconds: channelState.songrequest_settings.max_duration_seconds ?? 360,
                    queue: queue,
                    updated_at: new Date().toISOString()
                }, { onConflict: 'channel_id,type' });

            if (error) throw error;
        }
    } catch (err) {
        log('ERR', `Greška pri čuvanju song request reda za ${chatroomId}: ${err.message}`);
    }
}

async function ucitajSongQueue(chatroomId) {
    try {
        if (!KORISTI_SUPABASE || !sbPanels || String(chatroomId).startsWith('test_')) {
            const channelState = state.getChannelState(chatroomId);
            return channelState?.songrequest_settings?.queue || [];
        }

        const { data, error } = await sbPanels
            .from('song_request')
            .select('queue, enabled, request_role, cost_points, max_duration_seconds')
            .eq('channel_id', chatroomId)
            .eq('type', 'config')
            .maybeSingle();

        if (error) throw error;
        if (data) {
            const channelState = state.getChannelState(chatroomId);
            if (channelState) {
                if (!channelState.songrequest_settings) channelState.songrequest_settings = {};
                channelState.songrequest_settings.queue = Array.isArray(data.queue) ? data.queue : [];
                if (data.enabled !== undefined) channelState.feature_songrequest = !!data.enabled;
                if (data.request_role !== undefined) channelState.songrequest_settings.request_role = data.request_role;
                if (data.cost_points !== undefined) {
                    channelState.songrequest_settings.cost_points = data.cost_points;
                    channelState.songrequest_settings.points_price = data.cost_points;
                }
                if (data.max_duration_seconds !== undefined) {
                    channelState.songrequest_settings.max_duration_seconds = data.max_duration_seconds;
                }
            }
            return Array.isArray(data.queue) ? data.queue : [];
        }
        return [];
    } catch (err) {
        log('ERR', `Greška pri učitavanju song request reda za ${chatroomId}: ${err.message}`);
        const channelState = state.getChannelState(chatroomId);
        return channelState?.songrequest_settings?.queue || [];
    }
}

async function azurirajSongRequestPodesavanja(chatroomId, updateFields) {
    try {
        const channelState = state.getChannelState(chatroomId);
        if (!channelState) return;
        if (!channelState.songrequest_settings) channelState.songrequest_settings = {};
        Object.assign(channelState.songrequest_settings, updateFields);

        if (KORISTI_SUPABASE && !chatroomId.startsWith('test_')) {
            // Realtime Broadcast prema Dashboard-u i Popout Plejeru (npr. volume, playback_state)
            try {
                if (supabase) {
                    const chDashboard = supabase.channel(`song_request_realtime_${chatroomId}`);
                    await chDashboard.send({
                        type: 'broadcast',
                        event: 'player_control',
                        payload: updateFields
                    });
                    const chPopout = supabase.channel(`popout_sr_${chatroomId}`);
                    await chPopout.send({
                        type: 'broadcast',
                        event: 'player_control',
                        payload: updateFields
                    });
                }
            } catch (bErr) {
                // Tihi broadcast fallback
            }

            // Iz updateFields izdvajamo isključivo stvarne kolone tabele song_request
            const validCols = {};
            if (updateFields.enabled !== undefined) validCols.enabled = updateFields.enabled;
            if (updateFields.request_role !== undefined) validCols.request_role = updateFields.request_role;
            if (updateFields.cost_points !== undefined) validCols.cost_points = updateFields.cost_points;
            if (updateFields.max_duration_seconds !== undefined) validCols.max_duration_seconds = updateFields.max_duration_seconds;
            if (updateFields.queue !== undefined) validCols.queue = updateFields.queue;

            if (Object.keys(validCols).length > 0) {
                const { error } = await sbPanels
                    .from('song_request')
                    .upsert({
                        channel_id: chatroomId,
                        type: 'config',
                        ...validCols,
                        updated_at: new Date().toISOString()
                    }, { onConflict: 'channel_id,type' });
                if (error) throw error;
            }
        }
    } catch (err) {
        log('ERR', `Greška pri ažuriranju song request podešavanja za ${chatroomId}: ${err.message}`);
    }
}

async function posaljiKickovAlert(userId, alertType, payloadData) {
    if (!KORISTI_SUPABASE || !supabase || !userId) return;
    try {
        const channelName = `kickov_alerts:${userId}`;
        const channel = supabase.channel(channelName);
        await channel.send({
            type: 'broadcast',
            event: 'alert',
            payload: {
                type: alertType,
                ...payloadData,
                timestamp: Date.now()
            }
        });
    } catch (err) {
        log('ERR', `Greška pri slanju Kickov alerta za ${userId}: ${err.message}`);
    }
}

// ─── EKONOMIJA (XP, LEVEL, COINS) ────────────────────────────────────────────

async function ucitajEkonomiju(chatroomId) {
    try {
        if (!KORISTI_SUPABASE || String(chatroomId).startsWith('test_')) return;
        const channelState = state.getChannelState(chatroomId);
        if (!channelState) return;
        const channelUsername = channelState.channelUsername || chatroomId;

        const { dobijTrenutniMesec } = require('./utils');
        const trenutniMesec = dobijTrenutniMesec();

        log('INFO', `[${channelUsername}] Učitavam ekonomiju (XP/level/coins) iz leaderboard tabele...`);

        const { data, error } = await sbPanels
            .from('leaderboard')
            .select('username, display_name, xp, level, coins, daily_claimed_at, daily_streak')
            .eq('channel_id', chatroomId)
            .eq('month', trenutniMesec);

        if (error) throw error;

        if (data && data.length > 0) {
            data.forEach(row => {
                const key = row.username.toLowerCase();
                channelState.economy[key] = {
                    username: row.display_name || row.username,
                    xp: row.xp || 0,
                    level: row.level || 0,
                    coins: row.coins || 0,
                    daily_claimed_at: row.daily_claimed_at || 0,
                    daily_streak: row.daily_streak || 0
                };
            });
            log('INFO', `[${channelUsername}] Učitana ekonomija iz leaderboard tabele za ${data.length} korisnika.`);
        } else {
            log('INFO', `[${channelUsername}] Nema ekonomskih podataka u leaderboard tabeli za ovaj mesec, počinjemo od nule.`);
        }
    } catch (err) {
        log('ERR', `Greška pri učitavanju ekonomije za ${chatroomId}: ${err.message}`);
    }
}

// Ograničava maksimalan broj paralelnih Supabase I/O operacija (sprečava zagušenje PgBouncer pool-a)
const MAX_CONCURRENT_DB_OPS = 3;
let activeDbOps = 0;
const dbOpsQueue = [];

function limitDbConcurrency(task) {
    return new Promise((resolve, reject) => {
        const executeTask = async () => {
            activeDbOps++;
            try {
                const result = await task();
                resolve(result);
            } catch (err) {
                reject(err);
            } finally {
                activeDbOps--;
                if (dbOpsQueue.length > 0) {
                    const next = dbOpsQueue.shift();
                    next();
                }
            }
        };

        if (activeDbOps < MAX_CONCURRENT_DB_OPS) {
            executeTask();
        } else {
            dbOpsQueue.push(executeTask);
        }
    });
}

function chunkArray(array, size = 40) {
    const chunks = [];
    for (let i = 0; i < array.length; i += size) {
        chunks.push(array.slice(i, i + size));
    }
    return chunks;
}

async function sacuvajEkonomiju(chatroomId) {
    const channelState = state.getChannelState(chatroomId);
    if (!channelState || !channelState.economyDirty) return;

    try {
        if (!KORISTI_SUPABASE || String(chatroomId).startsWith('test_')) {
            channelState.economyDirty = false;
            if (channelState.economyDeltas) channelState.economyDeltas.clear();
            return;
        }

        const dirtyUsers = channelState.economyDeltas;
        if (!dirtyUsers || dirtyUsers.size === 0) {
            channelState.economyDirty = false;
            return;
        }

        const { dobijTrenutniMesec } = require('./utils');
        const trenutniMesec = dobijTrenutniMesec();
        const godinaStr = trenutniMesec.split('-')[1] || String(new Date().getFullYear());

        const rows = [];
        for (const key of dirtyUsers) {
            const user = channelState.economy[key];
            if (!user) continue;
            rows.push({
                channel_id: chatroomId,
                username: key,
                display_name: user.username || key,
                xp: user.xp || 0,
                level: user.level || 0,
                coins: user.coins || 0,
                daily_claimed_at: user.daily_claimed_at || 0,
                daily_streak: user.daily_streak || 0,
                month: trenutniMesec,
                year: godinaStr,
                updated_at: new Date().toISOString()
            });
        }

        if (rows.length === 0) {
            channelState.economyDirty = false;
            return;
        }

        await limitDbConcurrency(async () => {
            const chunks = chunkArray(rows, 40);
            for (const batch of chunks) {
                const { error } = await sbPanels
                    .from('leaderboard')
                    .upsert(batch, { onConflict: 'channel_id,username,month' });

                if (error) throw error;
            }
        });

        channelState.economyDeltas.clear();
        channelState.economyDirty = false;

        if (process.env.DEBUG_DATABASE === 'true') {
            log('INFO', `[${channelState.channelUsername || chatroomId}] Ekonomija sačuvana u leaderboard tabelu za ${rows.length} korisnika.`);
        }
    } catch (err) {
        log('ERR', `Greška pri čuvanju ekonomije za ${chatroomId}: ${err.message}`);
    }
}

async function syncChatroomId(channelName, realChatroomId) {
    try {
        if (!KORISTI_SUPABASE || !supabase || !channelName || !realChatroomId) return;
        await supabase
            .from('channels')
            .update({ id: String(realChatroomId), updated_at: new Date().toISOString() })
            .ilike('username', channelName);
    } catch (err) {
        log('ERR', `Greška u syncChatroomId: ${err.message || err}`);
    }
}

let realtimeChannel = null;
let realtimeDisconnectTimer = null;
let realtimeWasSubscribed = false;
let realtimeWarnedDisconnected = false;

/**
 * Pokreće Supabase Realtime CDC (Change Data Capture) pretplatu na `bot_config` tabelu.
 * Kada strimer izmeni podešavanje na web-u, bot u realnom vremenu automatski
 * osvežava konfiguraciju tog kanala u memoriji bez ručnog osvežavanja.
 */
const realtimeConfigDebounceTimers = new Map();

function ocistiRealtimeDebounceTajmere() {
    for (const timer of realtimeConfigDebounceTimers.values()) {
        clearTimeout(timer);
    }
    realtimeConfigDebounceTimers.clear();

    // Čišćenje preostalih debounce tajmera za čuvanje brojača komandi
    for (const chatroomId of Object.keys(state.channels)) {
        const cState = state.channels[chatroomId];
        if (cState && cState.commandUsageSaveTimer) {
            clearTimeout(cState.commandUsageSaveTimer);
            cState.commandUsageSaveTimer = null;
        }
    }
}

function zaustaviRealtimeSlusalac() {
    ocistiRealtimeDebounceTajmere();
    if (realtimeDisconnectTimer) {
        clearTimeout(realtimeDisconnectTimer);
        realtimeDisconnectTimer = null;
    }
    if (realtimeChannel && supabase) {
        try {
            supabase.removeChannel(realtimeChannel);
        } catch (_) {}
        realtimeChannel = null;
    }
}

function postaviRealtimeSlusalac() {
    if (!KORISTI_SUPABASE || !supabase || realtimeChannel) return;

    try {
        realtimeChannel = supabase
            .channel('bot_realtime_config_sync')
            .on(
                'postgres_changes',
                { event: '*', schema: 'public', table: 'bot_config' },
                (payload) => {
                    const chatroomId = payload?.new?.channel_id || payload?.old?.channel_id;
                    if (chatroomId) {
                        // Debounce od 3 sekunde kako uzastopni autosave-ovi ne bi spamovali reload
                        if (realtimeConfigDebounceTimers.has(chatroomId)) {
                            clearTimeout(realtimeConfigDebounceTimers.get(chatroomId));
                        }
                        const timer = setTimeout(async () => {
                            realtimeConfigDebounceTimers.delete(chatroomId);
                            log('INFO', `[REALTIME] Detektovana izmena u bot_config za chatroomId ${chatroomId}. Sinhronizujem u realnom vremenu...`);
                            await ucitajBotConfig(chatroomId);
                        }, 3000);
                        if (timer && typeof timer.unref === 'function') timer.unref();
                        realtimeConfigDebounceTimers.set(chatroomId, timer);
                    }
                }
            )
            .on(
                'postgres_changes',
                { event: '*', schema: 'public', table: 'song_request' },
                (payload) => {
                    const chatroomId = payload?.new?.channel_id || payload?.old?.channel_id;
                    if (chatroomId) {
                        const channelState = state.getChannelState(chatroomId);
                        if (channelState) {
                            if (payload.eventType === 'DELETE') {
                                if (channelState.songrequest_settings) channelState.songrequest_settings.queue = [];
                            } else if (payload.new) {
                                if (!channelState.songrequest_settings) channelState.songrequest_settings = {};
                                if (Array.isArray(payload.new.queue)) {
                                    const oldFirst = channelState.songrequest_settings?.queue?.[0];
                                    const newFirst = payload.new.queue[0];
                                    const getSongKey = (s) => s ? (s.uid || s.uuid || s.ytId || s.id || `${s.title || ''}_${s.requester || ''}`) : null;
                                    const oldId = getSongKey(oldFirst);
                                    const newId = getSongKey(newFirst);
                                    if (oldId !== newId || (!oldFirst && newFirst) || (oldFirst && !newFirst)) {
                                        channelState.songrequest_voteskips = { songId: newId, voters: new Set() };
                                    }
                                    channelState.songrequest_settings.queue = payload.new.queue;
                                }
                                if (payload.new.enabled !== undefined) {
                                    channelState.feature_songrequest = !!payload.new.enabled;
                                }
                                if (payload.new.max_duration_seconds !== undefined) {
                                    channelState.songrequest_settings.max_duration_seconds = payload.new.max_duration_seconds;
                                }
                                if (payload.new.cost_points !== undefined) {
                                    channelState.songrequest_settings.cost_points = payload.new.cost_points;
                                    channelState.songrequest_settings.points_price = payload.new.cost_points;
                                }
                                if (payload.new.request_role !== undefined) {
                                    channelState.songrequest_settings.request_role = payload.new.request_role;
                                }
                            }
                        }
                    }
                }
            )
            .subscribe((status) => {
                if (status === 'SUBSCRIBED') {
                    if (realtimeDisconnectTimer) {
                        clearTimeout(realtimeDisconnectTimer);
                        realtimeDisconnectTimer = null;
                    }
                    if (!realtimeWasSubscribed) {
                        realtimeWasSubscribed = true;
                        log('INFO', '[REALTIME] Supabase Realtime CDC sinhronizacija aktivna za izmene bota u realnom vremenu.');
                    } else if (realtimeWarnedDisconnected) {
                        realtimeWarnedDisconnected = false;
                        log('INFO', '[REALTIME] Supabase Realtime CDC konekcija uspešno obnovljena.');
                    }
                } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
                    if (!realtimeDisconnectTimer) {
                        realtimeDisconnectTimer = setTimeout(() => {
                            realtimeDisconnectTimer = null;
                            realtimeWarnedDisconnected = true;
                            log('WARN', `[REALTIME] Supabase Realtime CDC konekcija prekinuta (status: ${status}). Supabase će automatski pokušati reko-nekciju.`);
                        }, 15000);
                        if (realtimeDisconnectTimer && typeof realtimeDisconnectTimer.unref === 'function') {
                            realtimeDisconnectTimer.unref();
                        }
                    }
                }
            });
    } catch (err) {
        log('ERR', `[REALTIME] Greška pri pokretanju Realtime CDC slušaoca: ${err.message}`);
    }
}

module.exports = {
    supabase,
    sbPanels,
    KORISTI_SUPABASE,
    sacuvajSongQueue,
    ucitajSongQueue,
    azurirajSongRequestPodesavanja,
    ucitajLeaderboard,
    ucitajEkonomiju,
    sacuvajEkonomiju,
    ucitajLjubav,
    sacuvajLjubav,
    osigurajCuvanjeLjubavi,
    sacuvajLeaderboard,
    proveriIResetujMesec,
    proveriIResetujDan,
    evidentirajPoruku,
    smanjiPoruku,
    ucitajCustomKomande,
    evidentirajKoriscenjeKomande,
    sacuvajCommandUsage,
    ucitajAutoAnnounces,
    ucitajAlerts,
    ucitajBotConfig,
    ucitajUserPlan,
    ucitajSveAktivneKanale,
    posaljiKickovAlert,
    syncChatroomId,
    postaviRealtimeSlusalac,
    zaustaviRealtimeSlusalac,
    ocistiRealtimeDebounceTajmere,
    normalizujLjubavKaNuli,
    limitDbConcurrency
};


