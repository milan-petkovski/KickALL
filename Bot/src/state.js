const config = require('./config');
const channels = {};

function getChannelState(chatroomId) {
    if (!chatroomId) return null;
    const id = String(chatroomId);
    if (!channels[id]) {
        channels[id] = {
            // Pricing Plan & Korisnički Podaci
            userId: null,
            userPlan: 'free',
            subscriptionStatus: 'active',
            planLimits: config.PLAN_LIMITS.free,

            // In-memory data
            leaderboard: {},
            leaderboardDeltas: {},
            leaderboardDaily: {},
            leaderboardDailyDeltas: {},
            economy: {},          // Per-user ekonomija: { xp, level, coins, daily_claimed_at, daily_streak }
            economyDeltas: new Set(), // Usernames koji su se promenili od poslednjeg save-a
            loveModifiers: {},
            marriedCouples: {},
            loveMetadata: {},
            dirtyLoveKeys: new Set(),
            watchtime: {},
            watchtimeDeltas: {},
            watchtimeDaily: {},
            watchtimeDailyDeltas: {},
            customCommands: {},
            autoAnnounces: [],
            customTimers: [],
            customTimerRuntime: {},
            botActive: false,

            // State / Trackers
            pendingProposals: {},
            lastPointEarned: {},
            cooldowns: {},
            lastWarned: {},
            spamTracker: {},
            rapidTracker: {},
            loveHateCooldowns: {},
            weatherCache: {},
            lastSpamPenalty: {},
            welcomedUsers: new Set(),
            warningsCount: new Map(),
            permits: new Map(),
            duplicateTracker: new Map(),
            moderationSettings: {},

            // Watchtime Trackers
            watchtimeDirty: false,
            watchtimeActiveViewers: new Set(),
            watchtimeLastSeen: {},

            // Ekonomija Dirty Tracking
            economyDirty: false,

            // Flags i statusi
            leaderboardDirty: false,
            loveDirty: false,
            tekuciMesecLeaderboarda: '',
            tekuciDanLeaderboarda: '',
            isStreamLive: false,
            isFirstLiveCheck: true,
            manualGameName: '',
            manualStreamStartTs: 0,
            porukePosleAnnounce: 0,
            zadnjaAutoPorukaTs: 0,
            zadnjiAutoPorukaIdx: -1,
            cachedIgra: null,
            cachedIgraTs: 0,
            smart_chat_validation: true,

            // Dinamičke konfiguracione vrednosti iz baze
            PREFIX: '!',
            COOLDOWN_MS: 3000,
            SPAM_THRESHOLD: 3,
            SPAM_WINDOW_MS: 15000,
            STREAM_START_PIN_MESSAGE: '',
            welcome_message: '',
            alerts_settings: {},
            feature_leaderboard: true,
            feature_watchtime: true,
            feature_games: true,
            feature_love: true,
            feature_moderation: false,
            feature_autoresponse: true,
            feature_songrequest: false,
            songrequest_settings: {},

            // Ekonomija, Nivoi & Kockanje
            currency_name: 'Coins',
            xp_per_msg: 15,
            points_per_msg: 5,
            xp_per_watchtime: 50,
            points_per_watchtime: 20,
            level_up_announce: true,
            gamble_enabled: true,
            max_gamble_amount: 5000,
            store_enabled: true,
            store_items: [],
            store_redemptions: [],
            pendingDuels: {},

            announce_interval_mins: 15,
            announce_message_threshold: 30,
            announce_time_enabled: true,
            announce_msg_enabled: true,

            // Naziv kanala
            channelUsername: '',

            // Slanje poruka red (Leaky Bucket tempo i 429 zaštita)
            isProcessingQueue: false,
            messageQueue: [],
            lastSentTimestamp: 0,
            rateLimitUntil: 0,
            queueDrainTimer: null,

            // Red čekanja komandi (ako stignu dok je aktivan cooldown)
            queuedCommands: {},

            // Kanalski tajmeri
            leaderboardSaveTimer: null,
            loveSaveTimer: null,
            watchtimeSaveTimer: null,
            economySaveTimer: null,
            autoAnnounceTimer: null
        };
    }
    return channels[id];
}

module.exports = {
    channels,
    getChannelState,

    // Globalni WebSocket / Centrifuge i statusi konekcije
    ws: null,
    centrifuge: null,
    isConnected: false,
    reconnectAttempt: 0,
    heartbeatTimer: null,
    tokenRotationTimer: null,
    watchtimeTickTimer: null,

    // Globalni status autentifikacije bota
    isBotAuthenticated: true,
    lastAuthErrorTs: 0,
    authErrorCount: 0,

    // Split-brain prevencija, distributed lock i graceful shutdown status
    instanceId: null,
    isLeader: true,
    isShuttingDown: false,
    leaderLockTimer: null,
    clusterChannel: null,

    // Reconnect i konekcioni guard-ovi
    isConnecting: false,
    reconnectTimer: null,
    connectingTimeout: null,
    livenessWatchdogTimer: null,

    // Globalni periodični tajmeri
    syncSubscriptionsTimer: null,
    checkLiveTimer: null,
    loveNormalizationTimer: null,
    memoryCleanupTimer: null,
    realtimeBotConfigDebounceTimers: new Map(),
    userProfileDebounceTimers: new Map()
};


