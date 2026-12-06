const TIMER_PREFIX = '__KICKOT_TIMER_V1__:';
const MAX_TIMER_NAME_LEN = 60;
const MAX_MESSAGE_LEN = 500;
const MIN_MSG_ONLY_GAP_MS = 60 * 1000;

function clampInt(value, min, max, fallback) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, parsed));
}

function isCustomTimerRowMessage(message) {
    return typeof message === 'string' && message.startsWith(TIMER_PREFIX);
}

function normalizeCustomTimer(raw, fallbackIdx = 0) {
    if (!raw || typeof raw !== 'object') return null;

    const idRaw = typeof raw.id === 'string' ? raw.id.trim() : '';
    const id = idRaw ? idRaw.slice(0, 80) : `tmr_${fallbackIdx + 1}`;

    const nameRaw = typeof raw.name === 'string' ? raw.name.trim() : '';
    const name = (nameRaw || `Tajmer ${fallbackIdx + 1}`).slice(0, MAX_TIMER_NAME_LEN);

    const intervalMin = clampInt(raw.interval_min_mins, 1, 1440, 5);
    const intervalMaxRaw = raw.interval_max_mins !== undefined && raw.interval_max_mins !== null && raw.interval_max_mins !== ''
        ? clampInt(raw.interval_max_mins, 1, 1440, intervalMin)
        : intervalMin;
    const intervalMax = Math.max(intervalMin, intervalMaxRaw);

    const timeEnabled = raw.time_enabled !== undefined ? Boolean(raw.time_enabled) : true;
    const msgEnabled = raw.msg_enabled !== undefined ? Boolean(raw.msg_enabled) : false;
    const messageThreshold = clampInt(raw.message_threshold, 1, 1000, 10);

    const seen = new Set();
    const messages = [];
    if (Array.isArray(raw.messages)) {
        for (const item of raw.messages) {
            if (typeof item !== 'string') continue;
            const trimmed = item.trim().slice(0, MAX_MESSAGE_LEN);
            if (!trimmed || seen.has(trimmed)) continue;
            seen.add(trimmed);
            messages.push(trimmed);
        }
    }

    return {
        id,
        name,
        enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : true,
        time_enabled: timeEnabled,
        interval_min_mins: intervalMin,
        interval_max_mins: intervalMax,
        msg_enabled: msgEnabled,
        message_threshold: messageThreshold,
        messages
    };
}

function serializeCustomTimer(timer) {
    const normalized = normalizeCustomTimer(timer);
    if (!normalized) return null;
    return TIMER_PREFIX + JSON.stringify(normalized);
}

function parseCustomTimerRow(message, fallbackIdx = 0) {
    if (!isCustomTimerRowMessage(message)) return null;
    try {
        const parsed = JSON.parse(message.slice(TIMER_PREFIX.length));
        return normalizeCustomTimer(parsed, fallbackIdx);
    } catch (_) {
        return null;
    }
}

function parseAutoMessageRows(rows, maxTotalMessages = Infinity) {
    const safeRows = Array.isArray(rows) ? rows : [];
    const cap = Number.isFinite(maxTotalMessages) ? Math.max(0, maxTotalMessages) : Infinity;

    const standardMessages = [];
    const rawTimers = [];

    for (const row of safeRows) {
        if (!row || typeof row.message !== 'string') continue;
        if (isCustomTimerRowMessage(row.message)) {
            const parsedTimer = parseCustomTimerRow(row.message, rawTimers.length);
            if (parsedTimer) {
                rawTimers.push(parsedTimer);
            }
            continue;
        }
        if (row.enabled === false) continue;
        const trimmed = row.message.trim();
        if (!trimmed) continue;
        if (standardMessages.length < cap) {
            standardMessages.push(trimmed);
        }
    }

    let remainingBudget = cap === Infinity ? Infinity : Math.max(0, cap - standardMessages.length);
    const customTimers = rawTimers.map(timer => {
        if (remainingBudget === Infinity) return timer;
        const allowed = timer.messages.slice(0, remainingBudget);
        remainingBudget = Math.max(0, remainingBudget - allowed.length);
        return {
            ...timer,
            messages: allowed
        };
    });

    return { standardMessages, customTimers };
}

function pickNextIntervalMs(minMins, maxMins, randomFn = Math.random) {
    const safeMin = clampInt(minMins, 1, 1440, 5);
    const safeMax = Math.max(safeMin, clampInt(maxMins, 1, 1440, safeMin));
    const minMs = safeMin * 60 * 1000;
    const maxMs = safeMax * 60 * 1000;
    if (maxMs <= minMs) return minMs;
    const r = Math.min(0.9999999, Math.max(0, Number(randomFn()) || 0));
    return minMs + Math.floor(r * (maxMs - minMs + 1));
}

function reconcileTimerRuntime(customTimers, existingRuntime = {}, randomFn = Math.random) {
    const nextRuntime = {};
    const timers = Array.isArray(customTimers) ? customTimers : [];

    for (const timer of timers) {
        const prev = existingRuntime && existingRuntime[timer.id] ? existingRuntime[timer.id] : null;
        const minMs = timer.interval_min_mins * 60 * 1000;
        const maxMs = Math.max(timer.interval_min_mins, timer.interval_max_mins) * 60 * 1000;

        let nextIntervalMs = prev && Number.isFinite(prev.nextIntervalMs) ? prev.nextIntervalMs : 0;
        if (nextIntervalMs < minMs || nextIntervalMs > maxMs) {
            nextIntervalMs = pickNextIntervalMs(timer.interval_min_mins, timer.interval_max_mins, randomFn);
        }

        const lastMsgIdx = prev && Number.isInteger(prev.lastMsgIdx) && prev.lastMsgIdx < timer.messages.length
            ? prev.lastMsgIdx
            : -1;

        nextRuntime[timer.id] = {
            lastSentTs: prev && Number.isFinite(prev.lastSentTs) ? prev.lastSentTs : 0,
            msgsSinceLast: prev && Number.isFinite(prev.msgsSinceLast) ? prev.msgsSinceLast : 0,
            lastMsgIdx,
            nextIntervalMs
        };
    }

    return nextRuntime;
}

function resetCustomTimerRuntime(channelState, isLiveStart = false, now = Date.now(), randomFn = Math.random) {
    if (!channelState) return;
    if (!channelState.customTimerRuntime) channelState.customTimerRuntime = {};
    const timers = Array.isArray(channelState.customTimers) ? channelState.customTimers : [];

    for (const timer of timers) {
        const existing = channelState.customTimerRuntime[timer.id];
        channelState.customTimerRuntime[timer.id] = {
            lastSentTs: isLiveStart ? now : 0,
            msgsSinceLast: 0,
            lastMsgIdx: existing && Number.isInteger(existing.lastMsgIdx) ? existing.lastMsgIdx : -1,
            nextIntervalMs: isLiveStart
                ? pickNextIntervalMs(timer.interval_min_mins, timer.interval_max_mins, randomFn)
                : 0
        };
    }
}

function incrementCustomTimerMessages(channelState) {
    if (!channelState) return;
    const timers = Array.isArray(channelState.customTimers) ? channelState.customTimers : [];
    if (timers.length === 0) return;

    if (!channelState.customTimerRuntime) channelState.customTimerRuntime = {};
    for (const timer of timers) {
        if (!timer.enabled || !timer.messages || timer.messages.length === 0) continue;
        if (!channelState.customTimerRuntime[timer.id]) {
            channelState.customTimerRuntime[timer.id] = {
                lastSentTs: 0,
                msgsSinceLast: 0,
                lastMsgIdx: -1,
                nextIntervalMs: pickNextIntervalMs(timer.interval_min_mins, timer.interval_max_mins)
            };
        }
        channelState.customTimerRuntime[timer.id].msgsSinceLast =
            (channelState.customTimerRuntime[timer.id].msgsSinceLast || 0) + 1;
    }
}

function hasActiveCustomTimer(channelState) {
    if (!channelState || !Array.isArray(channelState.customTimers)) return false;
    return channelState.customTimers.some(
        timer => timer && timer.enabled && (timer.time_enabled || timer.msg_enabled) && Array.isArray(timer.messages) && timer.messages.length > 0
    );
}

function evaluateCustomTimers(channelState, now = Date.now(), randomFn = Math.random) {
    if (!channelState || !channelState.botActive || !channelState.isStreamLive || channelState.isModerator === false) {
        return [];
    }

    const timers = Array.isArray(channelState.customTimers) ? channelState.customTimers : [];
    if (timers.length === 0) return [];
    if (!channelState.customTimerRuntime) channelState.customTimerRuntime = {};

    const toSend = [];

    for (const timer of timers) {
        if (!timer || !timer.enabled) continue;
        const messages = Array.isArray(timer.messages) ? timer.messages : [];
        if (messages.length === 0) continue;

        const timeEnabled = !!timer.time_enabled;
        const msgEnabled = !!timer.msg_enabled;
        if (!timeEnabled && !msgEnabled) continue;

        let rt = channelState.customTimerRuntime[timer.id];
        if (!rt) {
            rt = {
                lastSentTs: 0,
                msgsSinceLast: 0,
                lastMsgIdx: -1,
                nextIntervalMs: pickNextIntervalMs(timer.interval_min_mins, timer.interval_max_mins, randomFn)
            };
            channelState.customTimerRuntime[timer.id] = rt;
        }

        if (!rt.lastSentTs) {
            rt.lastSentTs = now;
            if (!rt.nextIntervalMs) {
                rt.nextIntervalMs = pickNextIntervalMs(timer.interval_min_mins, timer.interval_max_mins, randomFn);
            }
            continue;
        }

        const minMs = timer.interval_min_mins * 60 * 1000;
        const maxMs = Math.max(timer.interval_min_mins, timer.interval_max_mins) * 60 * 1000;
        if (!rt.nextIntervalMs || rt.nextIntervalMs < minMs || rt.nextIntervalMs > maxMs) {
            rt.nextIntervalMs = pickNextIntervalMs(timer.interval_min_mins, timer.interval_max_mins, randomFn);
        }

        const timePassed = now - rt.lastSentTs;
        const msgsPassed = rt.msgsSinceLast || 0;
        const threshold = clampInt(timer.message_threshold, 1, 1000, 10);

        let shouldTrigger = false;
        if (timeEnabled && msgEnabled) {
            if (timePassed >= rt.nextIntervalMs && msgsPassed >= threshold) {
                shouldTrigger = true;
            }
        } else if (timeEnabled && !msgEnabled) {
            if (timePassed >= rt.nextIntervalMs) {
                shouldTrigger = true;
            }
        } else if (!timeEnabled && msgEnabled) {
            if (msgsPassed >= threshold && timePassed >= MIN_MSG_ONLY_GAP_MS) {
                shouldTrigger = true;
            }
        }

        if (!shouldTrigger) continue;

        let idx;
        if (messages.length === 1) {
            idx = 0;
        } else {
            let guard = 0;
            do {
                const r = Math.min(0.9999999, Math.max(0, Number(randomFn()) || 0));
                idx = Math.floor(r * messages.length);
                guard++;
            } while (idx === rt.lastMsgIdx && guard < 10);
            if (idx === rt.lastMsgIdx) {
                idx = (rt.lastMsgIdx + 1) % messages.length;
            }
        }

        rt.lastMsgIdx = idx;
        rt.msgsSinceLast = 0;
        rt.lastSentTs = now;
        rt.nextIntervalMs = pickNextIntervalMs(timer.interval_min_mins, timer.interval_max_mins, randomFn);

        toSend.push({
            timer,
            message: messages[idx],
            nextIntervalMs: rt.nextIntervalMs
        });
    }

    return toSend;
}

module.exports = {
    TIMER_PREFIX,
    MAX_TIMER_NAME_LEN,
    MAX_MESSAGE_LEN,
    clampInt,
    isCustomTimerRowMessage,
    normalizeCustomTimer,
    serializeCustomTimer,
    parseCustomTimerRow,
    parseAutoMessageRows,
    pickNextIntervalMs,
    reconcileTimerRuntime,
    resetCustomTimerRuntime,
    incrementCustomTimerMessages,
    hasActiveCustomTimer,
    evaluateCustomTimers
};
