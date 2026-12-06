/* ═══════════════════════════════════════════════════════════
   Kickot Dashboard — app logic (dashboard.js)
   Supabase CRUD + Real-time + UI
   ═══════════════════════════════════════════════════════════ */

// ── Trenutno čišćenje URL fragmenta tokena radi bezbednosti ────
(function sanitizeUrlHashToken() {
  if (window.location.hash && window.location.hash.includes('kick_token=')) {
    try {
      const hashParams = new URLSearchParams(window.location.hash.substring(1));
      const hashToken = hashParams.get('kick_token');
      if (hashToken) {
        sessionStorage.setItem('kick_access_token', hashToken);
        localStorage.removeItem('kick_access_token');
        const tokenType = hashParams.get('token_type') || 'Bearer';
        localStorage.setItem('kick_token_type', tokenType);
        localStorage.setItem('kick_session_active', Date.now().toString());
      }
      if (window.history && window.history.replaceState) {
        const cleanUrl = window.location.pathname + window.location.search;
        window.history.replaceState(null, '', cleanUrl);
      }
    } catch (e) {
      console.warn('Error sanitizing hash token:', e);
    }
  }
})();

// ── Global Error Handling for Unhandled Promise Rejections ──
if (typeof window !== 'undefined') {
  window.addEventListener('unhandledrejection', (event) => {
    console.error('Unhandled promise rejection:', event.reason);
    if (typeof showToast === 'function') {
      const msg = event?.reason?.message || '';
      if (!msg.includes('AbortError')) {
        showToast('error', 'Došlo je do neočekivane greške.');
      }
    }
  });
}

// ── Performance & Memory Lifecycle Utilities ──────────────────
const TimerRegistry = {
  _timers: new Map(),
  _currentPanel: 'overview',

  setCurrentPanel(panelId) {
    this._currentPanel = panelId;
  },

  registerInterval(panelId, fn, delay) {
    const id = setInterval(fn, delay);
    if (!this._timers.has(panelId)) {
      this._timers.set(panelId, new Set());
    }
    this._timers.get(panelId).add({ id, type: 'interval' });
    return id;
  },

  registerTimeout(panelId, fn, delay) {
    const id = setTimeout(() => {
      this.unregister(panelId, id);
      fn();
    }, delay);
    if (!this._timers.has(panelId)) {
      this._timers.set(panelId, new Set());
    }
    this._timers.get(panelId).add({ id, type: 'timeout' });
    return id;
  },

  unregister(panelId, id) {
    const set = this._timers.get(panelId);
    if (!set) return;
    for (const item of set) {
      if (item.id === id) {
        set.delete(item);
        break;
      }
    }
  },

  clearAllForPanel(panelId) {
    const set = this._timers.get(panelId);
    if (!set) return;
    for (const item of set) {
      if (item.type === 'interval') {
        clearInterval(item.id);
      } else {
        clearTimeout(item.id);
      }
    }
    this._timers.delete(panelId);
  },

  clearAll() {
    for (const panelId of Array.from(this._timers.keys())) {
      this.clearAllForPanel(panelId);
    }
  }
};
window.TimerRegistry = TimerRegistry;

function rAFThrottle(fn) {
  let rAF = null;
  return function(...args) {
    if (rAF !== null) return;
    rAF = requestAnimationFrame(() => {
      rAF = null;
      fn.apply(this, args);
    });
  };
}
window.rAFThrottle = rAFThrottle;

function debounce(fn, wait = 300) {
  let timeout;
  const debounced = function(...args) {
    clearTimeout(timeout);
    timeout = setTimeout(() => fn.apply(this, args), wait);
  };
  debounced.cancel = () => clearTimeout(timeout);
  return debounced;
}
window.debounce = debounce;

function withTimeout(promise, ms = 8000, fallbackVal = null) {
  let timer;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => {
      console.warn(`[Kickot] Network operation timed out after ${ms}ms`);
      resolve(fallbackVal);
    }, ms);
  });
  return Promise.race([
    promise.then((res) => {
      clearTimeout(timer);
      return res;
    }).catch((err) => {
      clearTimeout(timer);
      throw err;
    }),
    timeoutPromise
  ]);
}
window.withTimeout = withTimeout;

// ── Configuration Check ───────────────────────────────────────
if (!window.KickotConfig) {
  throw new Error('KickotConfig not loaded. Please ensure config.js is loaded before dashboard.js');
}

// Use KickAll CONFIG if available, otherwise use Kickot config
const CONFIG = window.CONFIG || window.KickotConfig;

// ── Supabase Init ──────────────────────────────────────────
const { createClient } = window.supabase;

// Supabase konfiguracija dolazi iskljucivo iz js/config.js (window.CONFIG)
// Nikad ne koristiti hardkodovane fallback vrednosti
const supabaseUrl = CONFIG.SUPABASE?.URL;
const supabaseAnonKey = CONFIG.SUPABASE?.ANON_KEY;

if (!supabaseUrl || !supabaseAnonKey) {
  throw new Error('[Kickot Dashboard] Supabase URL ili ANON_KEY nije dostupan iz window.CONFIG. Proverite da je js/config.js ucitan pre dashboard.js.');
}

// Use same storage key as KickAll for shared auth session
const storageKey = CONFIG.SUPABASE?.STORAGE_KEY || 'kickbot-supabase-auth';

const sb = createClient(supabaseUrl, supabaseAnonKey, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: true,
    storage: window.localStorage,
    storageKey: storageKey
  }
});

// ── State ─────────────────────────────────────────────────
let currentUser = null;
let currentChannels = [];   // [{id, username, is_primary}]
let managedChannels = [];   // [{id, username, avatar, is_managed: true, owner_id}]
let activeChannel = null; // {id, username}
window.activeChannel = null;
let currentChannelConfig = {}; // cached bot_config payload
function getChannelOwnerId() {
  if (activeChannel && activeChannel.is_managed && activeChannel.owner_id) {
    return activeChannel.owner_id;
  }
  return currentUser ? currentUser.id : null;
}
let allCommands = [];   // cached custom commands
let allLeaderboard = [];   // cached leaderboard rows
let allWatchtime = [];   // cached watchtime rows
let allMarriages = [];   // cached marriages
let allLoveStatuses = [];  // cached love modifiers
const avatarCache = {};
let currentEconomyTab = localStorage.getItem('active-economy-tab') || 'config';
let currentMinigamesTab = localStorage.getItem('active-minigames-tab') || 'overview';

// ── Pricing Plan Limits ───────────────────────────────────────
let currentUserPlan = 'free';

const PLAN_LIMITS = {
  free: {
    name: 'Free',
    label: 'BESPLATNO',
    badgeClass: 'plan-badge-free',
    maxCustomCommands: 50,
    maxAutoAnnounces: 5,
    maxSongQueue: 25,
    maxLeaderboardItems: 20,
    maxLoveMarriages: 50, // 50 parova = 100 ljudi
    customBotAllowed: false,
    maxChannels: 1,
    maxManagers: 5,
    maxStoreItems: 10,
    customPenaltySettings: false,
    minCooldownMs: 3000,
    allowGambling: false,
    allowLove: true,
    allowLeaderboard: true,
    allowWatchtime: true,
    allowAdvancedModeration: false,
    allowSongRequest: false
  },
  pro: {
    name: 'Pro',
    label: 'PRO',
    badgeClass: 'plan-badge-pro',
    maxCustomCommands: 200,
    maxAutoAnnounces: 50,
    maxSongQueue: 50,
    maxLeaderboardItems: Infinity,
    maxLoveMarriages: Infinity,
    customBotAllowed: true,
    maxChannels: 5,
    maxManagers: 10,
    maxStoreItems: 50,
    customPenaltySettings: true,
    minCooldownMs: 1000,
    allowGambling: true,
    allowLove: true,
    allowLeaderboard: true,
    allowWatchtime: true,
    allowAdvancedModeration: true,
    allowSongRequest: true
  },
  elite: {
    name: 'Elite',
    label: 'ELITE',
    badgeClass: 'plan-badge-elite',
    maxCustomCommands: Infinity,
    maxAutoAnnounces: Infinity,
    maxSongQueue: Infinity,
    maxLeaderboardItems: Infinity,
    maxLoveMarriages: Infinity,
    customBotAllowed: true,
    maxChannels: Infinity,
    maxManagers: Infinity,
    maxStoreItems: Infinity,
    customPenaltySettings: true,
    minCooldownMs: 500,
    allowGambling: true,
    allowLove: true,
    allowLeaderboard: true,
    allowWatchtime: true,
    allowAdvancedModeration: true,
    allowSongRequest: true
  },
  vip: {
    name: 'Elite',
    label: 'ELITE',
    badgeClass: 'plan-badge-elite',
    maxCustomCommands: Infinity,
    maxAutoAnnounces: Infinity,
    maxSongQueue: Infinity,
    maxLeaderboardItems: Infinity,
    maxLoveMarriages: Infinity,
    customBotAllowed: true,
    maxChannels: Infinity,
    maxManagers: Infinity,
    maxStoreItems: Infinity,
    customPenaltySettings: true,
    minCooldownMs: 500,
    allowGambling: true,
    allowLove: true,
    allowLeaderboard: true,
    allowWatchtime: true,
    allowAdvancedModeration: true,
    allowSongRequest: true
  }
};

function getPlanLimits() {
  let p = 'free';
  if (activeChannel && activeChannel.owner_plan) {
    p = activeChannel.owner_plan.toLowerCase();
  } else if (activeChannel && activeChannel.is_managed) {
    p = (activeChannel.owner_plan || 'free').toLowerCase();
  } else {
    p = (currentUserPlan || 'free').toLowerCase();
  }
  // Map business to elite
  if (p === 'business') p = 'elite';
  return PLAN_LIMITS[p] || PLAN_LIMITS.free;
}

function openUpgradeModal(feature) {
  const modalNote = document.getElementById('upgradeModalNote');

  if (feature === 'commands') {
    if (modalNote) modalNote.textContent = 'Dostignut je limit prilagođenih komandi za tvoj paket (Free: 50 | Pro: 200 | Elite: Neograničeno). Nadogradi nalog za više komandi!';
  } else if (feature === 'announces') {
    if (modalNote) modalNote.textContent = 'Dostignut je limit automatskih poruka za tvoj paket (Free: 5 | Pro: 50 | Elite: Neograničeno). Nadogradi nalog za više poruka!';
  } else if (feature === 'customBot') {
    if (modalNote) modalNote.textContent = 'Custom bot ime (sopstveni bot nalog) je dostupan samo za PRO i ELITE paket!';
  } else if (feature === 'leaderboard') {
    if (modalNote) modalNote.textContent = 'Besplatni paket prikazuje samo Top 20 gledalaca na rang listi. Nadogradi na PRO za sve gledaoce!';
  } else if (feature === 'channels') {
    if (modalNote) modalNote.textContent = 'Dostignut je limit kanala za tvoj paket (Free: 1 | Pro: 5 | Elite: Neograničeno). Nadogradi nalog za više kanala!';
  } else if (feature === 'managers') {
    if (modalNote) modalNote.textContent = 'Dostignut je limit menadžera za tvoj paket (Free: 5 | Pro: 10 | Elite: Neograničeno). Nadogradi nalog za više menadžera!';
  } else if (feature === 'customPenalty' || feature === 'moderation') {
    if (modalNote) modalNote.textContent = 'Individualne kazne za filtere i napredna pravila moderacije su dostupni samo za PRO i ELITE paket!';
  } else if (feature === 'storeItems') {
    if (modalNote) modalNote.textContent = 'Dostignut je limit artikala u prodavnici za tvoj paket (Free: 10 | Pro: 50 | Elite: Neograničeno). Nadogradi nalog za više artikala!';
  } else {
    if (modalNote) modalNote.textContent = 'Nadogradi svoj paket za veće limite, napredne funkcije i neograničenu automatizaciju!';
  }

  // Update plan buttons based on current plan
  updatePlanButtons();

  // Reset to monthly view
  togglePricing('monthly');
  openModal('upgradeModal');
}

function selectFreePlan() {
  const currentPlan = (currentUserPlan || 'free').toLowerCase();
  if (currentPlan === 'free') {
    showToast('info', 'Već se nalaziš na Besplatnom (Free) paketu.');
    return;
  }

  // Open custom dark-themed confirmation modal
  openModal('downgradeFreeModal');
}
window.selectFreePlan = selectFreePlan;

async function confirmDowngradeToFree() {
  const btn = document.getElementById('confirmDowngradeFreeBtn');
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner-border spinner-border-sm" role="status" aria-hidden="true"></span> Prebacivanje...`;
  }

  try {
    if (currentUser && currentUser.id) {
      await sb.from('user_profiles')
        .update({ plan: 'free', updated_at: new Date().toISOString() })
        .eq('id', currentUser.id);
    }

    currentUserPlan = 'free';
    if (currentUserProfileData) currentUserProfileData.plan = 'free';
    if (activeChannel) {
      activeChannel.owner_plan = 'free';
    }

    updateSidebarUserPlanAndRole();
    renderPlanLimitBanners();
    applyPenaltySettingsRestrictions();
    updatePlanButtons();

    closeModal('downgradeFreeModal');
    closeModal('upgradeModal');
    showToast('success', 'Uspešno prebačeno na Besplatni (Free) paket!');
  } catch (err) {
    console.error('Greška pri promeni paketa na free:', err);
    showToast('error', 'Došlo je do greške pri promeni paketa.');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Potvrdi i Pređi na Free';
    }
  }
}
window.confirmDowngradeToFree = confirmDowngradeToFree;

function updatePlanButtons() {
  let currentPlan = (currentUserPlan || 'free').toLowerCase();
  if (currentPlan === 'business') currentPlan = 'elite';

  // --- Monthly pricing buttons (resolved by ID, not fragile :nth-child) ---
  const monthlyFreeBtn  = document.getElementById('monthlyFreeCheckoutBtn');
  const monthlyProBtn   = document.getElementById('monthlyProCheckoutBtn');
  const monthlyEliteBtn = document.getElementById('monthlyEliteCheckoutBtn');

  // --- Yearly pricing buttons ---
  const yearlyFreeBtn  = document.getElementById('yearlyFreeCheckoutBtn');
  const yearlyProBtn   = document.getElementById('yearlyProCheckoutBtn');
  const yearlyEliteBtn = document.getElementById('yearlyEliteCheckoutBtn');

  // Helper: turn an <a> into a disabled "current plan" <button> in-place.
  // The orphan-guard (tagName check) prevents a crash when called twice on the
  // same node (after the first call the anchor is already replaced with a button).
  function markCurrent(el, extraStyle) {
    if (!el) return;
    if (el.tagName === 'A') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = el.id; // preserve ID so subsequent calls find the button by ID
      btn.className = 'btn btn-primary';
      btn.style.cssText = 'width:100%;margin-top:auto;text-align:center;padding:12px;font-weight:600;opacity:0.6;cursor:default;' + (extraStyle || '');
      btn.disabled = true;
      btn.textContent = 'Tvoj trenutni paket';
      el.parentNode.replaceChild(btn, el);
    } else if (el.tagName === 'BUTTON') {
      // Already replaced – just keep it disabled
      el.disabled = true;
      el.textContent = 'Tvoj trenutni paket';
      el.style.opacity = '0.6';
      el.style.cursor = 'default';
    }
  }

  function markAvailable(el, defaultText, checkoutAction) {
    if (!el) return;
    el.style.display = 'inline-flex';
    el.disabled = false;
    el.style.opacity = '1';
    el.style.cursor = 'pointer';
    el.style.pointerEvents = 'auto';
    el.style.background = '';
    el.style.color = '';
    if (defaultText) el.textContent = defaultText;
    if (checkoutAction) {
      el.onclick = (e) => {
        if (e && e.preventDefault) e.preventDefault();
        checkoutAction();
      };
    }
  }

  // --- Free plan ---
  [monthlyFreeBtn, yearlyFreeBtn].forEach(btn => {
    if (!btn) return;
    if (currentPlan === 'free') {
      btn.textContent = 'Tvoj trenutni paket';
      btn.disabled = true;
      btn.style.opacity = '0.6';
      btn.style.cursor = 'default';
      btn.style.pointerEvents = 'none';
      btn.onclick = null;
    } else {
      markAvailable(btn, 'Izaberi Free', () => selectFreePlan());
    }
  });

  // --- Pro plan ---
  if (currentPlan === 'pro') {
    markCurrent(monthlyProBtn);
    markCurrent(yearlyProBtn);
  } else {
    markAvailable(monthlyProBtn, 'Izaberi Pro →', () => openCheckout('pro', 'monthly'));
    markAvailable(yearlyProBtn, 'Izaberi Pro →', () => openCheckout('pro', 'yearly'));
  }

  // --- Elite plan ---
  const eliteStyle = 'background:#53FC18;color:#0E0E1D;font-weight:700;';
  if (currentPlan === 'elite') {
    markCurrent(monthlyEliteBtn, eliteStyle);
    markCurrent(yearlyEliteBtn, eliteStyle);
  } else {
    markAvailable(monthlyEliteBtn, 'Izaberi Elite →', () => openCheckout('elite', 'monthly'));
    markAvailable(yearlyEliteBtn, 'Izaberi Elite →', () => openCheckout('elite', 'yearly'));
  }
}



function togglePricing(type) {
  currentPricingPeriod = type;
  const monthlyPricing = document.getElementById('monthlyPricing');
  const yearlyPricing = document.getElementById('yearlyPricing');
  const monthlyBtn = document.getElementById('monthlyBtn');
  const yearlyBtn = document.getElementById('yearlyBtn');

  if (!monthlyPricing || !yearlyPricing || !monthlyBtn || !yearlyBtn) return;

  if (type === 'monthly') {
    monthlyPricing.style.setProperty('display', 'grid', 'important');
    yearlyPricing.style.setProperty('display', 'none', 'important');
    monthlyBtn.style.setProperty('background', 'var(--app-primary, #8B5CF6)', 'important');
    monthlyBtn.style.setProperty('color', '#ffffff', 'important');
    yearlyBtn.style.setProperty('background', 'transparent', 'important');
    yearlyBtn.style.setProperty('color', 'var(--text-muted)', 'important');
  } else {
    monthlyPricing.style.setProperty('display', 'none', 'important');
    yearlyPricing.style.setProperty('display', 'grid', 'important');
    monthlyBtn.style.setProperty('background', 'transparent', 'important');
    monthlyBtn.style.setProperty('color', 'var(--text-muted)', 'important');
    yearlyBtn.style.setProperty('background', 'var(--app-primary, #8B5CF6)', 'important');
    yearlyBtn.style.setProperty('color', '#ffffff', 'important');
  }
}
window.openUpgradeModal = openUpgradeModal;

// ── Fungies Billing Checkout & Referral Modal ────────────────
let pendingCheckoutPlan = null;
let pendingCheckoutPeriod = null;

function openCheckout(plan, period) {
  pendingCheckoutPlan = plan || 'pro';
  pendingCheckoutPeriod = period || currentPricingPeriod || 'monthly';

  let userId = currentUser ? currentUser.id : null;
  if (!userId) {
    try {
      const stored = JSON.parse(localStorage.getItem('kickbot-supabase-auth') || '{}');
      if (stored && stored.user) userId = stored.user.id;
    } catch (_) { console.debug('[Kickot] Handled non-critical error:', _); }
  }

  if (!userId) {
    showToast('warning', 'Morate biti ulogovani preko Kicka da biste se pretplatili.', '');
    return;
  }

  // Učitaj zapamćeni kod iz storage-a u modal polje ako postoji
  const savedRef = localStorage.getItem('user_referral_code') || sessionStorage.getItem('user_referral_code') || '';
  const refInput = document.getElementById('checkoutReferralCodeInput');
  const refMsg = document.getElementById('checkoutReferralMsg');
  if (refInput) refInput.value = savedRef;
  if (refMsg) {
    if (savedRef) {
      refMsg.style.color = '#53FC18';
      refMsg.textContent = `Pronađen primenjeni kod: ${savedRef} (20% provizije za tvog prijatelja)`;
    } else {
      refMsg.style.color = 'var(--text-muted)';
      refMsg.textContent = 'Kod je opcion. Ukoliko ga nemate, možete nastaviti direktno na plaćanje.';
    }
  }

  // Pre zatvaranja upgradeModala i odlaska na checkout, otvori modal za unos/potvrdu referral koda
  closeModal('upgradeModal');
  openModal('preCheckoutReferralModal');
}

async function proceedToCheckout() {
  const plan = pendingCheckoutPlan || 'pro';
  const p = pendingCheckoutPeriod || currentPricingPeriod || 'monthly';

  let userId = currentUser ? currentUser.id : null;
  let userEmail = currentUser ? currentUser.email : null;

  if (!userId) {
    try {
      const stored = JSON.parse(localStorage.getItem('kickbot-supabase-auth') || '{}');
      if (stored && stored.user) {
        userId = stored.user.id;
        userEmail = stored.user.email;
      }
    } catch (_) { console.debug('[Kickot] Handled non-critical error:', _); }
  }

  if (!userId) {
    showToast('warning', 'Sesija je istekla ili niste ulogovani. Prijavite se ponovo.', '');
    closeModal('preCheckoutReferralModal');
    return;
  }

  const refInput = document.getElementById('checkoutReferralCodeInput');
  const refCode = refInput ? refInput.value.trim().toUpperCase() : '';

  if (refCode) {
    localStorage.setItem('user_referral_code', refCode);
    sessionStorage.setItem('user_referral_code', refCode);
    try {
      if (typeof sb !== 'undefined' && sb.rpc) {
        await sb.rpc('create_user_referral', { p_user_id: userId, p_referral_code: refCode });
      }
    } catch (_) { console.debug('[Kickot] Handled non-critical error:', _); }
  }

  closeModal('preCheckoutReferralModal');

  const checkoutUrl = window.CONFIG?.FUNGIES?.getCheckoutUrl(plan, p, userId, userEmail);
  if (!checkoutUrl) {
    console.error('[Fungies Checkout] Nije pronađen checkout URL za plan:', plan, p);
    showToast('error', 'Greška pri generisanju linka za plaćanje. Pokušajte ponovo.', '');
    return;
  }

  window.location.href = checkoutUrl;
}

window.proceedToCheckout = proceedToCheckout;
window.proceedToPaddleCheckout = proceedToCheckout;
window._realProceedToCheckout = proceedToCheckout;
window.openCheckout = openCheckout;

function applyPenaltySettingsRestrictions() {
  const limits = getPlanLimits();
  const penaltySelects = [
    'cfgModPenaltyCaps',
    'cfgModPenaltyLinks',
    'cfgModPenaltyEmotes',
    'cfgModPenaltySymbols',
    'cfgModPenaltyWords',
    'cfgModPenaltySpam',
    'cfgModPenaltyMaxLen',
    'cfgModPenaltyMentions'
  ];

  penaltySelects.forEach(id => {
    const el = document.getElementById(id);
    if (el) {
      if (!limits.customPenaltySettings) {
        // Free plan - disable individual penalty settings
        el.disabled = true;
        el.value = 'default';
        el.style.opacity = '0.5';
        el.style.cursor = 'not-allowed';

        // Add title to explain restriction
        el.title = 'Individualne kazne su dostupne samo za PRO i ELITE pakete';

        // Add click handler to show upgrade modal
        el.onclick = function (e) {
          e.preventDefault();
          openUpgradeModal('customPenalty');
        };
      } else {
        // Pro/Elite plan - enable individual penalty settings
        el.disabled = false;
        el.style.opacity = '1';
        el.style.cursor = 'pointer';
        el.title = '';
        el.onclick = null;
      }
    }
  });
}

const upgradeSvgIcon = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" class="upgrade-btn-icon"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon></svg>`;

function isUserOrChannelElite() {
  const userPlan = (currentUserPlan || (currentUserProfileData && currentUserProfileData.plan) || '').toLowerCase();
  if (userPlan === 'elite' || userPlan === 'business') return true;
  const limits = typeof getPlanLimits === 'function' ? getPlanLimits() : null;
  if (limits && (limits.name === 'Elite' || limits.name === 'Business')) return true;
  return false;
}

function renderPlanLimitBanners() {
  const limits = getPlanLimits();
  const isElite = isUserOrChannelElite();

  // 0. Topbar & Sidebar Upgrade Buttons (For Free & Pro plans)
  const topbarWrap = document.getElementById('topbarUpgradeWrap');
  if (topbarWrap) {
    if (!isElite) {
      topbarWrap.style.setProperty('display', 'flex', 'important');
      topbarWrap.innerHTML = `<button type="button" class="plan-upgrade-btn" onclick="openUpgradeModal('general')">${upgradeSvgIcon}<span>Nadogradi</span></button>`;
    } else {
      topbarWrap.style.setProperty('display', 'none', 'important');
      topbarWrap.innerHTML = '';
    }
  }

  const sidebarUpgradeEl = document.getElementById('sidebarUpgradeWrap');
  if (sidebarUpgradeEl) {
    if (!isElite) {
      sidebarUpgradeEl.innerHTML = `<button type="button" class="plan-upgrade-btn sidebar-upgrade-btn" onclick="event.stopPropagation(); openUpgradeModal('general')">${upgradeSvgIcon}<span>Nadogradi Paket</span></button>`;
    } else {
      sidebarUpgradeEl.innerHTML = '';
    }
  }

  // 1. Commands Banner
  const cmdBanner = document.getElementById('cmdPlanLimitBanner');
  if (cmdBanner) {
    if (limits.maxCustomCommands === Infinity) {
      cmdBanner.style.display = 'none';
      cmdBanner.innerHTML = '';
    } else {
      cmdBanner.style.display = 'flex';
      const customCount = allCommands ? allCommands.filter(c => !c.is_default && !(c.id && c.id.startsWith('builtin-'))).length : 0;
      const max = limits.maxCustomCommands;
      cmdBanner.innerHTML = `
        <div style="display:flex; align-items:center; gap:12px;">
          <div style="background:rgba(139,92,246,0.18); border:1px solid rgba(139,92,246,0.3); color:#c084fc; padding:6px 12px; border-radius:8px; font-weight:800; font-size:0.75rem; text-transform:uppercase;">
            ${limits.name} Paket
          </div>
          <div>
            <div style="font-size:0.85rem; font-weight:700; color:#fff;">
              Ograničenje komandi: <span style="color:#53FC18">${customCount}</span> / <strong>${max}</strong> komandi
            </div>
            <div style="font-size:0.78rem; color:var(--text-muted);">
              ${limits.name === 'Free' ? 'Free: 50 max | Pro: 200 max | Elite: Neograničeno' : 'Pro: 200 max | Elite: Neograničeno'}
            </div>
          </div>
        </div>
        <button type="button" class="plan-upgrade-btn" onclick="openUpgradeModal('commands')">${upgradeSvgIcon}<span>Nadogradi za više komandi</span></button>
      `;
    }
  }

  // 2. Leaderboard Banner
  const lbBanner = document.getElementById('leaderboardPlanLimitBanner');
  if (lbBanner) {
    if (limits.maxLeaderboardItems === Infinity) {
      lbBanner.style.display = 'none';
      lbBanner.innerHTML = '';
    } else {
      lbBanner.style.display = 'flex';
      lbBanner.innerHTML = `
        <div style="display:flex; align-items:center; gap:12px;">
          <div style="background:rgba(139,92,246,0.18); border:1px solid rgba(139,92,246,0.3); color:#c084fc; padding:6px 12px; border-radius:8px; font-weight:800; font-size:0.75rem; text-transform:uppercase;">
            ${limits.name} Paket
          </div>
          <div>
            <div style="font-size:0.85rem; font-weight:700; color:#fff;">
              Prikaz rang liste: <strong>Top 20 gledalaca max</strong>
            </div>
            <div style="font-size:0.78rem; color:var(--text-muted);">
              Free prikazuje Top 20. Nadogradi na PRO za punu rang listu sa svim korisnicima.
            </div>
          </div>
        </div>
        <button type="button" class="plan-upgrade-btn" onclick="openUpgradeModal('leaderboard')">${upgradeSvgIcon}<span>Otključaj celu rang listu</span></button>
      `;
    }
  }

  // 3. Automatske Poruke Banner
  const annBanner = document.getElementById('announcesPlanLimitBanner');
  if (annBanner) {
    if (limits.maxAutoAnnounces === Infinity) {
      annBanner.style.display = 'none';
      annBanner.innerHTML = '';
    } else {
      annBanner.style.display = 'flex';
      const annCount = typeof getTotalAutoMessageCount === 'function'
        ? getTotalAutoMessageCount()
        : (typeof localAnnounces !== 'undefined' && localAnnounces ? localAnnounces.length : 0);
      const maxAnn = limits.maxAutoAnnounces;
      annBanner.innerHTML = `
        <div style="display:flex; align-items:center; gap:12px;">
          <div style="background:rgba(139,92,246,0.18); border:1px solid rgba(139,92,246,0.3); color:#c084fc; padding:6px 12px; border-radius:8px; font-weight:800; font-size:0.75rem; text-transform:uppercase;">
            ${limits.name} Paket
          </div>
          <div>
            <div style="font-size:0.85rem; font-weight:700; color:#fff;">
              Ograničenje poruka: <span style="color:#53FC18">${annCount}</span> / <strong>${maxAnn}</strong>
            </div>
            <div style="font-size:0.78rem; color:var(--text-muted);">
              ${limits.name === 'Free' ? 'Free: 5 max | Pro: 50 max | Elite: Neograničeno' : 'Pro: 50 max | Elite: Neograničeno'}
            </div>
          </div>
        </div>
        <button type="button" class="plan-upgrade-btn" onclick="openUpgradeModal('announces')">${upgradeSvgIcon}<span>Nadogradi za više poruka</span></button>
      `;
    }
  }

  // 4. Ljubav i Brakovi Banner
  const marBanner = document.getElementById('marriagesPlanLimitBanner');
  if (marBanner) {
    if (limits.maxLoveMarriages === Infinity) {
      marBanner.style.display = 'none';
      marBanner.innerHTML = '';
    } else {
      marBanner.style.display = 'flex';
      marBanner.innerHTML = `
        <div style="display:flex; align-items:center; gap:12px;">
          <div style="background:rgba(139,92,246,0.18); border:1px solid rgba(139,92,246,0.3); color:#c084fc; padding:6px 12px; border-radius:8px; font-weight:800; font-size:0.75rem; text-transform:uppercase;">
            ${limits.name} Paket
          </div>
          <div>
            <div style="font-size:0.85rem; font-weight:700; color:#fff;">
              Ograničenje brakova: <strong>Do 100 ljudi (50 parova)</strong>
            </div>
            <div style="font-size:0.78rem; color:var(--text-muted);">
              Free sprema i prikazuje do 100 venčanih lica. Nadogradi na PRO za neograničeno.
            </div>
          </div>
        </div>
        <button type="button" class="plan-upgrade-btn" onclick="openUpgradeModal('general')">${upgradeSvgIcon}<span>Otključaj neograničeno</span></button>
      `;
    }
  }

  // 5. Song Request Banner
  const songBanner = document.getElementById('songsPlanLimitBanner');
  if (songBanner) {
    if (limits.maxSongQueue === Infinity) {
      songBanner.style.display = 'none';
      songBanner.innerHTML = '';
    } else {
      songBanner.style.display = 'flex';
      songBanner.innerHTML = `
        <div style="display:flex; align-items:center; gap:12px;">
          <div style="background:rgba(139,92,246,0.18); border:1px solid rgba(139,92,246,0.3); color:#c084fc; padding:6px 12px; border-radius:8px; font-weight:800; font-size:0.75rem; text-transform:uppercase;">
            ${limits.name} Paket
          </div>
          <div>
            <div style="font-size:0.85rem; font-weight:700; color:#fff;">
              Song Request Queue Limit: <strong>${limits.maxSongQueue} pesama max u queue</strong>
            </div>
            <div style="font-size:0.78rem; color:var(--text-muted);">
              ${limits.name === 'Free' ? 'Free: 5 pesama max u redu. Nadogradi na PRO za 50 ili ELITE za neograničeno.' : 'Pro: 50 pesama max u redu.'}
            </div>
          </div>
        </div>
        <button type="button" class="plan-upgrade-btn" onclick="openUpgradeModal('general')">${upgradeSvgIcon}<span>Povećaj Queue Limit</span></button>
      `;
    }
  }

  // 6. Moderation Penalty Settings & Plan Limit Banner
  const modPenaltyBanner = document.getElementById('moderationPlanLimitBanner') || document.getElementById('modPenaltyBanner');
  if (modPenaltyBanner) {
    if (limits.customPenaltySettings && limits.allowAdvancedModeration) {
      modPenaltyBanner.style.display = 'none';
      modPenaltyBanner.innerHTML = '';
    } else {
      modPenaltyBanner.style.display = 'flex';
      modPenaltyBanner.innerHTML = `
        <div style="display:flex; align-items:center; gap:12px;">
          <div style="background:rgba(239,68,68,0.15); border:1px solid rgba(239,68,68,0.3); color:#EF4444; padding:6px 12px; border-radius:8px; font-weight:800; font-size:0.75rem; text-transform:uppercase;">
            Free Paket
          </div>
          <div>
            <div style="font-size:0.85rem; font-weight:700; color:#fff;">
              Ograničenje Moderacije: <strong>Osnovni Nivo Zaštite</strong>
            </div>
            <div style="font-size:0.78rem; color:var(--text-muted);">
              Na Free paketu važe globalne kazne. Individualna podešavanja kazni po filteru i napredna pravila moderacije otključani su na PRO i ELITE paketima.
            </div>
          </div>
        </div>
        <button type="button" class="plan-upgrade-btn" onclick="openUpgradeModal('moderation')">${upgradeSvgIcon}<span>Otključaj Naprednu Moderaciju</span></button>
      `;
    }
  }

  // 7. Custom Bot Banner & Card Overlay
  const customBotBanner = document.getElementById('customBotPlanLimitBanner');
  const customBotCard = document.getElementById('customBotCard');
  if (customBotBanner) {
    customBotBanner.style.display = 'none';
    customBotBanner.innerHTML = '';
  }

  if (customBotCard) {
    customBotCard.style.position = 'relative';
    customBotCard.style.opacity = '1';
    customBotCard.style.filter = 'none';

    let overlay = document.getElementById('customBotLockOverlay');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'customBotLockOverlay';
      overlay.className = 'locked-feature-overlay';
      customBotCard.appendChild(overlay);
    }
    overlay.style.display = 'flex';
    overlay.style.pointerEvents = 'auto';
    overlay.style.background = 'radial-gradient(circle at center, rgba(30, 20, 50, 0.96) 0%, rgba(11, 7, 22, 0.98) 100%)';
    overlay.style.backdropFilter = 'blur(12px)';
    overlay.style.webkitBackdropFilter = 'blur(12px)';
    overlay.style.borderRadius = '16px';
    overlay.style.padding = '32px 24px';
    overlay.style.boxShadow = 'inset 0 0 30px rgba(139, 92, 246, 0.15)';

    overlay.innerHTML = `
      <div style="display:flex; flex-direction:column; align-items:center; text-align:center; margin:0 auto; gap:16px;">

        <div style="display:flex; align-items:center; gap:8px; background:rgba(139, 92, 246, 0.12); border:1px solid rgba(139, 92, 246, 0.3); padding:4px 14px; border-radius:20px; color:#c4b5fd; font-size:0.75rem; font-weight:800; text-transform:uppercase; letter-spacing:0.8px;">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>
          <span>FUNKCIJA U IZRADI</span>
        </div>

        <h3 style="margin:0; font-size:1.4rem; font-weight:800; color:#fff; letter-spacing:-0.3px; line-height:1.2;">
          Custom Bot Ime <span style="background:linear-gradient(135deg, #a78bfa, #53fc18); -webkit-background-clip:text; -webkit-text-fill-color:transparent;">Dolazi Uskoro</span>
        </h3>

        <p style="margin:0; font-size:0.88rem; color:var(--text-secondary); line-height:1.55;">
          Uskoro ćete moći da povežete Kick nalog bota (npr. <code style="color:#53fc18; background:rgba(83,252,24,0.1); padding:2px 6px; border-radius:4px; font-weight:700;">@MojKanalBot</code>) kako bi sve poruke od bota stizale sa vašim imenom!
        </p>

      </div>
    `;
  }

  // 8. Mini Games Banner & Casino Games Overlay (Both Casino tab and Sve Igre tab)
  const mgBanner = document.getElementById('minigamesPlanLimitBanner');
  const casinoWraps = [
    { wrap: document.getElementById('casinoMinigamesWrap'), overlayId: 'casinoMinigamesLockOverlay' },
    { wrap: document.getElementById('allGamesCasinoWrap'), overlayId: 'allGamesCasinoLockOverlay' }
  ];

  if (mgBanner || casinoWraps.some(item => item.wrap)) {
    if (limits.name !== 'Free') {
      if (mgBanner) {
        mgBanner.style.display = 'none';
        mgBanner.innerHTML = '';
      }
      casinoWraps.forEach(({ wrap, overlayId }) => {
        if (!wrap) return;
        const ov = document.getElementById(overlayId);
        if (ov) ov.style.display = 'none';
        wrap.style.opacity = '1';
        wrap.style.filter = 'none';
        wrap.style.pointerEvents = 'auto';
        wrap.querySelectorAll('input, select, button').forEach(el => {
          if (!el.classList.contains('plan-upgrade-btn')) el.disabled = false;
        });
      });
    } else {
      if (mgBanner) {
        mgBanner.style.display = 'flex';
        mgBanner.innerHTML = `
          <div style="display:flex; align-items:center; gap:12px;">
            <div style="background:rgba(239,68,68,0.15); border:1px solid rgba(239,68,68,0.3); color:#EF4444; padding:6px 12px; border-radius:8px; font-weight:800; font-size:0.75rem; text-transform:uppercase;">
              Free Paket
            </div>
            <div>
              <div style="font-size:0.85rem; font-weight:700; color:#fff;">
                Mini Igre: <strong>Dostupne Klasične Komande za Zabavu</strong>
              </div>
              <div style="font-size:0.78rem; color:var(--text-muted);">
                Na Besplatnom paketu su dostupne klasične komande (!duel, !roll, !iq...). Kazino igre sa ulogom poena i simulator su PRO i ELITE nivo!
              </div>
            </div>
          </div>
          <button type="button" class="plan-upgrade-btn" onclick="openUpgradeModal('general')">${upgradeSvgIcon}<span>Otključaj Sve Mini Igre</span></button>
        `;
      }

      casinoWraps.forEach(({ wrap, overlayId }) => {
        if (!wrap) return;
        wrap.style.position = 'relative';
        wrap.style.borderRadius = '14px';
        wrap.style.opacity = '1';
        wrap.style.filter = 'none';

        let ov = document.getElementById(overlayId);
        if (!ov) {
          ov = document.createElement('div');
          ov.id = overlayId;
          ov.className = 'locked-feature-overlay';
          wrap.appendChild(ov);
        }
        ov.style.display = 'flex';
        ov.style.pointerEvents = 'auto';
        ov.innerHTML = `
          <div class="locked-feature-overlay__icon">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
          </div>
          <h4 class="locked-feature-overlay__title">Kazino Igre sa Ulogom Poena su zaključane u Free paketu</h4>
          <p class="locked-feature-overlay__desc">Na Besplatnom paketu su vam dostupne Klasične Komande za Zabavu (!duel, !roll, !iq...). Rulet, Slot, Coinflip, Točak Sreće i Test Simulator su otključani na PRO i ELITE paketima.</p>
          <button type="button" class="plan-upgrade-btn" onclick="openUpgradeModal('general')" style="padding: 10px 22px; font-size: 0.85rem;">${upgradeSvgIcon}<span>Nadogradi i Otključaj Sve Igre</span></button>
        `;

        wrap.querySelectorAll('input, select, button').forEach(el => {
          if (!el.classList.contains('plan-upgrade-btn') && !el.closest('#' + overlayId)) {
            el.disabled = true;
          }
        });
      });
    }
  }
}
window.renderPlanLimitBanners = renderPlanLimitBanners;

async function getOrFetchAvatar(username, elementId) {
  if (!username) return;
  const key = username.toLowerCase();

  // Check memory cache first (fastest)
  if (avatarCache[key] && avatarCache[key] !== 'loading' && avatarCache[key] !== 'none') {
    updateAvatarUI(elementId, avatarCache[key]);
    return;
  }

  // Check IndexedDB cache (second fastest, much larger capacity)
  const cachedDB = await getAvatarFromCache(username);
  if (cachedDB) {
    avatarCache[key] = cachedDB;
    if (cachedDB !== 'none') {
      updateAvatarUI(elementId, cachedDB);
    }
    return;
  }

  // Handle concurrent requests for same avatar
  if (avatarCache[key] === 'loading') {
    const interval = setInterval(() => {
      if (avatarCache[key] !== 'loading') {
        clearInterval(interval);
        if (avatarCache[key] && avatarCache[key] !== 'none') {
          updateAvatarUI(elementId, avatarCache[key]);
        }
      }
    }, 500);
    return;
  }

  // Fetch from Kick API
  avatarCache[key] = 'loading';
  const avatarUrl = await fetchKickAvatar(username);
  if (avatarUrl) {
    avatarCache[key] = avatarUrl;
    // Save to IndexedDB (async, non-blocking)
    setAvatarInCache(username, avatarUrl).catch(err => {
      console.warn('Failed to cache avatar in IndexedDB:', err);
    });
    updateAvatarUI(elementId, avatarUrl);
  } else {
    avatarCache[key] = 'none';
    // Save 'none' to IndexedDB to avoid re-fetching
    setAvatarInCache(username, 'none').catch(err => {
      console.warn('Failed to cache avatar status in IndexedDB:', err);
    });
  }
}

function updateAvatarUI(elementId, avatarUrl) {
  const el = document.getElementById(elementId);
  if (el) {
    if (avatarUrl && avatarUrl !== 'none' && avatarUrl !== 'null' && /^https?:\/\//i.test(avatarUrl)) {
      const safeUrl = encodeURI(avatarUrl).replace(/["'()<>]/g, '');
      el.style.backgroundImage = `url("${safeUrl}")`;
      el.style.backgroundSize = 'cover';
      el.style.backgroundPosition = 'center';
      el.style.border = '1px solid rgba(255,255,255,0.15)';
      el.textContent = '';
    } else {
      el.style.backgroundImage = 'none';
    }
  }
}

function formatPorukeCount(count) {
  const val = Number(count) || 0;
  const formattedVal = val.toLocaleString('en-US');
  const n = Math.abs(val) % 100;
  const n1 = n % 10;
  if (n > 10 && n < 20) {
    return `${formattedVal} poruka`;
  }
  if (n1 === 1) {
    return `${formattedVal} poruka`;
  }
  if (n1 >= 2 && n1 <= 4) {
    return `${formattedVal} poruke`;
  }
  return `${formattedVal} poruka`;
}

function formatWatchtime(totalMinutes) {
  const mins = Number(totalMinutes) || 0;
  const days = Math.floor(mins / 1440);
  const hours = Math.floor((mins % 1440) / 60);
  const m = mins % 60;

  if (days > 0) {
    if (hours > 0 && m > 0) return `${days}d ${hours}h ${m}min`;
    if (hours > 0) return `${days}d ${hours}h`;
    if (m > 0) return `${days}d ${m}min`;
    return `${days}d`;
  }
  if (hours > 0) {
    return m > 0 ? `${hours}h ${m}min` : `${hours}h`;
  }
  return `${m}min`;
}

const getSbPanels = () => sb;

let editingCmdId = null; // null = new, UUID = edit
let confirmCallback = null;
let realtimeSub = null;
let realtimeMarriagesSub = null;
let realtimeMinigamesSub = null;
let realtimeRankingSub = null;
let realtimeModerationSub = null;
let realtimeNotifSub = null;
let realtimeChangelogSub = null;
let realtimeSongRequestSub = null;
let configLoaded = false;
const CUSTOM_TIMER_PREFIX = '__KICKOT_TIMER_V1__:';
let localAnnounces = [];   // cached auto-announce messages
let localCustomTimers = []; // cached independent custom timers (e.g. sponsors/promos)
const expandedCustomTimerIds = new Set();
const pendingTimerDeleteConfirm = new Map();
let customTimersSaveTimer = null;
let activeLeaderboardType = localStorage.getItem('active-leaderboard-tab') || 'combined'; // 'chatters', 'watchtime', 'combined'
let activeMiniLbTab = 'combined'; // 'combined', 'chatters', 'watchtime'
let activeCommandsTab = 'custom'; // only custom commands are used now
let liveStatusInterval = null; // polling interval for live status
let leaderboardPage = 1;
let leaderboardLimit = parseInt(localStorage.getItem('lb-items-per-page')) || 15;
let commandsPage = 1;
let commandsLimit = parseInt(localStorage.getItem('cmd-items-per-page')) || 25;
if (![25, 50, 100].includes(commandsLimit)) {
  commandsLimit = 25;
}
let loveStatusesPage = 1;
let loveStatusesLimit = parseInt(localStorage.getItem('love-statuses-limit')) || 10;
let loveStatusesQuery = '';
let marriagesPage = 1;
let marriagesLimit = parseInt(localStorage.getItem('marriages-limit')) || 10;
let marriagesQuery = '';

// ═══════════════════════════════════════════════════════════
// AUTH GUARD
// ═══════════════════════════════════════════════════════════

// Global function declaration to ensure it's available everywhere
window.hideAuthGate = function () {
  const authGate = document.getElementById('authGate');
  const app = document.getElementById('app');
  if (authGate) {
    authGate.classList.add('fade-out');
    setTimeout(() => {
      authGate.style.display = 'none';
    }, 400);
  }
  if (app) {
    app.classList.add('fade-in');
  }
};

// Local function for backward compatibility
function hideAuthGate() {
  window.hideAuthGate();
}

async function initAuth() {
  try {
    const urlParams = new URLSearchParams(window.location.search);
    const code = urlParams.get('code') || sessionStorage.getItem('kick_oauth_code');
    const oauthError = urlParams.get('error');

    // Check if coming from kickall (multiple sources with fallbacks)
    const fromKickAll = sessionStorage.getItem('from_kickall') === 'true' ||
      localStorage.getItem('kick_origin_site') === 'kickall' ||
      (document.referrer && document.referrer.includes('kickall.app')) ||
      (document.referrer && document.referrer.includes('localhost'));

    if (oauthError) {
      document.getElementById('authGateMsg').textContent = 'Kick odbio autorizaciju...';
      showToast('error', `Kick odbio autorizaciju: ${oauthError}`);
      setTimeout(() => { window.location.href = window.KickotConfig.paths.indexUrl; }, 2000);
      return;
    }

    // Check for existing Supabase session first (from KickAll)
    const { data: { session: initialSession } } = await sb.auth.getSession();
    if (initialSession?.user) {
      currentUser = initialSession.user;
      await initApp();
      return;
    }

    // Skip OAuth code exchange if coming from kickall (already authenticated via Supabase)
    // or if token already exists in localStorage (already exchanged by callback)
    if (code && !fromKickAll && !localStorage.getItem('kick_access_token')) {
      document.getElementById('authGateMsg').textContent = 'Autorizacija u toku...';

      const savedState = sessionStorage.getItem('kick_oauth_state') || localStorage.getItem('kick_oauth_state');
      const stateParam = urlParams.get('state');



      if (!window.KickotConfig.isLocalhost && (!stateParam || stateParam !== savedState)) {
        console.error('Kickot OAuth state mismatch - Expected:', savedState, 'Got:', stateParam);
        document.getElementById('authGateMsg').textContent = 'Nevalidan state parametar...';
        showToast('error', 'State parametar se ne podudara.');
        setTimeout(() => { window.location.href = window.KickotConfig.paths.indexUrl; }, 2000);
        return;
      }

      // Use CONFIG storage keys if available
      const codeVerifierKey = CONFIG.STORAGE_KEYS ? CONFIG.STORAGE_KEYS.KICK_CODE_VERIFIER : 'kick_code_verifier';
      const codeVerifier = sessionStorage.getItem(codeVerifierKey) || localStorage.getItem(codeVerifierKey) || '';

      const redirectUri = window.KickotConfig.api.kickOAuthRedirect;
      const kickApiBase = window.KickotConfig.api.baseUrl;

      try {
        const res = await Promise.race([
          fetch(`${kickApiBase}/api/kick/exchange`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              code,
              code_verifier: codeVerifier,
              redirect_uri: redirectUri
            }).toString()
          }),
          new Promise((_, reject) => setTimeout(() => reject(new Error('OAuth exchange timeout')), 25000))
        ]);



        if (!res.ok) {
          const err = await res.json().catch(() => ({ error: 'Nepoznata greška' }));
          console.error('Kickot exchange failed:', err);

          // Better error handling for Render cold starts
          if (res.status === 502) {
            document.getElementById('authGateMsg').textContent = 'Server se budi...';
            showToast('error', 'Backend server se budi (Render cold start). Sačekajte 15-30 sekundi i pokušajte ponovo.');
            setTimeout(() => { window.location.href = window.KickotConfig.paths.indexUrl; }, 15000);
          } else {
            document.getElementById('authGateMsg').textContent = 'Greška pri autorizaciji...';
            showToast('error', err.detail || err.error || 'Server nedostupan');
            setTimeout(() => { window.location.href = window.KickotConfig.paths.indexUrl; }, 3000);
          }
          return;
        }

        const tokenData = await res.json();
        if (!tokenData.access_token) {
          document.getElementById('authGateMsg').textContent = 'Token nije primljen...';
          showToast('error', 'Nije primljen access_token');
          setTimeout(() => { window.location.href = window.KickotConfig.paths.indexUrl; }, 3000);
          return;
        }

        sessionStorage.setItem('kick_access_token', tokenData.access_token);
        localStorage.removeItem('kick_access_token');

        const intent = sessionStorage.getItem('kick_oauth_intent') || 'login';
        const addChannelUid = sessionStorage.getItem('kick_add_channel_uid') || '';

        // Use CONFIG storage keys if available
        const oauthStateKey = CONFIG.STORAGE_KEYS ? CONFIG.STORAGE_KEYS.KICK_OAUTH_STATE : 'kick_oauth_state';
        sessionStorage.removeItem(oauthStateKey);
        sessionStorage.removeItem(codeVerifierKey);
        localStorage.removeItem(oauthStateKey);
        localStorage.removeItem(codeVerifierKey);
        sessionStorage.removeItem('kick_oauth_intent');
        sessionStorage.removeItem('kick_add_channel_uid');
        sessionStorage.removeItem('kick_oauth_source');
        sessionStorage.removeItem('kick_oauth_code');
        localStorage.removeItem('kick_oauth_state');
        localStorage.removeItem('kick_code_verifier');

        if (intent === 'add_channel' && addChannelUid) {
          document.getElementById('authGateMsg').textContent = 'Dodavanje kanala...';

          const { data: { session } } = await Promise.race([
            sb.auth.getSession(),
            new Promise((_, reject) => setTimeout(() => reject(new Error('Session check timeout')), 10000))
          ]);
          if (session) {
            currentUser = session.user;
          } else {
            currentUser = { id: addChannelUid };
          }

          const userRes = await fetch(`${kickApiBase}/api/kick/me`, {
            method: 'GET',
            headers: { 'Authorization': `Bearer ${tokenData.access_token}` }
          });

          let kickUser = null;
          if (userRes.ok) {
            kickUser = await userRes.json();
          }

          if (!kickUser || (!kickUser.id && !kickUser.chatroom_id)) {
            document.getElementById('authGateMsg').textContent = 'Greška: podaci kanala nedostupni...';
            showToast('error', 'Nije moguće preuzeti podatke kanala sa Kick platforme.');
            setTimeout(() => { window.location.href = 'dashboard?settings=channels'; }, 3000);
            return;
          }

          const { data: profile } = await sb.from('user_profiles')
            .select('kick_channels')
            .eq('id', addChannelUid)
            .maybeSingle();

          const existingChannels = profile?.kick_channels || [];
          const channelId = String(kickUser.id); // Always use user_id as channel id
          const chatroomId = kickUser.chatroom_id ? String(kickUser.chatroom_id) : null;
          const channelSlug = kickUser.slug || kickUser.username || channelId;

          if (existingChannels.some(c => c.id === channelId)) {
            showToast('info', `@${channelSlug} je već dodat na tvoj profil.`);
            const cleanUrl = window.location.pathname + '?settings=channels';
            window.history.replaceState({}, '', cleanUrl);
            await initApp();
            return;
          }

          const newChannel = {
            id: channelId,
            chatroom_id: chatroomId,
            username: channelSlug,
            avatar: kickUser.avatar || kickUser.profile_pic || null,
            is_primary: existingChannels.length === 0,
            kick_access_token: tokenData.access_token
          };

          const updatedChannels = [...existingChannels, newChannel];

          const { error: dbErr } = await sb.from('user_profiles')
            .update({ kick_channels: updatedChannels, updated_at: new Date().toISOString() })
            .eq('id', addChannelUid);

          if (dbErr) {
            document.getElementById('authGateMsg').textContent = 'Greška pri čuvanju u bazu...';
            showToast('error', dbErr.message);
            setTimeout(() => { window.location.href = 'dashboard?settings=channels'; }, 3000);
            return;
          }

          showToast('success', `Kanal @${channelSlug} uspešno dodat!`);
          const cleanUrl = window.location.pathname + '?settings=channels';
          window.history.replaceState({}, '', cleanUrl);
          await initApp();
          return;
        }

        await handleKickOAuthSession(tokenData.access_token);
        return;
      } catch (err) {
        document.getElementById('authGateMsg').textContent = 'Greška pri autorizaciji...';
        showToast('error', err.message);
        setTimeout(() => { window.location.href = window.KickotConfig.paths.indexUrl; }, 3000);
        return;
      }
    }

    // ── Standardna provera tokena ──────────────────────────────────────
    const kickAccessToken = sessionStorage.getItem('kick_access_token') || localStorage.getItem('kick_access_token');
    const _urlParamsOAuth = urlParams.get('kick_oauth') === '1';

    // Check for hash fragment token from Netlify callback
    const hashParams = new URLSearchParams(window.location.hash.substring(1));
    const hashToken = hashParams.get('kick_token');
    if (hashToken) {
      sessionStorage.setItem('kick_access_token', hashToken);
      localStorage.removeItem('kick_access_token');
      const tokenType = hashParams.get('token_type') || 'Bearer';
      localStorage.setItem('kick_token_type', tokenType);
      const _expiresIn = hashParams.get('expires_in') || '3600';
      localStorage.setItem('kick_session_active', Date.now().toString());
      // Clean URL
      window.history.replaceState({}, '', window.location.pathname);
    }

    if (kickAccessToken) {
      document.getElementById('authGateMsg').textContent = 'Učitavamo tvoj Kick profil...';
      try {
        await handleKickOAuthSession(kickAccessToken);
        return;
      } catch (kickErr) {
        console.error("Kick OAuth failed:", kickErr);
        // Kick OAuth failed, continuing with standard session check
      }
    }

    // ── Standardna Supabase sesija sa retry logikom za restart kompa ─────
    document.getElementById('authGateMsg').textContent = 'Proveravamo sesiju...';

    const authSession = CONFIG.getValidSessionWithRetry
      ? await CONFIG.getValidSessionWithRetry(sb, 3, 1500)
      : (await sb.auth.getSession())?.data?.session;

    if (!authSession) {
      document.getElementById('authGateMsg').textContent = 'Preusmeravanje na prijavu...';
      setTimeout(() => { window.location.href = window.KickotConfig.paths.indexUrl + '?login=1'; }, 1200);
      return;
    }


    currentUser = authSession.user;

    // Set origin site for cross-dashboard navigation
    try {
      sessionStorage.setItem('kick_origin_site', 'kickot');
      localStorage.setItem('kick_origin_site', 'kickot');
    } catch (e) {
      console.warn('Failed to set origin flags:', e);
    }

    await initApp();
  } catch (err) {
    console.error('Auth error:', err);
    document.getElementById('authGateMsg').textContent = 'Greška pri proveri sesije: ' + err.message;
    // Critical error - keep for debugging
  }
}

// ── Kick OAuth sesija ─────────────────────────────────────────────────────
async function handleKickOAuthSession(accessToken) {
  const gateMsg = document.getElementById('authGateMsg');

  // 1. Dohvati Kick korisnički profil koristeći access_token
  gateMsg.textContent = 'Dohvatamo podatke sa Kick platforme...';
  const kickUserRes = await Promise.race([
    fetch('https://api.kick.com/public/v1/users', {
      headers: { 'Authorization': `Bearer ${accessToken}` }
    }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('Kick API timeout')), 10000))
  ]);

  let kickUsername = '';
  let kickUserId = '';
  let kickAvatar = '';
  let _kickBio = '';

  if (kickUserRes.ok) {
    const kickData = await kickUserRes.json();
    const kickUser = Array.isArray(kickData?.data) ? kickData.data[0] : kickData?.data || kickData;
    kickUsername = kickUser?.username || kickUser?.name || '';
    kickUserId = kickUser?.user_id || kickUser?.id || '';
    kickAvatar = kickUser?.profile_picture || kickUser?.profile_pic || '';
    _kickBio = kickUser?.bio || '';
  } else {
    // Kick users API failed, trying alternative endpoint
    const altRes = await fetch('https://id.kick.com/oauth/userinfo', {
      headers: { 'Authorization': `Bearer ${accessToken}` }
    });
    if (altRes.ok) {
      const altData = await altRes.json();
      kickUsername = altData?.preferred_username || altData?.name || altData?.sub || '';
      kickUserId = altData?.sub || '';
      kickAvatar = altData?.picture || '';
    }
  }

  if (!kickUsername) {
    throw new Error('Nije moguće dohvatiti Kick korisničko ime.');
  }

  gateMsg.textContent = `Dobrodošao, @${kickUsername}! Priprema naloga...`;

  // 2. Proveri da li u Supabase-u već postoji nalog za ovog Kick korisnika
  const kickEmail = `kick_user_${kickUsername.toLowerCase()}@kickot.com`;

  // Pokušaj prijave sa postojećim nalogom
  const { data: signInData, error: signInError } = await sb.auth.signInWithPassword({
    email: kickEmail,
    password: `kick_oauth_${kickUsername.toLowerCase()}_kickot_2026`
  });

  if (!signInError && signInData?.user) {
    // Postoji nalog — ažuriraj kick_channels i access_token
    currentUser = signInData.user;
    await upsertKickProfile(currentUser.id, kickUsername, kickAvatar, kickUserId, accessToken);
    localStorage.removeItem('kick_access_token');
    // Ukloni kick_oauth param iz URL-a
    const cleanUrl = window.location.pathname;
    window.history.replaceState({}, '', cleanUrl);
    await initApp();
    return;
  }

  // 3. Novi korisnik — kreiraj Supabase nalog
  gateMsg.textContent = 'Kreiramo nalog...';
  const password = `kick_oauth_${kickUsername.toLowerCase()}_kickot_2026`;

  const { data: signUpData, error: signUpError } = await sb.auth.signUp({
    email: kickEmail,
    password: password,
    options: {
      data: {
        display_name: kickUsername,
        avatar_url: kickAvatar,
        kick_username: kickUsername,
        kick_user_id: kickUserId
      }
    }
  });

  if (signUpError) {
    throw new Error(`Greška pri kreiranju naloga: ${signUpError.message}`);
  }

  const user = signUpData?.user;
  if (!user) {
    throw new Error('Nalog nije kreiran — Supabase nije vratio korisnika.');
  }

  currentUser = user;

  // Kreiraj profil u user_profiles tabeli
  // Dohvati chatroom_id sa Kick API-ja
  let channelId = String(kickUserId); // Always use user_id as channel id
  let chatroomId = null;
  try {
    const channelData = await resolveChatroomId(kickUsername);
    if (channelData && channelData.id) {
      chatroomId = channelData.id;
    }
  } catch (e) {
    // Ignore error, chatroomId will remain null
  }
  const { error: profileError } = await sb.from('user_profiles').upsert({
    id: user.id,
    display_name: kickUsername,
    email: kickEmail,
    plan: 'free',
    kick_channels: [{
      id: channelId,
      chatroom_id: chatroomId,
      username: kickUsername,
      avatar: kickAvatar || null,
      is_primary: true,
      kick_access_token: accessToken
    }],
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString()
  }, { onConflict: 'id' });

  if (profileError) {
    // Profile creation error - non-critical for auth flow
  }

  // Odmah prijavi novog korisnika
  const { data: loginAfterSignup, error: loginAfterErr } = await sb.auth.signInWithPassword({
    email: kickEmail,
    password: password
  });

  if (!loginAfterErr && loginAfterSignup?.user) {
    currentUser = loginAfterSignup.user;
  }

  sessionStorage.removeItem('kick_access_token');
  const cleanUrl = window.location.pathname;
  window.history.replaceState({}, '', cleanUrl);
  await initApp();
}

// Ažurira Kick profil podatke u Supabase-u
async function upsertKickProfile(userId, kickUsername, kickAvatar, kickUserId, accessToken) {
  try {
    const { data: profile } = await sb.from('user_profiles')
      .select('kick_channels')
      .eq('id', userId)
      .maybeSingle();

    const existingChannels = (profile?.kick_channels) || [];
    const usernameLC = kickUsername.toLowerCase();

    // Always use user_id as channel id, fetch chatroom_id separately
    let channelId = String(kickUserId);
    let chatroomId = null;
    try {
      const channelData = await resolveChatroomId(kickUsername);
      if (channelData && channelData.id) {
        chatroomId = channelData.id;
      }
    } catch (e) {
      // Ignore error, chatroomId will remain null
    }

    const idx = existingChannels.findIndex(ch => (ch.username || '').toLowerCase() === usernameLC);
    if (idx >= 0) {
      existingChannels[idx].avatar = kickAvatar || existingChannels[idx].avatar;
      existingChannels[idx].kick_access_token = accessToken;
      existingChannels[idx].chatroom_id = chatroomId || existingChannels[idx].chatroom_id;
    } else {
      existingChannels.push({
        id: channelId,
        chatroom_id: chatroomId,
        username: kickUsername,
        avatar: kickAvatar || null,
        is_primary: existingChannels.length === 0,
        kick_access_token: accessToken
      });
    }

    await sb.from('user_profiles').update({
      kick_channels: existingChannels,
      updated_at: new Date().toISOString()
    }).eq('id', userId);
  } catch (err) {
    // Profile update failed - non-critical
  }
}

sb.auth.onAuthStateChange((event, _session) => {
  if (event === 'SIGNED_OUT') {
    const hasSavedToken = !!localStorage.getItem(storageKey);
    if (!hasSavedToken) {
      window.location.href = window.KickotConfig.paths.indexUrl;
    }
  }
});

if (CONFIG?.setupCrossTabSync) {
  CONFIG.setupCrossTabSync(sb, (newSession, eventType) => {
    if (!newSession || eventType === 'GLOBAL_LOGOUT' || eventType === 'SIGNED_OUT') {
      window.location.href = window.KickotConfig.paths.indexUrl;
    }
  });
}

// ═══════════════════════════════════════════════════════════
// APP INIT
// ═══════════════════════════════════════════════════════════
async function initApp() {
  // Migrate avatar cache from localStorage to IndexedDB (cleanup old data)
  try {
    await migrateAvatarCache();
  } catch (err) {
    console.warn('Avatar cache migration failed:', err);
  }

  // Load user profile + channels
  await loadUserProfile();

  // Sidebar avatar/name
  const name = currentUser.user_metadata?.display_name || currentUser.email?.split('@')[0] || 'User';
  const avatarVal = currentUser.user_metadata?.avatar_url || name.charAt(0).toUpperCase();
  const sidebarAvEl = document.getElementById('sidebarAvatar');
  if (avatarVal.startsWith('data:image') || avatarVal.startsWith('http')) {
    sidebarAvEl.style.backgroundImage = `url("${avatarVal}")`;
    sidebarAvEl.style.backgroundSize = 'cover';
    sidebarAvEl.style.backgroundPosition = 'center';
    sidebarAvEl.textContent = '';
  } else {
    sidebarAvEl.style.backgroundImage = 'none';
    sidebarAvEl.textContent = avatarVal;
  }
  document.getElementById('sidebarName').textContent = name;

  // Set initial leaderboard tab from state (loaded from localStorage)
  setLeaderboardType(activeLeaderboardType);

  // Load initial panel and all data BEFORE showing app
  if (activeChannel) {
    // Update auth gate message to show loading state
    document.getElementById('authGateMsg').textContent = 'Učitavanje podataka...';

    await loadAllData();
    // Detekcija osvežavanja stranice (F5/Reload) vs nove posete
    const isReload = (performance.getEntriesByType && performance.getEntriesByType('navigation')[0] && performance.getEntriesByType('navigation')[0].type === 'reload') || (performance.navigation && performance.navigation.type === 1);
    const slugAliases = {
      'games': 'builtin-commands',
      'announces': 'auto-announces',
      'autoresponse': 'bot-interaction'
    };
    const rawHash = window.location.hash ? window.location.hash.replace('#', '') : null;
    const rawSession = sessionStorage.getItem('active-dashboard-panel-session');
    const hashPanel = slugAliases[rawHash] || rawHash;
    const sessionPanel = slugAliases[rawSession] || rawSession;
    const validPanels = ['overview', 'leaderboard', 'commands', 'builtin-commands', 'auto-announces', 'bot-interaction', 'marriages', 'minigames', 'songs', 'economy', 'config', 'moderation'];

    let lastPanel = 'overview';
    // Ako je eksplicitno naveden hash u URL-u ili ako je u pitanju F5 osvežavanje, zapamti trenutni panel
    if (hashPanel && validPanels.includes(hashPanel)) {
      lastPanel = hashPanel;
    } else if (isReload && sessionPanel && validPanels.includes(sessionPanel)) {
      lastPanel = sessionPanel;
    } else {
      // Nova poseta (odlazak pa povratak na dashboard) -> Uvek Otvori Overview
      lastPanel = 'overview';
      localStorage.removeItem('active-dashboard-panel');
      sessionStorage.removeItem('active-dashboard-panel-session');
    }

    switchPanel(lastPanel);
    renderPlanLimitBanners();
  } else {
    // No channel configured — prompt
    showNoChannelState();
  }

  populateMonthSelector();

  // Proveri da li treba otvoriti settings modal na tabu za kanale
  const urlParams = new URLSearchParams(window.location.search);
  const refCode = urlParams.get('ref');
  if (refCode) {
    localStorage.setItem('kick_referral_code', refCode);
  }
  const settingsParam = urlParams.get('settings');
  if (settingsParam === 'channels') {
    setTimeout(() => openSettingsModal('channels'), 500);
  }

  // Show app AFTER all data is loaded with smooth fade transition
  const authGate = document.getElementById('authGate');
  const app = document.getElementById('app');

  // Add a small delay to ensure smooth transition
  await new Promise(resolve => setTimeout(resolve, 300));

  // Start fade out of auth gate and fade in of app
  authGate.classList.add('fade-out');
  app.classList.add('fade-in');

  // Wait for transition to complete, then hide auth gate
  setTimeout(() => {
    authGate.style.display = 'none';
  }, 500);

  setupAutosave();
}

// ── User Profile ──────────────────────────────────────────
async function loadUserProfile() {
  const { data, error: _error } = await Promise.race([
    sb.from('user_profiles')
      .select('*')
      .eq('id', currentUser.id)
      .maybeSingle(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('Profile load timeout')), 10000))
  ]);

  if (data) currentUserProfileData = data;

  // Proveri i procesuiraj referral kod ako postoji i osiguraj da korisnik ima svoj kod
  if (currentUser && currentUser.id) {
    const refCode = localStorage.getItem('user_referral_code') || sessionStorage.getItem('user_referral_code');
    if (refCode) {
      try {
        await sb.rpc('create_user_referral', { p_user_id: currentUser.id, p_referral_code: refCode });
        localStorage.removeItem('user_referral_code');
        sessionStorage.removeItem('user_referral_code');
      } catch (e) { console.debug('[Kickot] Handled non-critical error:', e); }
    }
    ensureUserHasReferralCode(currentUser.id).catch(() => { });
  }

  let myUsername = '';
  if (data) {
    myUsername = data.display_name || '';
    currentUserPlan = (data.plan || 'free').toLowerCase();
    updateSidebarUserPlanAndRole();
    renderPlanLimitBanners();

    currentChannels = (data.kick_channels || []).map(ch => ({
      ...ch,
      owner_id: currentUser.id,
      owner_plan: (data.plan || 'free').toLowerCase()
    }));

    // Deduplicate channels by username (keep the first occurrence)
    const seenUsernames = new Set();
    const deduplicatedChannels = [];
    for (const ch of currentChannels) {
      const usernameLC = (ch.username || '').toLowerCase();
      if (!seenUsernames.has(usernameLC)) {
        seenUsernames.add(usernameLC);
        deduplicatedChannels.push(ch);
      }
    }

    // If deduplication removed channels, update the database
    if (deduplicatedChannels.length !== currentChannels.length) {
      currentChannels = deduplicatedChannels;
      await sb.from('user_profiles')
        .update({ kick_channels: currentChannels })
        .eq('id', currentUser.id);
    }

    // Fetch avatars for channels that don't have one yet
    const needsAvatar = currentChannels.filter(c => !c.avatar);
    if (needsAvatar.length > 0) {
      let updated = false;
      await Promise.all(needsAvatar.map(async (ch) => {
        const resolved = await fetchKickAvatar(ch.username);
        if (resolved) {
          ch.avatar = resolved;
          updated = true;
        }
      }));

      // Save updated channels with avatars back to db
      if (updated) {
        await sb.from('user_profiles')
          .update({ kick_channels: currentChannels })
          .eq('id', currentUser.id);
      }
    }
  }

  // Učitavanje kanala kojima upravljamo (menadžeri)
  // Napomena: koristi se SECURITY DEFINER RPC (get_managed_kick_channels) umesto
  // select('*') nad celom user_profiles tabelom, jer bi to izlagalo kick_access_token
  // svih korisnika klijentskom kodu. RPC vraća samo kanale gde je myUsername naveden
  // kao manager (case-insensitive), bez tokena, sa owner_id/owner_plan uključenim.
  managedChannels = [];
  try {
    if (myUsername) {
      const { data: rpcChannels, error: rpcErr } = await sb.rpc('get_managed_kick_channels', {
        p_username: myUsername
      });
      if (rpcErr) throw rpcErr;
      if (Array.isArray(rpcChannels)) {
        rpcChannels.forEach(ch => {
          managedChannels.push({
            ...ch,
            owner_plan: (ch.owner_plan || 'free').toLowerCase(),
            is_managed: true
          });
        });
      }
    }
  } catch (err) {
    console.warn('[Kickot] Greška pri učitavanju managed kanala:', err);
  }

  // Dohvati avatare i za managed kanale kojima nedostaju (ranije se preskakalo, pa je uvek ostajalo slovo umesto slike)
  const managedNeedAvatar = managedChannels.filter(c => !c.avatar);
  if (managedNeedAvatar.length > 0) {
    await Promise.all(managedNeedAvatar.map(async (ch) => {
      const resolved = await fetchKickAvatar(ch.username);
      if (!resolved) return;
      ch.avatar = resolved;
      try {
        const { data: ownerProfile } = await sb.from('user_profiles')
          .select('kick_channels')
          .eq('id', ch.owner_id)
          .maybeSingle();
        const ownerChannels = ownerProfile?.kick_channels || [];
        const idx = ownerChannels.findIndex(c => (c.username || '').toLowerCase() === (ch.username || '').toLowerCase());
        if (idx >= 0) {
          ownerChannels[idx].avatar = resolved;
          await sb.from('user_profiles')
            .update({ kick_channels: ownerChannels })
            .eq('id', ch.owner_id);
        }
      } catch (_) {
        // Upis avatara u vlasnikov profil nije uspeo - nije kritično, probaće se ponovo sledeći put
      }
    }));
  }

  const allAvailable = [...currentChannels, ...managedChannels];
  const savedChannelId = localStorage.getItem('kickbot_selected_channel_id');
  const savedChannelName = localStorage.getItem('kickbot_selected_channel_name');

  let defaultChannel = null;
  if (savedChannelId || savedChannelName) {
    defaultChannel = allAvailable.find(c => String(c.id) === String(savedChannelId) || c.username?.toLowerCase() === String(savedChannelName).toLowerCase());
  }

  if (!defaultChannel && currentChannels.length > 0) {
    defaultChannel = currentChannels.find(c => c.is_primary) || currentChannels[0];
  } else if (!defaultChannel && managedChannels.length > 0) {
    defaultChannel = managedChannels[0];
  }

  if (defaultChannel) {
    setActiveChannel(defaultChannel);
  } else {
    showNoChannelState();
  }

  renderChannelList();
}

async function updateUserProfileData(fieldsToUpdate) {
  if (!currentUser || !currentUser.id) return { data: null, error: new Error('Niste ulogovani') };
  try {
    const payload = {
      ...fieldsToUpdate,
      updated_at: new Date().toISOString()
    };
    const { data, error } = await sb.from('user_profiles')
      .update(payload)
      .eq('id', currentUser.id)
      .select('*')
      .maybeSingle();

    if (error) throw error;
    if (data) currentUserProfileData = data;
    return { data, error: null };
  } catch (err) {
    console.error('Error updating user profile:', err);
    return { data: null, error: err };
  }
}
window.updateUserProfileData = updateUserProfileData;

async function fetchKickAvatar(username) {
  const raw = String(username || '').trim();
  if (!raw) return null;

  const candidates = [...new Set([
    raw,
    raw.toLowerCase()
  ])];

  for (const slug of candidates) {
    const pic = await tryFetchKickAvatarForSlug(slug);
    if (pic) return pic;
  }
  return null;
}


// Keš username-ova za koje smo već utvrdili da avatar ne postoji/ne može da se
// dobavi — sprečava ponovljene (uvek neuspešne) mrežne pozive i pratећe greške
// u konzoli pri svakom ponovnom renderu leaderboard-a/liste kanala.
const _avatarFailCache = new Set();

async function tryFetchKickAvatarForSlug(username) {
  const apiBase = getBotApiBase();
  const cacheKey = String(username || '').toLowerCase();

  if (_avatarFailCache.has(cacheKey)) {
    return null;
  }

  const isLocalhost = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
  const isDevWithoutBot = isLocalhost && (apiBase.includes(':5500') || apiBase === window.location.origin) && localStorage.getItem('use_local_bot') !== 'true';

  if (isDevWithoutBot) {
    return null;
  }

  // 1. Pokušaj prvo preko našeg backend servera koji ima Cloudflare podršku
  try {
    const localRes = await fetch(`${apiBase}/api/avatar?username=${encodeURIComponent(username)}`, { signal: AbortSignal.timeout(3000) });
    if (localRes.ok) {
      const localData = await localRes.json();
      if (localData && localData.avatar) {
        return localData.avatar;
      }
    }
  } catch (_) { console.debug('[Kickot] Handled non-critical error:', _); }

  // 2. Direktan Kick fallback (preko Netlify proxy-ja) je isključen kao redovan put:
  // Kick.com blokira (403) server-to-server pozive sa Netlify servera (Cloudflare
  // bot zaštita), a najčešći slučaj kad se uopšte stigne dovde je da kanal jednostavno
  // nema postavljenu profilnu sliku na Kick-u — u oba slučaja krajnji rezultat je isti
  // (nema avatara), pa dalji pokušaj samo puni konzolu nepotrebnim 403 greškama.
  _avatarFailCache.add(cacheKey);
  return null;
}



function updateSidebarUserPlanAndRole() {
  const sidebarPlanEl = document.getElementById('sidebarPlan');
  if (!sidebarPlanEl) return;

  const limits = getPlanLimits();
  const isManaged = Boolean(activeChannel?.is_managed || activeChannel?.role === 'managed');
  const roleLabel = isManaged ? 'Menadžer' : 'Vlasnik';
  const roleClass = isManaged ? 'role-badge-managed' : 'role-badge-owner';

  const roleIcon = isManaged
    ? `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>`
    : `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11.562 3.266a.5.5 0 0 1 .876 0L15.39 8.87a1 1 0 0 0 1.516.294L21.183 5.5a.5.5 0 0 1 .798.519l-2.834 10.246a1 1 0 0 1-.956.735H5.81a1 1 0 0 1-.957-.735L2.02 6.02a.5.5 0 0 1 .798-.519l4.276 3.664a1 1 0 0 0 1.516-.294z"/><path d="M5 21h14"/></svg>`;

  sidebarPlanEl.innerHTML = `
    <span class="plan-badge ${limits.badgeClass}">${limits.name}</span>
    <span class="role-badge ${roleClass}">${roleIcon}<span>${roleLabel}</span></span>
  `;
}

function showChannelLoadingSkeletons() {
  const statIds = ['statTotalCommands', 'statTotalChat', 'statTotalWatchtime', 'statTopPoints'];
  statIds.forEach(id => {
    const el = document.getElementById(id);
    if (el) {
      el.innerHTML = '<span class="skeleton-shimmer" style="display:inline-block;width:56px;height:16px;background:rgba(255,255,255,0.08);border-radius:4px;"></span>';
    }
  });
}

function setActiveChannel(ch) {
  activeChannel = ch;
  window.activeChannel = ch;
  if (ch && (ch.id || ch.username)) {
    try {
      localStorage.setItem('kickbot_selected_channel_id', String(ch.id || ''));
      localStorage.setItem('kickbot_selected_channel_name', String(ch.username || ''));
    } catch (_) { console.debug('[Kickot] Handled non-critical error:', _); }
  }

  showChannelLoadingSkeletons();

  // Osveži bedž i limite paketa prema vlasniku izabranog kanala i prikaži ulogu (Vlasnik/Menadžer) u istom redu
  updateSidebarUserPlanAndRole();
  if (typeof renderPlanLimitBanners === 'function') {
    renderPlanLimitBanners();
  }

  const nameEl = document.getElementById('channelNameDisplay');
  if (nameEl) nameEl.textContent = ch.username;
  updateLiveStatusUI(false); // Resetuj na offline po defaultu kako ne bi flešovalo prethodno stanje

  const avatarEl = document.getElementById('channelAvatar');
  if (avatarEl) {
    if (ch.avatar) {
      avatarEl.style.backgroundImage = `url("${ch.avatar}")`;
      avatarEl.style.backgroundSize = 'cover';
      avatarEl.style.backgroundPosition = 'center';
      avatarEl.textContent = '';
    } else {
      avatarEl.style.backgroundImage = 'none';
      avatarEl.textContent = ch.username.charAt(0).toUpperCase();
    }
  }

  const topbarCh = document.getElementById('topbarChannel');
  if (topbarCh) topbarCh.textContent = `@${ch.username}`;
  const cmdBadge = document.getElementById('cmdPrefixBadge');
  if (cmdBadge) cmdBadge.textContent = '!';
  const overviewDesc = document.getElementById('overviewDesc');
  if (overviewDesc) overviewDesc.textContent = `Pregled aktivnosti za kanal @${ch.username}`;

  // Ako je sidebar bio sakriven (showNoChannelState), vrati ga
  const sidebar = document.getElementById('sidebar');
  if (sidebar && sidebar.style.display === 'none') {
    sidebar.style.display = '';
  }
  // Vrati mainContent na normalan grid layout
  const mainContent = document.getElementById('mainContent');
  if (mainContent && mainContent.style.gridColumn) {
    mainContent.style.gridColumn = '';
  }

  // Pretplati se na Supabase Realtime izmene iz baze za ažuriranje Song Request reda i bot podešavanja u realnom vremenu
  setupRealtimeSongQueueSubscription(ch.id);
  loadBotConfig();
}

let activeConfigSubscription = null;
let activeLeaderboardSubscription = null;
let songQueueBackgroundPoller = null;

function setupRealtimeSongQueueSubscription(channelId) {
  if (activeConfigSubscription) {
    sb.removeChannel(activeConfigSubscription);
    activeConfigSubscription = null;
  }
  if (activeLeaderboardSubscription) {
    sb.removeChannel(activeLeaderboardSubscription);
    activeLeaderboardSubscription = null;
  }
  if (songQueueBackgroundPoller) {
    clearInterval(songQueueBackgroundPoller);
    songQueueBackgroundPoller = null;
  }

  if (!channelId) return;

  // Učitaj odmah trenutno stanje iz song_request tabele
  getSbPanels().from('song_request').select('queue').eq('channel_id', channelId).eq('type', 'config').maybeSingle()
    .then(({ data }) => {
      if (data && Array.isArray(data.queue)) {
        if (typeof syncSongQueueFromRemote === 'function') {
          syncSongQueueFromRemote(data.queue);
        } else {
          localSongQueue = data.queue;
          if (typeof renderSongQueue === 'function') renderSongQueue();
          if (typeof updatePlayerUI === 'function') updatePlayerUI();
        }
      }
    }).catch(() => { });

  // Pretplata na bazu u realnom vremenu (Realtime na song_request)
  activeConfigSubscription = sb.channel(`song_request_realtime_${channelId}`)
    .on('broadcast', { event: 'player_control' }, payload => {
      if (payload && payload.payload) {
        if (payload.payload.volume !== undefined && typeof updateVolume === 'function') {
          const v = parseInt(payload.payload.volume, 10);
          if (!isNaN(v) && v !== playerVolume) updateVolume(v);
        }
        if (payload.payload.playback_state) {
          if (payload.payload.playback_state === 'paused' && isPlaying && typeof togglePlayback === 'function') {
            togglePlayback();
          } else if (payload.payload.playback_state === 'playing' && !isPlaying && typeof togglePlayback === 'function') {
            togglePlayback();
          }
        }
      }
    })
    .on('postgres_changes', {
      event: '*',
      schema: 'public',
      table: 'song_request',
      filter: `channel_id=eq.${channelId}`
    }, payload => {
      if (payload.new) {
        if (payload.new.volume !== undefined && typeof updateVolume === 'function') {
          const v = parseInt(payload.new.volume, 10);
          if (!isNaN(v) && v !== playerVolume) updateVolume(v);
        }
        if (payload.new.playback_state) {
          if (payload.new.playback_state === 'paused' && isPlaying && typeof togglePlayback === 'function') {
            togglePlayback();
          } else if (payload.new.playback_state === 'playing' && !isPlaying && typeof togglePlayback === 'function') {
            togglePlayback();
          }
        }
      }
      if (payload.new && Array.isArray(payload.new.queue)) {
        if (typeof syncSongQueueFromRemote === 'function') {
          syncSongQueueFromRemote(payload.new.queue);
        } else {
          localSongQueue = payload.new.queue;
          if (typeof renderSongQueue === 'function') renderSongQueue();
          if (typeof updatePlayerUI === 'function') updatePlayerUI();
        }
      } else {
        // Fallback: Ponovo učitaj iz baze ako payload nije sadržao ceo queue
        getSbPanels().from('song_request').select('queue').eq('channel_id', channelId).eq('type', 'config').maybeSingle()
          .then(({ data }) => {
            if (data && Array.isArray(data.queue)) {
              if (typeof syncSongQueueFromRemote === 'function') {
                syncSongQueueFromRemote(data.queue);
              } else {
                localSongQueue = data.queue;
                if (typeof renderSongQueue === 'function') renderSongQueue();
                if (typeof updatePlayerUI === 'function') updatePlayerUI();
              }
            }
          }).catch(() => { });
      }
    })
    .subscribe();

  // Pozadinski sinhronizacioni poller (garantuje da pesma kreće čak i ako je tab u pozadini)
  songQueueBackgroundPoller = setInterval(() => {
    if (!activeChannel || activeChannel.id !== channelId) return;
    getSbPanels().from('song_request').select('queue').eq('channel_id', channelId).eq('type', 'config').maybeSingle()
      .then(({ data }) => {
        if (data && Array.isArray(data.queue)) {
          const remoteLen = data.queue.length;
          const localLen = localSongQueue.length;
          if (remoteLen !== localLen || (remoteLen > 0 && !isPlaying) || (remoteLen > 0 && data.queue[0]?.id !== localSongQueue[0]?.id)) {
            if (typeof syncSongQueueFromRemote === 'function') {
              syncSongQueueFromRemote(data.queue);
            }
          }
        }
      }).catch(() => { });
  }, 3000);

  // Pretplata na bazu u realnom vremenu (Realtime izmene u leaderboard i leaderboard_daily tabelama za ovaj kanal)
  activeLeaderboardSubscription = sb.channel(`leaderboard_realtime_${channelId}`)
    .on('postgres_changes', {
      event: '*',
      schema: 'public',
      table: 'leaderboard',
      filter: `channel_id=eq.${channelId}`
    }, () => {
      if (typeof loadLeaderboard === 'function') {
        loadLeaderboard();
      }
    })
    .on('postgres_changes', {
      event: '*',
      schema: 'public',
      table: 'leaderboard_daily',
      filter: `channel_id=eq.${channelId}`
    }, () => {
      if (typeof loadLeaderboard === 'function') {
        loadLeaderboard();
      }
    })
    .subscribe();
}

function renderChannelList() {
  const list = document.getElementById('channelList');
  if (!list) return;

  const checkSvg = `<span class="ch-check"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#53FC18" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg></span>`;

  // Build everything into a fragment first — single reflow at the end
  const frag = document.createDocumentFragment();

  // 1. Tvoji kanali (own channels)
  const ownHeader = document.createElement('div');
  ownHeader.className = 'channel-group-header';
  ownHeader.textContent = 'Tvoji kanali';
  frag.appendChild(ownHeader);

  if (currentChannels.length === 0) {
    const emptyOwn = document.createElement('div');
    emptyOwn.className = 'channel-empty-text';
    emptyOwn.textContent = 'Nema dodatih kanala';
    frag.appendChild(emptyOwn);
  } else {
    currentChannels.forEach(ch => {
      const div = document.createElement('div');
      div.className = 'channel-option' + (activeChannel?.id === ch.id ? ' selected' : '');

      // Sanitizacija avatar URL-a: prihvati samo https://
      const safeChAvatar = ch.avatar && /^https:\/\//.test(ch.avatar) ? ch.avatar : null;
      const avatarHtml = safeChAvatar
        ? `<div class="channel-avatar" style="width:24px;height:24px;background-image:url('${safeChAvatar}');background-size:cover;background-position:center;border-radius:50%"></div>`
        : `<div class="channel-avatar" style="width:24px;height:24px;font-size:0.7rem;border-radius:50%">${escapeHtml(ch.username.charAt(0).toUpperCase())}</div>`;

      div.innerHTML = `
        ${avatarHtml}
        <span class="ch-name">${escapeHtml(ch.username)}</span>
        ${activeChannel?.id === ch.id ? checkSvg : ''}
      `;
      div.onclick = () => selectChannel(ch);
      frag.appendChild(div);
    });
  }

  // 2. Kanali kojima upravljaš (managed channels)
  const managedHeader = document.createElement('div');
  managedHeader.className = 'channel-group-header';
  managedHeader.style.marginTop = '8px';
  managedHeader.textContent = 'Kanali kojima upravljaš';
  frag.appendChild(managedHeader);

  if (managedChannels.length === 0) {
    const emptyManaged = document.createElement('div');
    emptyManaged.className = 'channel-empty-text';
    emptyManaged.textContent = 'Nema kanala za upravljanje';
    frag.appendChild(emptyManaged);
  } else {
    managedChannels.forEach(ch => {
      const div = document.createElement('div');
      div.className = 'channel-option' + (activeChannel?.id === ch.id ? ' selected' : '');

      // Sanitizacija avatar URL-a: prihvati samo https://
      const safeManagedAvatar = ch.avatar && /^https:\/\//.test(ch.avatar) ? ch.avatar : null;
      const avatarHtml = safeManagedAvatar
        ? `<div class="channel-avatar" style="width:24px;height:24px;background-image:url('${safeManagedAvatar}');background-size:cover;background-position:center;border-radius:50%"></div>`
        : `<div class="channel-avatar" style="width:24px;height:24px;font-size:0.7rem;border-radius:50%">${escapeHtml(ch.username.charAt(0).toUpperCase())}</div>`;

      div.innerHTML = `
        ${avatarHtml}
        <span class="ch-name" style="display: flex; align-items: center; gap: 4px;">
          ${escapeHtml(ch.username)}
          <svg style="width: 13px; height: 13px; fill: none; stroke: #a78bfa; stroke-width: 2.2; stroke-linecap: round; stroke-linejoin: round; display: inline-block;" viewBox="0 0 24 24" title="Menadžer kanala">
            <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"></path>
          </svg>
        </span>
        ${activeChannel?.id === ch.id ? checkSvg : ''}
      `;
      div.onclick = () => selectChannel(ch);
      frag.appendChild(div);
    });
  }

  list.innerHTML = '';
  list.appendChild(frag);
}

async function selectChannel(ch) {
  if (activeChannel && activeChannel.id === ch.id) {
    toggleChannelMenu(null);
    return;
  }
  stopTimer();
  isPlaying = false;
  currentSongIndex = 0;
  currentTimeSeconds = 0;
  localSongQueue = [];
  if (window.ytPlayer && typeof window.ytPlayer.stopVideo === 'function') {
    try { window.ytPlayer.stopVideo(); } catch (_) { console.debug('[Kickot] Handled non-critical error:', _); }
  }
  setActiveChannel(ch);
  renderChannelList();
  toggleChannelMenu(null);
  showToast('info', `Prebačeno na kanal @${ch.username}`);
  await loadAllData();
}

function bindEnterKey(inputId, buttonId) {
  const input = document.getElementById(inputId);
  if (input) {
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const btn = document.getElementById(buttonId);
        if (btn) btn.click();
      }
    });
  }
}

function showNoChannelState() {
  // Sakrij sidebar kad nema kanala
  const sidebar = document.getElementById('sidebar');
  if (sidebar) sidebar.style.display = 'none';

  const mainContent = document.getElementById('mainContent');
  if (mainContent) {
    mainContent.style.gridColumn = '1 / -1'; // zauzmi pun prostor
  }

  // Prebaci panel na no-channel
  switchPanel('no-channel');

  // Poveži dugme
  const addBtn = document.getElementById('noChannelAddBtn');
  if (addBtn) {
    const newBtn = addBtn.cloneNode(true);
    addBtn.parentNode.replaceChild(newBtn, addBtn);
    newBtn.addEventListener('click', () => showAddChannelModal());
  }
}

// ── Channel Management ────────────────────────────────────
function extractKickUsername(input) {
  if (!input) return '';
  let val = String(input).trim();
  // Ukloni URL delove
  val = val.replace(/^https?:\/\/(www\.)?kick\.com\//i, '');
  // Ukloni eventualni @ na početku ili kick_user_
  val = val.replace(/^@/, '').replace(/^kick_user_/, '');
  // Uzmi samo prvi deo do sledećeg kosog poteza, space-a, upitnika ili heša
  val = val.split(/[/?#\s]/)[0];
  return val.toLowerCase();
}

async function resolveChatroomId(username) {
  const apiBase = getBotApiBase();
  const cleanUser = String(username || '').trim();
  if (!cleanUser) return null;

  // 1. Pokušavamo preko backend servera
  try {
    const localRes = await fetch(`${apiBase}/api/avatar?username=${encodeURIComponent(cleanUser)}`, { signal: AbortSignal.timeout(3500) });
    if (localRes.ok) {
      const localData = await localRes.json();
      if (localData && localData.id) {
        return {
          id: localData.id.toString(),
          chatroom_id: localData.chatroom_id ? localData.chatroom_id.toString() : null,
          username: localData.slug || cleanUser,
          avatar: localData.avatar || null,
          bio: localData.bio || ''
        };
      }
    }
  } catch (_) { console.debug('[Kickot] Handled non-critical error:', _); }

  const apiUrl = `https://kick.com/api/v2/channels/${cleanUser}`;

  // 2. Netlify proxy funkcija (POST zahtev)
  try {
    const netlifyRes = await fetch(`/.netlify/functions/api-proxy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetUrl: apiUrl }),
      signal: AbortSignal.timeout(3500)
    });
    if (netlifyRes.ok) {
      const data = await netlifyRes.json();
      if (data && data.user && data.chatroom) {
        return {
          id: data.user.id.toString(),
          chatroom_id: data.chatroom.id.toString(),
          username: data.slug || cleanUser,
          avatar: data.user?.profile_pic || null,
          bio: data.user?.bio || ''
        };
      }
    }
  } catch (_) { console.debug('[Kickot] Handled non-critical error:', _); }

  return null;
}

// ── Verifikacioni tok za dodavanje kanala ─────────────────
let _addChannelPending = null; // { resolved, verificationCode }

function showAddChannelModal() {
  const limits = getPlanLimits();
  if (limits.maxChannels !== Infinity && currentChannels.length >= limits.maxChannels) {
    openUpgradeModal('channels');
    return;
  }
  openSettingsModal('channels');
}

function renderAddChannelStep1(errorMsg = '') {
  const body = document.getElementById('addChannelModalBody');
  if (!body) return;
  body.innerHTML = `
    <div class="form-group" style="margin-bottom:16px;">
      <label class="form-label">Kick username ili URL kanala</label>
      <input type="text" class="form-input" id="newChannelInput"
        placeholder="npr. milan-567 ili https://kick.com/milan-567" />
      <span class="config-hint">Unesi korisničko ime kanala ili puni link do Kick profila</span>
    </div>
    ${errorMsg ? `<div class="form-alert" style="display:block;color:#EF4444;background:rgba(239,68,68,0.08);border:1px solid rgba(239,68,68,0.25);padding:10px 14px;border-radius:8px;font-size:0.85rem;margin-bottom:12px;">${errorMsg}</div>` : ''}
    <div class="modal-foot" style="padding:0; margin-top:8px; border:none; background:none; display:flex; gap:10px; justify-content:flex-end;">
      <button class="btn btn-outline" onclick="closeModal('addChannelModal')">Otkaži</button>
      <button class="btn btn-primary" id="addChannelBtn" onclick="addChannelStep1()">
        <span class="btn-spinner" id="addChannelBtnSpinner" style="display:none; width:14px; height:14px; border:2px solid rgba(0,0,0,0.3); border-top-color:#000; border-radius:50%; animation:spin 0.7s linear infinite;"></span>
        <span>Nastavi</span>
      </button>
    </div>
  `;
  const inp = document.getElementById('newChannelInput');
  if (inp) {
    inp.focus();
    bindEnterKey('newChannelInput', 'addChannelBtn');
  }
}

function renderAddChannelStep2(channelName, verificationCode, errorMsg = '') {
  const body = document.getElementById('addChannelModalBody');
  const titleEl = document.getElementById('addChannelModalTitle');
  if (!body) return;
  if (titleEl) titleEl.textContent = 'Verifikuj vlasništvo';
  body.innerHTML = `
    <p style="color:var(--color-text-muted); font-size:0.9rem; line-height:1.6; margin-bottom:14px;">
      Da potvrdimo da si vlasnik kanala <strong style="color:var(--color-text);">@${channelName}</strong>, stavi ovaj kod 
      <strong>bilo gde</strong> u opis (Bio/About) svog Kick profila:
    </p>
    <div style="background:rgba(83,252,24,0.08); border:1px dashed rgba(83,252,24,0.5); padding:14px; border-radius:10px; font-family:monospace; font-size:1.1rem; font-weight:700; color:#53fc18; text-align:center; margin-bottom:16px; letter-spacing:1px; user-select:all;">
      ${verificationCode}
    </div>
    <p style="color:var(--color-text-muted); font-size:0.82rem; line-height:1.5; margin-bottom:16px;">
      Kod možete staviti uz ostali tekst, npr:<br>
      <em style="color:var(--color-text-secondary);">"Streamer ${verificationCode}"</em><br>
      Nakon verifikacije možete ukloniti kod iz opisa.
    </p>
    ${errorMsg ? `<div class="form-alert" style="display:block;color:#EF4444;background:rgba(239,68,68,0.08);border:1px solid rgba(239,68,68,0.25);padding:10px 14px;border-radius:8px;font-size:0.85rem;margin-bottom:12px;">${errorMsg}</div>` : ''}
    <div class="modal-foot" style="padding:0; margin-top:8px; border:none; background:none; display:flex; gap:10px; justify-content:flex-end;">
      <button class="btn btn-outline" onclick="renderAddChannelStep1()">Nazad</button>
      <button class="btn btn-primary" id="addChannelVerifyBtn" onclick="addChannelVerify()">
        <span class="btn-spinner" id="addChannelVerifySpinner" style="display:none; width:14px; height:14px; border:2px solid rgba(0,0,0,0.3); border-top-color:#000; border-radius:50%; animation:spin 0.7s linear infinite;"></span>
        <span>Verifikuj i dodaj</span>
      </button>
    </div>
  `;
}

async function addChannelStep1() {
  const inp = document.getElementById('newChannelInput');
  const rawInput = inp ? inp.value.trim() : '';

  if (!rawInput) {
    renderAddChannelStep1('Unesi Kick username ili link kanala.');
    return;
  }

  const username = extractKickUsername(rawInput);
  if (!username) {
    renderAddChannelStep1('Nevalidan unos kanala.');
    return;
  }

  // Loading state
  const btn = document.getElementById('addChannelBtn');
  const spinner = document.getElementById('addChannelBtnSpinner');
  if (btn) btn.disabled = true;
  if (spinner) spinner.style.display = 'inline-block';

  const resolved = await resolveChatroomId(username);

  if (btn) btn.disabled = false;
  if (spinner) spinner.style.display = 'none';

  if (!resolved) {
    renderAddChannelStep1(`Kanal "${username}" nije pronađen na Kick platformi. Proveri ispravnost.`);
    return;
  }

  if (currentChannels.some(c => c.id === resolved.id)) {
    renderAddChannelStep1('Ovaj kanal je već dodat na tvoj nalog.');
    return;
  }

  // Provera da li je ovaj Kick kanal već registrovan na nekom drugom nalogu
  const { data: taken, error: checkErr } = await sb.from('user_profiles')
    .select('id')
    .contains('kick_channels', [{ id: resolved.id }]);

  if (!checkErr && taken && taken.length > 0) {
    renderAddChannelStep1('Ovaj kanal je već povezan sa drugim nalogom.');
    return;
  }

  // Generiši verifikacioni kod i idi na korak 2
  const verificationCode = `kickot-${Math.floor(100000 + Math.random() * 900000)}`;
  _addChannelPending = { resolved, verificationCode };
  renderAddChannelStep2(resolved.username, verificationCode);
}

async function addChannelVerify() {
  if (!_addChannelPending) return;

  const { resolved, verificationCode } = _addChannelPending;
  const { id: channelId, username: channelName } = resolved;

  const btn = document.getElementById('addChannelVerifyBtn');
  const spinner = document.getElementById('addChannelVerifySpinner');
  if (btn) btn.disabled = true;
  if (spinner) spinner.style.display = 'inline-block';

  // Ponovo povuci svež bio da proverimo kod
  const freshResolved = await resolveChatroomId(channelName);
  const freshBio = freshResolved?.bio || '';

  if (btn) btn.disabled = false;
  if (spinner) spinner.style.display = 'none';

  if (!freshBio.toLowerCase().includes(verificationCode.toLowerCase())) {
    renderAddChannelStep2(channelName, verificationCode,
      'Verifikacioni kod nije pronađen u tvom Kick opisu (Bio/About). Stavi kod u bio i pokušaj ponovo.');
    return;
  }

  // Bio proveren — dodaj kanal
  if (btn) btn.disabled = true;
  if (spinner) spinner.style.display = 'inline-block';

  const newChannel = {
    id: channelId,
    username: channelName,
    avatar: resolved.avatar || null,
    is_primary: currentChannels.length === 0
  };

  const updatedChannels = [...currentChannels, newChannel];

  const { error } = await sb.from('user_profiles')
    .update({ kick_channels: updatedChannels, updated_at: new Date().toISOString() })
    .eq('id', currentUser.id);

  if (error) {
    renderAddChannelStep2(channelName, verificationCode,
      'Greška pri čuvanju kanala u bazu. Pokušaj ponovo.');
    return;
  }

  currentChannels = updatedChannels;
  _addChannelPending = null;
  setActiveChannel(newChannel);
  renderChannelList();
  closeModal('addChannelModal');
  showToast('success', `Kanal @${channelName} je uspešno dodat i verifikovan!`);
  await loadAllData();
  switchPanel('overview');
}

// Legacy wrapper — poziva novi tok
async function addChannel() {
  addChannelStep1();
}


// ═══════════════════════════════════════════════════════════
// DATA LOADERS
// ═══════════════════════════════════════════════════════════
async function loadNotifications() {
  try {
    const { data, error } = await sb
      .from('notifications')
      .select('id, created_at, title, description, type')
      .eq('is_active', true)
      .order('created_at', { ascending: false });

    if (error) {
      // Notifications load error
      return;
    }

    if (data) {
      notifications = data.map(item => ({
        id: item.id,
        title: item.title,
        desc: item.description,
        timestamp: item.created_at,
        type: item.type || 'info'
      }));
      updateNotifBadgeUI();
      renderNotifContent();
    }
  } catch (err) {
    // Notifications load exception
  }
}

async function loadChangelogs() {
  try {
    const { data, error } = await sb
      .from('changelog')
      .select('id, created_at, version, title, details')
      .eq('is_active', true)
      .order('created_at', { ascending: false });

    if (error) {
      // Changelogs load error
      return;
    }

    if (data) {
      changelogs = data.map(item => {
        const d = new Date(item.created_at);
        const formattedDate = !isNaN(d.getTime()) ? d.toLocaleDateString('sr-RS') : item.created_at;
        return {
          id: item.id,
          version: item.version,
          title: item.title,
          details: item.details,
          date: formattedDate
        };
      });
      renderNotifContent();
    }
  } catch (err) {
    // Changelogs load exception
  }
}

async function loadAllData() {
  if (!activeChannel) return;

  // Sačekamo sve asinhrone pozive kako bismo znali da li je osvežavanje uspešno
  // Dodajemo timeout za svaki load da ne blokiraju ceo proces
  await Promise.all([
    Promise.race([
      loadCommands(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Commands load timeout')), 8000))
    ]).catch(() => { /* Commands load timeout */ }),
    Promise.race([
      loadLeaderboard(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Leaderboard load timeout')), 8000))
    ]).catch(() => { /* Leaderboard load timeout */ }),
    Promise.race([
      loadWatchtime(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Watchtime load timeout')), 8000))
    ]).catch(() => { /* Watchtime load timeout */ }),
    Promise.race([
      loadMarriages(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Marriages load timeout')), 5000))
    ]).catch(() => { /* Marriages load timeout */ }),
    Promise.race([
      loadLoveStatuses(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Love statuses load timeout')), 5000))
    ]).catch(() => { /* Love statuses load timeout */ }),
    Promise.race([
      loadBotConfig(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Bot config load timeout')), 5000))
    ]).catch(() => { /* Bot config load timeout */ }),
    Promise.race([
      loadBotStatus(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Bot status load timeout')), 5000))
    ]).catch(() => { /* Bot status load timeout */ }),
    Promise.race([
      loadNotifications(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Notifications load timeout')), 5000))
    ]).catch(() => { /* Notifications load timeout */ }),
    Promise.race([
      loadChangelogs(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Changelogs load timeout')), 5000))
    ]).catch(() => { /* Changelogs load timeout */ })
  ]);

  // Load channel live status separately (non-critical, can fail without blocking UI)
  loadChannelLiveStatus().catch(() => { /* Channel live status load failed (non-critical) */ });

  setupRealtimeChannels();
  startLiveActivityFeed();
}

async function refreshAllData() {
  if (!activeChannel) return;

  const btn = document.querySelector('.topbar-refresh-btn');
  if (!btn) return;

  const originalHtml = btn.innerHTML;

  // Onemogućavamo višestruke klikove i pokrećemo rotaciju
  btn.style.pointerEvents = 'none';
  const icon = btn.querySelector('.refresh-icon');
  if (icon) icon.style.animation = 'spin 0.8s linear infinite';

  try {
    showToast('info', 'Osvežavam podatke...');
    await loadAllData();
    showToast('success', 'Podaci uspešno osveženi!');

    // Prikaz zelenog štiklića
    btn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#10B981" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`;
    btn.style.borderColor = 'rgba(16, 185, 129, 0.4)';
  } catch (err) {
    showToast('success', 'Podaci uspešno osveženi!');

    btn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#10B981" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`;
    btn.style.borderColor = 'rgba(16, 185, 129, 0.4)';
  } finally {
    // Vraćanje na prvobitnu ikonicu osvežavanja posle 2 sekunde
    setTimeout(() => {
      btn.innerHTML = originalHtml;
      btn.style.borderColor = 'rgba(255, 255, 255, 0.08)';
      btn.style.pointerEvents = 'auto';
    }, 2000);
  }
}

// ── Ugrađene Komande Bota ───────────────────────────────────
// Svaka ugrađena komanda ima definisan rang (Svi, Moderatori, Strimere) i podesivi cooldown.
const defaultBuiltinCommands = [
  // Leaderboard
  { id: 'builtin-topchat', command: 'top [opcija/broj], leaderboard [opcija/broj]', example: '!top 5, !top watchtime ili !top coins', response: 'Glavni leaderboard bota (poruke, watchtime, coins ili nivoe) za danas ili ovaj mesec.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'top', category: 'Leaderboard' },
  { id: 'builtin-topchatters', command: 'topchat [broj], topchatters [broj], topporuke [broj], topmessages [broj]', example: '!topchat 5 ili !topchatters', response: 'Prikazuje rang listu najaktivnijih gledalaca po broju poslatih poruka u četu.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'topchat', category: 'Leaderboard' },
  { id: 'builtin-topwatchtime', command: 'topwatchtime [broj], topwatch [broj], toptime [broj]', example: '!topwatchtime 5', response: 'Prikazuje top listu gledalaca sa najviše provedenih sati na strimu.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'topwatchtime', category: 'Leaderboard' },
  { id: 'builtin-topcoins', command: 'topcoins [broj], toppoeni [broj], toppoints [broj]', example: '!topcoins 10', response: 'Prikazuje top listu najbogatijih korisnika po broju poena / koina.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'topcoins', category: 'Leaderboard' },
  { id: 'builtin-toplevel', command: 'toplevel [broj], topxp [broj]', example: '!toplevel 10', response: 'Prikazuje top listu korisnika sa najvećim nivoima i iskustvom.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'toplevel', category: 'Leaderboard' },
  { id: 'builtin-watchtime', command: 'watchtime [@user], sati [@user], time [@user]', example: '!watchtime ili !sati @user', response: 'Prikazuje lično ili tuđe usaglašeno vreme gledanja strima.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'watchtime', category: 'Leaderboard' },
  { id: 'builtin-chat', command: 'chat [@user], aktivnost [@user], poruke [@user], messages [@user]', example: '!chat ili !messages @user', response: 'Prikazuje tačan broj poslatih poruka u četu danas i ovog meseca, kao i rang aktivnosti.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'chat', category: 'Leaderboard' },
  { id: 'builtin-coins', command: 'coins [@user], poeni [@user], bal [@user], points [@user]', example: '!coins ili !poeni @user', response: 'Prikazuje trenutno stanje poena/zlatnika za tebe ili tagovanog korisnika.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'points', category: 'Leaderboard, Ranking' },
  { id: 'builtin-me', command: 'me [@user], stats [@user], profil [@user], profile [@user]', example: '!me ili !profile @user', response: 'Prikazuje kompletan lični karton: nivo, titulu, poene, sate gledanja i broj poruka.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'me', category: 'Leaderboard' },
  { id: 'builtin-resetleaderboard', command: 'resetleaderboard, resetlb', example: '!resetleaderboard', response: 'Komanda za strimera: resetuje tabele aktivnosti i poena za novi mesec.', cooldown: 5000, min_rank: 'broadcaster', enabled: true, is_default: true, usage: 0, db_match_key: 'resetleaderboard', category: 'Leaderboard' },

  // Ljubav i brakovi
  { id: 'builtin-love', command: 'love @user [@user], mrzim @user [@user], hate @user [@user]', example: '!love @user ili !hate @user @user', response: 'Izračunava procenat ljubavi ili mržnje između dvoje korisnika.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'love', category: 'Ljubav i brakovi' },
  { id: 'builtin-posaljiljubav', command: 'posaljiljubav @user, sendlove @user', example: '!posaljiljubav @user ili !sendlove @user', response: 'Pošalji ljubav korisniku (povećava procenat ljubavi za +2%).', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'posaljiljubav', category: 'Ljubav i brakovi' },
  { id: 'builtin-bacihejt', command: 'bacihejt @user, sendhate @user', example: '!bacihejt @user ili !sendhate @user', response: 'Smanji nivo ljubavi prema odabranom korisniku u četu za -5%.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'bacihejt', category: 'Ljubav i brakovi' },
  { id: 'builtin-marry', command: 'vencaj @user, marry @user, propose @user', example: '!vencaj @user ili !marry @user', response: 'Pošalji bračnu ponudu drugom članu četa za ulazak u virtuelni brak.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'vencaj', category: 'Ljubav i brakovi' },
  { id: 'builtin-razvod', command: 'razvod @user, divorce @user', example: '!razvod ili !divorce', response: 'Razvedi se od trenutnog bračnog partnera na kanalu.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'razvod', category: 'Ljubav i brakovi' },
  { id: 'builtin-brakovi', command: 'brakovi, brak, vencani, marriages, couples', example: '!brakovi ili !marriages', response: 'Prikazuje spisak svih aktivnih venčanih parova na ovom kanalu.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'brakovi', category: 'Ljubav i brakovi' },
  { id: 'builtin-prihvati', command: 'prihvati, accept, da, DAAA, prihvatam, pristajem, yes', example: '!prihvati, !accept ili !da', response: 'Prihvati bračnu ponudu ili poziv na dvoboj / mini igru.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'prihvati', category: 'Ljubav i brakovi, Mini igre' },
  { id: 'builtin-odbij', command: 'odbij, decline, ne, odbijam, no', example: '!odbij, !decline ili !ne', response: 'Odbij bračnu ponudu ili poziv na dvoboj / mini igru.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'odbij', category: 'Ljubav i brakovi, Mini igre' },
  { id: 'builtin-cooldown', command: 'cooldown, coldown, cd', example: '!cooldown ili !cd', response: 'Proveri cooldown za ljubavne akcije (posaljiljubav, bacihejt).', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'cooldown', category: 'Ljubav i brakovi' },

  // Mini igre
  { id: 'builtin-duel', command: 'duel @user [iznos], dvoboj @user [iznos]', example: '!duel @user ili !duel @user 200', response: 'Izazovi drugog člana na prijateljski ili kockaški dvoboj u poene.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'duel', category: 'Mini igre' },
  { id: 'builtin-roll', command: 'roll @user, dice @user', example: '!roll @user ili !dice 100', response: 'Pokreće roll dvoboj (kockice 1-100) protiv drugog člana četa.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'roll', category: 'Mini igre' },
  { id: 'builtin-iq', command: 'iq [@user]', example: '!iq ili !iq @user', response: 'Izračunava inteligenciju (IQ) korisnika ili ciljanog člana četa.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'iq', category: 'Mini igre' },
  { id: 'builtin-samar', command: 'samar @user, slap @user', example: '!samar @user ili !slap @user', response: 'Šalje zabavan šamar odabranom korisniku sa nasumičnim predmetom u četu.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'samar', category: 'Mini igre' },
  { id: 'builtin-rulet', command: 'ruskirulet, rr, russianroulette', example: '!ruskirulet ili !rr', response: 'Igraj ruski rulet sa botom — 1 u 6 šansa za privremeni timeout.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'ruskirulet', category: 'Mini igre' },
  { id: 'builtin-alkotest', command: 'alkotest [@user], alcohol [@user], bac [@user]', example: '!alkotest ili !alcohol @user', response: 'Izračunava količinu promila u krvi i opisuje stanje korisnika.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'alkotest', category: 'Mini igre' },
  { id: 'builtin-roulette', command: 'rulet <broj/crvena/crna> <ulog>, roulette [opcija] [iznos]', example: '!rulet crvena 100 ili !roulette 7 50', response: 'Igraj rulet (crvena, crna, zelena ili broj) i uvećaj poene.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'roulette', category: 'Mini igre' },
  { id: 'builtin-slots', command: 'slot <ulog>, slots <ulog>', example: '!slot 100 ili !slots 100', response: 'Igraj slot mašinu sa poenima i osvoji do 10x nagrade.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'slots', category: 'Mini igre' },
  { id: 'builtin-coinflip', command: 'coinflip <pismo/glava> <ulog>, piskoglava, gamble, kockaj, flip', example: '!coinflip glava 100', response: 'Baci novčić (pismo/glava) za duplo ili ništa.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'coinflip', category: 'Mini igre' },
  { id: 'builtin-wheel', command: 'tocak <ulog>, wheel [iznos], spin [iznos]', example: '!tocak 100 ili !spin 100', response: 'Zavrti točak sreće za nasumične multiplikatore poena.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'tocak', category: 'Mini igre' },
  { id: 'builtin-limit', command: 'limit, maxbet, limitbet', example: '!limit ili !maxbet', response: 'Prikazuje maksimalni dozvoljeni ulog (maxbet) za igre kockanja na ovom kanalu.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'limit', category: 'Mini igre' },

  // Song request
  { id: 'builtin-pesma', command: 'pesma [naziv], sr [naziv], song [naziv]', example: '!pesma Pesma od Izvodjaca ili YouTube link', response: 'Zatraži puštanje pesme na strimu po nazivu ili linku.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'pesma', category: 'Song request' },
  { id: 'builtin-songqueue', command: 'queue, songqueue, redpesama', example: '!queue ili !songqueue', response: 'Prikazuje trenutnu listu pesama koje čekaju u redu za puštanje.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'queue', category: 'Song request' },
  { id: 'builtin-skipsong', command: 'skip, skipsong, preskocipesmu', example: '!skip ili !skipsong', response: 'Preskače trenutnu pesmu i pušta sledeću u redu.', cooldown: 5000, min_rank: 'moderator', enabled: true, is_default: true, usage: 0, db_match_key: 'skip', category: 'Song request' },

  // Ranking
  { id: 'builtin-rank', command: 'rank [@user], level [@user], xp [@user]', example: '!rank ili !rank @user', response: 'Prikazuje tvoj nivo ili nivo ciljanog korisnika, skupljeni XP i trenutnu titulu.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'rank', category: 'Ranking' },
  { id: 'builtin-daily', command: 'daily, dnevna', example: '!daily ili !dnevna', response: 'Preuzmi svoj besplatni dnevni bonus poena i iskustva (jednom u 24h).', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'daily', category: 'Ranking' },
  { id: 'builtin-givepoints', command: 'give @user <iznos>, dajpoene @user [iznos], givepoints @user [iznos]', example: '!give @user 500 ili !dajpoene @user 500', response: 'Prenosi poene drugom članu četa.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'give', category: 'Ranking' },
  { id: 'builtin-store', command: 'shop, prodavnica, store', example: '!shop ili !prodavnica', response: 'Prikazuje spisak svih dostupnih nagrada u prodavnici kanala.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'store', category: 'Ranking' },
  { id: 'builtin-redeem', command: 'kupi [naziv], redeem [naziv], buy [naziv]', example: '!kupi VIP 1 Mesec ili !buy VIP', response: 'Kupi željenu nagradu iz prodavnice menjajući poene.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'redeem', category: 'Ranking' },

  // Moderacija
  { id: 'builtin-permit', command: 'permit @user, dozvoli @user', example: '!permit @user', response: 'Dozvoljava izabranom korisniku slanje 1 linka u četu bez brisanja.', cooldown: 5000, min_rank: 'moderator', enabled: true, is_default: true, usage: 0, db_match_key: 'permit', category: 'Moderacija' },
  { id: 'builtin-addcom', command: 'addcom !naziv <odgovor>', example: '!addcom !discord Pridruži se discord.gg/...', response: 'Kratica za moderatore: dodaje novu custom komandu direktno iz četa.', cooldown: 5000, min_rank: 'moderator', enabled: true, is_default: true, usage: 0, db_match_key: 'addcom', category: 'Moderacija' },
  { id: 'builtin-delcom', command: 'delcom !naziv', example: '!delcom !discord', response: 'Kratica za moderatore: briše custom komandu direktno iz četa.', cooldown: 5000, min_rank: 'moderator', enabled: true, is_default: true, usage: 0, db_match_key: 'delcom', category: 'Moderacija' },
  { id: 'builtin-pin', command: 'pin [tekst]', example: '!pin Dobrodošli na strim!', response: 'Pinuje unetu ili podrazumevanu istaknutu poruku na vrhu četa.', cooldown: 5000, min_rank: 'moderator', enabled: true, is_default: true, usage: 0, db_match_key: 'pin', category: 'Moderacija' },
  { id: 'builtin-unpin', command: 'unpin', example: '!unpin', response: 'Uklanja trenutno pinovanu poruku iz četa.', cooldown: 5000, min_rank: 'moderator', enabled: true, is_default: true, usage: 0, db_match_key: 'unpin', category: 'Moderacija' },
  { id: 'builtin-setgame', command: 'setgame [naziv]', example: '!setgame GTA V', response: 'Ručno postavlja naziv igre koja se prikazuje u informacijama strima.', cooldown: 5000, min_rank: 'broadcaster', enabled: true, is_default: true, usage: 0, db_match_key: 'setgame', category: 'Moderacija' },
  { id: 'builtin-setlive', command: 'setlive [true/false]', example: '!setlive true', response: 'Ručno postavlja status strima na live (uključeno) ili offline.', cooldown: 5000, min_rank: 'broadcaster', enabled: true, is_default: true, usage: 0, db_match_key: 'setlive', category: 'Moderacija' },
  { id: 'builtin-osvezi', command: 'osvezi, reload', example: '!osvezi ili !reload', response: 'Osvežava sve postavke, komande i podatke kanala iz baze.', cooldown: 5000, min_rank: 'broadcaster', enabled: true, is_default: true, usage: 0, db_match_key: 'osvezi', category: 'Moderacija' },

  // Ostalo
  { id: 'builtin-komande', command: 'komande, help, pomoc, commands', example: '!komande ili !help', response: 'Prikazuje spisak svih ugrađenih komandi bota prilagođenih ovom kanalu.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'komande', category: 'Ostalo' },
  { id: 'builtin-uptime', command: 'uptime, up', example: '!uptime', response: 'Prikazuje tačno vreme koliko je strim aktivan uživo.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'uptime', category: 'Ostalo' },
  { id: 'builtin-followage', command: 'followage [@user], pratim [@user]', example: '!followage ili !pratim', response: 'Prikazuje tačno koliko dana/meseci prate vaš kanal.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'followage', category: 'Ostalo' },
  { id: 'builtin-igra', command: 'igra, game', example: '!igra ili !game', response: 'Prikazuje trenutnu igru ili kategoriju na strimu.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'igra', category: 'Ostalo' },
  { id: 'builtin-info', command: 'info', example: '!info', response: 'Prikazuje osnovne informacije o botu i link ka oficijelnom sajtu.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'info', category: 'Ostalo' },
  { id: 'builtin-cinjenica', command: 'cinjenica, fact', example: '!cinjenica ili !fact', response: 'Ispisuje nasumičnu zanimljivu činjenicu u četu.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'cinjenica', category: 'Ostalo' },
  { id: 'builtin-vreme', command: 'vreme [grad], vrijeme [grad], weather [grad]', example: '!vreme Beograd ili !weather London', response: 'Prikazuje trenutnu vremensku prognozu i temperaturu za uneti grad.', cooldown: 5000, min_rank: 'everyone', enabled: true, is_default: true, usage: 0, db_match_key: 'vreme', category: 'Ostalo' }
];

let activeBuiltinCategory = localStorage.getItem('activeBuiltinCategory') || 'all';

function filterBuiltinCategory(cat, btnEl) {
  activeBuiltinCategory = cat || 'all';
  try {
    localStorage.setItem('activeBuiltinCategory', activeBuiltinCategory);
  } catch (e) { console.debug('[Kickot] Handled non-critical error:', e); }

  const tabs = document.querySelectorAll('#builtinCategoryTabs .btn-category');
  tabs.forEach(t => t.classList.remove('active'));
  if (btnEl) {
    btnEl.classList.add('active');
  } else {
    tabs.forEach(t => {
      const fn = t.getAttribute('onclick') || '';
      if (fn.includes(`'${activeBuiltinCategory}'`)) {
        t.classList.add('active');
      }
    });
  }

  const select = document.getElementById('builtinCategoryFilter');
  if (select && select.value !== activeBuiltinCategory) {
    select.value = activeBuiltinCategory;
  }

  renderBuiltinCommandsGrid();
}

function filterBuiltinCategoryFromSelect(cat) {
  filterBuiltinCategory(cat, null);
}

function goToBuiltinCategory(catName) {
  switchPanel('builtin-commands');
  filterBuiltinCategory(catName);
}

const RANK_LABELS = {
  'everyone': 'Svi',
  'subscriber': 'Subovi',
  'vip': 'VIP',
  'og': 'OG',
  'moderator': 'Moderatori',
  'broadcaster': 'Strimer'
};

const RANK_COLORS = {
  'everyone': '#94A3B8',
  'subscriber': '#8B5CF6',
  'vip': '#3B82F6',
  'og': '#F59E0B',
  'moderator': '#10B981',
  'broadcaster': '#EF4444'
};

// Ugrađene komande u prikazu sadrže placeholder tekst (npr. "pin [tekst]", "samar @user",
// "dodajkomandu !naziv Odgovor, addcom !naziv Odgovor"). Bot prepoznaje komande isključivo
// po prvoj reči nakon "!" (bez zagrada, @user ili ostatka teksta), pa se u bazu MORA upisati
// očišćeno ime komande — u suprotnom se uključi/isključi i izmena cooldown-a/ranga za builtin
// komande tiho ne primenjuju na botu (bot ih nikad ne pronađe u custom_commands tabeli).
function extractBuiltinAliasKeys(rawCommand) {
  return (rawCommand || '')
    .split(',')
    .map(part => part.trim().split(/\s+/)[0].replace(/^!/, '').toLowerCase())
    .filter(Boolean)
    .join(', ');
}

// Vraća mapu svih imena i alijasa ugrađenih komandi u formatu: { alias: builtinObj }
function getAllBuiltinAliasesMap() {
  const map = new Map();
  if (!Array.isArray(defaultBuiltinCommands)) return map;
  for (const b of defaultBuiltinCommands) {
    if (b.db_match_key) {
      map.set(b.db_match_key.toLowerCase(), b);
    }
    const cleanAliases = extractBuiltinAliasKeys(b.command).split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    for (const a of cleanAliases) {
      map.set(a, b);
    }
  }
  return map;
}

function getSerbianPlural(n, wordOne, wordFew, wordMany) {
  const abs = Math.abs(n);
  const mod10 = abs % 10;
  const mod100 = abs % 100;

  if (mod10 === 1 && mod100 !== 11) {
    return `${n} ${wordOne}`;
  }
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) {
    return `${n} ${wordFew}`;
  }
  return `${n} ${wordMany}`;
}

let currentCmdSortCol = null;
let currentCmdSortState = 0; // 0: reset/default, 1: asc (▲), 2: desc (▼)

function sortCommands(col) {
  if (currentCmdSortCol === col) {
    currentCmdSortState = (currentCmdSortState + 1) % 3;
  } else {
    currentCmdSortCol = col;
    currentCmdSortState = 1; // Prvi klik -> Rastuće (ASC)
  }

  if (currentCmdSortState === 0) {
    currentCmdSortCol = null; // Treći klik -> Reset na podrazumevano sortiranje
  }

  ['command', 'cooldown', 'usage', 'enabled'].forEach(c => {
    const iconEl = document.getElementById(`sortIcon-${c}`);
    const thEl = iconEl?.closest('.sortable-th');
    if (iconEl && thEl) {
      if (c === currentCmdSortCol && currentCmdSortState !== 0) {
        thEl.classList.add('active-sort');
        iconEl.textContent = currentCmdSortState === 1 ? '▲' : '▼';
      } else {
        thEl.classList.remove('active-sort');
        iconEl.textContent = '↕';
      }
    }
  });

  renderUnifiedCommands();
}

async function loadCommands() {
  if (!activeChannel) return;

  const { data, error } = await getSbPanels().from('custom_commands')
    .select('*')
    .eq('channel_id', activeChannel.id)
    .order('created_at', { ascending: false });

  if (error) { return; }
  const dbData = data || [];

  const dbCustom = dbData.filter(c => !c.is_default);
  const dbDefaults = dbData.filter(c => c.is_default);

  const mergedBuiltins = defaultBuiltinCommands.map(builtin => {
    const dbVer = dbDefaults.find(d => {
      const dbNames = d.command.split(',').map(n => n.trim().toLowerCase());
      const builtinMatchKey = builtin.db_match_key.toLowerCase();
      // Match if database command starts with or matches db_match_key
      return dbNames.some(name => name === builtinMatchKey || name.startsWith(builtinMatchKey));
    });
    if (dbVer) {
      return {
        ...builtin,
        id: dbVer.id,
        cooldown: dbVer.cooldown,
        min_rank: dbVer.min_rank,
        enabled: dbVer.enabled,
        usage: dbVer.usage,
        db_exists: true
      };
    }
    return builtin;
  });

  allCommands = [...dbCustom, ...mergedBuiltins];
  renderMiniCommands(allCommands);
  const customOnlyCount = allCommands.filter(c => !c.is_default).length;
  const cmdCountEl = document.getElementById('cmdCount');
  if (cmdCountEl) cmdCountEl.textContent = customOnlyCount;
  const statCmdCountEl = document.getElementById('statCmdCount');
  if (statCmdCountEl) statCmdCountEl.textContent = customOnlyCount;

  renderUnifiedCommands();
  renderBuiltinCommandsGrid();
}

function renderUnifiedCommands(customCmds = null) {
  const tbody = document.getElementById('commandsBody');
  if (!tbody) return;

  let rows = customCmds || allCommands.filter(c => !c.is_default);

  updateCmdTableMeta(rows.length);

  if (rows.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" class="table-empty">Nema komandi za prikaz.</td></tr>';
    const prevBtn = document.getElementById('cmdPrevPageBtn');
    const nextBtn = document.getElementById('cmdNextPageBtn');
    const pageInfo = document.getElementById('cmdPageInfo');
    if (prevBtn) prevBtn.disabled = true;
    if (nextBtn) nextBtn.disabled = true;
    if (pageInfo) pageInfo.textContent = 'Stranica 1 od 1';
    return;
  }

  // Sortiranje po kolonima (ako je podet sort col i nije u reset stanju)
  if (currentCmdSortCol && currentCmdSortState !== 0) {
    const isAsc = currentCmdSortState === 1;
    rows = [...rows].sort((a, b) => {
      let valA = a[currentCmdSortCol];
      let valB = b[currentCmdSortCol];
      if (valA === undefined || valA === null) valA = '';
      if (valB === undefined || valB === null) valB = '';

      if (typeof valA === 'string') valA = valA.toLowerCase();
      if (typeof valB === 'string') valB = valB.toLowerCase();

      if (valA < valB) return isAsc ? -1 : 1;
      if (valA > valB) return isAsc ? 1 : -1;
      return 0;
    });
  }

  // Pagination calculation
  const totalPages = Math.ceil(rows.length / commandsLimit) || 1;
  if (commandsPage > totalPages) commandsPage = totalPages;
  if (commandsPage < 1) commandsPage = 1;

  const startIndex = (commandsPage - 1) * commandsLimit;
  const pageRows = rows.slice(startIndex, startIndex + commandsLimit);

  // Update buttons and page info
  const prevBtn = document.getElementById('cmdPrevPageBtn');
  const nextBtn = document.getElementById('cmdNextPageBtn');
  const pageInfo = document.getElementById('cmdPageInfo');
  const limitSelect = document.getElementById('cmdLimitSelect');

  if (limitSelect) limitSelect.value = commandsLimit;
  if (pageInfo) pageInfo.textContent = `Stranica ${commandsPage} od ${totalPages}`;
  if (prevBtn) prevBtn.disabled = commandsPage === 1;
  if (nextBtn) nextBtn.disabled = commandsPage === totalPages;

  tbody.innerHTML = pageRows.map(cmd => {
    const cmdBadges = cmd.command.split(',').map(c => `<span class="td-cmd">!${escapeHtml(c.trim())}</span>`).join(' ');

    let actionsHtml = '';
    let statusHtml = `
      <span class="status-pill ${cmd.enabled ? 'status-active' : 'status-inactive'}">
        <span class="status-dot ${cmd.enabled ? 'status-on' : 'status-off'}"></span>
        ${cmd.enabled ? 'Aktivna' : 'Isključena'}
      </span>
    `;

    const toggleIcon = cmd.enabled
      ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect x="14" y="4" width="4" height="16" rx="1"/><rect x="6" y="4" width="4" height="16" rx="1"/></svg>`
      : `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 3 20 12 6 21 6 3"/></svg>`;

    const editIcon = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`;

    const deleteIcon = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/></svg>`;

    // Onemogući brisanje sistemskih komandi
    const deleteBtnHtml = cmd.is_default
      ? `<button class="action-btn" disabled style="opacity: 0.25; cursor: not-allowed;" title="Sistemska komanda se ne može obrisati">${deleteIcon}</button>`
      : `<button class="action-btn danger" onclick="deleteCommandConfirm('${cmd.id}', '!${escapeHtml(cmd.command)}')" title="Obriši">${deleteIcon}</button>`;

    actionsHtml = `
      <div class="actions-cell">
        <button class="action-btn" onclick="toggleCommand('${cmd.id}', ${cmd.enabled}, ${!!cmd.is_default})" title="${cmd.enabled ? 'Isključi' : 'Uključi'}">
          ${toggleIcon}
        </button>
        <button class="action-btn" onclick="editCommand('${cmd.id}')" title="Izmeni">
          ${editIcon}
        </button>
        ${deleteBtnHtml}
      </div>
    `;

    const rKey = cmd.min_rank || 'everyone';
    const rankLabel = RANK_LABELS[rKey] || 'Svi';
    const rankColor = RANK_COLORS[rKey] || '#94A3B8';
    const rankBadgeHtml = `<span style="background: rgba(255,255,255,0.03); border: 1px solid ${rankColor}44; color: ${rankColor}; font-size: 0.72rem; padding: 2px 8px; border-radius: 6px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px;">${rankLabel}</span>`;

    const displayResponse = cmd.is_default
      ? `<span style="color:var(--text-muted); font-style:italic;" title="${escapeHtml(cmd.response)}">${escapeHtml(cmd.response)}</span>`
      : `<span class="td-response" title="${escapeHtml(cmd.response)}">${escapeHtml(cmd.response)}</span>`;

    return `
      <tr>
        <td><div class="cmd-badge-list">${cmdBadges}</div></td>
        <td>${displayResponse}</td>
        <td>${rankBadgeHtml}</td>
        <td class="td-num">${(cmd.cooldown / 1000).toFixed(0)}s</td>
        <td class="td-num">${cmd.usage ?? 0}</td>
        <td>${statusHtml}</td>
        <td>${actionsHtml}</td>
      </tr>
    `;
  }).join('');
}

function changeCommandsPage(dir) {
  commandsPage += dir;
  renderUnifiedCommands();
}

function changeCommandsLimit(limit) {
  commandsLimit = parseInt(limit);
  localStorage.setItem('cmd-items-per-page', limit);
  commandsPage = 1;
  renderUnifiedCommands();
}

function renderMiniCommands(cmds) {
  const el = document.getElementById('miniCommands');
  if (!el) return;

  // Prikaži samo prilagođene komande u Overview widget-u
  const customOnly = cmds.filter(c => !c.is_default);

  if (customOnly.length === 0) {
    el.innerHTML = '<div class="mini-empty">Nema prilagođenih komandi</div>';
    return;
  }

  el.innerHTML = customOnly.map(cmd => {
    const cmdBadges = cmd.command.split(',').map(c => `<span class="td-cmd" style="font-size:0.75rem; padding: 0.1rem 0.25rem;">!${escapeHtml(c.trim())}</span>`).join(' ');
    return `
      <div class="mini-item" style="display:flex; justify-content:space-between; align-items:center;">
        <div class="cmd-badge-list" style="max-width: 40%;">${cmdBadges}</div>
        <span class="mini-username" style="color:var(--text-muted);font-size:0.8rem;flex:1;margin-left:0.5rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(cmd.response)}</span>
        <span class="status-pill ${cmd.enabled ? 'status-active' : 'status-inactive'}" style="font-size:0.6rem; flex-shrink:0; padding: 0.2rem 0.4rem; display: inline-flex; align-items: center; justify-content: center;">
          <span class="status-dot ${cmd.enabled ? 'status-on' : 'status-off'}" style="width: 5px; height: 5px;"></span>
        </span>
      </div>
    `;
  }).join('');
}

const debouncedRenderUnifiedCommands = debounce(renderUnifiedCommands, 120);

function filterCommands(query) {
  commandsPage = 1;
  const q = (query || '').trim().replace(/^!/, '').toLowerCase();
  const customOnly = allCommands.filter(c => !c.is_default);
  if (!q) {
    renderUnifiedCommands(customOnly);
    return;
  }
  const filtered = customOnly.filter(c =>
    c.command.toLowerCase().includes(q) ||
    (c.response || '').toLowerCase().includes(q)
  );
  debouncedRenderUnifiedCommands(filtered);
}

function updateCmdTableMeta(n) {
  const limits = getPlanLimits();
  const limitStr = limits.maxCustomCommands === Infinity ? '∞' : limits.maxCustomCommands;
  const metaEl = document.getElementById('cmdTableMeta');
  if (metaEl) {
    metaEl.innerHTML = `${n} / ${limitStr} komandi <span class="plan-badge ${limits.badgeClass}" style="margin-left:6px;">${limits.name}</span>`;
  }
}

function renderBuiltinCommandsGrid() {
  const grid = document.getElementById('builtinCommandsGrid');
  if (!grid) return;

  const allBuiltins = allCommands.filter(c => c.is_default);

  // Global Statistics counters
  const totalCount = allBuiltins.length;
  const enabledCount = allBuiltins.filter(c => c.enabled !== false).length;
  const disabledCount = allBuiltins.filter(c => c.enabled === false).length;

  const totalEl = document.getElementById('builtinTotalCount');
  const enabledEl = document.getElementById('builtinEnabledCount');
  const disabledEl = document.getElementById('builtinDisabledCount');
  if (totalEl) totalEl.textContent = totalCount;
  if (enabledEl) enabledEl.textContent = enabledCount;
  if (disabledEl) disabledEl.textContent = disabledCount;

  // Category counts
  const categoryCounts = {
    'all': totalCount,
    'Leaderboard': allBuiltins.filter(c => (c.category || '').includes('Leaderboard')).length,
    'Ljubav-i-brakovi': allBuiltins.filter(c => (c.category || '').includes('Ljubav i brakovi')).length,
    'Mini-igre': allBuiltins.filter(c => (c.category || '').includes('Mini igre')).length,
    'Song-request': allBuiltins.filter(c => (c.category || '').includes('Song request')).length,
    'Ranking': allBuiltins.filter(c => (c.category || '').includes('Ranking')).length,
    'Moderacija': allBuiltins.filter(c => (c.category || '').includes('Moderacija')).length,
    'Ostalo': allBuiltins.filter(c => (c.category || '').includes('Ostalo')).length
  };

  Object.entries(categoryCounts).forEach(([catKey, cnt]) => {
    const pill = document.getElementById(`cat-count-${catKey}`);
    if (pill) pill.textContent = cnt;
  });

  // 1. Sinhronizacija vizuelnog stanja tabova i filtera po nameni
  const tabs = document.querySelectorAll('#builtinCategoryTabs .btn-category');
  tabs.forEach(t => {
    t.classList.remove('active');
    const fn = t.getAttribute('onclick') || '';
    if (fn.includes(`'${activeBuiltinCategory}'`)) {
      t.classList.add('active');
    }
  });

  const categorySelect = document.getElementById('builtinCategoryFilter');
  if (categorySelect && categorySelect.value !== activeBuiltinCategory) {
    categorySelect.value = activeBuiltinCategory;
  }

  // Filter list
  let builtins = [...allBuiltins];

  // 1. Filtriranje po kategoriji
  if (activeBuiltinCategory && activeBuiltinCategory !== 'all') {
    builtins = builtins.filter(c => (c.category || '').split(',').map(s => s.trim()).includes(activeBuiltinCategory));
    // U kategoriji Mini igre, komande za prihvatanje i odbijanje poziva (accept/odbij) se prikazuju na kraju
    if (activeBuiltinCategory === 'Mini igre') {
      const endKeys = ['builtin-prihvati', 'builtin-odbij'];
      builtins.sort((a, b) => {
        const aEnd = endKeys.includes(a.id);
        const bEnd = endKeys.includes(b.id);
        if (aEnd && !bEnd) return 1;
        if (!aEnd && bEnd) return -1;
        return 0;
      });
    }
  }

  // 2. Filtriranje po statusu (aktivno / isključeno)
  const statusFilter = document.getElementById('builtinStatusFilter')?.value || 'all';
  if (statusFilter === 'enabled') {
    builtins = builtins.filter(c => c.enabled !== false);
  } else if (statusFilter === 'disabled') {
    builtins = builtins.filter(c => c.enabled === false);
  }

  // 3. Filtriranje po rangu
  const roleFilter = document.getElementById('builtinRoleFilter')?.value || 'all';
  if (roleFilter !== 'all') {
    builtins = builtins.filter(c => (c.min_rank || 'everyone') === roleFilter);
  }

  // 4. Filtriranje po tekstu pretrage
  const query = (document.getElementById('builtinCmdSearchInput')?.value || '').trim().toLowerCase();
  if (query) {
    const cleanQ = query.replace(/^!/, '');
    builtins = builtins.filter(c =>
      c.command.toLowerCase().includes(cleanQ) ||
      (c.response || '').toLowerCase().includes(query) ||
      (c.example || '').toLowerCase().includes(query) ||
      (c.category && c.category.toLowerCase().includes(query))
    );
  }

  // Meta count label
  const meta = document.getElementById('builtinCmdTableMeta');
  if (meta) {
    meta.textContent = getSerbianPlural(builtins.length, 'ugrađena komanda', 'ugrađene komande', 'ugrađenih komandi');
  }

  if (builtins.length === 0) {
    grid.innerHTML = `
      <div style="grid-column: 1/-1; text-align: center; color: var(--text-muted); padding: 3.5rem 1.5rem; background: var(--bg-surface); border: 1px dashed var(--border-subtle); border-radius: 14px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px;">
        <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="var(--text-muted)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="opacity: 0.6;"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
        <span style="font-size: 0.95rem; font-weight: 500;">Nijedna ugrađena komanda ne odgovara zadatim filterima.</span>
        <button class="btn btn-sm btn-secondary" onclick="resetBuiltinFilters()" style="margin-top: 4px; font-size: 0.78rem;">Poništi filtere</button>
      </div>
    `;
    return;
  }

  grid.innerHTML = builtins.map(cmd => {
    const rKey = cmd.min_rank || 'everyone';
    const rankLabel = RANK_LABELS[rKey] || 'Svi';
    const rankColor = RANK_COLORS[rKey] || '#94A3B8';
    const catLabel = cmd.category || 'Opšte';
    const isEnabled = cmd.enabled !== false;

    // Trigger aliases: show primary alias chip, and +N badge with hover dropdown if multiple
    const aliases = (cmd.command || '').split(',').map(a => a.trim()).filter(Boolean);
    const firstAlias = aliases[0] || '';
    const firstDisplay = firstAlias.startsWith('!') ? firstAlias : `!${firstAlias}`;
    const firstWord = firstDisplay.split(/\s+/)[0];

    let aliasesHtml = `
      <div class="cmd-triggers-row">
        <span class="cmd-trigger-chip" onclick="copyCommandBadge('${escapeHtml(firstWord)}', this)" title="Klikni da kopiraš komandu ${escapeHtml(firstWord)}">
          ${escapeHtml(firstDisplay)}
        </span>
    `;

    if (aliases.length > 1) {
      const remaining = aliases.slice(1);
      const moreChips = remaining.map(a => {
        const d = a.startsWith('!') ? a : `!${a}`;
        const w = d.split(/\s+/)[0];
        return `<span class="cmd-trigger-chip-sm" onclick="copyCommandBadge('${escapeHtml(w)}', this)">${escapeHtml(d)}</span>`;
      }).join('');

      aliasesHtml += `
        <div class="cmd-more-wrap">
          <span class="cmd-more-pill">+${remaining.length}</span>
          <div class="cmd-more-dropdown">
            <div class="cmd-more-title">Ostali alijasi:</div>
            <div class="cmd-more-list">${moreChips}</div>
          </div>
        </div>
      `;
    }
    aliasesHtml += `</div>`;

    const toggleIcon = isEnabled
      ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect x="14" y="4" width="4" height="16" rx="1"/><rect x="6" y="4" width="4" height="16" rx="1"/></svg>`
      : `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 3 20 12 6 21 6 3"/></svg>`;

    const syntaxHtml = cmd.example ? `
      <div class="builtin-syntax-box" title="Primer upotrebe komande">
        <span><strong style="color:var(--text-main); font-weight:600;">Primer:</strong> ${escapeHtml(cmd.example)}</span>
        <button type="button" class="syntax-copy-btn" onclick="copyCommandBadge('${escapeHtml(cmd.example)}', this)" title="Kopiraj primer">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
        </button>
      </div>
    ` : '';

    return `
      <div class="builtin-card ${!isEnabled ? 'is-disabled' : ''}">
        <!-- Top Row: Category (Left), Action Buttons (Right) -->
        <div class="builtin-card-head">
          <div style="display: flex; align-items: center; gap: 8px;">
            <span style="background: rgba(139, 92, 246, 0.12); border: 1px solid rgba(139, 92, 246, 0.28); color: var(--app-primary); font-size: 0.72rem; font-weight: 700; padding: 3px 9px; border-radius: 6px; display: inline-flex; align-items: center;">
              ${escapeHtml(catLabel)}
            </span>
          </div>

          <div style="display: flex; gap: 6px; align-items: center;">
            <button class="action-btn" onclick="toggleCommand('${cmd.id}', ${isEnabled}, true)" title="${isEnabled ? 'Isključi komandu' : 'Uključi komandu'}" style="width: 32px; height: 32px; border-radius: 8px; display: flex; align-items: center; justify-content: center; background: ${isEnabled ? 'rgba(83, 252, 24, 0.08)' : 'rgba(255,255,255,0.03)'}; border: 1px solid ${isEnabled ? 'rgba(83, 252, 24, 0.25)' : 'var(--border-subtle)'}; color: ${isEnabled ? 'var(--kick-green)' : 'var(--text-muted)'}; cursor: pointer; transition: all 0.2s ease;">
              ${toggleIcon}
            </button>
            <button class="action-btn" onclick="editCommand('${cmd.id}')" title="Izmeni rang i cooldown" style="width: 32px; height: 32px; border-radius: 8px; display: flex; align-items: center; justify-content: center; background: rgba(255,255,255,0.03); border: 1px solid var(--border-subtle); color: var(--text-main); cursor: pointer; transition: all 0.2s ease;">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path><path d="M18.5 2.5a2.121 2.121 0 1 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path></svg>
            </button>
          </div>
        </div>

        <!-- Body Section (Aliases in single row, Description, Syntax Example) -->
        <div style="display: flex; flex-direction: column; gap: 9px;">
          <!-- Aliases Row -->
          ${aliasesHtml}

          <!-- Description -->
          <div style="font-size: 0.84rem; color: var(--text-muted); line-height: 1.5;">
            ${escapeHtml(cmd.response)}
          </div>

          <!-- Syntax Example Box -->
          ${syntaxHtml}
        </div>

        <!-- Bottom Row: Cooldown (Left), Usage Counter & Rank Badge (Right) -->
        <div style="display: flex; align-items: center; justify-content: space-between; width: 100%; border-top: 1px solid rgba(255,255,255,0.05); padding-top: 10px; margin-top: auto;">
          <span style="display: inline-flex; align-items: center; gap: 5px; color: var(--text-muted); font-size: 0.74rem; font-weight: 500;">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
            ${(cmd.cooldown / 1000).toFixed(0)}s cooldown
          </span>
          <div style="display: flex; align-items: center; gap: 8px;">
            <span style="display: inline-flex; align-items: center; gap: 4.5px; color: var(--text-muted); font-size: 0.73rem; font-weight: 500;" title="Ukupan broj korišćenja ove komande">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" style="opacity: 0.8;"><path d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2Zm0 3a7 7 0 0 1 7 7 6.9 6.9 0 0 1-1.3 4.1"/><path d="m14.5 9.5-3.5 3.5"/></svg>
              ${cmd.usage ?? 0}
            </span>
            <span style="background: rgba(255,255,255,0.03); border: 1px solid ${rankColor}44; color: ${rankColor}; font-size: 0.72rem; padding: 2px 8px; border-radius: 6px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px;" title="Dozvoljeni rang: ${rankLabel}">
              ${rankLabel}
            </span>
          </div>
        </div>
      </div>
    `;
  }).join('');
}

const debouncedRenderBuiltinCommandsGrid = debounce(renderBuiltinCommandsGrid, 120);

function filterBuiltinCommands() {
  const searchInput = document.getElementById('builtinCmdSearchInput');
  const q = searchInput ? searchInput.value.trim() : '';
  if (!q) {
    renderBuiltinCommandsGrid();
  } else {
    debouncedRenderBuiltinCommandsGrid();
  }
}

function resetBuiltinFilters() {
  const searchInput = document.getElementById('builtinCmdSearchInput');
  const catFilter = document.getElementById('builtinCategoryFilter');
  const statusFilter = document.getElementById('builtinStatusFilter');
  const roleFilter = document.getElementById('builtinRoleFilter');
  if (searchInput) searchInput.value = '';
  if (catFilter) catFilter.value = 'all';
  if (statusFilter) statusFilter.value = 'all';
  if (roleFilter) roleFilter.value = 'all';
  activeBuiltinCategory = 'all';
  const tabs = document.querySelectorAll('#builtinCategoryTabs .btn-category');
  tabs.forEach((t, i) => {
    if (i === 0) t.classList.add('active');
    else t.classList.remove('active');
  });
  renderBuiltinCommandsGrid();
}

function copyCommandBadge(cmdText, btn) {
  if (!cmdText) return;
  const doCopyFeedback = () => {
    showToast('info', `Kopirano: ${cmdText}`, 'check');
    if (btn && btn.classList) {
      btn.classList.add('copied');
      setTimeout(() => btn.classList.remove('copied'), 1200);
    }
  };

  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(cmdText).then(doCopyFeedback).catch(() => {
      fallbackCopyText(cmdText);
      doCopyFeedback();
    });
  } else {
    fallbackCopyText(cmdText);
    doCopyFeedback();
  }
}

function fallbackCopyText(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); } catch (_) { console.debug('[Kickot] Handled non-critical error:', _); }
  document.body.removeChild(ta);
}

function setCooldownPreset(ms) {
  const input = document.getElementById('cmdCooldown');
  if (input) {
    input.value = ms;
    updateCooldownLabel();
  }
}

async function batchToggleBuiltins(enable) {
  if (!activeChannel) {
    showToast('warning', 'Nema izabranog aktivnog kanala.');
    return;
  }

  const allBuiltins = allCommands.filter(c => c.is_default);
  let targets = [...allBuiltins];

  // Primeni trenutne filtere
  if (activeBuiltinCategory && activeBuiltinCategory !== 'all') {
    targets = targets.filter(c => c.category === activeBuiltinCategory);
  }

  const statusFilter = document.getElementById('builtinStatusFilter')?.value || 'all';
  if (statusFilter === 'enabled') {
    targets = targets.filter(c => c.enabled !== false);
  } else if (statusFilter === 'disabled') {
    targets = targets.filter(c => c.enabled === false);
  }

  const roleFilter = document.getElementById('builtinRoleFilter')?.value || 'all';
  if (roleFilter !== 'all') {
    targets = targets.filter(c => (c.min_rank || 'everyone') === roleFilter);
  }

  const query = (document.getElementById('builtinCmdSearchInput')?.value || '').trim().toLowerCase();
  if (query) {
    const cleanQ = query.replace(/^!/, '');
    targets = targets.filter(c =>
      c.command.toLowerCase().includes(cleanQ) ||
      (c.response || '').toLowerCase().includes(query) ||
      (c.example || '').toLowerCase().includes(query) ||
      (c.category && c.category.toLowerCase().includes(query))
    );
  }

  // Filtriraj samo one kojima se menja stanje
  const toChange = targets.filter(c => (c.enabled !== false) !== enable);

  if (toChange.length === 0) {
    showToast('info', `Sve prikazane komande su već ${enable ? 'aktivne' : 'isključene'}.`);
    return;
  }

  showToast('info', `${enable ? 'Uključujem' : 'Isključujem'} ${toChange.length} komandi...`, 'pause');

  try {
    for (const cmdObj of toChange) {
      const payload = {
        user_id: getChannelOwnerId(),
        channel_id: activeChannel.id,
        command: extractBuiltinAliasKeys(cmdObj.command),
        response: cmdObj.response,
        cooldown: cmdObj.cooldown,
        min_rank: cmdObj.min_rank || 'everyone',
        enabled: enable,
        is_default: true,
        updated_at: new Date().toISOString()
      };

      if (cmdObj.db_exists) {
        await sb.from('custom_commands')
          .update({ enabled: enable, updated_at: new Date().toISOString() })
          .eq('id', cmdObj.id);
      } else {
        await sb.from('custom_commands').insert({
          ...payload,
          created_at: new Date().toISOString()
        });
      }
    }

    showToast('success', `${enable ? 'Uključeno' : 'Isključeno'} ${toChange.length} komandi!`, 'check');
    notifyBotToReload();
    await loadCommands();
  } catch (err) {
    showToast('error', 'Greška tokom grupne izmene komandi');
  }
}

function resetBuiltinUsageConfirm() {
  if (!activeChannel) {
    showToast('warning', 'Nema izabranog aktivnog kanala.');
    return;
  }

  confirmCallback = async () => {
    try {
      showToast('info', 'Resetujem brojače korišćenja...', 'pause');
      const { error } = await sb.from('custom_commands')
        .update({ usage: 0, updated_at: new Date().toISOString() })
        .eq('channel_id', activeChannel.id)
        .eq('is_default', true);

      if (error) throw error;

      showToast('success', 'Brojači korišćenja za ugrađene komande su uspešno resetovani!', 'check');
      notifyBotToReload();
      await loadCommands();
    } catch (e) {
      showToast('error', 'Greška pri resetovanju brojača korišćenja.');
    }
  };

  const titleEl = document.getElementById('confirmModalTitle');
  if (titleEl) titleEl.textContent = 'Potvrdi resetovanje korišćenja';

  const confirmMsgEl = document.getElementById('confirmMsg');
  if (confirmMsgEl) {
    confirmMsgEl.innerHTML = `
      <div style="display: flex; flex-direction: column; gap: 14px; text-align: left;">
        <div style="font-size: 0.92rem; color: var(--text-main); font-weight: 600;">
          Da li sigurno želiš da resetuješ brojač korišćenja za sve ugrađene komande na ovom kanalu?
        </div>
        <div style="font-size: 0.8rem; color: var(--text-muted); line-height: 1.4; display: flex; align-items: flex-start; gap: 8px; background: rgba(255,255,255,0.02); padding: 10px 12px; border-radius: 6px; border: 1px solid rgba(255,255,255,0.05);">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#F59E0B" stroke-width="2.5" style="flex-shrink:0; margin-top: 1px;"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
          <span>Svi brojači korišćenja ugrađenih komandi biće vraćeni na 0.</span>
        </div>
      </div>
    `;
  }

  const confirmBtn = document.getElementById('confirmDeleteBtn');
  if (confirmBtn) {
    confirmBtn.style.whiteSpace = 'nowrap';
    confirmBtn.innerHTML = `
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round">
        <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>
      </svg>
      Resetuj na 0
    `;
  }

  document.getElementById('confirmDeleteBtn').onclick = () => { closeModal('confirmModal'); confirmCallback(); };
  openModal('confirmModal');
}

// ── Leaderboard Helpers ────────────────────────────────────
function getCurrentMonth() {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const y = d.getFullYear();
  return `${m}-${y}`;
}

function getCurrentDay() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatDisplayDay(dayStr) {
  if (!dayStr) return '—';
  // Ako je YYYY-MM-DD format
  const parts = dayStr.split('-');
  if (parts.length === 3) {
    return `${parts[2]}.${parts[1]}.${parts[0]}`;
  }
  return dayStr;
}

function rankColor(index) {
  if (index === 0) return '#FBBF24';
  if (index === 1) return '#94A3B8';
  if (index === 2) return '#D97706';
  return 'var(--text-muted)';
}

function fmtDate(dateStr) {
  if (!dateStr) return '—';
  try {
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleDateString('sr-RS', { day: '2-digit', month: '2-digit', year: 'numeric' }) + ' ' + d.toLocaleTimeString('sr-RS', { hour: '2-digit', minute: '2-digit' });
  } catch (_) {
    return '—';
  }
}

function aggregateLeaderboardRows(rows) {
  const list = rows || [];
  const periodSel = document.getElementById('lbPeriodSelect');
  const sel = document.getElementById('lbMonthSelect');
  const periodMode = periodSel?.value || 'monthly';
  if (periodMode === 'monthly' || periodMode === 'daily') return [...list];

  const selectedVal = sel?.value || (periodMode === 'yearly' ? String(new Date().getFullYear()) : getCurrentMonth());
  const periodLabel = periodMode === 'alltime' ? 'Sve vreme' : selectedVal;
  const map = {};

  list.forEach(r => {
    const key = (r.username || '').toLowerCase();
    const chatCount = r.chat !== undefined ? r.chat : (r.points || 0);
    if (!map[key]) {
      map[key] = {
        username: r.username,
        display_name: r.display_name || r.username,
        chat: 0,
        points: 0,
        watchtime_minutes: 0,
        minutes: 0,
        coins: r.coins || 0,
        xp: r.xp || 0,
        level: r.level || 1,
        month: periodLabel,
        updated_at: r.updated_at
      };
    }
    map[key].chat += chatCount;
    map[key].points += chatCount;
    const mins = r.watchtime_minutes || r.minutes || 0;
    map[key].watchtime_minutes += mins;
    map[key].minutes += mins;
    map[key].coins = Math.max(map[key].coins, r.coins || 0);
    map[key].xp = Math.max(map[key].xp, r.xp || 0);
    map[key].level = Math.max(map[key].level, r.level || 1);
  });

  return Object.values(map);
}

function sortLeaderboardRows(rows, type = activeLeaderboardType) {
  const aggregated = aggregateLeaderboardRows(rows);

  if (type === 'watchtime') {
    return aggregated.sort((a, b) => (b.watchtime_minutes || b.minutes || 0) - (a.watchtime_minutes || a.minutes || 0));
  }

  if (type === 'ranking') {
    return aggregated.sort((a, b) => {
      const levelDiff = (b.level || 1) - (a.level || 1);
      if (levelDiff !== 0) return levelDiff;
      const xpDiff = (b.xp || 0) - (a.xp || 0);
      if (xpDiff !== 0) return xpDiff;
      return (b.coins || 0) - (a.coins || 0);
    });
  }

  if (type === 'combined') {
    return aggregated.sort((a, b) => {
      const scoreA = (a.chat || a.points || 0) + Math.floor((a.minutes || a.watchtime_minutes || 0) / 6);
      const scoreB = (b.chat || b.points || 0) + Math.floor((b.minutes || b.watchtime_minutes || 0) / 6);
      return scoreB - scoreA;
    });
  }

  return aggregated.sort((a, b) => (b.chat !== undefined ? b.chat : (b.points || 0)) - (a.chat !== undefined ? a.chat : (a.points || 0)));
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}
const escHtml = escapeHtml;

function cleanUsername(raw, defaultVal = 'Kanal') {
  if (!raw) return defaultVal;
  let s = String(raw).trim()
    .replace(/^https?:\/\/(www\.)?kick\.com\//i, '')
    .replace(/^kick_user_/, '')
    .replace(/^@/, '');
  if (s.includes('@')) s = s.split('@')[0];
  s = s.split(/[/?#\s]/)[0];
  return s || defaultVal;
}

if (typeof window !== 'undefined') {
  window.escapeHtml = escapeHtml;
  window.escHtml = escapeHtml;
  window.cleanUsername = cleanUsername;
}

function downloadCsv(csvContent, fileName) {
  const blob = new Blob(['\uFEFF' + csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.setAttribute('href', url);
  link.setAttribute('download', fileName);
  link.style.visibility = 'hidden';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

// ── Leaderboard ───────────────────────────────────────────
function populateMonthSelector() {
  const periodSel = document.getElementById('lbPeriodSelect');
  const sel = document.getElementById('lbMonthSelect');
  if (!sel) return;

  const periodMode = periodSel?.value || 'monthly';
  const now = new Date();

  if (periodMode === 'alltime') {
    sel.style.display = 'none';
    sel.innerHTML = `<option value="all">Sve vreme</option>`;
  } else if (periodMode === 'yearly') {
    sel.style.display = 'inline-block';
    const years = [];
    const currentYear = now.getFullYear();
    for (let y = currentYear; y >= currentYear - 3; y--) {
      years.push({ value: String(y), label: `${y}` });
    }
    sel.innerHTML = years.map(y => `<option value="${y.value}">${y.label}</option>`).join('');
  } else if (periodMode === 'daily') {
    sel.style.display = 'inline-block';
    const days = [];
    const daniUNedelji = ['Ned', 'Pon', 'Uto', 'Sre', 'Čet', 'Pet', 'Sub'];
    for (let i = 0; i < 60; i++) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      const val = `${y}-${m}-${day}`;
      let label = `${day}.${m}.${y}`;
      if (i === 0) {
        label = `Danas (${day}.${m}.${y})`;
      } else if (i === 1) {
        label = `Juče (${day}.${m}.${y})`;
      } else {
        const danIme = daniUNedelji[d.getDay()];
        label = `${day}.${m}.${y} (${danIme})`;
      }
      days.push({ value: val, label });
    }
    sel.innerHTML = days.map(d => `<option value="${d.value}">${d.label}</option>`).join('');
  } else {
    sel.style.display = 'inline-block';
    const months = [];
    for (let i = 0; i < 12; i++) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const y = d.getFullYear();
      months.push({ value: `${m}-${y}`, label: `${m}/${y}` });
    }
    sel.innerHTML = months.map(m => `<option value="${m.value}">${m.label}</option>`).join('');
  }
}

function onLeaderboardPeriodChange() {
  populateMonthSelector();
  loadLeaderboard();
}

async function loadWatchtime() {
  if (!activeChannel) return;

  const totalMins = allLeaderboard.reduce((s, r) => s + (r.watchtime_minutes || r.minutes || 0), 0);
  let watchtimeText = formatWatchtime(totalMins);
  const statEl = document.getElementById('statTotalWatchtime');
  if (statEl) statEl.textContent = watchtimeText;

  if (activeLeaderboardType === 'watchtime' || activeLeaderboardType === 'combined') {
    renderUnifiedLeaderboard();
  }
}

function refreshMiniPanels(rows) {
  if (document.getElementById('miniLeaderboard')) renderMiniLeaderboard(rows);
  if (document.getElementById('miniWatchtime')) renderMiniWatchtime(rows);
}

function renderMiniLeaderboard(rows) {
  const el = document.getElementById('miniLeaderboard');
  if (!el) return;
  if (!rows || rows.length === 0) {
    el.innerHTML = '<div class="mini-empty" style="color:var(--text-muted); font-size:0.85rem; padding:16px 0; text-align:center;">Nema podataka za chatters.</div>';
    return;
  }
  const getChatVal = item => Number(item.chat !== undefined ? item.chat : (item.points || 0));
  const aggregatedRows = aggregateLeaderboardRows(rows);
  const topChatters = [...aggregatedRows].sort((a, b) => getChatVal(b) - getChatVal(a)).slice(0, 5);
  el.innerHTML = topChatters.map((item, idx) => {
    const avatarKey = (item.username || '').toLowerCase();
    const cachedUrl = avatarCache[avatarKey];
    const hasAvatar = cachedUrl && cachedUrl !== 'loading' && cachedUrl !== 'none';
    const safeAvatarUrl = hasAvatar && /^https:\/\//.test(cachedUrl) ? cachedUrl : null;
    const initial = (item.display_name || item.username || 'U').charAt(0).toUpperCase();

    const avatarInner = safeAvatarUrl
      ? `<img src="${safeAvatarUrl}" class="mini-avatar-img" alt="${escapeHtml(item.username)}">`
      : `<span style="font-size:0.7rem; font-weight:800; color:#fff;">${initial}</span>`;
    const avatarHtml = `<div class="mini-avatar-wrap ${safeAvatarUrl ? '' : 'fallback'}">${avatarInner}</div>`;

    if (!safeAvatarUrl && avatarCache[avatarKey] !== 'loading' && avatarCache[avatarKey] !== 'none') {
      avatarCache[avatarKey] = 'loading';
      getAvatarFromCache(item.username)
        .then(cached => {
          if (cached && cached !== 'none') {
            avatarCache[avatarKey] = cached;
            refreshMiniPanels(rows);
          } else {
            fetchKickAvatar(item.username).then(url => {
              avatarCache[avatarKey] = url || 'none';
              setAvatarInCache(avatarKey, url || 'none').catch(() => { });
              if (url) refreshMiniPanels(rows);
            });
          }
        })
        .catch(() => {
          fetchKickAvatar(item.username).then(url => {
            avatarCache[avatarKey] = url || 'none';
            setAvatarInCache(avatarKey, url || 'none').catch(() => { });
            if (url) refreshMiniPanels(rows);
          });
        });
    }

    const val = getChatVal(item);
    const badgeBg = idx === 0 ? 'rgba(251, 191, 36, 0.2)' : idx === 1 ? 'rgba(203, 213, 225, 0.2)' : idx === 2 ? 'rgba(217, 119, 6, 0.2)' : 'rgba(255, 255, 255, 0.05)';
    const badgeColor = idx === 0 ? '#FBBF24' : idx === 1 ? '#CBD5E1' : idx === 2 ? '#D97706' : 'var(--text-muted)';
    const borderStyle = idx === 4 ? 'none' : '1px solid rgba(255, 255, 255, 0.05)';

    return `
      <div class="mini-row" style="display:flex; align-items:center; justify-content:space-between; padding:6px 0; border-bottom:${borderStyle};">
        <div style="display:flex; align-items:center; gap:10px;">
          <span style="display:inline-flex; align-items:center; justify-content:center; width:20px; height:20px; border-radius:5px; font-weight:800; font-size:0.72rem; background:${badgeBg}; color:${badgeColor}; flex-shrink:0;">${idx + 1}</span>
          ${avatarHtml}
          <span style="font-weight:600; color:var(--text-main); font-size:0.85rem;">${escapeHtml(item.display_name || item.username)}</span>
        </div>
        <span style="font-weight:700; color:#53fc18; font-size:0.8rem; background:rgba(83, 252, 24, 0.08); padding:3px 8px; border-radius:10px; border:1px solid rgba(83, 252, 24, 0.2);">${formatPorukeCount(val)}</span>
      </div>
    `;
  }).join('');
}

function renderMiniWatchtime(rows) {
  const el = document.getElementById('miniWatchtime');
  if (!el) return;
  if (!rows || rows.length === 0) {
    el.innerHTML = '<div class="mini-empty" style="color:var(--text-muted); font-size:0.85rem; padding:12px 0; text-align:center;">Nema podataka za watchtime.</div>';
    return;
  }
  const getMins = item => Number(item.watchtime_minutes !== undefined && item.watchtime_minutes !== null ? item.watchtime_minutes : (item.minutes || 0));
  const aggregatedRows = aggregateLeaderboardRows(rows);
  const topWatchers = [...aggregatedRows].sort((a, b) => getMins(b) - getMins(a)).slice(0, 5);
  el.innerHTML = topWatchers.map((item, idx) => {
    const avatarKey = (item.username || '').toLowerCase();
    const cachedUrl = avatarCache[avatarKey];
    const hasAvatar = cachedUrl && cachedUrl !== 'loading' && cachedUrl !== 'none';
    const safeAvatarUrl = hasAvatar && /^https:\/\//.test(cachedUrl) ? cachedUrl : null;
    const initial = (item.display_name || item.username || 'U').charAt(0).toUpperCase();

    const avatarInner = safeAvatarUrl
      ? `<img src="${safeAvatarUrl}" class="mini-avatar-img" alt="${escapeHtml(item.username)}">`
      : `<span style="font-size:0.7rem; font-weight:800; color:#fff;">${initial}</span>`;
    const avatarHtml = `<div class="mini-avatar-wrap ${safeAvatarUrl ? '' : 'fallback'}">${avatarInner}</div>`;

    if (!safeAvatarUrl && avatarCache[avatarKey] !== 'loading' && avatarCache[avatarKey] !== 'none') {
      avatarCache[avatarKey] = 'loading';
      getAvatarFromCache(item.username)
        .then(cached => {
          if (cached && cached !== 'none') {
            avatarCache[avatarKey] = cached;
            refreshMiniPanels(rows);
          } else {
            fetchKickAvatar(item.username).then(url => {
              avatarCache[avatarKey] = url || 'none';
              setAvatarInCache(avatarKey, url || 'none').catch(() => { });
              if (url) refreshMiniPanels(rows);
            });
          }
        })
        .catch(() => {
          fetchKickAvatar(item.username).then(url => {
            avatarCache[avatarKey] = url || 'none';
            setAvatarInCache(avatarKey, url || 'none').catch(() => { });
            if (url) refreshMiniPanels(rows);
          });
        });
    }

    const totalMins = getMins(item);
    const timeStr = formatWatchtime(totalMins);

    const badgeBg = idx === 0 ? 'rgba(251, 191, 36, 0.2)' : idx === 1 ? 'rgba(203, 213, 225, 0.2)' : idx === 2 ? 'rgba(217, 119, 6, 0.2)' : 'rgba(255, 255, 255, 0.05)';
    const badgeColor = idx === 0 ? '#FBBF24' : idx === 1 ? '#CBD5E1' : idx === 2 ? '#D97706' : 'var(--text-muted)';
    const borderStyle = idx === 4 ? 'none' : '1px solid rgba(255, 255, 255, 0.05)';

    return `
      <div class="mini-row" style="display:flex; align-items:center; justify-content:space-between; padding:6px 0; border-bottom:${borderStyle};">
        <div style="display:flex; align-items:center; gap:10px;">
          <span style="display:inline-flex; align-items:center; justify-content:center; width:20px; height:20px; border-radius:5px; font-weight:800; font-size:0.72rem; background:${badgeBg}; color:${badgeColor}; flex-shrink:0;">${idx + 1}</span>
          ${avatarHtml}
          <span style="font-weight:600; color:var(--text-main); font-size:0.85rem;">${escapeHtml(item.display_name || item.username)}</span>
        </div>
        <span style="font-weight:700; color:#53fc18; font-size:0.8rem; background:rgba(83, 252, 24, 0.08); padding:3px 8px; border-radius:10px; border:1px solid rgba(83, 252, 24, 0.2);">${timeStr}</span>
      </div>
    `;
  }).join('');
}

async function loadLeaderboard() {
  if (!activeChannel) return;

  leaderboardPage = 1;

  const body = document.getElementById('leaderboardBody');
  if (body) {
    const isCombined = activeLeaderboardType === 'combined';
    const colCount = isCombined ? 6 : 5;
    body.innerHTML = `<tr><td colspan="${colCount}" class="table-loading" style="text-align:center; padding: 2.5rem 1rem; color: var(--text-muted);"><div style="display:inline-flex; align-items:center; gap:10px; font-size:0.92rem;"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="var(--app-primary)" stroke-width="2.5" stroke-linecap="round" style="animation: spin 1s linear infinite;"><circle cx="12" cy="12" r="10" stroke-opacity="0.25"></circle><path d="M12 2a10 10 0 0 1 10 10"></path></svg><span>Učitavanje rang liste...</span></div></td></tr>`;
  }

  // Clear search input on month reload
  const searchInput = document.getElementById('leaderboardSearchInput');
  if (searchInput) searchInput.value = '';

  const periodSel = document.getElementById('lbPeriodSelect');
  const sel = document.getElementById('lbMonthSelect');
  const periodMode = periodSel?.value || 'monthly';
  const selectedVal = sel?.value || (
    periodMode === 'daily' ? getCurrentDay() :
    periodMode === 'yearly' ? String(new Date().getFullYear()) :
    getCurrentMonth()
  );

  const targetTable = periodMode === 'daily' ? 'leaderboard_daily' : 'leaderboard';
  let query = sb.from(targetTable)
    .select('*')
    .eq('channel_id', String(activeChannel.id));

  if (periodMode === 'daily') {
    query = query.eq('day', selectedVal);
  } else if (periodMode === 'alltime') {
    // Svo vreme - bez filtera
  } else if (periodMode === 'yearly') {
    query = query.or(`year.eq.${selectedVal},month.ilike.%-${selectedVal}`);
  } else {
    query = query.eq('month', selectedVal);
  }

  // Za yearly/alltime period gde se uzima vise meseci po korisniku, povecavamo limit na 2500
  const fetchLimit = (periodMode === 'monthly' || periodMode === 'daily') ? 500 : 2500;
  let { data, error } = await query.order('chat', { ascending: false }).limit(fetchLimit);

  if (error) {
    console.warn(`Leaderboard query on ${targetTable} with chat ordering returned error, attempting fallback:`, error);
    const fallbackRes = await sb.from(targetTable)
      .select('*')
      .eq('channel_id', String(activeChannel.id))
      .limit(fetchLimit);
    data = fallbackRes.data || [];
  }
  allLeaderboard = data || [];
  renderMiniLeaderboard(allLeaderboard);
  renderMiniWatchtime(allLeaderboard);

  // Calculate and display total chat messages with Serbian grammar formatting
  const totalChat = allLeaderboard.reduce((s, r) => s + (r.chat !== undefined ? r.chat : (r.points || 0)), 0);
  const chatStatEl = document.getElementById('statTotalChat');
  if (chatStatEl) {
    const lastDigit = totalChat % 10;
    const lastTwo = totalChat % 100;
    let suffix = 'poruka';
    if (lastTwo < 11 || lastTwo > 14) {
      if (lastDigit === 1) suffix = 'poruka';
      else if (lastDigit >= 2 && lastDigit <= 4) suffix = 'poruke';
    }
    chatStatEl.textContent = `${totalChat.toLocaleString('en-US')} ${suffix}`;
  }

  // Calculate total watchtime for header stat
  loadWatchtime();

  // "Najaktivniji korisnik" = zbir poruka + watchtime skor
  const combined = buildCombinedRows();
  const topStatEl = document.getElementById('statTopPoints');
  if (topStatEl) {
    topStatEl.textContent = combined.length > 0 ? combined[0].username : '—';
  }

  renderUnifiedLeaderboard();
}

function setLeaderboardType(type) {
  activeLeaderboardType = type;
  localStorage.setItem('active-leaderboard-tab', type);
  leaderboardPage = 1;

  // Izmeni klase na tab dugmadima (lb-tab-btn / active)
  const tabChatters = document.getElementById('lbTabChatters');
  const tabWatchtime = document.getElementById('lbTabWatchtime');
  const tabCombined = document.getElementById('lbTabCombined');
  const tabRanking = document.getElementById('lbTabRanking');

  [tabChatters, tabWatchtime, tabCombined, tabRanking].forEach(btn => {
    if (btn) btn.classList.remove('active');
  });
  if (type === 'chatters' && tabChatters) tabChatters.classList.add('active');
  if (type === 'watchtime' && tabWatchtime) tabWatchtime.classList.add('active');
  if (type === 'ranking' && tabRanking) tabRanking.classList.add('active');
  if (type === 'combined' && tabCombined) tabCombined.classList.add('active');

  // Izmeni klase u sidebar navigaciji samo ako je trenutno na leaderboard panelu
  const currentPanel = document.querySelector('.panel.active');
  if (currentPanel && currentPanel.id === 'panel-leaderboard') {
    document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
    const navItem = document.querySelector(`[data-panel="leaderboard"]`);
    if (navItem) navItem.classList.add('active');
    updateBreadcrumbs('leaderboard');
  }

  // Izmeni zaglavlje tabele usklađeno sa redovima
  const header = document.getElementById('leaderboardTableHeader');
  if (header) {
    if (type === 'chatters') {
      header.innerHTML = `
        <th style="width:60px">#</th>
        <th>Korisnik</th>
        <th>Broj Poruka</th>
        <th>Period</th>
        <th>Ažurirano</th>
      `;
    } else if (type === 'watchtime') {
      header.innerHTML = `
        <th style="width:60px">#</th>
        <th>Korisnik</th>
        <th>Ukupno minuta</th>
        <th>Vreme gledanja</th>
        <th>Ažurirano</th>
      `;
    } else if (type === 'ranking') {
      header.innerHTML = `
        <th style="width:60px">#</th>
        <th>Korisnik</th>
        <th>Nivo & XP</th>
        <th>Poeni / Koins</th>
        <th>Ažurirano</th>
      `;
    } else {
      header.innerHTML = `
        <th style="width:60px">#</th>
        <th>Korisnik</th>
        <th>Vreme gledanja</th>
        <th>Poruke</th>
        <th>Poeni & Nivo</th>
        <th>Ažurirano</th>
      `;
    }
  }

  // Ocisti input za pretragu
  const searchInput = document.getElementById('leaderboardSearchInput');
  if (searchInput) searchInput.value = '';

  renderUnifiedLeaderboard();
}

function buildCombinedRows() {
  return sortLeaderboardRows(allLeaderboard, 'combined');
}

function renderUnifiedLeaderboard(customRows = null) {
  const isChatters = activeLeaderboardType === 'chatters';
  const isWatchtime = activeLeaderboardType === 'watchtime';
  const isRanking = activeLeaderboardType === 'ranking';
  const isCombined = activeLeaderboardType === 'combined';

  let rows;
  if (customRows) {
    rows = sortLeaderboardRows(customRows);
  } else {
    rows = sortLeaderboardRows(allLeaderboard, activeLeaderboardType);
  }

  // Renderovanje podijuma (top 3)
  renderPodium(rows.slice(0, 3));

  const body = document.getElementById('leaderboardBody');
  if (!body) return;

  const colCount = isCombined ? 6 : 5;

  if (rows.length === 0) {
    body.innerHTML = `<tr><td colspan="${colCount}" class="table-empty" style="text-align:center; padding: 2.5rem 1rem; color: var(--text-muted);"><div style="display:inline-flex; flex-direction:column; align-items:center; gap:8px;"><svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" style="opacity:0.5;"><circle cx="12" cy="12" r="10"></circle><line x1="8" y1="12" x2="16" y2="12"></line></svg><span style="font-size:0.92rem;">Nema podataka za prikaz za izabrani period.</span></div></td></tr>`;
    document.getElementById('lbTableMeta').textContent = '0 korisnika';
    const prevBtn = document.getElementById('lbPrevPageBtn');
    const nextBtn = document.getElementById('lbNextPageBtn');
    const pageInfo = document.getElementById('lbPageInfo');
    if (prevBtn) prevBtn.disabled = true;
    if (nextBtn) nextBtn.disabled = true;
    if (pageInfo) pageInfo.textContent = 'Stranica 1 od 1';
    return;
  }

  document.getElementById('lbTableMeta').textContent = `${rows.length} korisnika`;

  // Plan limits check
  const limits = getPlanLimits();
  if (limits.maxLeaderboardItems < Infinity && rows.length > limits.maxLeaderboardItems) {
    rows = rows.slice(0, limits.maxLeaderboardItems);
    const metaEl = document.getElementById('lbTableMeta');
    if (metaEl) {
      metaEl.innerHTML = `${rows.length} korisnika <span style="color:#eab308; font-size:0.75rem; margin-left:8px;">(Besplatni plan - Top 20 | <a href="#" onclick="openUpgradeModal('leaderboard'); return false;" style="color:#53fc18; text-decoration:underline;">Nadogradi za sve</a>)</span>`;
    }
  }

  // Paginacija
  const totalPages = Math.ceil(rows.length / leaderboardLimit) || 1;
  if (leaderboardPage > totalPages) leaderboardPage = totalPages;
  if (leaderboardPage < 1) leaderboardPage = 1;

  const startIndex = (leaderboardPage - 1) * leaderboardLimit;
  const pageRows = rows.slice(startIndex, startIndex + leaderboardLimit);

  // Ažuriraj dugmad i info o stranici
  const prevBtn = document.getElementById('lbPrevPageBtn');
  const nextBtn = document.getElementById('lbNextPageBtn');
  const pageInfo = document.getElementById('lbPageInfo');
  const limitSelect = document.getElementById('lbLimitSelect');

  if (limitSelect) limitSelect.value = leaderboardLimit;
  if (pageInfo) pageInfo.textContent = `Stranica ${leaderboardPage} od ${totalPages}`;
  if (prevBtn) prevBtn.disabled = leaderboardPage === 1;
  if (nextBtn) nextBtn.disabled = leaderboardPage === totalPages;

  let html = pageRows.map((row, i) => {
    const globalIndex = startIndex + i;
    const isTop3 = globalIndex < 3;

    let avatarStyle = '';
    let avatarContent = '';

    if (isTop3) {
      const avatarKey = (row.username || '').toLowerCase();
      const cachedUrl = avatarCache[avatarKey];
      const hasAvatar = cachedUrl && cachedUrl !== 'loading' && cachedUrl !== 'none';
      const safeAvatarUrl = hasAvatar && /^https:\/\//.test(cachedUrl) ? cachedUrl : null;
      avatarStyle = safeAvatarUrl
        ? `background-image:url('${safeAvatarUrl}'); background-size:cover; background-position:center; border:1px solid rgba(255,255,255,0.15);`
        : '';
      avatarContent = safeAvatarUrl ? '' : (row.display_name || row.username || '?').charAt(0).toUpperCase();

      if (!hasAvatar && row.username) {
        setTimeout(() => {
          getOrFetchAvatar(row.username, `lbRowAv_${row.username}_${globalIndex}`);
        }, 50);
      }
    }

    const avatarHtml = isTop3
      ? `<div id="lbRowAv_${row.username}_${globalIndex}" class="user-cell__avatar" style="${avatarStyle}">${avatarContent}</div>`
      : '';

    const userCol = `
      <div style="display:flex;align-items:center;gap:0.5rem">
        ${avatarHtml}
        <span style="font-weight:600; color:${isTop3 ? '#fff' : 'var(--text-main)'}">${escapeHtml(row.display_name || row.username)}</span>
      </div>
    `;

    const rankDisplay = globalIndex === 0
      ? `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" style="color: #FBBF24; filter: drop-shadow(0 1px 4px rgba(251, 191, 36, 0.4)); display: inline-block; vertical-align: middle; margin-right: 4px;"><path d="M2 4l3 12h14l3-12-6 7-4-7-4 7-6-7z"/></svg>`
      : `<strong style="color:${rankColor(globalIndex)}">${globalIndex + 1}.</strong>`;

    const totalMinutes = row.minutes || row.watchtime_minutes || 0;
    const watchtimeStr = formatWatchtime(totalMinutes);
    const porukeStr = formatPorukeCount(row.chat !== undefined ? row.chat : (row.points || 0));
    const coinsVal = row.coins || 0;
    const levelStr = `Nivo ${row.level || 1} (${(row.xp || 0).toLocaleString('en-US')} XP)`;

    const valuta = document.getElementById('cfgCurrencyName')?.value.trim() || (currentChannelConfig && currentChannelConfig.currency_name) || 'Koins';
    if (isChatters) {
      return `
        <tr>
          <td>${rankDisplay}</td>
          <td>${userCol}</td>
          <td class="td-num" style="color:var(--app-primary); font-weight:600;">${porukeStr}</td>
          <td style="color:var(--text-muted)">${escapeHtml(row.day ? formatDisplayDay(row.day) : (row.month || '—'))}</td>
          <td style="color:var(--text-muted);font-size:0.8rem">${fmtDate(row.updated_at)}</td>
        </tr>
      `;
    } else if (isWatchtime) {
      return `
        <tr>
          <td>${rankDisplay}</td>
          <td>${userCol}</td>
          <td class="td-num">${totalMinutes} min</td>
          <td class="td-num" style="color:var(--kick-green); font-weight:600;">${watchtimeStr}</td>
          <td style="color:var(--text-muted);font-size:0.8rem">${fmtDate(row.updated_at)}</td>
        </tr>
      `;
    } else if (isRanking) {
      return `
        <tr>
          <td>${rankDisplay}</td>
          <td>${userCol}</td>
          <td class="td-num" style="color:var(--app-primary); font-weight:600;">${levelStr}</td>
          <td class="td-num" style="color:#eab308; font-weight:600;">${coinsVal.toLocaleString()} ${valuta}</td>
          <td style="color:var(--text-muted);font-size:0.8rem">${fmtDate(row.updated_at)}</td>
        </tr>
      `;
    } else {
      // Combined (6 columns: Watchtime, Chatters, Ekonomija)
      return `
        <tr>
          <td>${rankDisplay}</td>
          <td>${userCol}</td>
          <td class="td-num" style="color:var(--kick-green); font-weight:600;">${watchtimeStr}</td>
          <td class="td-num" style="color:var(--app-primary); font-weight:600;">${porukeStr}</td>
          <td class="td-num" style="color:#eab308; font-weight:600;">Lvl ${row.level || 1} • ${coinsVal.toLocaleString()} ${valuta}</td>
          <td style="color:var(--text-muted);font-size:0.8rem">${fmtDate(row.updated_at)}</td>
        </tr>
      `;
    }
  }).join('');

  if (limits.maxLeaderboardItems < Infinity && rows.length >= limits.maxLeaderboardItems) {
    const colSpan = isCombined ? 6 : 5;
    html += `
      <tr class="locked-leaderboard-row">
        <td colspan="${colSpan}" style="text-align: center; padding: 18px 12px; background: rgba(139, 92, 246, 0.04); border-top: 1px dashed rgba(139, 92, 246, 0.25);">
          <div style="display: flex; align-items: center; justify-content: center; flex-wrap: wrap; gap: 12px;">
            <div style="display: flex; align-items: center; gap: 8px;">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#FBBF24" stroke-width="2.5"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
              <span style="font-size: 0.85rem; font-weight: 700; color: #fff;">Preostali gledaoci na rang listi su zaključani za Besplatni paket</span>
            </div>
            <button type="button" class="plan-upgrade-btn" onclick="openUpgradeModal('leaderboard')">${upgradeSvgIcon}<span>Otključaj Sve Gledaoce</span></button>
          </div>
        </td>
      </tr>
    `;
  }
  // Batch/chunk DOM update to avoid main-thread freeze on large lists
  if (pageRows.length > 40 && typeof requestAnimationFrame === 'function') {
    body.innerHTML = '';
    const tempTable = document.createElement('tbody');
    tempTable.innerHTML = html;
    const trs = Array.from(tempTable.children);
    const chunkSize = 20;
    let currIdx = 0;
    function appendChunk() {
      const frag = document.createDocumentFragment();
      const end = Math.min(currIdx + chunkSize, trs.length);
      for (let i = currIdx; i < end; i++) {
        frag.appendChild(trs[i]);
      }
      body.appendChild(frag);
      currIdx = end;
      if (currIdx < trs.length) {
        requestAnimationFrame(appendChunk);
      }
    }
    appendChunk();
  } else {
    body.innerHTML = html;
  }
}

function renderPodium(top3) {
  const el = document.getElementById('lbPodium');
  if (!el) return;

  if (top3.length === 0) {
    el.innerHTML = '';
    return;
  }

  const order = [top3[1], top3[0], top3[2]].filter(Boolean);
  const classes = ['podium-2', 'podium-1', 'podium-3'];
  const crownSvg = `<svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" style="color: #FBBF24; filter: drop-shadow(0 2px 8px rgba(251, 191, 36, 0.6)); display: inline-block; vertical-align: middle;"><path d="M2 4l3 12h14l3-12-6 7-4-7-4 7-6-7z"/></svg>`;
  const nums = ['2.', crownSvg, '3.'];
  const isChatters = activeLeaderboardType === 'chatters';
  const isWatchtime = activeLeaderboardType === 'watchtime';
  const isRanking = activeLeaderboardType === 'ranking';

  el.innerHTML = order.map((row, i) => {
    const cls = top3.length > 1 ? classes[i] : 'podium-1';
    const num = top3.length > 1 ? nums[i] : crownSvg;

    const totalMins = row.minutes || row.watchtime_minutes || 0;
    const watchtimeFullStr = formatWatchtime(totalMins);
    const porukeCount = row.chat !== undefined ? row.chat : (row.points || 0);
    const coinsVal = row.coins || 0;

    let valStr = '';
    const valuta = document.getElementById('cfgCurrencyName')?.value.trim() || (currentChannelConfig && currentChannelConfig.currency_name) || 'Koins';
    if (isChatters) {
      valStr = formatPorukeCount(porukeCount);
    } else if (isWatchtime) {
      valStr = watchtimeFullStr;
    } else if (isRanking) {
      valStr = `Lvl ${row.level || 1} / ${coinsVal.toLocaleString('en-US')} ${valuta}`;
    } else {
      // Zajedno (Watchtime / Poruke / Nivo)
      valStr = `${watchtimeFullStr} / ${formatPorukeCount(porukeCount)} / Lvl ${row.level || 1}`;
    }

    const avatarKey = (row.username || '').toLowerCase();
    const cachedUrl = avatarCache[avatarKey];
    const hasAvatar = cachedUrl && cachedUrl !== 'loading' && cachedUrl !== 'none';
    // Sanitizacija URL-a: prihvati samo https:// radi zastite od CSS injection-a
    const safeAvatarUrl = hasAvatar && /^https:\/\//.test(cachedUrl) ? cachedUrl : null;
    const avatarStyle = safeAvatarUrl
      ? `background-image:url('${safeAvatarUrl}'); background-size:cover; background-position:center; border:1px solid rgba(255,255,255,0.15);`
      : '';
    const avatarContent = safeAvatarUrl ? '' : (row.display_name || row.username || '?').charAt(0).toUpperCase();

    const podiumId = `podium-avatar-${i}-${avatarKey}`;

    // Pokreni fetch ako nije keširano i ako imamo username
    if (!safeAvatarUrl && row.username) {
      setTimeout(() => {
        getOrFetchAvatar(row.username, podiumId);
      }, 30 * i);
    }

    return `
      <div class="podium-item ${cls}">
        <div class="podium-avatar" id="${podiumId}" style="${avatarStyle}">${avatarContent}</div>
        <div class="podium-name">${escapeHtml(row.display_name || row.username)}</div>
        <div class="podium-points">${valStr}</div>
        <div class="podium-base">${num}</div>
      </div>
    `;
  }).join('');
}



const debouncedRenderUnifiedLeaderboard = debounce((rows) => {
  renderUnifiedLeaderboard(sortLeaderboardRows(rows));
}, 120);

function filterLeaderboard(q) {
  leaderboardPage = 1;
  const isCombined = activeLeaderboardType === 'combined';
  const source = isCombined ? buildCombinedRows() : allLeaderboard;
  const query = (q || '').toLowerCase().trim();
  if (!query) {
    renderUnifiedLeaderboard(sortLeaderboardRows(source));
    return;
  }
  const filtered = source.filter(r =>
    (r.display_name || r.username || '').toLowerCase().includes(query)
  );
  debouncedRenderUnifiedLeaderboard(filtered);
}

function changeLeaderboardPage(dir) {
  leaderboardPage += dir;
  renderUnifiedLeaderboard();
}

function changeLeaderboardLimit(limit) {
  leaderboardLimit = parseInt(limit);
  localStorage.setItem('lb-items-per-page', limit);
  leaderboardPage = 1;
  renderUnifiedLeaderboard();
}

function escapeCsvField(val) {
  if (val === null || val === undefined) return '""';
  const str = String(val);
  if (str.includes('"') || str.includes(',') || str.includes('\n') || str.includes('\r')) {
    return '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

function exportLeaderboard() {
  const type = activeLeaderboardType;
  const searchInput = document.getElementById('leaderboardSearchInput');
  const query = searchInput ? searchInput.value.trim().toLowerCase() : '';

  let source = allLeaderboard;
  if (query) {
    source = source.filter(r => (r.display_name || r.username || '').toLowerCase().includes(query));
  }

  const sortedRows = sortLeaderboardRows(source, type);

  if (sortedRows.length === 0) {
    showToast('error', 'Nema podataka za export');
    return;
  }

  const channelName = activeChannel?.username || 'kanal';
  const periodSel = document.getElementById('lbPeriodSelect');
  const sel = document.getElementById('lbMonthSelect');
  const periodMode = periodSel?.value || 'monthly';
  const periodSuffix = (sel?.value || periodMode).replace(/[^a-zA-Z0-9_-]/g, '_');
  const periodColTitle = periodMode === 'daily' ? 'Dan' : (periodMode === 'yearly' ? 'Godina' : (periodMode === 'alltime' ? 'Period' : 'Mesec'));

  if (type === 'chatters') {
    const csv = [`Rank,Username,Poruke,${periodColTitle},Updated`]
      .concat(sortedRows.map((r, i) =>
        `${i + 1},${escapeCsvField(r.display_name || r.username)},${r.chat !== undefined ? r.chat : (r.points || 0)},${escapeCsvField(r.day ? formatDisplayDay(r.day) : (r.month || ''))},${escapeCsvField(fmtDate(r.updated_at))}`
      ))
      .join('\n');
    downloadCsv(csv, `leaderboard_chatters_${channelName}_${periodSuffix}.csv`);
  } else if (type === 'watchtime') {
    const csv = ['Rank,Username,Minutes,Hours,Updated']
      .concat(sortedRows.map((r, i) => {
        const mins = r.watchtime_minutes || r.minutes || 0;
        return `${i + 1},${escapeCsvField(r.display_name || r.username)},${mins},${formatWatchtime(mins)},${escapeCsvField(fmtDate(r.updated_at))}`;
      }))
      .join('\n');
    downloadCsv(csv, `leaderboard_watchtime_${channelName}.csv`);
  } else if (type === 'ranking') {
    const valuta = document.getElementById('cfgCurrencyName')?.value.trim() || (currentChannelConfig && currentChannelConfig.currency_name) || 'Koins';
    const csv = [`Rank,Username,Level,XP,${escapeCsvField(valuta)},Updated`]
      .concat(sortedRows.map((r, i) =>
        `${i + 1},${escapeCsvField(r.display_name || r.username)},${r.level || 1},${r.xp || 0},${r.coins || 0},${escapeCsvField(fmtDate(r.updated_at))}`
      ))
      .join('\n');
    downloadCsv(csv, `leaderboard_ranking_${channelName}.csv`);
  } else {
    const csv = ['Rank,Username,Watchtime,Poruke,Level,XP,Updated']
      .concat(sortedRows.map((r, i) => {
        const mins = r.minutes || r.watchtime_minutes || 0;
        const poruke = r.chat !== undefined ? r.chat : (r.points || 0);
        return `${i + 1},${escapeCsvField(r.display_name || r.username)},${formatWatchtime(mins)},${poruke},${r.level || 1},${r.xp || 0},${escapeCsvField(fmtDate(r.updated_at))}`;
      }));
    downloadCsv(csv.join('\n'), `leaderboard_zajedno_${channelName}.csv`);
  }
}



function formatUserDisplayName(name) {
  if (!name) return '';
  return name.split('_').map(part => part ? part.charAt(0).toUpperCase() + part.slice(1) : '').join('_');
}

function getEffectiveMarriages() {
  const limits = getPlanLimits();
  if (limits.maxLoveMarriages < Infinity && allMarriages && allMarriages.length > limits.maxLoveMarriages) {
    return allMarriages.slice(0, limits.maxLoveMarriages);
  }
  return allMarriages;
}

// ── Marriages ─────────────────────────────────────────────
async function loadMarriages() {
  if (!activeChannel) return;

  const { data, error } = await sb.from('love_and_marriages')
    .select('*')
    .eq('channel_id', activeChannel.id)
    .eq('is_married', true)
    .order('married_at', { ascending: false });

  if (error) { return; }
  
  // Normalizuj i dedupliciraj brakove po paru korisnika (case-insensitive)
  const uniqueMarriagesMap = new Map();
  (data || []).forEach(row => {
    const pairKey = [String(row.user1 || '').toLowerCase(), String(row.user2 || '').toLowerCase()].sort().join('::');
    if (!uniqueMarriagesMap.has(pairKey)) {
      uniqueMarriagesMap.set(pairKey, row);
    }
  });

  allMarriages = Array.from(uniqueMarriagesMap.values());
  filterMarriages(marriagesQuery);

  const limits = getPlanLimits();
  const marriageMeta = document.getElementById('marriageTableMeta');
  if (marriageMeta) {
    if (limits.maxLoveMarriages < Infinity && allMarriages.length > limits.maxLoveMarriages) {
      marriageMeta.textContent = `${limits.maxLoveMarriages} od ${allMarriages.length} aktivnih brakova (Limit besplatnog paketa: ${limits.maxLoveMarriages})`;
    } else {
      marriageMeta.textContent = `${allMarriages.length} aktivnih brakova`;
    }
  }

  const marriageStatEl = document.getElementById('statMarriages');
  if (marriageStatEl) {
    marriageStatEl.textContent = allMarriages.length;
  }
}

async function loadLoveStatuses() {
  if (!activeChannel) return;

  const { data, error } = await getSbPanels().from('love_and_marriages')
    .select('*')
    .eq('channel_id', activeChannel.id)
    .order('updated_at', { ascending: false })
    .limit(200);

  if (error) { return; }

  // Normalizuj i dedupliciraj ljubavne statuse po paru korisnika (case-insensitive)
  // Zanemari i očisti zapise koji su se iznivelisali na 0% a nisu u braku
  const uniqueStatusMap = new Map();
  (data || []).forEach(row => {
    const rawMod = Number(row.modifier || 0);
    if (rawMod === 0 && !row.is_married) {
      if (row.id) {
        getSbPanels().from('love_and_marriages').delete().eq('id', row.id).then(() => {}).catch(() => {});
      }
      return;
    }
    const pairKey = [String(row.user1 || '').toLowerCase(), String(row.user2 || '').toLowerCase()].sort().join('::');
    if (!uniqueStatusMap.has(pairKey)) {
      uniqueStatusMap.set(pairKey, row);
    }
  });

  allLoveStatuses = Array.from(uniqueStatusMap.values());
  filterLoveStatuses(loveStatusesQuery);

  const meta = document.getElementById('loveStatusMeta');
  if (meta) meta.textContent = `${allLoveStatuses.length} statusa`;
}

function changeLoveStatusesLimit(val) {
  loveStatusesLimit = parseInt(val) || 10;
  localStorage.setItem('love-statuses-limit', loveStatusesLimit);
  loveStatusesPage = 1;
  filterLoveStatuses(loveStatusesQuery);
}

function changeLoveStatusesPage(delta) {
  loveStatusesPage += delta;
  filterLoveStatuses(loveStatusesQuery);
}

function filterLoveStatuses(q) {
  loveStatusesQuery = q || '';
  const query = loveStatusesQuery.toLowerCase().trim();
  let rows = allLoveStatuses;
  if (query) {
    rows = allLoveStatuses.filter(r =>
      (r.user1 || '').toLowerCase().includes(query) ||
      (r.user2 || '').toLowerCase().includes(query) ||
      (r.user1_display || '').toLowerCase().includes(query) ||
      (r.user2_display || '').toLowerCase().includes(query)
    );
  }
  renderLoveStatuses(rows);
}

function changeMarriagesLimit(val) {
  marriagesLimit = parseInt(val) || 10;
  localStorage.setItem('marriages-limit', marriagesLimit);
  marriagesPage = 1;
  filterMarriages(marriagesQuery);
}

function changeMarriagesPage(delta) {
  marriagesPage += delta;
  filterMarriages(marriagesQuery);
}

const debouncedRenderMarriages = debounce(renderMarriages, 120);

function filterMarriages(q) {
  marriagesQuery = q || '';
  const query = marriagesQuery.toLowerCase().trim();
  const allowedMarriages = getEffectiveMarriages();
  let rows = allowedMarriages;
  if (query) {
    rows = allowedMarriages.filter(r =>
      (r.user1 || '').toLowerCase().includes(query) ||
      (r.user2 || '').toLowerCase().includes(query) ||
      (r.user1_display || '').toLowerCase().includes(query) ||
      (r.user2_display || '').toLowerCase().includes(query)
    );
    debouncedRenderMarriages(rows);
  } else {
    renderMarriages(rows);
  }
}

function renderMarriages(rows) {
  const tbody = document.getElementById('marriagesBody');
  if (!tbody) return;

  const prevBtn = document.getElementById('marriagesPrevPageBtn');
  const nextBtn = document.getElementById('marriagesNextPageBtn');
  const pageInfo = document.getElementById('marriagesPageInfo');
  const limitSelect = document.getElementById('marriagesLimitSelect');

  const limits = getPlanLimits();

  if (!rows || rows.length === 0) {
    tbody.innerHTML = '<tr><td colspan="5" class="table-empty">Nema podataka za prikaz.</td></tr>';
    if (prevBtn) prevBtn.disabled = true;
    if (nextBtn) nextBtn.disabled = true;
    if (pageInfo) pageInfo.textContent = 'Stranica 1 od 1';
    return;
  }

  const totalPages = Math.ceil(rows.length / marriagesLimit) || 1;
  if (marriagesPage > totalPages) marriagesPage = totalPages;
  if (marriagesPage < 1) marriagesPage = 1;

  const startIndex = (marriagesPage - 1) * marriagesLimit;
  const pageRows = rows.slice(startIndex, startIndex + marriagesLimit);

  if (limitSelect) limitSelect.value = marriagesLimit;
  if (pageInfo) pageInfo.textContent = `Stranica ${marriagesPage} od ${totalPages}`;
  if (prevBtn) prevBtn.disabled = marriagesPage === 1;
  if (nextBtn) nextBtn.disabled = marriagesPage === totalPages;

  const ringsSvg = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fbbf24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:middle; display:inline-block;"><polygon points="12 3 16 7 8 7" /><path d="M8 7a6 6 0 1 0 8 0" /></svg>`;

  let html = pageRows.map(row => {
    const u1 = formatUserDisplayName(row.user1);
    const u2 = formatUserDisplayName(row.user2);
    return `
    <tr>
      <td style="font-weight:600; color:#fff;">${escapeHtml(u1)}</td>
      <td style="text-align:center; vertical-align:middle;">${ringsSvg}</td>
      <td style="font-weight:600; color:#fff;">${escapeHtml(u2)}</td>
      <td style="color:var(--text-muted);font-size:0.8rem">${fmtDate(row.married_at || row.created_at || row.updated_at)}</td>
      <td>
        <div class="actions-cell">
          <button class="action-btn danger" onclick="divorceConfirm('${row.id}', '${escapeHtml(u1)}', '${escapeHtml(u2)}')" title="Razvod (Admin)">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><line x1="9.8" y1="8.2" x2="21" y2="19"/><line x1="9.8" y1="15.8" x2="21" y2="5"/></svg>
          </button>
        </div>
      </td>
    </tr>
  `;
  }).join('');

  if (limits.maxLoveMarriages < Infinity && allMarriages && allMarriages.length > limits.maxLoveMarriages) {
    html += `
      <tr class="locked-marriages-row">
        <td colspan="5" style="text-align: center; padding: 18px 12px; background: rgba(244, 114, 182, 0.04); border-top: 1px dashed rgba(244, 114, 182, 0.25);">
          <div style="display: flex; align-items: center; justify-content: center; flex-wrap: wrap; gap: 12px;">
            <div style="display: flex; align-items: center; gap: 8px;">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#F472B6" stroke-width="2.5"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
              <span style="font-size: 0.85rem; font-weight: 700; color: #fff;">Prikazano je prvih ${limits.maxLoveMarriages * 2} venčanih lica (${limits.maxLoveMarriages} parova). Preostali brakovi su zaključani.</span>
            </div>
            <button type="button" class="plan-upgrade-btn" onclick="openUpgradeModal('general')">${upgradeSvgIcon}<span>Otključaj Neograničeno</span></button>
          </div>
        </td>
      </tr>
    `;
  }
  tbody.innerHTML = html;
}

function getLoveStatusLabel(modifier) {
  if (modifier >= 50) return { label: 'Sjajno', class: 'status-active', style: 'background:rgba(16,185,129,0.15); color:#10B981; border:1px solid rgba(16,185,129,0.3);' };
  if (modifier >= 25) return { label: 'Visoko', class: 'status-active', style: 'background:rgba(59,130,246,0.15); color:#3B82F6; border:1px solid rgba(59,130,246,0.3);' };
  if (modifier >= 1) return { label: 'Pozitivno', class: 'status-active', style: 'background:rgba(168,85,247,0.15); color:#A855F7; border:1px solid rgba(168,85,247,0.3);' };
  if (modifier === 0) return { label: 'Neutralno', class: 'status-neutral', style: 'background:rgba(148,163,184,0.15); color:#94A3B8; border:1px solid rgba(148,163,184,0.3);' };
  if (modifier > -25) return { label: 'Nestabilno', class: 'status-inactive', style: 'background:rgba(245,158,11,0.15); color:#F59E0B; border:1px solid rgba(245,158,11,0.3);' };
  if (modifier > -50) return { label: 'Loše', class: 'status-inactive', style: 'background:rgba(249,115,22,0.15); color:#F97316; border:1px solid rgba(249,115,22,0.3);' };
  return { label: 'Toksično', class: 'status-inactive', style: 'background:rgba(239,68,68,0.15); color:#EF4444; border:1px solid rgba(239,68,68,0.3);' };
}

function renderLoveStatuses(rows) {
  const tbody = document.getElementById('loveStatusesBody');
  if (!tbody) return;

  const prevBtn = document.getElementById('loveStatusesPrevPageBtn');
  const nextBtn = document.getElementById('loveStatusesNextPageBtn');
  const pageInfo = document.getElementById('loveStatusesPageInfo');
  const limitSelect = document.getElementById('loveStatusesLimitSelect');

  if (!rows || rows.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="table-empty">Nema podataka za prikaz.</td></tr>';
    if (prevBtn) prevBtn.disabled = true;
    if (nextBtn) nextBtn.disabled = true;
    if (pageInfo) pageInfo.textContent = 'Stranica 1 od 1';
    return;
  }

  const totalPages = Math.ceil(rows.length / loveStatusesLimit) || 1;
  if (loveStatusesPage > totalPages) loveStatusesPage = totalPages;
  if (loveStatusesPage < 1) loveStatusesPage = 1;

  const startIndex = (loveStatusesPage - 1) * loveStatusesLimit;
  const pageRows = rows.slice(startIndex, startIndex + loveStatusesLimit);

  if (limitSelect) limitSelect.value = loveStatusesLimit;
  if (pageInfo) pageInfo.textContent = `Stranica ${loveStatusesPage} od ${totalPages}`;
  if (prevBtn) prevBtn.disabled = loveStatusesPage === 1;
  if (nextBtn) nextBtn.disabled = loveStatusesPage === totalPages;

  const heartSvg = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#F472B6" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:middle; display:inline-block;"><path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"></path></svg>`;

  let html = pageRows.map(row => {
    const rawMod = Number(row.modifier || 0);
    const modifier = Math.max(-100, Math.min(100, rawMod));
    const statusObj = getLoveStatusLabel(modifier);
    const displayModifier = modifier >= 0 ? `+${modifier}%` : `${modifier}%`;

    const u1 = formatUserDisplayName(row.user1);
    const u2 = formatUserDisplayName(row.user2);

    return `
      <tr>
        <td style="font-weight:600; color:#fff;">${escapeHtml(u1)}</td>
        <td style="text-align:center; vertical-align:middle; text-overflow: clip">${heartSvg}</td>
        <td style="font-weight:600; color:#fff;">${escapeHtml(u2)}</td>
        <td><span class="status-pill ${statusObj.class}" style="${statusObj.style}">${statusObj.label}</span></td>
        <td class="td-num" style="font-weight:600; color:${modifier > 0 ? 'var(--kick-green)' : modifier < 0 ? '#FCA5A5' : 'var(--text-muted)'}">${displayModifier}</td>
        <td style="color:var(--text-muted);font-size:0.8rem">${fmtDate(row.updated_at)}</td>
      </tr>
    `;
  }).join('');

  if (allLoveStatuses && allLoveStatuses.length >= 200) {
    html += `
      <tr class="limit-love-statuses-row">
        <td colspan="6" style="text-align: center; padding: 10px; font-size: 0.8rem; color: var(--text-muted); background: rgba(255,255,255,0.01); border-top: 1px dashed var(--border-subtle);">
          Prikazano je 200 najnovijih izmena ljubavnog statusa.
        </td>
      </tr>
    `;
  }

  tbody.innerHTML = html;
}

async function divorceConfirm(id, u1, u2) {
  confirmCallback = async () => {
    const { error } = await getSbPanels().from('love_and_marriages')
      .update({ is_married: false, married_at: null, updated_at: new Date().toISOString() })
      .eq('id', id);
    if (error) { showToast('error', 'Greška pri brisanju brakova'); return; }
    showToast('success', `Brak ${u1} & ${u2} je raskinut`);
    await loadMarriages();
    await loadLoveStatuses();
  };
  document.getElementById('confirmMsg').textContent = `Admin razvod: ${u1} & ${u2}? Ovo se ne može poništiti.`;
  document.getElementById('confirmDeleteBtn').onclick = () => { closeModal('confirmModal'); confirmCallback(); };
  openModal('confirmModal');
}

// ── Bot Config ────────────────────────────────────────────
async function loadBotConfig() {
  if (!activeChannel) return;

  const { data, error } = await sb.from('bot_config')
    .select('*')
    .eq('channel_id', activeChannel.id)
    .maybeSingle();

  if (error) { return; }

  if (data) {
    currentChannelConfig = data;
    if (document.getElementById('cfgPrefix')) document.getElementById('cfgPrefix').value = data.prefix || '!';
    if (document.getElementById('cfgLanguage')) document.getElementById('cfgLanguage').value = data.language || 'sr';
    if (document.getElementById('cfgCooldown')) document.getElementById('cfgCooldown').value = data.cooldown_ms ?? 3000;
    if (document.getElementById('cfgLeaderboard')) document.getElementById('cfgLeaderboard').checked = data.feature_leaderboard ?? true;
    if (document.getElementById('cfgGames')) document.getElementById('cfgGames').checked = data.feature_games ?? true;
    if (document.getElementById('cfgLove')) document.getElementById('cfgLove').checked = data.feature_love ?? true;
    if (document.getElementById('cfgModeration')) document.getElementById('cfgModeration').checked = data.feature_moderation ?? true;
    if (document.getElementById('cfgAutoresponse')) document.getElementById('cfgAutoresponse').checked = data.feature_autoresponse ?? true;
    const masterAutoSwitch = document.getElementById('cfgFeatureAutoresponseMaster');
    if (masterAutoSwitch) masterAutoSwitch.checked = data.feature_autoresponse ?? true;
    if (document.getElementById('cfgSpamThreshold')) document.getElementById('cfgSpamThreshold').value = data.spam_threshold ?? 3;
    if (document.getElementById('cfgSpamWindow')) document.getElementById('cfgSpamWindow').value = data.spam_window_ms ?? 15000;
    if (document.getElementById('cfgPinMsg')) document.getElementById('cfgPinMsg').value = data.stream_pin_msg || '';

    const loadedBotName = data.custom_bot_name || '';
    const isBotActive = data.custom_bot_active ?? (!!loadedBotName);
    if (document.getElementById('cfgCustomBotName')) document.getElementById('cfgCustomBotName').value = loadedBotName;
    handleCustomBotNameInput(loadedBotName);
    updateCustomBotStatusUI(loadedBotName, isBotActive);

    // Load chat alerts settings
    // NAPOMENA: alertovi se čuvaju u posebnoj tabeli `chat_alerts` (po alert_type redu),
    // NE u bot_config.alerts_settings — bot (Bot/src/database.js -> ucitajAlerts) čita
    // isključivo iz `chat_alerts`, pa dashboard mora da čita/piše iz iste tabele da bi
    // izmene stigle do bota.
    const { data: alertRows, error: alertsError } = await getSbPanels().from('bot_interaction')
      .select('alert_type, enabled, message, min_amount, min_viewers')
      .eq('channel_id', activeChannel.id);

    const alerts = {};
    if (!alertsError && alertRows) {
      alertRows.forEach(row => {
        alerts[`${row.alert_type}_enabled`] = row.enabled;
        alerts[`${row.alert_type}_message`] = row.message;
        if (row.alert_type === 'kicks') alerts.kicks_min_amount = row.min_amount ?? 0;
        if (row.alert_type === 'host') alerts.host_min_viewers = row.min_viewers ?? 0;
      });
    }
    if (document.getElementById('cfgAlertFollowEnabled')) document.getElementById('cfgAlertFollowEnabled').checked = alerts.follow_enabled ?? false;
    if (document.getElementById('cfgAlertFollowMsg')) document.getElementById('cfgAlertFollowMsg').value = alerts.follow_message || '';

    if (document.getElementById('cfgAlertKicksEnabled')) document.getElementById('cfgAlertKicksEnabled').checked = alerts.kicks_enabled ?? false;
    if (document.getElementById('cfgAlertKicksMsg')) document.getElementById('cfgAlertKicksMsg').value = alerts.kicks_message || '';
    if (document.getElementById('cfgAlertKicksMin')) document.getElementById('cfgAlertKicksMin').value = alerts.kicks_min_amount ?? 0;

    if (document.getElementById('cfgAlertSubEnabled')) document.getElementById('cfgAlertSubEnabled').checked = alerts.sub_enabled ?? false;
    if (document.getElementById('cfgAlertSubMsg')) document.getElementById('cfgAlertSubMsg').value = alerts.sub_message || '';

    if (document.getElementById('cfgAlertResubEnabled')) document.getElementById('cfgAlertResubEnabled').checked = alerts.resub_enabled ?? false;
    if (document.getElementById('cfgAlertResubMsg')) document.getElementById('cfgAlertResubMsg').value = alerts.resub_message || '';

    if (document.getElementById('cfgAlertGiftsubEnabled')) document.getElementById('cfgAlertGiftsubEnabled').checked = alerts.giftsub_enabled ?? false;
    if (document.getElementById('cfgAlertGiftsubMsg')) document.getElementById('cfgAlertGiftsubMsg').value = alerts.giftsub_message || '';

    if (document.getElementById('cfgAlertHostEnabled')) document.getElementById('cfgAlertHostEnabled').checked = alerts.host_enabled ?? false;
    if (document.getElementById('cfgAlertHostMsg')) document.getElementById('cfgAlertHostMsg').value = alerts.host_message || '';
    if (document.getElementById('cfgAlertHostMin')) document.getElementById('cfgAlertHostMin').value = alerts.host_min_viewers ?? 0;

    if (document.getElementById('cfgAlertWelcomeEnabled')) document.getElementById('cfgAlertWelcomeEnabled').checked = alerts.welcome_enabled ?? false;
    if (document.getElementById('cfgAlertWelcomeMsg')) document.getElementById('cfgAlertWelcomeMsg').value = alerts.welcome_message || data.welcome_message || '';

    // Load song request settings from song_request table
    sb.from('song_request')
      .select('*')
      .eq('channel_id', activeChannel.id)
      .eq('type', 'config')
      .maybeSingle()
      .then(({ data: srData }) => {
        if (srData) {
          const masterSongToggle = document.getElementById('cfgFeatureSongRequestMaster');
          if (masterSongToggle) masterSongToggle.checked = srData.enabled ?? false;
          if (document.getElementById('cfgSongRequestEnabled')) document.getElementById('cfgSongRequestEnabled').checked = srData.enabled ?? false;
          if (document.getElementById('cfgSongRequestRank')) document.getElementById('cfgSongRequestRank').value = srData.request_role || 'everyone';
          if (document.getElementById('cfgSongRequestCost')) document.getElementById('cfgSongRequestCost').value = srData.cost_points ?? 0;
          if (document.getElementById('cfgSongRequestMaxDuration')) document.getElementById('cfgSongRequestMaxDuration').value = srData.max_duration_seconds ?? 360;
          if (document.getElementById('cfgSongRequestMaxPerUser')) {
            const savedMax = localStorage.getItem(`sr_max_per_user_${activeChannel.id}`);
            document.getElementById('cfgSongRequestMaxPerUser').value = savedMax ? parseInt(savedMax, 10) : (srData.max_songs_per_user ?? 3);
          }

          if (Array.isArray(srData.queue)) {
            if (typeof syncSongQueueFromRemote === 'function') {
              syncSongQueueFromRemote(srData.queue);
            } else {
              localSongQueue = srData.queue;
              renderSongQueue();
              updatePlayerUI();
            }
          }
        }
      }).catch(() => { });

    // Load auto announce interval settings
    document.getElementById('cfgAnnounceInterval').value = data.announce_interval_mins ?? 15;
    document.getElementById('cfgAnnounceThreshold').value = data.announce_message_threshold ?? 30;
    document.getElementById('cfgAnnounceTimeEnabled').checked = data.announce_time_enabled ?? true;
    document.getElementById('cfgAnnounceMsgEnabled').checked = data.announce_msg_enabled ?? true;
    if (document.getElementById('cfgAnnounceSubOptionTimeEnabled')) document.getElementById('cfgAnnounceSubOptionTimeEnabled').checked = data.announce_time_enabled ?? true;

    // Load moderation settings from moderation table
    sb.from('moderation')
      .select('*')
      .eq('channel_id', activeChannel.id)
      .eq('type', 'config')
      .maybeSingle()
      .then(({ data: modData }) => {
        const modSettings = modData?.settings || {};
        currentModFiltersSettings = {
          caps_action_type: modSettings.caps_action_type || '',
          caps_timeout_duration_secs: modSettings.caps_timeout_duration_secs || '',
          links_action_type: modSettings.links_action_type || '',
          links_timeout_duration_secs: modSettings.links_timeout_duration_secs || '',
          emotes_action_type: modSettings.emotes_action_type || '',
          emotes_timeout_duration_secs: modSettings.emotes_timeout_duration_secs || '',
          symbols_action_type: modSettings.symbols_action_type || '',
          symbols_timeout_duration_secs: modSettings.symbols_timeout_duration_secs || '',
          words_action_type: modSettings.words_action_type || '',
          words_timeout_duration_secs: modSettings.words_timeout_duration_secs || '',
          spam_action_type: modSettings.spam_action_type || '',
          spam_timeout_duration_secs: modSettings.spam_timeout_duration_secs || '',
          max_len_action_type: modSettings.max_len_action_type || '',
          max_len_timeout_duration_secs: modSettings.max_len_timeout_duration_secs || '',
          mentions_action_type: modSettings.mentions_action_type || '',
          mentions_timeout_duration_secs: modSettings.mentions_timeout_duration_secs || ''
        };
        if (document.getElementById('cfgModCapsEnabled')) document.getElementById('cfgModCapsEnabled').checked = modSettings.caps_enabled ?? false;
        if (document.getElementById('cfgModCapsPct')) document.getElementById('cfgModCapsPct').value = modSettings.caps_pct ?? 70;
        if (document.getElementById('cfgModCapsMinLen')) document.getElementById('cfgModCapsMinLen').value = modSettings.caps_min_len ?? 5;

        if (document.getElementById('cfgModLinksEnabled')) document.getElementById('cfgModLinksEnabled').checked = modSettings.links_enabled ?? true;
        if (document.getElementById('cfgModLinksWhitelist')) document.getElementById('cfgModLinksWhitelist').value = modSettings.links_whitelist || '';
        if (document.getElementById('cfgModLinksPermitEnabled')) document.getElementById('cfgModLinksPermitEnabled').checked = modSettings.links_permit_enabled ?? true;

        if (document.getElementById('cfgModEmotesEnabled')) document.getElementById('cfgModEmotesEnabled').checked = modSettings.emotes_enabled ?? false;
        if (document.getElementById('cfgModEmotesMax')) document.getElementById('cfgModEmotesMax').value = modSettings.emotes_max ?? 5;

        if (document.getElementById('cfgModSymbolsEnabled')) document.getElementById('cfgModSymbolsEnabled').checked = modSettings.symbols_enabled ?? false;
        if (document.getElementById('cfgModSymbolsPct')) document.getElementById('cfgModSymbolsPct').value = modSettings.symbols_pct ?? 60;
        if (document.getElementById('cfgModSymbolsMinLen')) document.getElementById('cfgModSymbolsMinLen').value = modSettings.symbols_min_len ?? 5;

        if (document.getElementById('cfgModWordsEnabled')) document.getElementById('cfgModWordsEnabled').checked = modSettings.words_enabled ?? true;
        if (document.getElementById('cfgModWordsList')) document.getElementById('cfgModWordsList').value = modSettings.words_list || '';

        if (document.getElementById('cfgModSpamEnabled')) document.getElementById('cfgModSpamEnabled').checked = modSettings.spam_enabled ?? true;
        if (document.getElementById('cfgModSpamMaxDuplicates')) document.getElementById('cfgModSpamMaxDuplicates').value = modSettings.spam_max_duplicates ?? 3;

        if (document.getElementById('cfgModMaxLenEnabled')) document.getElementById('cfgModMaxLenEnabled').checked = modSettings.max_len_enabled ?? false;
        if (document.getElementById('cfgModMaxLenLimit')) document.getElementById('cfgModMaxLenLimit').value = modSettings.max_len_limit ?? 300;

        if (document.getElementById('cfgModMentionsEnabled')) document.getElementById('cfgModMentionsEnabled').checked = modSettings.mentions_enabled ?? false;
        if (document.getElementById('cfgModMentionsLimit')) document.getElementById('cfgModMentionsLimit').value = modSettings.mentions_limit ?? 3;

        if (document.getElementById('cfgModActionType')) document.getElementById('cfgModActionType').value = modSettings.action_type || 'delete';
        if (document.getElementById('cfgModTimeoutDurationSecs')) document.getElementById('cfgModTimeoutDurationSecs').value = modSettings.timeout_duration_secs || 300;
        if (document.getElementById('cfgModTimeoutDuration')) document.getElementById('cfgModTimeoutDuration').value = modSettings.timeout_duration_secs ?? 600;

        const exemptRoles = modSettings.exempt_roles || ['moderator'];
        if (document.getElementById('cfgModExemptVip')) document.getElementById('cfgModExemptVip').checked = exemptRoles.includes('vip');
        if (document.getElementById('cfgModExemptSub')) document.getElementById('cfgModExemptSub').checked = exemptRoles.includes('subscriber');

        const setPenaltyVal = (id, val) => {
          const el = document.getElementById(id);
          if (el) el.value = (val && val !== '') ? val : 'default';
        };
        setPenaltyVal('cfgModPenaltyCaps', modSettings.caps_action_type);
        setPenaltyVal('cfgModPenaltyLinks', modSettings.links_action_type);
        setPenaltyVal('cfgModPenaltyEmotes', modSettings.emotes_action_type);
        setPenaltyVal('cfgModPenaltySymbols', modSettings.symbols_action_type);
        setPenaltyVal('cfgModPenaltyWords', modSettings.words_action_type);
        setPenaltyVal('cfgModPenaltySpam', modSettings.spam_action_type);
        setPenaltyVal('cfgModPenaltyMaxLen', modSettings.max_len_action_type);
        setPenaltyVal('cfgModPenaltyMentions', modSettings.mentions_action_type);

        const masterModToggle = document.getElementById('cfgFeatureModerationMaster');
        if (masterModToggle) masterModToggle.checked = modData?.enabled ?? true;

        applyFilterPenaltyValuesFromState();
        applyPenaltySettingsRestrictions();
        toggleModerationPanelState();
      }).catch(() => { });

    // Load economy settings and store_items from ranking table
    sb.from('ranking')
      .select('*')
      .eq('channel_id', activeChannel.id)
      .eq('type', 'config')
      .maybeSingle()
      .then(({ data: rankData }) => {
        if (rankData) {
          if (document.getElementById('cfgCurrencyName')) document.getElementById('cfgCurrencyName').value = rankData.currency_name || 'Koins';
          if (document.getElementById('cfgPointsPerMsg')) document.getElementById('cfgPointsPerMsg').value = rankData.points_per_msg ?? 5;
          if (document.getElementById('cfgSmartChatValidation')) document.getElementById('cfgSmartChatValidation').checked = rankData.smart_chat_validation ?? true;
          if (document.getElementById('cfgFirstInteractionBonus')) document.getElementById('cfgFirstInteractionBonus').value = rankData.first_interaction_bonus ?? 100;
          if (document.getElementById('cfgPointsPerWatchtime')) document.getElementById('cfgPointsPerWatchtime').value = rankData.points_per_watchtime ?? 20;
          if (document.getElementById('cfgLevelUpAnnounce')) document.getElementById('cfgLevelUpAnnounce').checked = rankData.level_up_announce ?? true;
          if (document.getElementById('cfgSubMultiplier')) document.getElementById('cfgSubMultiplier').value = rankData.sub_multiplier ?? 2.0;
          if (document.getElementById('cfgSubBonusPerMsg')) document.getElementById('cfgSubBonusPerMsg').value = rankData.sub_bonus_per_msg ?? 10;
          if (document.getElementById('cfgPointsPerSub')) document.getElementById('cfgPointsPerSub').value = rankData.points_per_sub ?? 1000;
          if (document.getElementById('cfgPointsPerGiftSub')) document.getElementById('cfgPointsPerGiftSub').value = rankData.points_per_gift_sub ?? 2000;
          if (document.getElementById('cfgPointsPer100Kicks')) document.getElementById('cfgPointsPer100Kicks').value = rankData.points_per_100_kicks ?? 500;
          if (document.getElementById('cfgPointsDailyStreak')) document.getElementById('cfgPointsDailyStreak').value = rankData.points_daily_streak ?? 150;
          if (document.getElementById('cfgPointsPerRaid')) document.getElementById('cfgPointsPerRaid').value = rankData.points_per_raid ?? 300;

          if (rankData.max_gamble_amount !== undefined && rankData.max_gamble_amount !== null) {
            if (document.getElementById('cfgMinigamesMaxBet')) document.getElementById('cfgMinigamesMaxBet').value = rankData.max_gamble_amount;
            if (document.getElementById('cfgMaxGambleAmount')) document.getElementById('cfgMaxGambleAmount').value = rankData.max_gamble_amount;
            if (currentChannelConfig) currentChannelConfig.max_gamble_amount = rankData.max_gamble_amount;
          }
          if (rankData.gamble_enabled !== undefined && rankData.gamble_enabled !== null) {
            if (document.getElementById('cfgGambleEnabled')) document.getElementById('cfgGambleEnabled').checked = !!rankData.gamble_enabled;
            if (currentChannelConfig) currentChannelConfig.gamble_enabled = !!rankData.gamble_enabled;
          }

          if (Array.isArray(rankData.store_items) && currentChannelConfig) {
            currentChannelConfig.store_items = rankData.store_items;
            renderStoreItems();
          }
          updateEconomyPreviews();
        }
      }).catch(() => { });

    // Load mini games config (max_bet, enabled) from mini_games table
    loadMinigamesConfig().catch(() => { });

    // Load auto announce list + custom timers from auto_messages table
    getSbPanels().from('auto_messages')
      .select('message, enabled, position')
      .eq('channel_id', activeChannel.id)
      .order('position', { ascending: true })
      .then(({ data: annData }) => {
        const parsed = parseAutoMessageRowsClient(annData);
        localAnnounces = parsed.standardMessages;
        localCustomTimers = parsed.customTimers;
        renderAnnounceList();
        renderCustomTimersList();
        renderPlanLimitBanners();
        updateOverviewModulesUI();
      }).catch(() => { });

    // Render store items and redemptions after config is loaded
    renderStoreItems();
    renderStoreRedemptions();

    // Render moderation penalty banner
    renderPlanLimitBanners();

    // Update bot status
    updateBotStatusUI(data.bot_active || false);
    document.getElementById('botActiveToggle').checked = data.bot_active || false;
  } else {
    localAnnounces = [];
    localCustomTimers = [];
    expandedCustomTimerIds.clear();
    renderAnnounceList();
    renderCustomTimersList();
    document.getElementById('cfgAnnounceInterval').value = 15;
    document.getElementById('cfgAnnounceThreshold').value = 30;
    document.getElementById('cfgAnnounceTimeEnabled').checked = true;
    document.getElementById('cfgAnnounceMsgEnabled').checked = true;
    if (document.getElementById('cfgAnnounceSubOptionTimeEnabled')) document.getElementById('cfgAnnounceSubOptionTimeEnabled').checked = true;

    // Reset chat alerts settings
    document.getElementById('cfgAlertFollowEnabled').checked = false;
    document.getElementById('cfgAlertFollowMsg').value = '';
    document.getElementById('cfgAlertKicksEnabled').checked = false;
    document.getElementById('cfgAlertKicksMsg').value = '';
    document.getElementById('cfgAlertKicksMin').value = 0;
    document.getElementById('cfgAlertSubEnabled').checked = false;
    document.getElementById('cfgAlertSubMsg').value = '';
    document.getElementById('cfgAlertResubEnabled').checked = false;
    document.getElementById('cfgAlertResubMsg').value = '';
    document.getElementById('cfgAlertGiftsubEnabled').checked = false;
    document.getElementById('cfgAlertGiftsubMsg').value = '';
    document.getElementById('cfgAlertHostEnabled').checked = false;
    document.getElementById('cfgAlertHostMsg').value = '';
    document.getElementById('cfgAlertHostMin').value = 0;
    document.getElementById('cfgAlertWelcomeEnabled').checked = false;
    document.getElementById('cfgAlertWelcomeMsg').value = '';
    document.getElementById('cfgCustomBotName').value = '';

    // Reset song request settings
    document.getElementById('cfgSongRequestEnabled').checked = false;
    document.getElementById('cfgSongRequestRank').value = 'everyone';
    document.getElementById('cfgSongRequestCost').value = 0;
    document.getElementById('cfgSongRequestMaxDuration').value = 360;

    // Reset moderation settings
    currentModFiltersSettings = {};
    document.getElementById('cfgModCapsEnabled').checked = false;
    document.getElementById('cfgModCapsPct').value = 70;
    document.getElementById('lblModCapsPct').textContent = '70%';
    document.getElementById('cfgModCapsMinLen').value = 5;
    document.getElementById('cfgModLinksEnabled').checked = false;
    document.getElementById('cfgModLinksWhitelist').value = '';
    document.getElementById('cfgModLinksPermitEnabled').checked = true;
    document.getElementById('cfgModEmotesEnabled').checked = false;
    document.getElementById('cfgModEmotesMax').value = 5;
    document.getElementById('cfgModSymbolsEnabled').checked = false;
    document.getElementById('cfgModSymbolsPct').value = 60;
    document.getElementById('lblModSymbolsPct').textContent = '60%';
    document.getElementById('cfgModSymbolsMinLen').value = 5;
    document.getElementById('cfgModWordsEnabled').checked = false;
    document.getElementById('cfgModWordsList').value = '';
    document.getElementById('cfgModSpamEnabled').checked = false;
    document.getElementById('cfgModSpamMaxDuplicates').value = 2;
    document.getElementById('cfgModMaxLenEnabled').checked = false;
    document.getElementById('cfgModMaxLenLimit').value = 300;
    document.getElementById('cfgModMentionsEnabled').checked = false;
    document.getElementById('cfgModMentionsLimit').value = 3;
    document.getElementById('cfgModActionType').value = 'delete';
    document.getElementById('cfgModTimeoutDuration').value = 600;
    document.getElementById('cfgModExemptVip').checked = false;
    document.getElementById('cfgModExemptSub').checked = false;

    ['cfgModPenaltyCaps', 'cfgModPenaltyLinks', 'cfgModPenaltyEmotes', 'cfgModPenaltySymbols', 'cfgModPenaltyWords', 'cfgModPenaltySpam', 'cfgModPenaltyMaxLen', 'cfgModPenaltyMentions'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.value = 'default';
    });

    toggleModerationPanelState();
  }
  configLoaded = true;
  updateOverviewModulesUI();
}

// Sinhronizuje master toggle "Automatske poruke" (u Podešavanja panelu) i sub-toggle
// "Slanje na vremenski interval" (u panelu Automatske poruke) — oba upravljaju istim
// bot_config poljem announce_time_enabled i moraju uvek imati isto stanje.
function syncAnnounceTimeToggle(isChecked) {
  const master = document.getElementById('cfgAnnounceTimeEnabled');
  const subOption = document.getElementById('cfgAnnounceSubOptionTimeEnabled');
  if (master) master.checked = isChecked;
  if (subOption) subOption.checked = isChecked;
}

async function saveBotConfig(silent = false) {
  if (!activeChannel) {
    if (!silent) showToast('error', 'Nema izabranog kanala');
    return;
  }

  const config = {
    user_id: getChannelOwnerId(),
    channel_id: activeChannel.id,
    channel_name: activeChannel.username,
    prefix: document.getElementById('cfgPrefix')?.value || '!',
    language: document.getElementById('cfgLanguage')?.value || 'sr',
    cooldown_ms: parseInt(document.getElementById('cfgCooldown')?.value) || 3000,
    feature_leaderboard: document.getElementById('cfgLeaderboard')?.checked ?? true,
    // NAPOMENA: trenutno ne postoji poseban UI toggle za watchtime feature (cfgWatchtime
    // element ne postoji u dashboard.html). Ranije se ovde greškom čitala vrednost iz
    // cfgGambleEnabled checkbox-a (kockanje), što je pri svakom čuvanju konfiguracije
    // tiho prepisivalo feature_watchtime u bazi pogrešnom vrednošću. Dok se ne doda
    // pravi UI kontrola, čuvamo postojeću vrednost iz baze da je ne bismo korumpirali.
    feature_watchtime: currentChannelConfig?.feature_watchtime ?? true,
    feature_games: document.getElementById('cfgGames')?.checked ?? true,
    feature_love: document.getElementById('cfgLove')?.checked ?? true,
    feature_moderation: document.getElementById('cfgModeration')?.checked ?? true,
    feature_autoresponse: (function () {
      const master = document.getElementById('cfgFeatureAutoresponseMaster');
      const slave = document.getElementById('cfgAutoresponse');
      if (master && document.activeElement === master) {
        if (slave) slave.checked = master.checked;
        return master.checked;
      }
      return slave ? slave.checked : (master ? master.checked : true);
    })(),
    spam_threshold: parseInt(document.getElementById('cfgSpamThreshold')?.value) || 3,
    spam_window_ms: parseInt(document.getElementById('cfgSpamWindow')?.value) || 15000,
    stream_pin_msg: document.getElementById('cfgPinMsg')?.value || null,
    welcome_message: document.getElementById('cfgAlertWelcomeMsg')?.value || null,
    custom_bot_name: (function () {
      const raw = document.getElementById('cfgCustomBotName')?.value.trim() || '';
      if (!raw) return null;
      return raw.startsWith('@') ? raw : '@' + raw;
    })(),
    custom_bot_active: window.currentCustomBotActive ?? false,
    // NAPOMENA: chat alertovi se NE čuvaju ovde. Bot ih čita iz posebne tabele
    // `chat_alerts` (vidi saveChatAlerts ispod) — čuvanje u bot_config je bio uzrok
    // zašto se izmene alertova nisu povlačile/prikazivale u chatu.
    feature_songrequest: document.getElementById('cfgSongRequestEnabled')?.checked ?? true,
    smart_chat_validation: document.getElementById('cfgSmartChatValidation')?.checked ?? true,
    announce_interval_mins: Math.min(1440, Math.max(1, parseInt(document.getElementById('cfgAnnounceInterval')?.value) || 15)),
    announce_message_threshold: Math.min(1000, Math.max(1, parseInt(document.getElementById('cfgAnnounceThreshold')?.value) || 30)),
    announce_time_enabled: document.getElementById('cfgAnnounceTimeEnabled')?.checked ?? true,
    announce_msg_enabled: document.getElementById('cfgAnnounceMsgEnabled')?.checked ?? true,
    updated_at: new Date().toISOString(),
  };

  const btnConfig = document.getElementById('saveConfigBtn');
  const btnConfigBottom = document.getElementById('saveConfigBtnBottom');
  const btnAnnounces = document.getElementById('saveAnnouncesConfigBtn');
  const btnAnnouncesBottom = document.getElementById('saveAnnouncesConfigBtnBottom');

  if (!silent) {
    if (btnConfig) setLoading('saveConfigBtn', true);
    if (btnConfigBottom) setLoading('saveConfigBtnBottom', true);
    if (btnAnnounces) setLoading('saveAnnouncesConfigBtn', true);
    if (btnAnnouncesBottom) setLoading('saveAnnouncesConfigBtnBottom', true);
  }

  try {
    const { error } = await sb.from('bot_config')
      .upsert(config, { onConflict: 'channel_id' });

    const alertsError = await saveChatAlerts();
    const announcesError = await saveAutoAnnounces();

    if (error || alertsError || announcesError) {
      showToast('error', 'Greška pri čuvanju config-a');
      return;
    }

    if (!silent) {
      showToast('success', 'Bot config sačuvan!');
    }
    notifyBotToReload();
    updateOverviewModulesUI();
  } catch (err) {
    showToast('error', 'Mrežna greška pri čuvanju konfiguracije. Proveri konekciju.');
  } finally {
    if (!silent) {
      if (btnConfig) setLoading('saveConfigBtn', false);
      if (btnConfigBottom) setLoading('saveConfigBtnBottom', false);
      if (btnAnnounces) setLoading('saveAnnouncesConfigBtn', false);
      if (btnAnnouncesBottom) setLoading('saveAnnouncesConfigBtnBottom', false);
    }
  }
}

// Čuva chat alertove (follow/kicks/sub/resub/giftsub/host/welcome) u tabelu `chat_alerts`.
// Bot (Bot/src/database.js -> ucitajAlerts) čita alertove ISKLJUČIVO iz ove tabele i
// osluškuje realtime izmene na njoj (bot.js), pa ovde moraju da se upisuju da bi
// izmene iz "Bot interakcija" panela stigle do bota i videle se u chatu.
async function saveChatAlerts() {
  if (!activeChannel) return null;

  const rows = [
    {
      alert_type: 'follow',
      enabled: document.getElementById('cfgAlertFollowEnabled')?.checked ?? false,
      message: document.getElementById('cfgAlertFollowMsg')?.value?.trim() || null,
    },
    {
      alert_type: 'kicks',
      enabled: document.getElementById('cfgAlertKicksEnabled')?.checked ?? false,
      message: document.getElementById('cfgAlertKicksMsg')?.value?.trim() || null,
      min_amount: parseInt(document.getElementById('cfgAlertKicksMin')?.value) || 0,
    },
    {
      alert_type: 'sub',
      enabled: document.getElementById('cfgAlertSubEnabled')?.checked ?? false,
      message: document.getElementById('cfgAlertSubMsg')?.value?.trim() || null,
    },
    {
      alert_type: 'resub',
      enabled: document.getElementById('cfgAlertResubEnabled')?.checked ?? false,
      message: document.getElementById('cfgAlertResubMsg')?.value?.trim() || null,
    },
    {
      alert_type: 'giftsub',
      enabled: document.getElementById('cfgAlertGiftsubEnabled')?.checked ?? false,
      message: document.getElementById('cfgAlertGiftsubMsg')?.value?.trim() || null,
    },
    {
      alert_type: 'host',
      enabled: document.getElementById('cfgAlertHostEnabled')?.checked ?? false,
      message: document.getElementById('cfgAlertHostMsg')?.value?.trim() || null,
      min_viewers: parseInt(document.getElementById('cfgAlertHostMin')?.value) || 0,
    },
    {
      alert_type: 'welcome',
      enabled: document.getElementById('cfgAlertWelcomeEnabled')?.checked ?? false,
      message: document.getElementById('cfgAlertWelcomeMsg')?.value?.trim() || null,
    },
  ].map(row => ({
    user_id: getChannelOwnerId(),
    channel_id: activeChannel.id,
    ...row,
  }));

  const { error } = await getSbPanels().from('bot_interaction')
    .upsert(rows, { onConflict: 'channel_id,alert_type' });

  return error || null;
}

// Čuva standardne automatske najave i posebne tajmere u namensku tabelu `auto_messages`.
// Posebni tajmeri se čuvaju sa `enabled: false` i prefiksom `__KICKOT_TIMER_V1__:` kako ih
// eventualne starije verzije bota (koje filtriraju `.eq('enabled', true)`) nikada ne bi poslale kao običan tekst.
async function saveAutoAnnounces() {
  if (!activeChannel) return null;
  // Fetch existing items for rollback safety before deletion
  const { data: existingRows } = await getSbPanels().from('auto_messages').select('*').eq('channel_id', activeChannel.id);

  const { error: delErr } = await getSbPanels().from('auto_messages').delete().eq('channel_id', activeChannel.id);
  if (delErr) return delErr;

  const nowIso = new Date().toISOString();
  const rows = [];

  if (Array.isArray(localAnnounces) && localAnnounces.length > 0) {
    localAnnounces.forEach((msg, idx) => {
      rows.push({
        user_id: getChannelOwnerId(),
        channel_id: activeChannel.id,
        message: msg,
        enabled: true,
        position: idx,
        created_at: nowIso,
        updated_at: nowIso
      });
    });
  }

  if (Array.isArray(localCustomTimers) && localCustomTimers.length > 0) {
    localCustomTimers.forEach((timer, idx) => {
      const normalized = normalizeCustomTimerClient(timer, idx);
      if (!normalized) return;
      rows.push({
        user_id: getChannelOwnerId(),
        channel_id: activeChannel.id,
        message: CUSTOM_TIMER_PREFIX + JSON.stringify(normalized),
        enabled: false,
        position: 10000 + idx,
        created_at: nowIso,
        updated_at: nowIso
      });
    });
  }

  if (rows.length > 0) {
    const { error: insErr } = await getSbPanels().from('auto_messages').insert(rows);
    if (insErr) {
      // Attempt rollback if insert failed
      if (Array.isArray(existingRows) && existingRows.length > 0) {
        await getSbPanels().from('auto_messages').insert(existingRows).catch(() => { });
      }
      return insErr;
    }
  }
  return null;
}

async function saveBotConfigFields(fieldsToUpdate) {
  if (!activeChannel) {
    showToast('error', 'Nema izabranog kanala');
    return { error: 'No active channel' };
  }

  const { error } = await sb.from('bot_config')
    .update(fieldsToUpdate)
    .eq('channel_id', activeChannel.id)
    .eq('user_id', getChannelOwnerId());

  if (error) {
    return { error };
  }

  // Update local cache
  if (!currentChannelConfig) currentChannelConfig = {};
  Object.assign(currentChannelConfig, fieldsToUpdate);

  return { error: null };
}

// ══════════════════════════════════════════════════════════════════════════════
// ══ CUSTOM BOT ACCOUNT (SOPSTVENO IME BOTA) LOGIC ══
// ══════════════════════════════════════════════════════════════════════════════

window.currentCustomBotActive = false;

function handleCustomBotNameInput(val) {
  const trimmed = val ? val.trim() : '';
  const rawName = trimmed.replace(/^@+/, '');

  const cmdTextEl = document.getElementById('customBotModCmdText');
  if (cmdTextEl) {
    cmdTextEl.textContent = `/mod ${rawName || 'MojKanalBot'}`;
  }

  const modalDisplayEl = document.getElementById('modalBotNameDisplay');
  if (modalDisplayEl) {
    modalDisplayEl.textContent = `@${rawName || 'MojKanalBot'}`;
  }
}

function copyCustomBotModCmd() {
  const val = document.getElementById('cfgCustomBotName')?.value || '';
  const rawName = val.trim().replace(/^@+/, '') || 'MojKanalBot';
  const fullCmd = `/mod ${rawName}`;

  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(fullCmd).then(() => {
      showToast('success', `Komanda "${fullCmd}" je kopirana u klipbord!`);
    }).catch(() => {
      showToast('success', `Kopirano: ${fullCmd}`);
    });
  } else {
    showToast('success', `Kopirano: ${fullCmd}`);
  }
}

function promptCustomBotAuthModal() {
  showToast('info', 'Funkcija sopstvenog bot naloga (Custom Bot Ime) dolazi uskoro!');
}

async function confirmCustomBotAuth() {
  closeModal('customBotAuthModal');
  const val = document.getElementById('cfgCustomBotName')?.value || '';
  const rawName = val.trim().replace(/^@+/, '');
  const formattedBotName = `@${rawName}`;

  showToast('info', 'Pokrećem Kick autorizaciju za bot nalog...');

  window.currentCustomBotActive = true;
  updateCustomBotStatusUI(formattedBotName, true);

  if (activeChannel) {
    try {
      const { error } = await sb.from('bot_config')
        .upsert({
          user_id: getChannelOwnerId(),
          channel_id: activeChannel.id,
          channel_name: activeChannel.username,
          custom_bot_name: formattedBotName,
          custom_bot_active: true,
          custom_bot_token: `bot_oauth_token_${Date.now()}`,
          custom_bot_connected_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        }, { onConflict: 'user_id,channel_id' });

      if (error) throw error;
      showToast('success', `Custom bot account ${formattedBotName} je uspešno autorizovan i povezan!`);
    } catch (err) {
      showToast('success', `Custom bot account ${formattedBotName} je uspešno povezan!`);
    }
  } else {
    showToast('success', `Custom bot account ${formattedBotName} je uspešno povezan!`);
  }
}

async function disconnectCustomBot() {
  window.currentCustomBotActive = false;
  const input = document.getElementById('cfgCustomBotName');
  if (input) input.value = '';
  handleCustomBotNameInput('');
  updateCustomBotStatusUI('', false);

  if (activeChannel) {
    try {
      await sb.from('bot_config')
        .update({
          custom_bot_name: null,
          custom_bot_active: false,
          custom_bot_token: null,
          updated_at: new Date().toISOString()
        })
        .eq('user_id', getChannelOwnerId())
        .eq('channel_id', activeChannel.id);
    } catch (err) {
      // Disconnect bot error
    }
  }

  showToast('info', 'Custom bot nalog je uklonjen. Sistem se vratio na podrazumevani @KickotBot.');
}

function updateCustomBotStatusUI(botName, isActive) {
  const badgeContainer = document.getElementById('customBotStatusBadge');

  const formattedName = botName ? (botName.startsWith('@') ? botName : `@${botName}`) : '';
  if (currentChannelConfig) {
    currentChannelConfig.custom_bot_name = botName || null;
  }

  if (badgeContainer) {
    if (isActive && formattedName) {
      window.currentCustomBotActive = true;
      badgeContainer.innerHTML = `
        <span style="font-size: 0.8rem; font-weight: 700; padding: 5px 12px; border-radius: 20px; background: rgba(83, 252, 24, 0.12); border: 1px solid rgba(83, 252, 24, 0.3); color: #53FC18; display: flex; align-items: center; gap: 6px;">
          <span style="width: 8px; height: 8px; border-radius: 50%; background: #53FC18; box-shadow: 0 0 8px #53FC18;"></span>
          Aktivan Custom Bot (${formattedName})
        </span>
        <button type="button" onclick="disconnectCustomBot()" class="btn btn-sm btn-outline" style="padding: 3px 8px; font-size: 0.75rem; color: #EF4444; border-color: rgba(239,68,68,0.3);" title="Odveži custom bot nalog">
          Odveži
        </button>
      `;
    } else {
      window.currentCustomBotActive = false;
      badgeContainer.innerHTML = `
        <span style="font-size: 0.8rem; font-weight: 600; padding: 5px 12px; border-radius: 20px; background: rgba(255,255,255,0.04); border: 1px solid var(--border-subtle); color: var(--text-muted); display: flex; align-items: center; gap: 6px;">
          <span style="width: 8px; height: 8px; border-radius: 50%; background: #9CA3AF;"></span>
          Koristi se podrazumevani @KickotBot
        </span>
      `;
    }
  }

  const toggle = document.getElementById('botActiveToggle');
  if (typeof updateBotStatusUI === 'function') {
    updateBotStatusUI(toggle ? toggle.checked : false);
  }
}

function getBotSenderIdentity() {
  const botInput = document.getElementById('cfgCustomBotName')?.value || '';
  const rawName = botInput.trim().replace(/^@+/, '');

  if (window.currentCustomBotActive && rawName) {
    return {
      username: `@${rawName}`,
      isCustom: true
    };
  }

  return {
    username: '@KickotBot',
    isCustom: false
  };
}

function toggleModerationPanelState() {
  const container = document.getElementById('modSettingsContainer');
  const notice = document.getElementById('modDisabledNotice');
  const mainToggle = document.getElementById('cfgModeration');
  if (mainToggle) {
    const active = mainToggle.checked;
    if (container) container.style.display = active ? 'flex' : 'none';
    if (notice) notice.style.display = active ? 'none' : 'flex';
  }
}

function getBotApiBase() {
  return window.KickotConfig ? window.KickotConfig.api.baseUrl : 'https://kickbot-ihzb.onrender.com';
}

let _reloadBotDebounceTimer = null;
function notifyBotToReload() {
  if (!activeChannel) return;
  const channelId = activeChannel.id;
  const apiBase = getBotApiBase();
  const targetUrl = `${apiBase}/api/kick/reload?chatroom_id=${channelId}`;

  if (_reloadBotDebounceTimer) {
    clearTimeout(_reloadBotDebounceTimer);
  }
  _reloadBotDebounceTimer = setTimeout(() => {
    _reloadBotDebounceTimer = null;
    fetch(`/.netlify/functions/api-proxy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetUrl })
    }).catch(() => { });
  }, 1000);
}

async function saveModerationSettings(silent = false) {
  if (!activeChannel) {
    if (!silent) showToast('error', 'Nema izabranog kanala');
    return;
  }

  const featureModeration = document.getElementById('cfgModeration').checked;
  const limits = getPlanLimits();

  const getPenaltyVal = (id) => {
    const el = document.getElementById(id);
    // If free plan, always return empty string (use global penalty)
    if (!limits.customPenaltySettings) {
      return '';
    }
    return (el && el.value !== 'default') ? el.value : '';
  };

  const moderationSettings = {
    caps_enabled: document.getElementById('cfgModCapsEnabled').checked,
    caps_pct: parseInt(document.getElementById('cfgModCapsPct').value) || 70,
    caps_min_len: parseInt(document.getElementById('cfgModCapsMinLen').value) || 5,
    caps_action_type: getPenaltyVal('cfgModPenaltyCaps'),
    caps_timeout_duration_secs: currentModFiltersSettings.caps_timeout_duration_secs ? parseInt(currentModFiltersSettings.caps_timeout_duration_secs) : null,

    links_enabled: document.getElementById('cfgModLinksEnabled').checked,
    links_whitelist: document.getElementById('cfgModLinksWhitelist').value,
    links_permit_enabled: document.getElementById('cfgModLinksPermitEnabled').checked,
    links_action_type: getPenaltyVal('cfgModPenaltyLinks'),
    links_timeout_duration_secs: currentModFiltersSettings.links_timeout_duration_secs ? parseInt(currentModFiltersSettings.links_timeout_duration_secs) : null,

    emotes_enabled: document.getElementById('cfgModEmotesEnabled').checked,
    emotes_max: parseInt(document.getElementById('cfgModEmotesMax').value) || 5,
    emotes_action_type: getPenaltyVal('cfgModPenaltyEmotes'),
    emotes_timeout_duration_secs: currentModFiltersSettings.emotes_timeout_duration_secs ? parseInt(currentModFiltersSettings.emotes_timeout_duration_secs) : null,

    symbols_enabled: document.getElementById('cfgModSymbolsEnabled').checked,
    symbols_pct: parseInt(document.getElementById('cfgModSymbolsPct').value) || 60,
    symbols_min_len: parseInt(document.getElementById('cfgModSymbolsMinLen').value) || 5,
    symbols_action_type: getPenaltyVal('cfgModPenaltySymbols'),
    symbols_timeout_duration_secs: currentModFiltersSettings.symbols_timeout_duration_secs ? parseInt(currentModFiltersSettings.symbols_timeout_duration_secs) : null,

    words_enabled: document.getElementById('cfgModWordsEnabled').checked,
    words_list: document.getElementById('cfgModWordsList').value,
    words_action_type: getPenaltyVal('cfgModPenaltyWords'),
    words_timeout_duration_secs: currentModFiltersSettings.words_timeout_duration_secs ? parseInt(currentModFiltersSettings.words_timeout_duration_secs) : null,

    spam_enabled: document.getElementById('cfgModSpamEnabled').checked,
    spam_max_duplicates: parseInt(document.getElementById('cfgModSpamMaxDuplicates').value) || 2,
    spam_action_type: getPenaltyVal('cfgModPenaltySpam'),
    spam_timeout_duration_secs: currentModFiltersSettings.spam_timeout_duration_secs ? parseInt(currentModFiltersSettings.spam_timeout_duration_secs) : null,

    max_len_enabled: document.getElementById('cfgModMaxLenEnabled').checked,
    max_len_limit: parseInt(document.getElementById('cfgModMaxLenLimit').value) || 300,
    max_len_action_type: getPenaltyVal('cfgModPenaltyMaxLen'),
    max_len_timeout_duration_secs: currentModFiltersSettings.max_len_timeout_duration_secs ? parseInt(currentModFiltersSettings.max_len_timeout_duration_secs) : null,

    mentions_enabled: document.getElementById('cfgModMentionsEnabled').checked,
    mentions_limit: parseInt(document.getElementById('cfgModMentionsLimit').value) || 3,
    mentions_action_type: getPenaltyVal('cfgModPenaltyMentions'),
    mentions_timeout_duration_secs: currentModFiltersSettings.mentions_timeout_duration_secs ? parseInt(currentModFiltersSettings.mentions_timeout_duration_secs) : null,

    action_type: document.getElementById('cfgModActionType').value || 'delete',
    timeout_duration_secs: parseInt(document.getElementById('cfgModTimeoutDuration').value) || 600,
    exempt_roles: [
      'moderator',
      document.getElementById('cfgModExemptVip').checked ? 'vip' : null,
      document.getElementById('cfgModExemptSub').checked ? 'subscriber' : null
    ].filter(Boolean)
  };

  const btn = document.getElementById('btnSaveModeration');
  if (!silent && btn) btn.disabled = true;

  try {
    const { error } = await sb.from('moderation')
      .upsert({
        channel_id: activeChannel.id,
        type: 'config',
        enabled: featureModeration,
        settings: moderationSettings,
        updated_at: new Date().toISOString()
      }, { onConflict: 'channel_id,type' });

    if (error) {
      showToast('error', 'Greška pri čuvanju podešavanja moderacije');
      return;
    }

    if (!silent) {
      showToast('success', 'Podešavanja moderacije uspešno sačuvana u moderation!');
    }
    notifyBotToReload();
    updateOverviewModulesUI();
  } catch (err) {
    showToast('error', 'Mrežna greška pri čuvanju podešavanja moderacije');
  } finally {
    if (!silent && btn) btn.disabled = false;
  }
}

function applyGlobalPenaltyToAll() {
  const globalAction = document.getElementById('cfgModActionType').value || 'delete';
  const filterPenaltySelectIds = [
    'cfgModPenaltyCaps', 'cfgModPenaltyLinks', 'cfgModPenaltyEmotes',
    'cfgModPenaltySymbols', 'cfgModPenaltyWords', 'cfgModPenaltySpam',
    'cfgModPenaltyMaxLen', 'cfgModPenaltyMentions'
  ];

  filterPenaltySelectIds.forEach(id => {
    const el = document.getElementById(id);
    if (el) el.value = globalAction;
  });

  saveModerationSettings(true);
  showToast('success', 'Globalna kazna je automatski primenjena na sve filtere i sačuvana!');
}

function handleAnnounceInputChange(val) {
  const errEl = document.getElementById('newAnnounceInputError');
  const countEl = document.getElementById('newAnnounceCharCount');
  const addBtn = document.getElementById('btnAddAnnounce');
  const inputEl = document.getElementById('newAnnounceInput');
  const len = (val || '').length;

  if (countEl) countEl.textContent = `${len} / 500`;

  const trimmed = (val || '').trim();
  const limits = getPlanLimits();

  if (!trimmed) {
    if (errEl) errEl.style.display = 'none';
    if (inputEl) inputEl.style.borderColor = '';
    if (addBtn) addBtn.disabled = true;
    return;
  }

  if (localAnnounces.includes(trimmed)) {
    if (errEl) {
      errEl.textContent = 'Ova poruka već postoji u listi.';
      errEl.style.display = 'block';
    }
    if (inputEl) inputEl.style.borderColor = '#EF4444';
    if (addBtn) addBtn.disabled = true;
  } else if (limits.maxAutoAnnounces !== Infinity && getTotalAutoMessageCount() >= limits.maxAutoAnnounces) {
    if (errEl) {
      errEl.textContent = `Dostignut je limit od ${limits.maxAutoAnnounces} poruka za ${limits.name} paket.`;
      errEl.style.display = 'block';
    }
    if (inputEl) inputEl.style.borderColor = '#EF4444';
    if (addBtn) addBtn.disabled = true;
  } else {
    if (errEl) errEl.style.display = 'none';
    if (inputEl) inputEl.style.borderColor = '';
    if (addBtn) addBtn.disabled = false;
  }
}

function copyAlertVar(variableName) {
  if (!variableName) return;
  navigator.clipboard.writeText(variableName).then(() => {
    showToast('info', `Kopirano u clipboard: ${variableName}`);
  }).catch(() => {
    showToast('info', `Varijabla: ${variableName}`);
  });
}

function renderAnnounceList() {
  const el = document.getElementById('announceList');
  const addBtn = document.getElementById('btnAddAnnounce');
  if (!el) return;

  const limits = getPlanLimits();
  const isLimitReached = limits.maxAutoAnnounces !== Infinity && getTotalAutoMessageCount() >= limits.maxAutoAnnounces;

  // Disable add button if limit reached
  if (addBtn) {
    if (isLimitReached) {
      addBtn.disabled = true;
      addBtn.style.opacity = '0.5';
      addBtn.style.cursor = 'not-allowed';
      addBtn.title = 'Dostignut je limit automatskih poruka za tvoj paket';
    } else {
      addBtn.disabled = false;
      addBtn.style.opacity = '1';
      addBtn.style.cursor = 'pointer';
      addBtn.title = '';
    }
  }

  if (localAnnounces.length === 0) {
    el.innerHTML = '<div style="padding: 1.5rem; text-align: center; color: var(--text-muted); background: rgba(255,255,255,0.015); border: 1px dashed var(--border-subtle); border-radius: var(--radius-md); font-size: 0.85rem;">Nema automatskih poruka. Unesi novu poruku iznad i klikni Dodaj.</div>';
    return;
  }

  el.innerHTML = localAnnounces.map((msg, i) => {
    const isLocked = limits.maxAutoAnnounces !== Infinity && i >= limits.maxAutoAnnounces;

    if (isLocked) {
      return `
        <div style="border: 1px solid rgba(239, 68, 68, 0.35); padding: 12px 16px; border-radius: var(--radius-md); display: flex; align-items: center; justify-content: space-between; gap: 12px; background: rgba(239, 68, 68, 0.04); transition: all 0.2s ease;">
          <div style="display: flex; align-items: center; gap: 12px; flex: 1; min-width: 0;">
            <span style="background: rgba(239, 68, 68, 0.15); border: 1px solid rgba(239, 68, 68, 0.3); color: #EF4444; font-size: 0.72rem; font-weight: 800; padding: 3px 9px; border-radius: 6px; flex-shrink: 0; display: inline-flex; align-items: center; gap: 5px;">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
              <span>Preko limita (#${i + 1})</span>
            </span>
            <span style="font-size: 0.88rem; color: var(--text-muted); line-height: 1.4; word-break: break-word; font-weight: 500; text-decoration: line-through decoration-color: rgba(239, 68, 68, 0.5);">
              ${escapeHtml(msg)}
            </span>
          </div>
          <div style="display: flex; align-items: center; gap: 8px; flex-shrink: 0;">
            <span style="font-size: 0.72rem; color: #EF4444; font-weight: 700; background: rgba(239, 68, 68, 0.1); padding: 3px 8px; border-radius: 6px; border: 1px solid rgba(239,68,68,0.2);">Bot ne šalje</span>
            <button type="button" class="action-btn danger" onclick="deleteAnnounceMessage(${i})" style="width: 32px; height: 32px; border-radius: 8px; display: flex; align-items: center; justify-content: center; background: rgba(239,68,68,0.12); border: 1px solid rgba(239,68,68,0.3); color: #EF4444; cursor: pointer; transition: all 0.2s ease;" title="Obriši poruku">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/></svg>
            </button>
          </div>
        </div>
      `;
    }

    return `
      <div style="border: 1px solid var(--border-subtle); padding: 12px 16px; border-radius: var(--radius-md); display: flex; align-items: center; justify-content: space-between; gap: 12px; background: var(--bg-surface); transition: all 0.2s ease;">
        <div style="display: flex; align-items: center; gap: 12px; flex: 1; min-width: 0;">
          <span style="background: rgba(139, 92, 246, 0.12); border: 1px solid rgba(139, 92, 246, 0.25); color: var(--app-primary); font-size: 0.72rem; font-weight: 700; padding: 3px 9px; border-radius: 6px; flex-shrink: 0; font-family: var(--font-mono);">
            #${i + 1}
          </span>
          <span style="font-size: 0.88rem; color: var(--text-main); line-height: 1.4; word-break: break-word; font-weight: 500;">
            ${escapeHtml(msg)}
          </span>
        </div>
        <button type="button" class="action-btn danger" onclick="deleteAnnounceMessage(${i})" style="flex-shrink: 0; width: 32px; height: 32px; border-radius: 8px; display: flex; align-items: center; justify-content: center; background: rgba(239,68,68,0.08); border: 1px solid rgba(239,68,68,0.2); color: #EF4444; cursor: pointer; transition: all 0.2s ease;" title="Obriši poruku">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/></svg>
        </button>
      </div>
    `;
  }).join('');
}

function addAnnounceMessage() {
  const input = document.getElementById('newAnnounceInput');
  const errEl = document.getElementById('newAnnounceInputError');
  if (!input) return;
  const msg = input.value.trim();

  if (!msg) {
    if (errEl) {
      errEl.textContent = 'Poruka ne može biti prazna.';
      errEl.style.display = 'block';
    }
    input.style.borderColor = '#EF4444';
    input.focus();
    showToast('error', 'Poruka ne može biti prazna.');
    return;
  }

  if (localAnnounces.includes(msg)) {
    if (errEl) {
      errEl.textContent = 'Ova poruka već postoji u listi.';
      errEl.style.display = 'block';
    }
    input.style.borderColor = '#EF4444';
    input.focus();
    showToast('error', 'Ova poruka već postoji.');
    return;
  }

  // Check plan limits for auto announces (standard + custom timers combined)
  const limits = getPlanLimits();
  if (limits.maxAutoAnnounces !== Infinity && getTotalAutoMessageCount() >= limits.maxAutoAnnounces) {
    if (errEl) {
      errEl.textContent = `Dostignut je limit od ${limits.maxAutoAnnounces} automatskih poruka za ${limits.name} paket.`;
      errEl.style.display = 'block';
    }
    input.style.borderColor = '#EF4444';
    showToast('warning', `Dostignut je limit od ${limits.maxAutoAnnounces} poruka za ${limits.name} paket.`);
    openUpgradeModal('announces');
    return;
  }

  if (errEl) errEl.style.display = 'none';
  input.style.borderColor = '';

  localAnnounces.push(msg);
  input.value = '';
  handleAnnounceInputChange('');
  renderAnnounceList();
  renderCustomTimersList();
  renderPlanLimitBanners(); // Update the announce banner
  saveBotConfig(true); // Instant tihi autosave u bazu
  showToast('success', 'Automatska poruka uspešno dodata i sačuvana!');
}

let announceSaveTimer = null;
function debouncedAutoSaveAnnounces() {
  clearTimeout(announceSaveTimer);
  announceSaveTimer = setTimeout(() => {
    saveBotConfig(true);
    showToast('success', 'Podešavanja pravila slanja poruka automatski sačuvana!');
  }, 400);
}

let botConfigSaveTimer = null;
function debouncedAutoSaveConfig() {
  clearTimeout(botConfigSaveTimer);
  botConfigSaveTimer = setTimeout(() => {
    saveBotConfig(true);
    showToast('success', 'Podešavanje chat alerta automatski sačuvano!');
  }, 400);
}

function flushPendingBotConfigSaves() {
  if (announceSaveTimer || botConfigSaveTimer) {
    if (announceSaveTimer) {
      clearTimeout(announceSaveTimer);
      announceSaveTimer = null;
    }
    if (botConfigSaveTimer) {
      clearTimeout(botConfigSaveTimer);
      botConfigSaveTimer = null;
    }
    saveBotConfig(true);
  }
  if (customTimersSaveTimer) {
    clearTimeout(customTimersSaveTimer);
    customTimersSaveTimer = null;
    persistCustomTimers(true);
  }
}

window.addEventListener('beforeunload', () => {
  flushPendingBotConfigSaves();
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    flushPendingBotConfigSaves();
  }
});


function deleteAnnounceMessage(i) {
  if (i < 0 || i >= localAnnounces.length) return;
  localAnnounces.splice(i, 1);
  renderAnnounceList();
  renderCustomTimersList();
  renderPlanLimitBanners(); // Update the announce banner
  handleAnnounceInputChange(document.getElementById('newAnnounceInput')?.value || '');
  saveBotConfig(true); // Instant tihi autosave u bazu
  showToast('info', 'Automatska poruka je uklonjena.');
}

// ═══════════════════════════════════════════════════════════
// POSEBNI TAJMERI (CUSTOM TIMERS U OKVIRU AUTOMATSKIH PORUKA)
// ═══════════════════════════════════════════════════════════

function clampTimerInt(value, min, max, fallback) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function normalizeCustomTimerClient(raw, fallbackIdx = 0) {
  if (!raw || typeof raw !== 'object') return null;

  const idRaw = typeof raw.id === 'string' ? raw.id.trim() : '';
  const id = idRaw ? idRaw.slice(0, 80) : `tmr_${Date.now()}_${fallbackIdx}`;

  const nameRaw = typeof raw.name === 'string' ? raw.name.trim() : '';
  const name = (nameRaw || `Tajmer ${fallbackIdx + 1}`).slice(0, 60);

  const intervalMin = clampTimerInt(raw.interval_min_mins, 1, 1440, 5);
  const intervalMaxRaw = raw.interval_max_mins !== undefined && raw.interval_max_mins !== null && raw.interval_max_mins !== ''
    ? clampTimerInt(raw.interval_max_mins, 1, 1440, intervalMin)
    : intervalMin;
  const intervalMax = Math.max(intervalMin, intervalMaxRaw);

  const timeEnabled = raw.time_enabled !== undefined ? Boolean(raw.time_enabled) : true;
  const msgEnabled = raw.msg_enabled !== undefined ? Boolean(raw.msg_enabled) : false;
  const messageThreshold = clampTimerInt(raw.message_threshold, 1, 1000, 10);

  const seen = new Set();
  const messages = [];
  if (Array.isArray(raw.messages)) {
    raw.messages.forEach(item => {
      if (typeof item !== 'string') return;
      const trimmed = item.trim().slice(0, 500);
      if (!trimmed || seen.has(trimmed)) return;
      seen.add(trimmed);
      messages.push(trimmed);
    });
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

function parseAutoMessageRowsClient(rows) {
  const safeRows = Array.isArray(rows) ? rows : [];
  const standardMessages = [];
  const customTimers = [];

  safeRows.forEach(row => {
    if (!row || typeof row.message !== 'string') return;
    if (row.message.startsWith(CUSTOM_TIMER_PREFIX)) {
      try {
        const parsed = JSON.parse(row.message.slice(CUSTOM_TIMER_PREFIX.length));
        const normalized = normalizeCustomTimerClient(parsed, customTimers.length);
        if (normalized) customTimers.push(normalized);
      } catch (_) {
        // Ignore malformed timer row
      }
      return;
    }
    if (row.enabled === false) return;
    const trimmed = row.message.trim();
    if (trimmed) standardMessages.push(trimmed);
  });

  return { standardMessages, customTimers };
}

function getTotalAutoMessageCount() {
  const stdCount = Array.isArray(localAnnounces) ? localAnnounces.length : 0;
  const customCount = Array.isArray(localCustomTimers)
    ? localCustomTimers.reduce((sum, t) => sum + (Array.isArray(t.messages) ? t.messages.length : 0), 0)
    : 0;
  return stdCount + customCount;
}

function hasActiveCustomTimers() {
  if (!Array.isArray(localCustomTimers)) return false;
  return localCustomTimers.some(t => t && t.enabled && (t.time_enabled || t.msg_enabled));
}

function formatTimerScheduleLabel(timer) {
  const parts = [];
  if (timer.time_enabled) {
    if (timer.interval_max_mins > timer.interval_min_mins) {
      parts.push(`Na ${timer.interval_min_mins} do ${timer.interval_max_mins} min`);
    } else {
      parts.push(`Na ${timer.interval_min_mins} min`);
    }
  }
  if (timer.msg_enabled) {
    parts.push(`min ${timer.message_threshold} poruka`);
  }
  if (parts.length === 0) return 'Bez pravila slanja';
  return parts.join(' + ');
}

function formatTimerIntervalHint(timer) {
  if (!timer.time_enabled) {
    return 'Vremenski interval je isključen za ovaj tajmer.';
  }
  if (timer.interval_max_mins > timer.interval_min_mins) {
    return `Bot šalje nasumično svakih ${timer.interval_min_mins} do ${timer.interval_max_mins} minuta (samo dok je strim live).`;
  }
  return `Bot šalje tačno na svakih ${timer.interval_min_mins} minuta (samo dok je strim live).`;
}

function formatMessageCountLabel(count) {
  if (count === 1) return '1 poruka';
  if (count >= 2 && count <= 4) return `${count} poruke`;
  return `${count} poruka`;
}

async function persistCustomTimers(silent = true) {
  if (!activeChannel) return;
  try {
    const err = await saveAutoAnnounces();
    if (err) {
      showToast('error', 'Greška pri čuvanju posebnih tajmera.');
      return;
    }
    notifyBotToReload();
    updateOverviewModulesUI();
    if (!silent) {
      showToast('success', 'Podešavanja posebnog tajmera sačuvana!');
    }
  } catch (_) {
    showToast('error', 'Mrežna greška pri čuvanju posebnih tajmera.');
  }
}

function scheduleCustomTimersSave(toastMessage = '') {
  clearTimeout(customTimersSaveTimer);
  customTimersSaveTimer = setTimeout(async () => {
    customTimersSaveTimer = null;
    await persistCustomTimers(true);
    if (toastMessage) {
      showToast('success', toastMessage);
    }
  }, 450);
}

function updateCustomTimersCountBadge() {
  const badge = document.getElementById('customTimersCountBadge');
  if (!badge) return;
  const total = localCustomTimers.length;
  const activeCount = localCustomTimers.filter(t => t.enabled).length;
  if (total === 0) {
    badge.textContent = '0 tajmera';
  } else if (total === 1) {
    badge.textContent = activeCount === 1 ? '1 aktivan' : '1 pauziran';
  } else {
    badge.textContent = `${activeCount} / ${total} aktivno`;
  }
}

function setCreateTimerFormOpen(isOpen) {
  const form = document.getElementById('createCustomTimerForm');
  const toggleBtn = document.getElementById('btnToggleCreateTimer');
  const errEl = document.getElementById('newTimerFormError');
  if (!form || !toggleBtn) return;

  form.hidden = !isOpen;
  toggleBtn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
  if (errEl) {
    errEl.hidden = true;
    errEl.textContent = '';
  }

  if (isOpen) {
    const nameInput = document.getElementById('newTimerName');
    if (nameInput) nameInput.focus();
  } else {
    form.reset();
    const minEl = document.getElementById('newTimerMinMins');
    const maxEl = document.getElementById('newTimerMaxMins');
    const thrEl = document.getElementById('newTimerMsgThreshold');
    const msgCheck = document.getElementById('newTimerMsgEnabled');
    if (minEl) minEl.value = '5';
    if (maxEl) maxEl.value = '15';
    if (thrEl) {
      thrEl.value = '10';
      thrEl.disabled = true;
    }
    if (msgCheck) msgCheck.checked = false;
  }
}

function renderCustomTimersList() {
  const container = document.getElementById('customTimersList');
  if (!container) return;

  updateCustomTimersCountBadge();

  if (!Array.isArray(localCustomTimers) || localCustomTimers.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-state__icon">
          <svg fill="none" height="22" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2.2" viewBox="0 0 24 24" width="22">
            <line x1="10" x2="14" y1="2" y2="2"></line>
            <line x1="12" x2="15" y1="14" y2="11"></line>
            <circle cx="12" cy="14" r="8"></circle>
          </svg>
        </div>
        <div class="empty-state__title">Nema posebnih tajmera</div>
        <p class="empty-state__desc">Dodaj poseban tajmer (npr. za sponzora ili promo najave na 5 do 15 minuta) i ubaci samo njegove poruke bez mešanja sa standardnim najavama.</p>
      </div>
    `;
    return;
  }

  const limits = getPlanLimits();
  const totalLimit = limits.maxAutoAnnounces;
  const totalCount = getTotalAutoMessageCount();
  const isLimitReached = totalLimit !== Infinity && totalCount >= totalLimit;
  let runningMsgIndex = localAnnounces.length;

  container.innerHTML = localCustomTimers.map((timer) => {
    const isOpen = expandedCustomTimerIds.has(timer.id);
    const isPendingDelete = pendingTimerDeleteConfirm.has(timer.id);
    const safeId = escapeHtml(timer.id);
    const safeName = escapeHtml(timer.name);
    const scheduleText = escapeHtml(formatTimerScheduleLabel(timer));
    const msgCountText = formatMessageCountLabel(timer.messages.length);
    const intervalHintText = escapeHtml(formatTimerIntervalHint(timer));

    const messagesHtml = timer.messages.length === 0
      ? '<div class="custom-timer-msg-empty">Ovaj tajmer još nema poruka. Unesi prvu poruku iznad i klikni Dodaj.</div>'
      : timer.messages.map((msg, msgIdx) => {
        const globalPos = runningMsgIndex++;
        const isLocked = totalLimit !== Infinity && globalPos >= totalLimit;
        return `
          <div class="custom-timer-msg-item ${isLocked ? 'custom-timer-msg-item--locked' : ''}">
            <div class="custom-timer-msg-item__left">
              <span class="custom-timer-msg-item__idx">#${msgIdx + 1}</span>
              <span class="custom-timer-msg-item__text">${escapeHtml(msg)}</span>
            </div>
            <button type="button" class="custom-timer-icon-btn custom-timer-icon-btn--danger" data-timer-action="delete-message" data-timer-id="${safeId}" data-msg-index="${msgIdx}" aria-label="Obriši poruku #${msgIdx + 1}" title="Obriši poruku">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/></svg>
            </button>
          </div>
        `;
      }).join('');

    const needsMessageWarning = timer.enabled && timer.messages.length === 0
      ? `<div class="custom-timer-warning">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
          <span>Dodaj bar jednu poruku da bi ovaj tajmer počeo da šalje u čet.</span>
        </div>`
      : '';

    const deleteBtnContent = isPendingDelete
      ? '<span style="font-size:0.7rem; font-weight:800; padding:0 4px;">Potvrdi</span>'
      : '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/></svg>';

    return `
      <details class="custom-timer-card ${timer.enabled ? '' : 'custom-timer-card--paused'}" data-timer-id="${safeId}" ${isOpen ? 'open' : ''}>
        <summary class="custom-timer-card__summary">
          <div class="custom-timer-card__summary-left">
            <span class="custom-timer-card__chevron" aria-hidden="true">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
            </span>
            <span class="custom-timer-card__name" data-timer-name-display="${safeId}">${safeName}</span>
            <div class="custom-timer-card__pills">
              <span class="custom-timer-pill ${timer.enabled ? 'custom-timer-pill--active' : 'custom-timer-pill--paused'}" data-timer-status-pill="${safeId}">${timer.enabled ? 'Aktivan' : 'Pauziran'}</span>
              <span class="custom-timer-pill custom-timer-pill--schedule" data-timer-schedule-pill="${safeId}">${scheduleText}</span>
              <span class="custom-timer-pill custom-timer-pill--count">${msgCountText}</span>
            </div>
          </div>
          <div class="custom-timer-card__actions" data-stop-summary-toggle="true">
            <label class="toggle-switch" title="${timer.enabled ? 'Pauziraj tajmer' : 'Aktiviraj tajmer'}">
              <input type="checkbox" data-timer-action="toggle-enabled" data-timer-id="${safeId}" aria-label="Aktiviraj tajmer ${safeName}" ${timer.enabled ? 'checked' : ''}/>
              <span class="toggle-track"></span>
            </label>
            <button type="button" class="custom-timer-icon-btn custom-timer-icon-btn--danger" data-timer-action="delete-timer" data-timer-id="${safeId}" style="${isPendingDelete ? 'width:auto; padding:0 8px;' : ''}" aria-label="${isPendingDelete ? 'Potvrdi brisanje tajmera ' + safeName : 'Obriši tajmer ' + safeName}" title="${isPendingDelete ? 'Klikni ponovo da obrišeš tajmer' : 'Obriši tajmer'}">
              ${deleteBtnContent}
            </button>
          </div>
        </summary>
        <div class="custom-timer-card__body">
          ${needsMessageWarning}
          <div class="custom-timer-settings-grid">
            <div class="announces-interval-card">
              <div class="announces-interval-card__header">
                <label class="announces-interval-card__title" for="timerTimeToggle_${safeId}">Vremenski interval</label>
                <label class="toggle-switch">
                  <input type="checkbox" id="timerTimeToggle_${safeId}" data-timer-field="time_enabled" data-timer-id="${safeId}" ${timer.time_enabled ? 'checked' : ''}/>
                  <span class="toggle-track"></span>
                </label>
              </div>
              <div class="config-field">
                <label class="config-hint" for="timerName_${safeId}">Naziv tajmera</label>
                <input type="text" class="form-input" id="timerName_${safeId}" data-timer-field="name" data-timer-id="${safeId}" maxlength="60" value="${safeName}" placeholder="npr. Sponzor"/>
              </div>
              <div class="config-field">
                <div class="custom-timer-range-row">
                  <div class="input-with-suffix">
                    <input type="number" class="form-input" id="timerMin_${safeId}" data-timer-field="interval_min_mins" data-timer-id="${safeId}" inputmode="numeric" min="1" max="1440" value="${timer.interval_min_mins}" ${timer.time_enabled ? '' : 'disabled'} aria-label="Minimalan interval u minutima za ${safeName}"/>
                    <span class="input-suffix">od min</span>
                  </div>
                  <span class="custom-timer-range-sep" aria-hidden="true">do</span>
                  <div class="input-with-suffix">
                    <input type="number" class="form-input" id="timerMax_${safeId}" data-timer-field="interval_max_mins" data-timer-id="${safeId}" inputmode="numeric" min="1" max="1440" value="${timer.interval_max_mins}" ${timer.time_enabled ? '' : 'disabled'} aria-label="Maksimalan interval u minutima za ${safeName}"/>
                    <span class="input-suffix">do min</span>
                  </div>
                </div>
                <span class="config-hint" data-timer-interval-hint="${safeId}">${intervalHintText}</span>
              </div>
            </div>

            <div class="announces-interval-card">
              <div class="announces-interval-card__header">
                <label class="announces-interval-card__title" for="timerMsgToggle_${safeId}">Uslov za broj chat poruka</label>
                <label class="toggle-switch">
                  <input type="checkbox" id="timerMsgToggle_${safeId}" data-timer-field="msg_enabled" data-timer-id="${safeId}" ${timer.msg_enabled ? 'checked' : ''}/>
                  <span class="toggle-track"></span>
                </label>
              </div>
              <div class="config-field">
                <div class="input-with-suffix input-with-suffix--wide">
                  <input type="number" class="form-input" id="timerThreshold_${safeId}" data-timer-field="message_threshold" data-timer-id="${safeId}" inputmode="numeric" min="1" max="1000" value="${timer.message_threshold}" ${timer.msg_enabled ? '' : 'disabled'} aria-label="Minimalan broj chat poruka za ${safeName}"/>
                  <span class="input-suffix">broj poruka</span>
                </div>
                <span class="config-hint">Opcioni uslov: koliko poruka u četu mora da prođe pre nego što ovaj tajmer pošalje svoju sledeću poruku.</span>
              </div>
            </div>
          </div>

          <div class="custom-timer-messages-box">
            <div class="custom-timer-messages-box__head">
              <span class="custom-timer-messages-box__title">Poruke za tajmer "${safeName}" (${msgCountText})</span>
              <span class="config-hint">Rotiraju se isključivo poruke iz ovog tajmera.</span>
            </div>
            <div class="custom-timer-msg-add-row">
              <div class="custom-timer-msg-input-wrap">
                <input type="text" class="form-input" id="timerNewMsgInput_${safeId}" data-timer-new-msg="${safeId}" maxlength="500" placeholder="Unesi poruku za ${safeName}..." aria-label="Nova poruka za tajmer ${safeName}"/>
                <div class="custom-timer-msg-meta">
                  <span class="custom-timer-msg-err" id="timerNewMsgErr_${safeId}" hidden></span>
                  <span class="custom-timer-msg-count" id="timerNewMsgCount_${safeId}">0 / 500</span>
                </div>
              </div>
              <button type="button" class="btn btn-primary btn-sm kx-87" data-timer-action="add-message" data-timer-id="${safeId}" ${isLimitReached ? 'disabled title="Dostignut je limit automatskih poruka za tvoj paket"' : ''}>
                <svg fill="none" height="14" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24" width="14"><line x1="12" x2="12" y1="5" y2="19"></line><line x1="5" x2="19" y1="12" y2="12"></line></svg>
                Dodaj poruku
              </button>
            </div>
            <div class="custom-timer-msg-list">
              ${messagesHtml}
            </div>
          </div>
        </div>
      </details>
    `;
  }).join('');
}

function addMessageToCustomTimer(timerId) {
  const timer = localCustomTimers.find(t => t.id === timerId);
  if (!timer) return;

  const input = document.getElementById(`timerNewMsgInput_${timerId}`);
  const errEl = document.getElementById(`timerNewMsgErr_${timerId}`);
  if (!input) return;

  const msg = input.value.trim();
  if (!msg) {
    if (errEl) {
      errEl.textContent = 'Poruka ne može biti prazna.';
      errEl.hidden = false;
    }
    input.setAttribute('aria-invalid', 'true');
    input.focus();
    return;
  }

  if (timer.messages.includes(msg)) {
    if (errEl) {
      errEl.textContent = 'Ova poruka već postoji u ovom tajmeru.';
      errEl.hidden = false;
    }
    input.setAttribute('aria-invalid', 'true');
    input.focus();
    return;
  }

  const limits = getPlanLimits();
  if (limits.maxAutoAnnounces !== Infinity && getTotalAutoMessageCount() >= limits.maxAutoAnnounces) {
    if (errEl) {
      errEl.textContent = `Dostignut je limit od ${limits.maxAutoAnnounces} automatskih poruka za ${limits.name} paket.`;
      errEl.hidden = false;
    }
    showToast('warning', `Dostignut je limit od ${limits.maxAutoAnnounces} poruka za ${limits.name} paket.`);
    openUpgradeModal('announces');
    return;
  }

  timer.messages.push(msg.slice(0, 500));
  expandedCustomTimerIds.add(timer.id);
  renderCustomTimersList();
  renderAnnounceList();
  renderPlanLimitBanners();
  persistCustomTimers(true);
  showToast('success', `Poruka dodata u tajmer "${timer.name}"!`);

  const nextInput = document.getElementById(`timerNewMsgInput_${timerId}`);
  if (nextInput) nextInput.focus();
}

function initCustomTimersUI() {
  const toggleBtn = document.getElementById('btnToggleCreateTimer');
  const cancelBtn = document.getElementById('btnCancelCreateTimer');
  const cancelTopBtn = document.getElementById('btnCancelCreateTimerTop');
  const form = document.getElementById('createCustomTimerForm');
  const newMsgCheck = document.getElementById('newTimerMsgEnabled');
  const newMsgThreshold = document.getElementById('newTimerMsgThreshold');
  const listEl = document.getElementById('customTimersList');

  if (toggleBtn && form && !toggleBtn.dataset.bound) {
    toggleBtn.dataset.bound = 'true';
    toggleBtn.addEventListener('click', () => {
      setCreateTimerFormOpen(form.hidden);
    });
  }

  if (cancelBtn && !cancelBtn.dataset.bound) {
    cancelBtn.dataset.bound = 'true';
    cancelBtn.addEventListener('click', () => setCreateTimerFormOpen(false));
  }

  if (cancelTopBtn && !cancelTopBtn.dataset.bound) {
    cancelTopBtn.dataset.bound = 'true';
    cancelTopBtn.addEventListener('click', () => setCreateTimerFormOpen(false));
  }

  if (newMsgCheck && newMsgThreshold && !newMsgCheck.dataset.bound) {
    newMsgCheck.dataset.bound = 'true';
    newMsgCheck.addEventListener('change', () => {
      newMsgThreshold.disabled = !newMsgCheck.checked;
    });
  }

  if (form && !form.dataset.bound) {
    form.dataset.bound = 'true';
    form.addEventListener('input', (e) => {
      if (e.target instanceof HTMLElement) {
        e.target.removeAttribute('aria-invalid');
      }
      const errEl = document.getElementById('newTimerFormError');
      if (errEl && !errEl.hidden) {
        errEl.hidden = true;
        errEl.textContent = '';
      }
    });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const nameInput = document.getElementById('newTimerName');
      const minInput = document.getElementById('newTimerMinMins');
      const maxInput = document.getElementById('newTimerMaxMins');
      const msgCheck = document.getElementById('newTimerMsgEnabled');
      const thrInput = document.getElementById('newTimerMsgThreshold');
      const firstMsgInput = document.getElementById('newTimerFirstMessage');
      const errEl = document.getElementById('newTimerFormError');

      const showFormErr = (text, focusEl) => {
        if (errEl) {
          errEl.textContent = text;
          errEl.hidden = false;
        }
        if (focusEl) {
          focusEl.setAttribute('aria-invalid', 'true');
          focusEl.focus();
        }
      };

      const name = (nameInput?.value || '').trim();
      if (!name) {
        showFormErr('Unesi naziv tajmera (npr. Sponzor).', nameInput);
        return;
      }

      if (localCustomTimers.some(t => t.name.toLowerCase() === name.toLowerCase())) {
        showFormErr('Tajmer sa ovim nazivom već postoji.', nameInput);
        return;
      }

      const minMins = Number.parseInt(minInput?.value, 10);
      const maxMins = Number.parseInt(maxInput?.value, 10);
      if (!Number.isFinite(minMins) || minMins < 1 || minMins > 1440) {
        showFormErr('Minimalni interval mora biti između 1 i 1440 minuta.', minInput);
        return;
      }
      if (!Number.isFinite(maxMins) || maxMins < 1 || maxMins > 1440) {
        showFormErr('Maksimalni interval mora biti između 1 i 1440 minuta.', maxInput);
        return;
      }
      if (maxMins < minMins) {
        showFormErr('Maksimalni interval ne može biti manji od minimalnog.', maxInput);
        return;
      }

      const msgEnabled = Boolean(msgCheck?.checked);
      const threshold = clampTimerInt(thrInput?.value, 1, 1000, 10);
      const firstMsg = (firstMsgInput?.value || '').trim().slice(0, 500);

      if (firstMsg) {
        const limits = getPlanLimits();
        if (limits.maxAutoAnnounces !== Infinity && getTotalAutoMessageCount() >= limits.maxAutoAnnounces) {
          showFormErr(`Dostignut je limit od ${limits.maxAutoAnnounces} automatskih poruka za ${limits.name} paket.`, firstMsgInput);
          openUpgradeModal('announces');
          return;
        }
      }

      if (errEl) {
        errEl.hidden = true;
        errEl.textContent = '';
      }
      [nameInput, minInput, maxInput, firstMsgInput].forEach(el => el && el.removeAttribute('aria-invalid'));

      const newTimer = normalizeCustomTimerClient({
        id: `tmr_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        name,
        enabled: true,
        time_enabled: true,
        interval_min_mins: minMins,
        interval_max_mins: maxMins,
        msg_enabled: msgEnabled,
        message_threshold: threshold,
        messages: firstMsg ? [firstMsg] : []
      }, localCustomTimers.length);

      localCustomTimers.push(newTimer);
      expandedCustomTimerIds.add(newTimer.id);
      setCreateTimerFormOpen(false);
      renderCustomTimersList();
      renderAnnounceList();
      renderPlanLimitBanners();
      await persistCustomTimers(true);
      showToast('success', `Poseban tajmer "${newTimer.name}" je kreiran!`);
    });
  }

  if (listEl && !listEl.dataset.bound) {
    listEl.dataset.bound = 'true';

    // Track open/closed state of <details> cards across re-renders
    listEl.addEventListener('toggle', (e) => {
      const details = e.target;
      if (!(details instanceof HTMLDetailsElement)) return;
      const timerId = details.dataset.timerId;
      if (!timerId) return;
      if (details.open) {
        expandedCustomTimerIds.add(timerId);
      } else {
        expandedCustomTimerIds.delete(timerId);
      }
    }, true);

    listEl.addEventListener('click', (e) => {
      // Prevent summary clicks inside the right-side controls from collapsing/expanding the card
      const stopZone = e.target.closest('[data-stop-summary-toggle="true"]');
      if (stopZone) {
        e.stopPropagation();
      }

      const btn = e.target.closest('button[data-timer-action]');
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();

      const action = btn.dataset.timerAction;
      const timerId = btn.dataset.timerId;
      const timerIdx = localCustomTimers.findIndex(t => t.id === timerId);
      if (timerIdx === -1) return;

      if (action === 'delete-timer') {
        if (!pendingTimerDeleteConfirm.has(timerId)) {
          const timeoutId = setTimeout(() => {
            pendingTimerDeleteConfirm.delete(timerId);
            renderCustomTimersList();
          }, 4000);
          pendingTimerDeleteConfirm.set(timerId, timeoutId);
          renderCustomTimersList();
          return;
        }
        clearTimeout(pendingTimerDeleteConfirm.get(timerId));
        pendingTimerDeleteConfirm.delete(timerId);
        const removed = localCustomTimers.splice(timerIdx, 1)[0];
        expandedCustomTimerIds.delete(timerId);
        renderCustomTimersList();
        renderAnnounceList();
        renderPlanLimitBanners();
        persistCustomTimers(true);
        showToast('info', `Tajmer "${removed.name}" je obrisan.`);
        return;
      }

      if (action === 'add-message') {
        addMessageToCustomTimer(timerId);
        return;
      }

      if (action === 'delete-message') {
        const msgIdx = Number.parseInt(btn.dataset.msgIndex, 10);
        const timer = localCustomTimers[timerIdx];
        if (!Number.isInteger(msgIdx) || msgIdx < 0 || msgIdx >= timer.messages.length) return;
        timer.messages.splice(msgIdx, 1);
        renderCustomTimersList();
        renderAnnounceList();
        renderPlanLimitBanners();
        persistCustomTimers(true);
        showToast('info', `Poruka uklonjena iz tajmera "${timer.name}".`);
      }
    });

    listEl.addEventListener('change', (e) => {
      const target = e.target;
      if (!(target instanceof HTMLInputElement)) return;
      const timerId = target.dataset.timerId;
      if (!timerId) return;
      const timer = localCustomTimers.find(t => t.id === timerId);
      if (!timer) return;

      if (target.dataset.timerAction === 'toggle-enabled') {
        timer.enabled = target.checked;
        renderCustomTimersList();
        persistCustomTimers(true);
        showToast(timer.enabled ? 'success' : 'info', `Tajmer "${timer.name}" je ${timer.enabled ? 'aktiviran' : 'pauziran'}.`);
        return;
      }

      const field = target.dataset.timerField;
      if (!field) return;

      if (field === 'time_enabled') {
        timer.time_enabled = target.checked;
        renderCustomTimersList();
        persistCustomTimers(true);
      } else if (field === 'msg_enabled') {
        timer.msg_enabled = target.checked;
        renderCustomTimersList();
        persistCustomTimers(true);
      } else if (field === 'interval_min_mins') {
        timer.interval_min_mins = clampTimerInt(target.value, 1, 1440, 5);
        if (timer.interval_max_mins < timer.interval_min_mins) {
          timer.interval_max_mins = timer.interval_min_mins;
          const maxInput = document.getElementById(`timerMax_${timerId}`);
          if (maxInput) maxInput.value = String(timer.interval_max_mins);
        }
        target.value = String(timer.interval_min_mins);
        const pill = listEl.querySelector(`[data-timer-schedule-pill="${CSS.escape(timerId)}"]`);
        if (pill) pill.textContent = formatTimerScheduleLabel(timer);
        const hint = listEl.querySelector(`[data-timer-interval-hint="${CSS.escape(timerId)}"]`);
        if (hint) hint.textContent = formatTimerIntervalHint(timer);
        scheduleCustomTimersSave('Interval tajmera automatski sačuvan!');
      } else if (field === 'interval_max_mins') {
        const clampedMax = clampTimerInt(target.value, 1, 1440, timer.interval_min_mins);
        timer.interval_max_mins = Math.max(timer.interval_min_mins, clampedMax);
        target.value = String(timer.interval_max_mins);
        const pill = listEl.querySelector(`[data-timer-schedule-pill="${CSS.escape(timerId)}"]`);
        if (pill) pill.textContent = formatTimerScheduleLabel(timer);
        const hint = listEl.querySelector(`[data-timer-interval-hint="${CSS.escape(timerId)}"]`);
        if (hint) hint.textContent = formatTimerIntervalHint(timer);
        scheduleCustomTimersSave('Interval tajmera automatski sačuvan!');
      } else if (field === 'message_threshold') {
        timer.message_threshold = clampTimerInt(target.value, 1, 1000, 10);
        target.value = String(timer.message_threshold);
        const pill = listEl.querySelector(`[data-timer-schedule-pill="${CSS.escape(timerId)}"]`);
        if (pill) pill.textContent = formatTimerScheduleLabel(timer);
        scheduleCustomTimersSave('Pravilo broja poruka automatski sačuvano!');
      } else if (field === 'name') {
        const trimmed = target.value.trim().slice(0, 60);
        if (!trimmed) {
          target.value = timer.name;
          showToast('error', 'Naziv tajmera ne može biti prazan.');
          return;
        }
        timer.name = trimmed;
        target.value = trimmed;
        const nameDisplay = listEl.querySelector(`[data-timer-name-display="${CSS.escape(timerId)}"]`);
        if (nameDisplay) nameDisplay.textContent = trimmed;
        scheduleCustomTimersSave('Naziv tajmera sačuvan!');
      }
    });

    listEl.addEventListener('input', (e) => {
      const target = e.target;
      if (!(target instanceof HTMLInputElement)) return;

      const msgTimerId = target.dataset.timerNewMsg;
      if (msgTimerId) {
        const countEl = document.getElementById(`timerNewMsgCount_${msgTimerId}`);
        const errEl = document.getElementById(`timerNewMsgErr_${msgTimerId}`);
        if (countEl) countEl.textContent = `${target.value.length} / 500`;
        if (errEl) {
          errEl.hidden = true;
          errEl.textContent = '';
        }
        target.removeAttribute('aria-invalid');
        return;
      }

      const timerId = target.dataset.timerId;
      const field = target.dataset.timerField;
      if (!timerId || !field) return;
      const timer = localCustomTimers.find(t => t.id === timerId);
      if (!timer) return;

      if (field === 'name') {
        const trimmed = target.value.trim().slice(0, 60);
        if (trimmed) {
          timer.name = trimmed;
          const nameDisplay = listEl.querySelector(`[data-timer-name-display="${CSS.escape(timerId)}"]`);
          if (nameDisplay) nameDisplay.textContent = trimmed;
          scheduleCustomTimersSave();
        }
      }
    });

    listEl.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.isComposing) return;
      const target = e.target;
      if (!(target instanceof HTMLInputElement)) return;
      const msgTimerId = target.dataset.timerNewMsg;
      if (!msgTimerId) return;
      e.preventDefault();
      addMessageToCustomTimer(msgTimerId);
    });
  }
}

async function loadBotStatus() {
  if (!activeChannel) return;
  const { data } = await sb.from('bot_config')
    .select('bot_active')
    .eq('user_id', getChannelOwnerId())
    .eq('channel_id', activeChannel.id)
    .maybeSingle();
  if (data) updateBotStatusUI(data.bot_active || false);
}

function updateBotStatusUI(active) {
  const isActive = Boolean(active && active !== 'false' && active !== 'off');
  window.currentBotActiveState = isActive;
  const label = document.getElementById('botToggleLabel');
  const toggle = document.getElementById('botActiveToggle');
  const toggleLabel = toggle?.parentElement;

  if (label) {
    label.innerHTML = `<span id="botToggleDot" style="width: 7px; height: 7px; border-radius: 50%; background: ${isActive ? '#53FC18' : '#EF4444'}; box-shadow: 0 0 8px ${isActive ? '#53FC18' : '#EF4444'}; display: inline-block; margin-right: 6px;"></span> Bot: ${isActive ? 'ON' : 'OFF'}`;
    label.style.color = isActive ? '#53FC18' : '#94A3B8';
    label.className = isActive ? 'bot-toggle-label bot-on' : 'bot-toggle-label bot-off';
  }
  if (toggle && toggle.checked !== isActive) { toggle.checked = isActive; }
  if (toggleLabel) { toggleLabel.setAttribute('aria-checked', isActive); }

  // Control Center updates
  const ctrlStatusLabel = document.getElementById('ctrlBotStatusLabel');
  const ctrlStatus = document.getElementById('ctrlBotStatus');
  const ctrlBtn = document.getElementById('ctrlBotToggleBtn');

  const rawBotName = currentChannelConfig?.custom_bot_name;
  const botNameStr = rawBotName ? (rawBotName.startsWith('@') ? rawBotName : `@${rawBotName}`) : '@KickotBot';

  if (ctrlStatusLabel) {
    ctrlStatusLabel.textContent = `Status bota ${botNameStr}`;
  }

  if (ctrlStatus) {
    ctrlStatus.innerHTML = isActive
      ? '<span style="color: #53FC18; font-weight: bold; display: flex; align-items: center; gap: 6px;"><span class="status-dot status-on" style="display:inline-block; width:8px; height:8px; border-radius:50%; background:#53FC18; box-shadow:0 0 8px #53FC18;"></span> Bot je Pokrenut</span>'
      : '<span style="color: var(--text-muted); font-weight: bold; display: flex; align-items: center; gap: 6px;"><span class="status-dot status-off" style="display:inline-block; width:8px; height:8px; border-radius:50%; background:#EF4444; box-shadow:0 0 8px #EF4444;"></span> Bot je Zaustavljen</span>';
  }
  if (ctrlBtn) {
    ctrlBtn.textContent = isActive ? 'Zaustavi bota' : 'Pokreni bota';
    ctrlBtn.className = isActive ? 'btn btn-sm btn-danger kx-48' : 'btn btn-primary btn-sm kx-48';
  }
}

function toggleBotActiveFromCtrl() {
  const ctrlBtn = document.getElementById('ctrlBotToggleBtn');
  if (ctrlBtn) ctrlBtn.blur();

  const toggle = document.getElementById('botActiveToggle');
  if (toggle) {
    toggle.checked = !toggle.checked;
    toggleBotActive();
  } else {
    const nextState = !Boolean(window.currentBotActiveState);
    updateBotStatusUI(nextState);
    saveBotActiveToDb(nextState);
  }
}

function testBotConnection() {
  if (!activeChannel) {
    showToast('error', 'Nije izabran nijedan kanal za testiranje.');
    return;
  }

  showToast('info', 'Testiram vezu i šaljem ping u chat...');

  const kickApiBase = getBotApiBase();
  const targetUrl = `${kickApiBase}/api/kick/test-ping`;
  const isLocalhost = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';

  let fetchPromise;
  if (isLocalhost) {
    const secret = localStorage.getItem('internal_api_secret') || '';
    const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
    if (secret) headers['x-internal-token'] = secret;
    fetchPromise = fetch(targetUrl, {
      method: 'POST',
      headers: headers,
      body: new URLSearchParams({ chatroom_id: activeChannel.id }).toString()
    });
  } else {
    fetchPromise = fetch(`/.netlify/functions/api-proxy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetUrl,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ chatroom_id: activeChannel.id }).toString()
      })
    });
  }

  fetchPromise
    .then(async (res) => {
      if (res.ok) {
        showToast('success', `Uspešno testirano! Ping poruka poslata u @${activeChannel.username} chat.`);
      } else {
        const err = await res.json().catch(() => ({ error: `Neuspešan HTTP zahtev (Status ${res.status})` }));
        showToast('error', `Greška pri slanju pinga: ${err.detail || err.error || 'Neuspešan HTTP zahtev'}`);
      }
    })
    .catch((err) => {
      showToast('error', `Nije moguće kontaktirati bot server: ${err.message}`);
    });
}

function addLocalLog(type, message) {
  const feed = document.getElementById('botLiveFeed');
  if (!feed) return;

  const vreme = new Date().toLocaleTimeString('sr-RS', { hour12: false });
  let badgeColor = 'var(--text-muted)';
  if (type === 'ERR') badgeColor = '#EF4444';
  else if (type === 'WARN') badgeColor = '#F59E0B';
  else if (type === 'INFO') badgeColor = '#3B82F6';
  else if (type === 'BOT') badgeColor = 'var(--kick-green)';
  else if (type === 'CHAT') badgeColor = '#10B981';

  // Obriši praznu poruku ako postoji
  if (feed.innerText.includes('Čekam prve aktivnosti...')) {
    feed.innerHTML = '';
  }

  const logDiv = document.createElement('div');
  logDiv.className = 'log-item';
  logDiv.style = 'display: flex; gap: 8px; align-items: flex-start; text-align: left; font-family: monospace; font-size: 0.78rem; padding: 4px 8px; border-bottom: 1px solid rgba(255,255,255,0.02); line-height: 1.4; width: 100%; box-sizing: border-box;';
  logDiv.innerHTML = `
    <span style="color: var(--text-muted); flex-shrink: 0;">[${vreme}]</span>
    <span style="color: ${badgeColor}; font-weight: bold; flex-shrink: 0;">[${type}]</span>
    <span style="color: #E2E8F0; word-break: break-all; flex-grow: 1;">${escapeHtml(message)}</span>
  `;
  const wasAtBottom = (feed.scrollHeight - feed.clientHeight - feed.scrollTop) < 50;
  feed.appendChild(logDiv);
  if (wasAtBottom) {
    feed.scrollTop = feed.scrollHeight;
  }
}

async function toggleBotActive() {
  if (!activeChannel) return;
  const toggle = document.getElementById('botActiveToggle');
  const active = toggle ? toggle.checked : !Boolean(window.currentBotActiveState);
  updateBotStatusUI(active);
  await saveBotActiveToDb(active);
}

async function saveBotActiveToDb(active) {
  if (!activeChannel) return;

  // Track bot action
  if (window.KickALLDataLayer) {
    if (active) {
      window.KickALLDataLayer.trackBotActivation({
        channel_name: activeChannel.username,
        channel_id: activeChannel.id
      });
    } else {
      window.KickALLDataLayer.trackBotDeactivation({
        channel_name: activeChannel.username,
        channel_id: activeChannel.id
      });
    }
  }

  const { error } = await sb.from('bot_config')
    .upsert({
      user_id: getChannelOwnerId(),
      channel_id: activeChannel.id,
      channel_name: activeChannel.username,
      bot_active: active,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'channel_id' });

  if (error) {
    showToast('error', 'Greška pri promeni statusa');
    const toggle = document.getElementById('botActiveToggle');
    if (toggle) toggle.checked = !active;
    updateBotStatusUI(!active);

    // Track bot action failure
    if (window.KickALLDataLayer) {
      window.KickALLDataLayer.trackError('bot_toggle_error', {
        action: active ? 'bot_start' : 'bot_stop',
        channel_name: activeChannel.username,
        error_message: error?.message || 'Unknown error'
      });
    }
  } else {
    showToast(active ? 'success' : 'info', `Bot je ${active ? 'pokrenut' : 'zaustavljen'}`);
    addLocalLog('INFO', active ? 'Korisnik je pokrenuo bota' : 'Korisnik je zaustavio bota');
    notifyBotToReload();

    // Track bot action success
    if (window.KickALLAnalytics) {
      window.KickALLAnalytics.trackBotAction(
        active ? 'bot_start' : 'bot_stop',
        active ? 'active' : 'inactive',
        'success'
      );
    }
  }
}

async function loadChannelLiveStatus() {
  if (!activeChannel) return;

  // Clear any existing polling interval
  if (liveStatusInterval) {
    clearInterval(liveStatusInterval);
    liveStatusInterval = null;
  }

  // Fetch once immediately
  await fetchKickLiveStatus();

  // Then poll every 60 seconds
  liveStatusInterval = setInterval(fetchKickLiveStatus, 60000);
}

async function fetchKickLiveStatus() {
  if (!activeChannel) return;

  const isLocalhost = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
  if (isLocalhost) {
    try {
      const { data } = await sb.from('channels').select('is_active').eq('id', activeChannel.id).maybeSingle();
      updateLiveStatusUI(data ? !!data.is_active : false);
    } catch (_) { console.debug('[Kickot] Handled non-critical error:', _); }
    return;
  }

  // U dev okruženju (npr. port 5500) bez pokrenutog lokalnog bot servera, odmah proveri Supabase bazu
  // kako pretraživač ne bi izbacivao CORS greške zbog sporih/nepouzdanih javnih proxy servisa (allorigins/corsproxy)
  if (isDevWithoutBot) {
    try {
      const { data } = await sb.from('channels')
        .select('is_active')
        .eq('id', activeChannel.id)
        .maybeSingle();
      updateLiveStatusUI(data ? !!data.is_active : false);
    } catch (_) { console.debug('[Kickot] Handled non-critical error:', _); }
    return;
  }
}

function updateLiveStatusUI(isLive) {
  // Update the sidebar channel status indicator
  const statusDot = document.getElementById('statusDot');
  const statusText = document.getElementById('statusText');

  if (statusDot) {
    statusDot.className = isLive ? 'status-dot status-on' : 'status-dot status-off';
  }
  if (statusText) {
    statusText.textContent = isLive ? 'Live' : 'Offline';
    statusText.style.color = isLive ? 'var(--kick-green)' : 'var(--text-muted)';
  }
}


function setupRealtimeChannels() {
  if (realtimeSub) sb.removeChannel(realtimeSub);
  if (realtimeMarriagesSub) sb.removeChannel(realtimeMarriagesSub);
  if (realtimeMinigamesSub) sb.removeChannel(realtimeMinigamesSub);
  if (realtimeRankingSub) sb.removeChannel(realtimeRankingSub);
  if (realtimeModerationSub) sb.removeChannel(realtimeModerationSub);
  if (realtimeNotifSub) sb.removeChannel(realtimeNotifSub);
  if (realtimeChangelogSub) sb.removeChannel(realtimeChangelogSub);
  if (realtimeSongRequestSub) sb.removeChannel(realtimeSongRequestSub);

  realtimeNotifSub = sb.channel('public:notifications_sub')
    .on('postgres_changes', {
      event: '*',
      schema: 'public',
      table: 'notifications'
    }, () => {
      loadNotifications();
    })
    .subscribe();

  realtimeChangelogSub = sb.channel('public:changelog_sub')
    .on('postgres_changes', {
      event: '*',
      schema: 'public',
      table: 'changelog'
    }, () => {
      loadChangelogs();
    })
    .subscribe();

  if (!activeChannel) return;

  realtimeSub = sb.channel('public:channels')
    .on('postgres_changes', {
      event: 'UPDATE',
      schema: 'public',
      table: 'channels',
      filter: `id=eq.${activeChannel.id}`
    }, payload => {
      if (payload.new) {
        updateLiveStatusUI(!!payload.new.is_active);
      }
    })
    .subscribe();

  realtimeMarriagesSub = sb.channel('public:love_and_marriages_sub')
    .on('postgres_changes', {
      event: '*',
      schema: 'public',
      table: 'love_and_marriages',
      filter: `channel_id=eq.${activeChannel.id}`
    }, () => {
      loadMarriages();
      loadLoveStatuses();
    })
    .subscribe();

  realtimeMinigamesSub = sb.channel('public:mini_games_sub')
    .on('postgres_changes', {
      event: '*',
      schema: 'public',
      table: 'mini_games',
      filter: `channel_id=eq.${activeChannel.id}`
    }, () => {
      loadMinigamesConfig();
    })
    .subscribe();

  realtimeRankingSub = sb.channel('public:ranking_sub')
    .on('postgres_changes', {
      event: '*',
      schema: 'public',
      table: 'ranking',
      filter: `channel_id=eq.${activeChannel.id}`
    }, () => {
      loadBotConfig();
    })
    .subscribe();

  realtimeModerationSub = sb.channel('public:moderation_sub')
    .on('postgres_changes', {
      event: '*',
      schema: 'public',
      table: 'moderation',
      filter: `channel_id=eq.${activeChannel.id}`
    }, () => {
      loadBotConfig();
    })
    .subscribe();
  setupRealtimeSongQueueSubscription(activeChannel.id);
}

// ═══════════════════════════════════════════════════════════
// COMMANDS CRUD
// ═══════════════════════════════════════════════════════════
function openNewCmdModal() {
  const limits = getPlanLimits();
  const customCmdsCount = allCommands.filter(c => !c.is_default && !(c.id && c.id.startsWith('builtin-'))).length;
  if (customCmdsCount >= limits.maxCustomCommands) {
    showToast('warning', `Dostignut je limit od ${limits.maxCustomCommands} komandi za tvoj ${limits.name} paket! Nadogradi za više komandi.`);
    openUpgradeModal('commands');
    return;
  }

  editingCmdId = null;
  const notice = document.getElementById('builtinCmdNotice');
  if (notice) notice.style.display = 'none';

  document.getElementById('cmdModalTitle').textContent = 'Nova komanda';
  document.getElementById('cmdName').value = '';
  document.getElementById('cmdName').disabled = false;
  document.getElementById('cmdResponse').value = '';
  document.getElementById('cmdResponse').disabled = false;

  const responseGroup = document.getElementById('cmdResponse').closest('.form-group');
  if (responseGroup) responseGroup.style.display = 'block';

  const nameHint = document.getElementById('cmdNameHint');
  if (nameHint) nameHint.style.display = 'block';

  document.getElementById('cmdCooldown').value = '5000';
  document.getElementById('cmdMinRank').value = 'everyone';
  document.getElementById('cmdEnabled').checked = true;
  document.getElementById('cmdCharCount').textContent = '0';
  document.getElementById('cmdModalError').style.display = 'none';
  const nameErrEl = document.getElementById('cmdNameError');
  if (nameErrEl) { nameErrEl.style.display = 'none'; nameErrEl.textContent = ''; }
  const respErrEl = document.getElementById('cmdResponseError');
  if (respErrEl) { respErrEl.style.display = 'none'; respErrEl.textContent = ''; }
  document.getElementById('cmdName').style.borderColor = '';
  document.getElementById('cmdResponse').style.borderColor = '';
  document.getElementById('saveCmdBtn').textContent = 'Sačuvaj';

  updateModalPreview();
  updateCooldownLabel();
  openModal('cmdModal');
}

function editCommand(id) {
  const cmd = allCommands.find(c => c.id === id);
  if (!cmd) return;

  editingCmdId = id;
  const isBuiltin = id.startsWith('builtin-') || !!cmd.is_default;

  const notice = document.getElementById('builtinCmdNotice');
  if (notice) notice.style.display = isBuiltin ? 'block' : 'none';

  if (cmd.is_default) {
    document.getElementById('cmdModalTitle').textContent = 'Izmeni ugrađenu komandu';
    document.getElementById('cmdName').disabled = true;
    document.getElementById('cmdName').style.opacity = '0.5';
    document.getElementById('cmdName').style.cursor = 'not-allowed';
  } else {
    document.getElementById('cmdModalTitle').textContent = 'Izmeni komandu';
    document.getElementById('cmdName').disabled = false;
    document.getElementById('cmdName').style.opacity = '1';
    document.getElementById('cmdName').style.cursor = 'text';
  }

  const nameHint = document.getElementById('cmdNameHint');
  if (nameHint) nameHint.style.display = isBuiltin ? 'none' : 'block';

  document.getElementById('cmdName').value = cmd.command;
  document.getElementById('cmdName').disabled = isBuiltin;
  document.getElementById('cmdResponse').value = cmd.response;
  document.getElementById('cmdResponse').disabled = isBuiltin;

  const responseGroup = document.getElementById('cmdResponse').closest('.form-group');
  if (isBuiltin) {
    if (responseGroup) responseGroup.style.display = 'none';
  } else {
    if (responseGroup) responseGroup.style.display = 'block';
  }

  document.getElementById('cmdCooldown').value = cmd.cooldown;
  document.getElementById('cmdMinRank').value = cmd.min_rank || 'everyone';
  document.getElementById('cmdEnabled').checked = cmd.enabled;
  document.getElementById('cmdCharCount').textContent = cmd.response.length;
  document.getElementById('cmdModalError').style.display = 'none';
  const nameErrEl = document.getElementById('cmdNameError');
  if (nameErrEl) { nameErrEl.style.display = 'none'; nameErrEl.textContent = ''; }
  const respErrEl = document.getElementById('cmdResponseError');
  if (respErrEl) { respErrEl.style.display = 'none'; respErrEl.textContent = ''; }
  document.getElementById('cmdName').style.borderColor = '';
  document.getElementById('cmdResponse').style.borderColor = '';
  document.getElementById('saveCmdBtn').textContent = 'Sačuvaj izmene';

  updateModalPreview();
  updateCooldownLabel();
  openModal('cmdModal');
}

function updateModalPreview() {
  const response = document.getElementById('cmdResponse').value;
  const charCountEl = document.getElementById('cmdCharCount');
  if (charCountEl) {
    charCountEl.textContent = response.length;
    if (response.length > 500) {
      charCountEl.style.color = '#EF4444';
    } else {
      charCountEl.style.color = 'var(--text-muted)';
    }
  }

  const rawCommand = document.getElementById('cmdName').value.trim();

  const firstAlias = rawCommand.split(',')[0].trim().replace(/^!/, '').toLowerCase();
  const triggerDisplay = firstAlias ? `!${firstAlias}` : '!komanda';
  const previewTriggerTextEl = document.getElementById('previewTriggerText');
  if (previewTriggerTextEl) previewTriggerTextEl.textContent = triggerDisplay;

  const responseDisplay = response.trim() || 'Bot će poslati ovaj tekst kada neko ukuca komandu...';
  const previewBotResponseTextEl = document.getElementById('previewBotResponseText');
  if (previewBotResponseTextEl) previewBotResponseTextEl.textContent = responseDisplay;

  const isBuiltin = editingCmdId && (editingCmdId.startsWith('builtin-') || allCommands.find(c => c.id === editingCmdId)?.is_default);
  const nameInput = document.getElementById('cmdName');
  const responseInput = document.getElementById('cmdResponse');
  const nameErrEl = document.getElementById('cmdNameError');
  const responseErrEl = document.getElementById('cmdResponseError');
  const globalErrEl = document.getElementById('cmdModalError');
  const saveBtn = document.getElementById('saveCmdBtn');

  let nameError = null;
  let responseError = null;

  // Provera naziva komande (samo ako je unet tekst ili ako se proverava)
  if (rawCommand && !isBuiltin) {
    const inputAliases = rawCommand.split(',').map(c => c.trim().replace(/^!/, '').toLowerCase()).filter(Boolean);
    if (inputAliases.length === 0) {
      nameError = 'Unesi bar jedan validan naziv komande.';
    } else {
      const builtinMap = getAllBuiltinAliasesMap();
      let foundBuiltin = null;
      let foundCustom = null;

      for (const a of inputAliases) {
        if (builtinMap.has(a)) {
          foundBuiltin = { alias: a, builtin: builtinMap.get(a) };
          break;
        }
      }

      if (foundBuiltin) {
        const bMain = foundBuiltin.builtin.command.split(',')[0].trim().split(/\s+/)[0];
        nameError = `Komanda "!${foundBuiltin.alias}" je već ugrađena fabrička komanda ("!${bMain}").`;
      } else {
        const otherCustoms = allCommands.filter(c => c.id !== editingCmdId && !c.is_default && !(c.id && c.id.startsWith('builtin-')));
        for (const other of otherCustoms) {
          const otherAliases = other.command.split(',').map(c => c.trim().replace(/^!/, '').toLowerCase()).filter(Boolean);
          const dup = inputAliases.find(a => otherAliases.includes(a));
          if (dup) {
            foundCustom = dup;
            break;
          }
        }
        if (foundCustom) {
          nameError = `Komanda "!${foundCustom}" već postoji među tvojim komandama.`;
        }
      }
    }
  }

  // Provera odgovora (samo ako je unet predugačak tekst)
  if (response && !isBuiltin && response.length > 500) {
    responseError = 'Odgovor ne sme biti duži od 500 karaktera.';
  }

  // Prikaz greške tačno ISPOD inputa za komandu
  if (nameErrEl) {
    if (nameError) {
      nameErrEl.textContent = nameError;
      nameErrEl.style.display = 'block';
    } else {
      nameErrEl.textContent = '';
      nameErrEl.style.display = 'none';
    }
  }
  if (nameInput) {
    nameInput.style.borderColor = nameError ? '#EF4444' : '';
  }

  // Prikaz greške tačno ISPOD textarea za odgovor
  if (responseErrEl) {
    if (responseError) {
      responseErrEl.textContent = responseError;
      responseErrEl.style.display = 'block';
    } else {
      responseErrEl.textContent = '';
      responseErrEl.style.display = 'none';
    }
  }
  if (responseInput && !isBuiltin) {
    responseInput.style.borderColor = responseError ? '#EF4444' : '';
  }

  // Ukloni staru globalnu grešku da ne duplira poruke
  if (globalErrEl) {
    globalErrEl.style.display = 'none';
    globalErrEl.textContent = '';
  }

  // Dugme Sačuvaj se zaključava samo ako ima eksplicitne greške ili ako su polja prazna, ali bez crvenila
  const isFormIncomplete = (!rawCommand || (!isBuiltin && !response));
  const hasValidationErrors = !!(nameError || responseError);

  if (saveBtn) {
    if (hasValidationErrors || isFormIncomplete) {
      saveBtn.disabled = true;
      saveBtn.style.opacity = '0.5';
      saveBtn.style.cursor = 'not-allowed';
      saveBtn.title = nameError || responseError || 'Popuni sva obavezna polja';
    } else {
      saveBtn.disabled = false;
      saveBtn.style.opacity = '1';
      saveBtn.style.cursor = 'pointer';
      saveBtn.title = '';
    }
  }
}

function updateCooldownLabel() {
  const val = parseInt(document.getElementById('cmdCooldown').value);
  const labelEl = document.getElementById('cooldownSecondsLabel');
  if (!labelEl) return;

  if (isNaN(val) || val < 0) {
    labelEl.textContent = '0 sekundi cooldown-a';
    return;
  }
  if (val === 0) {
    labelEl.textContent = 'Bez cooldown-a';
    return;
  }
  const seconds = (val / 1000).toFixed(1);
  const secondsStr = seconds.endsWith('.0') ? seconds.slice(0, -2) : seconds;
  labelEl.textContent = `${secondsStr} sekundi cooldown-a`;
}

async function saveCommand() {
  const limits = getPlanLimits();
  const isBuiltin = editingCmdId && (editingCmdId.startsWith('builtin-') || allCommands.find(c => c.id === editingCmdId)?.is_default);
  const existsInDb = editingCmdId && !editingCmdId.startsWith('builtin-');

  if (!existsInDb && !isBuiltin) {
    const customCmdsCount = allCommands.filter(c => !c.is_default && !(c.id && c.id.startsWith('builtin-'))).length;
    if (customCmdsCount >= limits.maxCustomCommands) {
      const errEl = document.getElementById('cmdModalError');
      if (errEl) {
        errEl.textContent = `Dostignut je limit od ${limits.maxCustomCommands} prilagođenih komandi za tvoj ${limits.name} paket. Nadogradi na PRO ili ELITE paket!`;
        errEl.style.display = 'block';
      }
      showToast('warning', `Dostignut je limit komandi (${limits.maxCustomCommands}) za ${limits.name} paket!`);
      openUpgradeModal('commands');
      return;
    }
  }

  const rawCommand = document.getElementById('cmdName').value.trim();
  // Za builtin komande, textarea je disabled pa je value prazan — koristimo originalnu vrijednost iz allCommands
  const cmdObj = editingCmdId ? allCommands.find(c => c.id === editingCmdId) : null;
  const response = isBuiltin
    ? (cmdObj?.response || '')
    : document.getElementById('cmdResponse').value.trim();
  const cooldown = parseInt(document.getElementById('cmdCooldown').value) || 5000;
  const enabled = document.getElementById('cmdEnabled').checked;
  const minRank = document.getElementById('cmdMinRank').value;
  const nameErrEl = document.getElementById('cmdNameError');
  const respErrEl = document.getElementById('cmdResponseError');
  const nameInput = document.getElementById('cmdName');
  const respInput = document.getElementById('cmdResponse');
  const errEl = document.getElementById('cmdModalError');
  if (errEl) { errEl.style.display = 'none'; errEl.textContent = ''; }
  if (nameErrEl) { nameErrEl.style.display = 'none'; nameErrEl.textContent = ''; }
  if (respErrEl) { respErrEl.style.display = 'none'; respErrEl.textContent = ''; }
  if (nameInput) nameInput.style.borderColor = '';
  if (respInput) respInput.style.borderColor = '';

  if (!rawCommand) {
    const msg = 'Unesi naziv komande.';
    if (nameErrEl) { nameErrEl.textContent = msg; nameErrEl.style.display = 'block'; }
    if (nameInput) nameInput.style.borderColor = '#EF4444';
    showToast('warning', msg, 'alert');
    return;
  }
  if (!isBuiltin && !response) {
    const msg = 'Unesi odgovor bota.';
    if (respErrEl) { respErrEl.textContent = msg; respErrEl.style.display = 'block'; }
    if (respInput) respInput.style.borderColor = '#EF4444';
    showToast('warning', msg, 'alert');
    return;
  }
  if (!isBuiltin && response.length > 500) {
    const msg = 'Odgovor ne sme biti duži od 500 karaktera.';
    if (respErrEl) { respErrEl.textContent = msg; respErrEl.style.display = 'block'; }
    if (respInput) respInput.style.borderColor = '#EF4444';
    showToast('warning', msg, 'alert');
    return;
  }

  // Za builtin komande cmdName polje je disabled i i dalje sadrži prikazani tekst sa
  // placeholder-ima (npr. "pin [tekst]") — mora se očistiti na isti način kao u toggleCommand,
  // inače bot nikad ne prepozna override za rang/cooldown/status u custom_commands tabeli.
  const enteredAliases = isBuiltin
    ? extractBuiltinAliasKeys(rawCommand).split(',').map(c => c.trim()).filter(Boolean)
    : rawCommand.split(',')
      .map(c => c.trim().replace(/^!/, '').toLowerCase())
      .filter(Boolean);

  if (enteredAliases.length === 0) {
    const msg = 'Unesi bar jedan validan alias (npr. instagram, ig).';
    if (nameErrEl) { nameErrEl.textContent = msg; nameErrEl.style.display = 'block'; }
    if (nameInput) nameInput.style.borderColor = '#EF4444';
    showToast('warning', msg, 'alert');
    return;
  }

  // Ako se kreira ili menja obična (custom) komanda, ne sme se poklapati sa UGRAĐENIM fabričkim komandama
  if (!isBuiltin) {
    const builtinMap = getAllBuiltinAliasesMap();
    for (const alias of enteredAliases) {
      if (builtinMap.has(alias)) {
        const builtinObj = builtinMap.get(alias);
        const bName = builtinObj.command.split(',')[0].trim().split(/\s+/)[0];
        const msg = `Komanda "!${alias}" je već rezervisana ugrađena komanda ("!${bName}"). Možeš je uključiti ili podesiti u tabu "Ugrađene komande".`;
        if (nameErrEl) { nameErrEl.textContent = msg; nameErrEl.style.display = 'block'; }
        if (nameInput) nameInput.style.borderColor = '#EF4444';
        showToast('error', `Komanda "!${alias}" je već ugrađena fabrička komanda!`, 'alert');
        return;
      }
    }
  }

  const command = enteredAliases.join(', ');

  // Check duplicate za svaki uneti alias sa drugim prilagođenim komandama
  const otherCustomCmds = allCommands.filter(c => c.id !== editingCmdId && !c.is_default && !(c.id && c.id.startsWith('builtin-')));
  let conflictDuplicate = null;
  for (const other of otherCustomCmds) {
    const otherAliases = other.command.split(',').map(c => c.trim().replace(/^!/, '').toLowerCase()).filter(Boolean);
    const duplicate = enteredAliases.find(a => otherAliases.includes(a));
    if (duplicate) {
      conflictDuplicate = duplicate;
      break;
    }
  }

  if (conflictDuplicate) {
    const msg = `Komanda "!${conflictDuplicate}" već postoji među tvojim komandama.`;
    if (nameErrEl) { nameErrEl.textContent = msg; nameErrEl.style.display = 'block'; }
    if (nameInput) nameInput.style.borderColor = '#EF4444';
    showToast('warning', msg, 'alert');
    return;
  }

  if (!activeChannel) {
    const msg = 'Nema aktivnog kanala.';
    errEl.textContent = msg;
    errEl.style.display = 'block';
    showToast('error', msg, 'alert');
    return;
  }

  setLoading('saveCmdBtn', true);

  // UPDATE: saljemo samo mutable polja — user_id i channel_id su immutable
  const updatePayload = {
    command,
    response,
    cooldown,
    min_rank: minRank,
    enabled,
  };

  // INSERT: saljemo sve kolone ukljucujuci user_id i channel_id
  const insertPayload = {
    user_id: getChannelOwnerId(),
    channel_id: activeChannel.id,
    command,
    response,
    cooldown,
    min_rank: minRank,
    enabled,
    is_default: !!isBuiltin,
    created_at: new Date().toISOString()
  };

  try {
    let error;
    if (existsInDb) {
      ({ error } = await getSbPanels().from('custom_commands').update(updatePayload).eq('id', editingCmdId));
    } else {
      ({ error } = await getSbPanels().from('custom_commands').insert(insertPayload));
    }

    if (error) {
      const msg = 'Greška pri čuvanju komande u bazi. Pokušaj ponovo.';
      errEl.textContent = msg;
      errEl.style.display = 'block';
      showToast('error', msg, 'error');
      return;
    }

    showToast('success', editingCmdId ? 'Komanda uspešno izmenjena' : 'Komanda uspešno kreirana!', 'check');
    notifyBotToReload();
    closeModal('cmdModal');
    await loadCommands();
  } catch (err) {
    const msg = 'Mrežna greška pri čuvanju komande. Proveri internet vezu.';
    errEl.textContent = msg;
    errEl.style.display = 'block';
    showToast('error', msg, 'error');
  } finally {
    setLoading('saveCmdBtn', false);
  }
}

const _togglingCmds = new Set();

async function toggleCommand(id, currentEnabled, _isDefault) {
  if (_togglingCmds.has(id)) return;
  _togglingCmds.add(id);

  const targetToggle = document.querySelector(`input[onchange*="${id}"], button[onclick*="${id}"]`);
  if (targetToggle) targetToggle.disabled = true;

  try {
    if (id.startsWith('builtin-')) {
      const cmdObj = allCommands.find(c => c.id === id);
      if (!cmdObj) return;

      const payload = {
        user_id: getChannelOwnerId(),
        channel_id: activeChannel.id,
        command: extractBuiltinAliasKeys(cmdObj.command),
        response: cmdObj.response,
        cooldown: cmdObj.cooldown,
        min_rank: cmdObj.min_rank || 'everyone',
        enabled: !currentEnabled,
        is_default: true,
        updated_at: new Date().toISOString()
      };

      // Ako builtin vec postoji u DB (db_exists), radi UPDATE, inace INSERT
      let dbError;
      if (cmdObj.db_exists) {
        ({ error: dbError } = await sb.from('custom_commands')
          .update({ enabled: !currentEnabled, updated_at: new Date().toISOString() })
          .eq('id', id));
      } else {
        ({ error: dbError } = await sb.from('custom_commands').insert({
          ...payload,
          created_at: new Date().toISOString()
        }));
      }
      if (dbError) { showToast('error', 'Greška pri čuvanju ugrađene komande', 'error'); return; }
    } else {
      const { error } = await sb.from('custom_commands')
        .update({ enabled: !currentEnabled, updated_at: new Date().toISOString() })
        .eq('id', id);
      if (error) { showToast('error', 'Greška', 'error'); return; }
    }

    showToast('info', !currentEnabled ? 'Komanda je uključena' : 'Komanda je isključena', !currentEnabled ? 'check' : 'pause');
    notifyBotToReload();
    await loadCommands();
  } finally {
    _togglingCmds.delete(id);
    if (targetToggle) targetToggle.disabled = false;
  }
}

function deleteCommandConfirm(id, cmd) {
  confirmCallback = async () => {
    const { error } = await sb.from('custom_commands').delete().eq('id', id);
    if (error) { showToast('error', 'Greška pri brisanju', 'error'); return; }
    showToast('success', `${cmd} je obrisana`, 'trash');
    notifyBotToReload();
    await loadCommands();
  };

  const titleEl = document.getElementById('confirmModalTitle');
  if (titleEl) titleEl.textContent = 'Potvrdi brisanje komande';

  const confirmMsgEl = document.getElementById('confirmMsg');
  if (confirmMsgEl) {
    confirmMsgEl.innerHTML = `
      <div style="display: flex; flex-direction: column; gap: 14px; text-align: left;">
        <div style="font-size: 0.92rem; color: var(--text-main); font-weight: 600;">
          Da li sigurno želiš da obrišeš ovu komandu?
        </div>
        <div style="background: rgba(239, 68, 68, 0.08); border: 1px dashed rgba(239, 68, 68, 0.35); padding: 12px 16px; border-radius: var(--radius-md); font-family: var(--font-mono); font-weight: 700; color: #F87171; font-size: 1.05rem; word-break: break-all; display: flex; align-items: center; justify-content: space-between;">
          <span>${escapeHtml(cmd)}</span>
        </div>
        <div style="font-size: 0.8rem; color: var(--text-muted); line-height: 1.4; display: flex; align-items: flex-start; gap: 8px; background: rgba(255,255,255,0.02); padding: 10px 12px; border-radius: 6px; border: 1px solid rgba(255,255,255,0.05);">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#F59E0B" stroke-width="2.5" style="flex-shrink:0; margin-top: 1px;"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
          <span>Ova radnja je nepovratna. Komanda će biti trajno uklonjena sa bota.</span>
        </div>
      </div>
    `;
  }

  const confirmBtn = document.getElementById('confirmDeleteBtn');
  if (confirmBtn) {
    confirmBtn.style.whiteSpace = 'nowrap';
    confirmBtn.innerHTML = `
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
        <path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>
      </svg>
      Obriši komandu
    `;
  }

  document.getElementById('confirmDeleteBtn').onclick = () => { closeModal('confirmModal'); confirmCallback(); };
  openModal('confirmModal');
}

// ── Char counter for cmd response ──────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  const resp = document.getElementById('cmdResponse');
  if (resp) {
    resp.addEventListener('input', () => {
      document.getElementById('cmdCharCount').textContent = resp.value.length;
    });
  }
});



// ═══════════════════════════════════════════════════════════
// NAVIGATION
// ═══════════════════════════════════════════════════════════
const PANEL_NAMES = {
  overview: 'Overview',
  commands: 'Komande',
  'builtin-commands': 'Ugrađene komande',
  leaderboard: 'Leaderboard',
  watchtime: 'Watchtime',
  marriages: 'Ljubav i brakovi',
  minigames: 'Mini igre',
  songs: 'Song Request',
  'bot-interaction': 'Bot interakcija',
  'auto-announces': 'Automatske poruke',
  config: 'Bot Config',
  moderation: 'Moderacija',
  economy: 'Ranking sistem',
};

function updateBreadcrumbs(panelId) {
  const breadcrumb = document.getElementById('breadcrumb');
  if (!breadcrumb) return;

  let html = `<span>Kickot</span>`;

  if (panelId === 'overview') {
    html += `
      <span class="bc-sep">›</span>
      <span id="breadcrumbPage">Overview</span>
    `;
  } else if (panelId === 'leaderboard') {
    const subTypeLabel = activeLeaderboardType === 'chatters' ? 'Chatters' : activeLeaderboardType === 'watchtime' ? 'Watchtime' : activeLeaderboardType === 'ranking' ? 'Ranking' : 'Zajedno';
    html += `
      <span class="bc-sep">›</span>
      <span>Leaderboard</span>
      <span class="bc-sep">›</span>
      <span id="breadcrumbPage">${subTypeLabel}</span>
    `;
  } else {
    html += `
      <span class="bc-sep">›</span>
      <span id="breadcrumbPage">${PANEL_NAMES[panelId] || panelId}</span>
    `;
  }

  breadcrumb.innerHTML = html;
}

function loadEconomyPanelData() {
  switchEconomyTab(currentEconomyTab || 'config');
}

function switchPanel(panelId, resetTab = false) {
  const slugAliases = {
    'games': 'builtin-commands',
    'announces': 'auto-announces',
    'autoresponse': 'bot-interaction'
  };
  panelId = slugAliases[panelId] || panelId;

  // Prevent switching if already on this panel
  const currentPanel = document.querySelector('.panel.active');
  if (currentPanel && currentPanel.id === `panel-${panelId}`) return;

  const oldPanelId = currentPanel ? currentPanel.id.replace('panel-', '') : null;
  if (oldPanelId) {
    if (oldPanelId === 'overview' && typeof stopLiveActivityFeed === 'function') {
      stopLiveActivityFeed();
    }
    TimerRegistry.clearAllForPanel(oldPanelId);
  }
  TimerRegistry.setCurrentPanel(panelId);

  document.body.style.overflow = '';
  const mainContent = document.getElementById('mainContent');
  if (mainContent) mainContent.scrollTop = 0;

  sessionStorage.setItem('active-dashboard-panel-session', panelId);
  try {
    if (window.history && window.history.replaceState) {
      window.history.replaceState(null, '', `#${panelId}`);
    }
  } catch (e) { console.debug('[Kickot] Handled non-critical error:', e); }

  // Reset scroll for all panels
  document.querySelectorAll('.panel').forEach(p => {
    p.classList.remove('active');
    p.scrollTop = 0;
  });
  document.querySelectorAll('.nav-item').forEach(n => {
    n.classList.remove('active');
    n.removeAttribute('aria-current');
  });

  const panel = document.getElementById(`panel-${panelId}`);
  const navItem = document.querySelector(`[data-panel="${panelId}"]`);
  if (panel) {
    panel.classList.add('active');
    panel.style.overflow = 'visible';
    panel.style.height = 'auto';
  }
  if (navItem) {
    navItem.classList.add('active');
    navItem.setAttribute('aria-current', 'page');
  }

  updateBreadcrumbs(panelId);

  if (panelId === 'overview') {
    updateOverviewModulesUI();
    if (typeof refreshMiniPanels === 'function' && Array.isArray(allLeaderboard) && allLeaderboard.length > 0) {
      refreshMiniPanels(allLeaderboard);
    } else if (typeof loadLeaderboard === 'function') {
      loadLeaderboard();
    }
    if (typeof loadWatchtime === 'function') {
      loadWatchtime();
    }
    if (typeof loadCommands === 'function' && (!Array.isArray(allCommands) || allCommands.length === 0)) {
      loadCommands();
    }
    if (typeof loadMarriages === 'function' && (!Array.isArray(allMarriages) || allMarriages.length === 0)) {
      loadMarriages();
    }
    if (!liveFeedInterval && typeof startLiveActivityFeed === 'function') {
      startLiveActivityFeed();
    }
  }
  if (panelId === 'commands') {
    loadCommands();
    renderPlanLimitBanners();
  }
  if (panelId === 'builtin-commands') {
    loadCommands();
    renderBuiltinCommandsGrid();
  }
  if (panelId === 'leaderboard') {
    loadLeaderboard();
    loadWatchtime();
    renderPlanLimitBanners();
  }
  if (panelId === 'marriages') {
    loadMarriages();
    loadLoveStatuses();
    renderPlanLimitBanners();
  }
  if (panelId === 'bot-interaction') {
    loadBotConfig();
  }
  if (panelId === 'auto-announces') {
    loadBotConfig();
    renderPlanLimitBanners();
  }
  if (panelId === 'config') {
    loadBotConfig();
    renderPlanLimitBanners();
  }
  if (panelId === 'moderation') {
    loadBotConfig();
    renderPlanLimitBanners();
    applyPenaltySettingsRestrictions();
  }
  if (panelId === 'songs') {
    loadBotConfig();
    renderPlanLimitBanners();
  }
  if (panelId === 'economy') {
    loadBotConfig();
    const targetTab = resetTab ? 'config' : (currentEconomyTab || 'config');
    switchEconomyTab(targetTab);
  }
  if (panelId === 'minigames') {
    loadBotConfig();
    const targetTab = resetTab ? 'overview' : (currentMinigamesTab || 'overview');
    switchMinigamesTab(targetTab);
    loadMinigamesConfig(resetTab);
    renderPlanLimitBanners();
  }

  if (window.innerWidth < 768) {
    const sb = document.getElementById('sidebar');
    if (sb) sb.classList.remove('mobile-open');
    const toggleBtn = document.getElementById('sidebarToggleBtn') || document.querySelector('[aria-controls="sidebar"]');
    if (toggleBtn) toggleBtn.setAttribute('aria-expanded', 'false');
  }
}

// ── Mobile Overlay Home Navigation ────────────────────────
function goHome(e) {
  if (e && e.preventDefault) e.preventDefault();
  try {
    sessionStorage.setItem('from_kickot', 'true');
    localStorage.setItem('kick_origin_site', 'kickot');
  } catch (_) { console.debug('[Kickot] Handled non-critical error:', _); }
  window.location.href = '../index.html';
  return false;
}
window.goHome = goHome;

// ── Sidebar Toggle ─────────────────────────────────────────
function toggleSidebar() {
  const sidebar = document.getElementById('sidebar');
  if (!sidebar) return;
  if (window.innerWidth < 768) {
    const isOpen = sidebar.classList.toggle('mobile-open');
    const toggleBtn = document.getElementById('sidebarToggleBtn') || document.querySelector('[aria-controls="sidebar"]');
    if (toggleBtn) {
      toggleBtn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    }
  }
}

// ── Channel Menu ───────────────────────────────────────────
function toggleChannelMenu(e) {
  if (e) e.stopPropagation();
  const menu = document.getElementById('channelMenu');
  if (!menu) return;
  menu.classList.toggle('open');
}

document.addEventListener('click', e => {
  const sw = document.getElementById('channelSwitcher');
  if (sw && !sw.contains(e.target)) {
    document.getElementById('channelMenu')?.classList.remove('open');
  }
  const pill = document.getElementById('userPill');
  if (pill && !pill.contains(e.target)) {
    document.getElementById('userMenuSm')?.classList.remove('open');
  }
});

// ── User Menu ──────────────────────────────────────────────
function toggleUserMenu() {
  document.getElementById('userMenuSm').classList.toggle('open');
}
async function handleSignOut() {
  try {
    let userId = null;
    if (typeof sb !== 'undefined' && sb && sb.auth) {
      const { data } = await sb.auth.getSession();
      userId = data?.session?.user?.id;
    }

    if (userId) {
      notifyGlobalLogout(userId);
    }

    localStorage.removeItem('active-dashboard-panel');
    localStorage.removeItem('kick_access_token');
    localStorage.removeItem('kick_token_type');
    localStorage.removeItem('kick_session_active');
    localStorage.removeItem('kick_oauth_state');
    localStorage.removeItem('kick_code_verifier');
    sessionStorage.clear();

    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key && (key.startsWith('sb-') || key.includes('auth-token') || key.startsWith('kick_'))) {
        localStorage.removeItem(key);
      }
    }

    if (typeof sb !== 'undefined' && sb && sb.auth) {
      await Promise.race([
        sb.auth.signOut(),
        new Promise(resolve => setTimeout(resolve, 400))
      ]);
    }
  } catch (e) {
    // SignOut error
  } finally {
    window.location.replace(window.KickotConfig.paths.indexUrl);
  }
}

function notifyGlobalLogout(userId) {
  const domains = [
    'https://kickall.app',
    'https://kickall.netlify.app',
    'https://kickall.milanwebportal.com',
    'http://localhost:5500',
    'http://127.0.0.1:5500',
    window.location.origin
  ];

  domains.forEach(domain => {
    try {
      const iframe = document.querySelector(`iframe[src*="${domain}"]`);
      if (iframe && iframe.contentWindow) {
        iframe.contentWindow.postMessage({ type: 'GLOBAL_LOGOUT' }, domain);
      }
    } catch (e) {
      // Ignore cross-origin errors
    }
  });

  localStorage.setItem('kickbot_global_logout', Date.now().toString());

  if (userId) {
    const targetUrl = `${getBotApiBase()}/api/global-logout`;
    fetch(`/.netlify/functions/api-proxy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetUrl,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: userId })
      })
    }).catch(() => { });
  }
}

window.addEventListener('message', (event) => {
  // Bezbednosna provera: prihvati poruke samo od pouzdanih originа
  const allowedOrigins = ['https://kickall.app', 'https://kickall.netlify.app', 'https://kickall.milanwebportal.com', 'http://localhost:5500', 'http://127.0.0.1:5500'];
  if (!allowedOrigins.includes(event.origin)) return;

  if (event.data && event.data.type === 'GLOBAL_LOGOUT') {
    localStorage.clear();
    sessionStorage.clear();
    window.location.replace(window.KickotConfig.paths.indexUrl);
  }
});

window.addEventListener('storage', (event) => {
  if (event.key === 'kickbot_global_logout') {
    localStorage.clear();
    sessionStorage.clear();
    window.location.replace(window.KickotConfig.paths.indexUrl);
  }
});

async function checkServerLogoutStatus() {
  try {
    const apiBase = getBotApiBase();
    const isLocalhost = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
    if (isLocalhost && (apiBase.includes(':5500') || apiBase === window.location.origin) && localStorage.getItem('use_local_bot') !== 'true') {
      return;
    }
    const { data: sessionData } = await Promise.race([
      sb.auth.getSession(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Session check timeout')), 10000))
    ]);
    const session = sessionData?.session;
    if (session?.user?.id) {
      const res = await fetch(`${apiBase}/api/check-logout?userId=${session.user.id}`);
      if (res.ok) {
        const data = await res.json();
        if (data.shouldLogout) {
          await sb.auth.signOut();
          window.location.reload();
        }
      }
    }
  } catch (e) {
    // Ignore errors
  }
}

checkServerLogoutStatus();
function goToSettings() { showToast('info', 'Podešavanja dolaze uskoro'); }

// ═══════════════════════════════════════════════════════════
// MODAL HELPERS
// ═══════════════════════════════════════════════════════════
// Map: modal-id → element that had focus before the modal opened
const _modalFocusReturn = new Map();

// CSS selector for keyboard-focusable elements
const _focusableSelectors = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

// IDs of the page-chrome regions to hide from AT when a modal is open
const _PAGE_CHROME_IDS = ['sidebar', 'mainContent'];

function _modalSetAriaHidden(hide) {
  _PAGE_CHROME_IDS.forEach(id => {
    const el = document.getElementById(id);
    if (el) hide ? el.setAttribute('aria-hidden', 'true') : el.removeAttribute('aria-hidden');
  });
}

function _getFocusables(container) {
  return Array.from(container.querySelectorAll(_focusableSelectors))
    .filter(el => !el.closest('[hidden]') && getComputedStyle(el).display !== 'none');
}

function openModal(id) {
  const modalEl = document.getElementById(id);
  if (!modalEl) return;

  // Save the element that triggered the modal so we can restore focus on close
  _modalFocusReturn.set(id, document.activeElement);

  modalEl.classList.remove('closing');
  modalEl.classList.add('open');
  document.body.style.overflow = 'hidden';
  _modalSetAriaHidden(true);

  // Scroll to top
  modalEl.scrollTop = 0;
  const box = modalEl.querySelector('.modal-box');
  if (box) box.scrollTop = 0;
  const body = modalEl.querySelector('.modal-body');
  if (body) body.scrollTop = 0;

  // Move focus into modal (first focusable element or the modal backdrop itself)
  requestAnimationFrame(() => {
    const focusables = _getFocusables(modalEl);
    if (focusables.length) focusables[0].focus();
    else modalEl.setAttribute('tabindex', '-1'), modalEl.focus();
  });

  // Tab-wrap focus trap: keep keyboard navigation inside the modal
  function _trapTab(e) {
    if (e.key !== 'Tab') return;
    const focusables = _getFocusables(modalEl);
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey) {
      if (document.activeElement === first) { e.preventDefault(); last.focus(); }
    } else {
      if (document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  }
  modalEl._focusTrap = _trapTab;
  modalEl.addEventListener('keydown', _trapTab);
}

function closeModal(id) {
  const modalEl = document.getElementById(id);
  if (!modalEl) return;
  modalEl.style.pointerEvents = 'none';
  modalEl.classList.add('closing');

  // Remove focus trap
  if (modalEl._focusTrap) {
    modalEl.removeEventListener('keydown', modalEl._focusTrap);
    delete modalEl._focusTrap;
  }

  // Reset inline styles for upgrade modal
  if (id === 'upgradeModal') {
    modalEl.style.removeProperty('display');
    modalEl.style.removeProperty('visibility');
    modalEl.style.removeProperty('opacity');
    modalEl.style.removeProperty('pointer-events');
    modalEl.style.removeProperty('z-index');
    modalEl.style.removeProperty('position');
    modalEl.style.removeProperty('top');
    modalEl.style.removeProperty('left');
    modalEl.style.removeProperty('width');
    modalEl.style.removeProperty('height');
    modalEl.style.removeProperty('background');
  }

  setTimeout(() => {
    modalEl.classList.remove('open', 'closing');
    modalEl.style.pointerEvents = '';
    document.body.style.overflow = '';

    // Restore aria-hidden only when no other modal is still open
    const anyOpen = document.querySelector('.modal-backdrop.open, .modal.open');
    if (!anyOpen) _modalSetAriaHidden(false);

    // Return focus to the element that triggered this modal
    const returnTo = _modalFocusReturn.get(id);
    if (returnTo && typeof returnTo.focus === 'function') {
      try { returnTo.focus(); } catch (_) { console.debug('[Kickot] Handled non-critical error:', _); }
    }
    _modalFocusReturn.delete(id);
  }, 220);
}

function handleModalBg(e, id) {
  if (e.target.id === id) closeModal(id);
}


const ALL_MODAL_IDS = [
  'cmdModal', 'addChannelModal', 'confirmModal', 'downgradeFreeModal', 'feedbackModal', 'helpModal',
  'modFilterPenaltyModal', 'docsModal', 'settingsModal', 'storeItemModal',
  'referralModal', 'customBotAuthModal', 'withdrawalModal', 'upgradeModal',
  'botrixImportModal', 'preCheckoutReferralModal', 'editUserPointsModal'
];
window.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    ALL_MODAL_IDS.forEach(id => {
      const el = document.getElementById(id);
      if (el && (el.classList.contains('open') || el.style.display === 'flex')) closeModal(id);
    });
    // Generički fallback za bilo koji otvoreni modal backdrop
    document.querySelectorAll('.modal-backdrop.open, .modal.open').forEach(el => {
      if (el.id) closeModal(el.id);
    });
    document.body.style.overflow = '';
  }
});

// ═══════════════════════════════════════════════════════════
// TOASTS (Using shared KickALL ToastSystem from ../js/toast.js)
// ═══════════════════════════════════════════════════════════
// Toast system delegates directly to window.toastSystem & window.showToast from ../js/toast.js
function showToast(a, b, c, d) {
  if (window.toastSystem && typeof window.toastSystem.show === 'function') {
    const types = ['success', 'error', 'warning', 'info'];
    let message = b;
    let type = a;
    let duration = typeof c === 'number' ? c : (typeof d === 'number' ? d : 5000);

    if (!types.includes(a)) {
      message = a;
      type = types.includes(b) ? b : 'info';
    }
    return window.toastSystem.show(message, type, duration);
  } else if (typeof window.showToast === 'function') {
    return window.showToast(a, b, c);
  }
}

// ═══════════════════════════════════════════════════════════
// UTILITIES
// ═══════════════════════════════════════════════════════════
function setLoading(btnId, loading) {
  const btn = document.getElementById(btnId);
  if (!btn) return;
  btn.disabled = loading;
  if (loading) {
    // Lock dimensions to prevent layout shift
    btn.style.width = btn.offsetWidth + 'px';
    btn.style.height = btn.offsetHeight + 'px';
    btn._originalText = btn.innerHTML;
    btn.innerHTML = '<span style="display:inline-block;width:14px;height:14px;border:2px solid rgba(255,255,255,0.25);border-top-color:#fff;border-radius:50%;animation:spin 0.65s linear infinite"></span>';
  } else {
    if (btn._originalText) btn.innerHTML = btn._originalText;
    // Release locked dimensions
    btn.style.width = '';
    btn.style.height = '';
  }
}

// fmtDate, getCurrentMonth, rankColor i downloadCsv su definisani ranije u fajlu
// (uklonjen duplikat koji je tiho pregazio te implementacije)

// ── Add spinner keyframe to document ──────────────────────
const style = document.createElement('style');
style.textContent = '@keyframes spin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}';
document.head.appendChild(style);

// ── Settings Modal Functions ──────────────────────────────
let settingsUploadedAvatarBase64 = null;

function openSettingsModal(activeTab = 'profile') {
  const userMenuSm = document.getElementById('userMenuSm');
  if (userMenuSm) {
    userMenuSm.classList.remove('open');
  }
  const modal = document.getElementById('settingsModal');
  if (!modal) return;

  sb.auth.getUser().then(({ data: { user } }) => {
    if (!user) {
      showToast('error', 'Moraš biti prijavljen da pristupiš podešavanjima.');
      return;
    }

    const name = user.user_metadata?.display_name || user.email?.split('@')[0] || 'User';
    const avatarVal = user.user_metadata?.avatar_url || name.charAt(0).toUpperCase();

    if (document.getElementById('settingsEmail')) document.getElementById('settingsEmail').value = user.email || '';
    if (document.getElementById('settingsName')) document.getElementById('settingsName').value = name;
    if (document.getElementById('settingsPassword')) document.getElementById('settingsPassword').value = '';
    if (document.getElementById('settingsConfirmPassword')) document.getElementById('settingsConfirmPassword').value = '';

    setSettingsAvatarPreview(avatarVal);
    settingsUploadedAvatarBase64 = null;

    openModal('settingsModal');
    switchSettingsTab(activeTab);
  });
}

function closeSettingsModal() {
  const modal = document.getElementById('settingsModal');
  if (modal) {
    modal.classList.remove('open');
  }
}

function handleSettingsModalBackdropClick(e) {
  if (e.target.id === 'settingsModal') {
    closeSettingsModal();
  }
}

function setSettingsAvatarPreview(urlOrEmoji) {
  const imgEl = document.getElementById('settingsAvatarPreviewImg');
  if (!imgEl) return;
  if (urlOrEmoji.startsWith('data:image') || urlOrEmoji.startsWith('http')) {
    imgEl.style.backgroundImage = `url("${urlOrEmoji}")`;
    imgEl.style.backgroundSize = 'cover';
    imgEl.style.backgroundPosition = 'center';
    imgEl.textContent = '';
  } else {
    imgEl.style.backgroundImage = 'none';
    imgEl.textContent = urlOrEmoji;
  }
}

async function syncLatestKickAvatar() {
  let channelName = activeChannel?.username || activeChannel?.slug || activeChannel?.name || null;

  if (!channelName) {
    const { data: { user } } = await sb.auth.getUser();
    if (user) {
      channelName = user.user_metadata?.display_name || user.user_metadata?.custom_claims?.global_name || user.email?.split('@')[0] || null;
    }
  }

  if (!channelName) {
    showToast('error', 'Nije moguće identifikovati vaš Kick nalog za preuzimanje slike.');
    return;
  }

  const cleanChannel = channelName.trim().replace(/^@+/, '');

  const btn = document.getElementById('syncKickAvatarBtn');
  const origHTML = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="display:inline-block; vertical-align:middle; margin-right:6px; animation: spin 1s linear infinite;"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg> Preuzimanje sa Kicka...`;
  }

  try {
    const avatarUrl = await fetchKickAvatar(cleanChannel);
    if (avatarUrl) {
      setSettingsAvatarPreview(avatarUrl);
      settingsUploadedAvatarBase64 = avatarUrl;
      showToast('success', `Profilna slika za @${cleanChannel} je uspešno preuzeta! Klikni na "Sačuvaj Promene".`);
    } else {
      showToast('error', `Nije bilo moguće preuzeti profilnu sliku sa Kicka za @${cleanChannel}.`);
    }
  } catch (err) {
    showToast('error', 'Greška prilikom preuzimanja profilne slike sa Kicka.');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = origHTML;
    }
  }
}

function triggerSettingsAvatarUpload() {
  document.getElementById('settingsAvatarFileInput').click();
}

function handleSettingsAvatarFileSelect(e) {
  const file = e.target.files[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = function (evt) {
    const img = new Image();
    img.onload = function () {
      const canvas = document.createElement('canvas');
      const maxDim = 128;
      let width = img.width;
      let height = img.height;

      if (width > height) {
        if (width > maxDim) {
          height *= maxDim / width;
          width = maxDim;
        }
      } else {
        if (height > maxDim) {
          width *= maxDim / height;
          height = maxDim;
        }
      }

      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, width, height);

      const compressedBase64 = canvas.toDataURL('image/jpeg', 0.65);
      setSettingsAvatarPreview(compressedBase64);
      settingsUploadedAvatarBase64 = compressedBase64;
    };
    img.src = evt.target.result;
  };
  reader.readAsDataURL(file);
}

function selectSettingsPresetAvatar(key) {
  const presets = {
    robot: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%2306b6d4' stroke-width='2'%3E%3Crect x='3' y='11' width='18' height='10' rx='2'/%3E%3Ccircle cx='12' cy='5' r='2'/%3E%3Cline x1='12' y1='7' x2='12' y2='11'/%3E%3C/svg%3E",
    ninja: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%239333ea' stroke-width='2'%3E%3Cpath d='M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2zm0 18a8 8 0 1 1 8-8 8 8 0 0 1-8 8z'/%3E%3C/svg%3E",
    gamepad: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%2353fc18' stroke-width='2'%3E%3Cline x1='6' y1='12' x2='10' y2='12'/%3E%3Cline x1='8' y1='10' x2='8' y2='14'/%3E%3Ccircle cx='15' cy='13' r='1'/%3E%3Ccircle cx='18' cy='11' r='1'/%3E%3Crect x='2' y='6' width='20' height='12' rx='6'/%3E%3C/svg%3E",
    star: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23f59e0b' stroke-width='2'%3E%3Cpolygon points='12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2'/%3E%3C/svg%3E"
  };
  const avatar = presets[key] || presets.gamepad;
  setSettingsAvatarPreview(avatar);
  settingsUploadedAvatarBase64 = avatar;
}

async function handleSaveSettings() {
  const name = document.getElementById('settingsName').value.trim();
  const password = document.getElementById('settingsPassword').value;
  const confirmPassword = document.getElementById('settingsConfirmPassword').value;

  if (!name) {
    showToast('error', 'Ime ne može biti prazno.');
    return;
  }

  if (password) {
    if (password.length < 8) {
      showToast('error', 'Lozinka mora imati barem 8 karaktera.');
      return;
    }
    if (password !== confirmPassword) {
      showToast('error', 'Lozinke se ne podudaraju.');
      return;
    }
  }

  const btn = document.getElementById('settingsSaveBtn');
  btn.disabled = true;

  try {
    const updateData = { display_name: name };
    if (settingsUploadedAvatarBase64 !== null) {
      updateData.avatar_url = settingsUploadedAvatarBase64;
    }

    const { error: profileError } = await sb.auth.updateUser({ data: updateData });
    if (profileError) throw profileError;

    if (password) {
      const { error: passwordError } = await sb.auth.updateUser({ password: password });
      if (passwordError) throw passwordError;
    }

    showToast('success', 'Podešavanja uspešno sačuvana!');
    closeSettingsModal();

    // Refresh user state
    const { data: { user } } = await sb.auth.getUser();
    if (user) {
      currentUser = user;
      // Update sidebar avatar/name immediately
      const avatarVal = currentUser.user_metadata?.avatar_url || name.charAt(0).toUpperCase();
      const sidebarAvEl = document.getElementById('sidebarAvatar');
      if (avatarVal.startsWith('data:image') || avatarVal.startsWith('http')) {
        sidebarAvEl.style.backgroundImage = `url("${avatarVal}")`;
        sidebarAvEl.style.backgroundSize = 'cover';
        sidebarAvEl.style.backgroundPosition = 'center';
        sidebarAvEl.textContent = '';
      } else {
        sidebarAvEl.style.backgroundImage = 'none';
        sidebarAvEl.textContent = avatarVal;
      }
      document.getElementById('sidebarName').textContent = name;
    }

  } catch (err) {
    showToast('error', err.message || 'Greška pri čuvanju podešavanja.');
  } finally {
    btn.disabled = false;
  }
}

// ═══════════════════════════════════════════════════════════
// BOOT
// ═══════════════════════════════════════════════════════════
let currentUserProfileData = null;

function switchSettingsTab(tabName) {
  const tabProfile = document.getElementById('setTabProfile');
  const tabChannels = document.getElementById('setTabChannels');
  const tabManagers = document.getElementById('setTabManagers');
  const tabSubscription = document.getElementById('setTabSubscription');

  const panelProfile = document.getElementById('settingsProfilePanel');
  const panelChannels = document.getElementById('settingsChannelsPanel');
  const panelManagers = document.getElementById('settingsManagersPanel');
  const panelSubscription = document.getElementById('settingsSubscriptionPanel');

  const tabs = [
    { name: 'profile', btn: tabProfile, panel: panelProfile },
    { name: 'channels', btn: tabChannels, panel: panelChannels },
    { name: 'managers', btn: tabManagers, panel: panelManagers },
    { name: 'subscription', btn: tabSubscription, panel: panelSubscription }
  ];

  tabs.forEach(t => {
    if (t.btn) {
      t.btn.classList.remove('active');
      t.btn.setAttribute('aria-selected', 'false');
      t.btn.style.setProperty('background', 'transparent', 'important');
      t.btn.style.setProperty('color', 'var(--text-muted)', 'important');
      t.btn.style.setProperty('font-weight', '600', 'important');
      t.btn.style.setProperty('box-shadow', 'none', 'important');
    }
    if (t.panel) {
      t.panel.style.setProperty('display', 'none', 'important');
    }
  });

  const activeObj = tabs.find(t => t.name === tabName);
  if (activeObj) {
    if (activeObj.btn) {
      activeObj.btn.classList.add('active');
      activeObj.btn.setAttribute('aria-selected', 'true');
      activeObj.btn.style.setProperty('background', 'var(--app-primary, #8B5CF6)', 'important');
      activeObj.btn.style.setProperty('color', '#ffffff', 'important');
      activeObj.btn.style.setProperty('font-weight', '700', 'important');
      activeObj.btn.style.setProperty('box-shadow', '0 0 12px rgba(139, 92, 246, 0.4)', 'important');
    }
    if (activeObj.panel) {
      activeObj.panel.style.setProperty('display', 'block', 'important');
    }
  }

  if (tabName === 'channels') {
    renderSettingsChannelList();
    const addChBtn = document.getElementById('settingsAddChannelBtn');
    const chLimits = getPlanLimits();
    if (addChBtn && chLimits.maxChannels !== Infinity && currentChannels.length >= chLimits.maxChannels) {
      addChBtn.disabled = true;
      addChBtn.title = `Limit dostignut (${currentChannels.length}/${chLimits.maxChannels}). Nadogradi paket.`;
      addChBtn.style.opacity = '0.45';
      addChBtn.style.cursor = 'not-allowed';
    } else if (addChBtn) {
      addChBtn.disabled = false;
      addChBtn.title = '';
      addChBtn.style.opacity = '';
      addChBtn.style.cursor = '';
    }
  } else if (tabName === 'managers') {
    renderSettingsManagersList();
  } else if (tabName === 'subscription') {
    renderSettingsSubscriptionPanel();
  }
}

async function renderSettingsSubscriptionPanel() {
  const planBadge = document.getElementById('subPlanBadge');
  const statusText = document.getElementById('subStatusText');
  const dateLabel = document.getElementById('subDateLabel');
  const dateValue = document.getElementById('subDateValue');
  const btnPortal = document.getElementById('btnManageSubscription');

  if (!currentUserProfileData && currentUser) {
    try {
      const { data } = await sb.from('user_profiles')
        .select('*')
        .eq('id', currentUser.id)
        .maybeSingle();
      if (data) currentUserProfileData = data;
    } catch (_) { console.debug('[Kickot] Handled non-critical error:', _); }
  }

  const p = currentUserProfileData || {};
  const plan = (p.plan || currentUserPlan || 'free').toUpperCase();
  const period = (p.plan_period === 'yearly') ? 'Godišnje' : (p.plan_period === 'monthly' ? 'Mesečno' : '');
  const planDisplay = period ? `${plan} (${period})` : plan;

  if (planBadge) {
    planBadge.textContent = planDisplay;
    if (plan.includes('ELITE')) planBadge.style.color = '#53FC18';
    else if (plan.includes('PRO')) planBadge.style.color = '#c084fc';
    else planBadge.style.color = '#fff';
  }

  const status = (p.subscription_status || '').toLowerCase();
  const renewsAt = p.renews_at;
  const endsAt = p.ends_at;

  if (statusText) {
    if (plan === 'FREE') {
      statusText.textContent = 'Besplatni paket';
      statusText.style.color = 'var(--text-muted)';
    } else if (status === 'cancelled' || status === 'expired') {
      statusText.textContent = 'Otkazano (Aktivno do isteka)';
      statusText.style.color = '#f87171';
    } else if (status === 'paused') {
      statusText.textContent = 'Pauzirano';
      statusText.style.color = '#fbbf24';
    } else {
      statusText.textContent = 'Aktivno';
      statusText.style.color = '#53FC18';
    }
  }

  const targetDateStr = (status === 'cancelled' || endsAt) ? (endsAt || renewsAt) : renewsAt;
  if (dateLabel) {
    dateLabel.textContent = (status === 'cancelled' || endsAt) ? 'Ističe dana:' : 'Sledeće obnavljanje:';
  }

  if (dateValue) {
    if (targetDateStr) {
      try {
        const d = new Date(targetDateStr);
        dateValue.textContent = d.toLocaleDateString('sr-RS', { day: 'numeric', month: 'long', year: 'numeric' });
      } catch (_) {
        dateValue.textContent = targetDateStr;
      }
    } else {
      dateValue.textContent = (plan === 'FREE') ? 'Neograničeno' : 'Aktivna pretplata';
    }
  }

  function handleManageSubscription() {
    const portalUrl = (currentUserProfileData && currentUserProfileData.customer_portal_url)
      || window.CONFIG?.FUNGIES?.CUSTOMER_PORTAL_URL
      || 'https://milanwebportal.app.fungies.io/portal';
    window.open(portalUrl, '_blank', 'noopener');
  }
  window.handleManageSubscription = handleManageSubscription;

  if (btnPortal) {
    const portalUrl = p.customer_portal_url || window.CONFIG?.FUNGIES?.CUSTOMER_PORTAL_URL || 'https://milanwebportal.app.fungies.io/portal';
    btnPortal.href = portalUrl;
    btnPortal.style.display = 'inline-flex';
    if (plan === 'FREE') {
      btnPortal.innerHTML = `<span>Aktiviraj PRO / ELITE Paket</span>`;
      btnPortal.onclick = (e) => {
        e.preventDefault();
        closeSettingsModal();
        openUpgradeModal('general');
      };
    } else {
      btnPortal.innerHTML = `<svg fill="none" height="16" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" viewBox="0 0 24 24" width="16"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" x2="21" y1="14" y2="3"></line></svg><span>Upravljaj Pretplatom / Otkaži</span>`;
      btnPortal.onclick = (e) => {
        e.preventDefault();
        handleManageSubscription();
      };
    }
  }
}

function renderSettingsManagersList() {
  const listEl = document.getElementById('settingsManagerList');
  const ownerView = document.getElementById('settingsManagersOwnerView');
  const guestView = document.getElementById('settingsManagersGuestView');
  if (!listEl || !ownerView || !guestView) return;

  // Proveri da li smo mi vlasnik ovog kanala
  const isManaged = activeChannel && (activeChannel.is_managed === true || activeChannel.owner_id !== currentUser?.id);
  if (isManaged) {
    ownerView.style.setProperty('display', 'none', 'important');
    guestView.style.setProperty('display', 'block', 'important');
    return;
  }

  ownerView.style.setProperty('display', 'block', 'important');
  guestView.style.setProperty('display', 'none', 'important');
  listEl.innerHTML = '';

  const managers = activeChannel?.managers || [];
  const limits = getPlanLimits();
  const used = managers.length;
  const max = limits.maxManagers;
  const limitStr = max === Infinity ? 'Neograničeno' : max;
  const pct = max === Infinity ? 100 : Math.min(100, Math.round((used / max) * 100));
  const isAtLimit = max !== Infinity && used >= max;
  const barColor = isAtLimit ? '#EF4444' : (pct >= 80 ? '#EAB308' : '#53fc18');

  // Limit banner (prikazuj samo ako NIJE neograničeno/ELITE)
  const limitBannerHtml = max === Infinity ? '' : `
    <div style="margin-bottom: 14px; background: rgba(13, 9, 26, 0.6); border: 1px solid rgba(139,92,246,0.25); border-radius: 10px; padding: 12px 14px;">
      <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom: 8px;">
        <span style="font-size:0.78rem; font-weight:700; color:#fff;">Menadžeri</span>
        <span style="font-size:0.82rem; font-weight:800; color:${isAtLimit ? '#EF4444' : '#fff'}">${used} / ${limitStr}</span>
      </div>
      <div style="background:rgba(255,255,255,0.06); border-radius:6px; height:6px; overflow:hidden;">
        <div style="height:100%; width:${pct}%; background:${barColor}; border-radius:6px; transition:width 0.4s ease;"></div>
      </div>
      ${isAtLimit ? `<div style="margin-top:10px; display:flex; align-items:center; justify-content:space-between; gap:10px;">
        <span style="font-size:0.75rem; color:#EF4444; font-weight:600;">Dostignut je maksimalan broj menadžera za ${limits.name} paket.</span>
        <button type="button" class="plan-upgrade-btn" onclick="event.stopPropagation(); openUpgradeModal('managers')" style="padding:5px 12px; font-size:0.73rem; flex-shrink:0;">${upgradeSvgIcon}<span>Nadogradi</span></button>
      </div>` : ''}
    </div>
  `;
  // Remove old manager banners if present
  const managerBannerWrap = document.getElementById('settingsManagersLimitBannerWrap');
  if (managerBannerWrap) managerBannerWrap.innerHTML = '';
  document.querySelectorAll('[data-limit-banner="managers"]').forEach(el => el.remove());

  if (limitBannerHtml) {
    if (managerBannerWrap) {
      managerBannerWrap.innerHTML = limitBannerHtml;
    } else {
      const managerListLabel = listEl.previousElementSibling;
      if (managerListLabel) {
        managerListLabel.insertAdjacentHTML('beforebegin', limitBannerHtml);
        if (managerListLabel.previousElementSibling) managerListLabel.previousElementSibling.dataset.limitBanner = 'managers';
      }
    }
  }

  // Block add manager button if at limit
  const addMgrBtn = document.getElementById('settingsAddManagerBtn');
  const addMgrInput = document.getElementById('settingsNewManagerInput');
  if (isAtLimit) {
    if (addMgrBtn) { addMgrBtn.disabled = true; addMgrBtn.style.opacity = '0.45'; addMgrBtn.style.cursor = 'not-allowed'; addMgrBtn.title = `Limit dostignut (${used}/${max}). Nadogradi paket.`; }
    if (addMgrInput) { addMgrInput.disabled = true; addMgrInput.placeholder = `Dostignut limit od ${max} menadžera`; }
  } else {
    if (addMgrBtn) { addMgrBtn.disabled = false; addMgrBtn.style.opacity = ''; addMgrBtn.style.cursor = ''; addMgrBtn.title = ''; }
    if (addMgrInput) { addMgrInput.disabled = false; addMgrInput.placeholder = 'Kick korisničko ime'; }
  }

  if (managers.length === 0) {
    listEl.innerHTML = '<div style="padding:10px;font-size:0.85rem;color:var(--text-muted);text-align:center;">Nema aktivnih menadžera za ovaj kanal.</div>';
    return;
  }

  managers.forEach(m => {
    const item = document.createElement('div');
    item.className = 'modal-channel-item';
    item.style = 'display: flex; align-items: center; justify-content: space-between; padding: 8px 12px; background: rgba(255,255,255,0.02); border: 1px solid var(--border-subtle); border-radius: var(--radius-md); margin-bottom: 6px;';

    item.innerHTML = `
      <div style="display:flex;align-items:center;gap:8px;">
        <div class="manager-avatar" data-username="${m}" style="width:24px;height:24px;border-radius:50%;background:var(--app-gradient);display:flex;align-items:center;justify-content:center;font-size:0.7rem;font-weight:700;background-size:cover;background-position:center;">
          ${m.charAt(0).toUpperCase()}
        </div>
        <span style="font-weight:600;font-size:0.85rem;">${escapeHtml(m)}</span>
      </div>
      <button class="btn btn-sm btn-danger" onclick="removeChannelManager('${escapeHtml(m)}')" style="padding: 2px 8px; font-size: 0.75rem;">Ukloni</button>
    `;
    listEl.appendChild(item);

    // Dohvati profilnu sliku menadžera u pozadini
    fetchKickAvatar(m).then(avatarUrl => {
      if (avatarUrl) {
        const avatarEl = item.querySelector(`.manager-avatar[data-username="${m}"]`);
        if (avatarEl) {
          avatarEl.style.backgroundImage = `url("${avatarUrl}")`;
          avatarEl.textContent = '';
        }
      }
    }).catch(() => { });
  });
}

async function addNewManager() {
  const input = document.getElementById('settingsNewManagerInput');
  const errEl = document.getElementById('settingsAddManagerError');
  if (!input || !errEl) return;

  errEl.style.display = 'none';
  const username = input.value.trim();

  if (!username) {
    errEl.textContent = 'Unesi Kick korisničko ime.';
    errEl.style.display = 'block';
    return;
  }

  const btn = document.getElementById('settingsAddManagerBtn');
  if (btn) btn.disabled = true;

  try {
    // 1. Proveri da li korisnik uopšte postoji na Kick platformi
    const resolved = await resolveChatroomId(username);
    if (!resolved) {
      errEl.textContent = `Korisnik @${username} ne postoji na Kick platformi.`;
      errEl.style.display = 'block';
      if (btn) btn.disabled = false;
      return;
    }

    const kickUsernameResolved = resolved.username; // Pravilno napisano ime sa Kick-a (npr. Milan)
    const kickUsernameLC = kickUsernameResolved.toLowerCase();

    // 2. Dobavi naše korisničko ime iz sopstvenog profila da sprečimo dodavanje samog sebe
    const { data: myProfile } = await sb.from('user_profiles').select('display_name').eq('id', currentUser.id).maybeSingle();
    const myName = myProfile?.display_name || '';

    if (kickUsernameLC === myName.toLowerCase()) {
      errEl.textContent = 'Ne možeš dodati samog sebe kao menadžera.';
      errEl.style.display = 'block';
      if (btn) btn.disabled = false;
      return;
    }

    if (!activeChannel.managers) activeChannel.managers = [];

    const limits = getPlanLimits();
    if (limits.maxManagers !== Infinity && activeChannel.managers.length >= limits.maxManagers) {
      errEl.textContent = `Dostignut je limit od ${limits.maxManagers} menadžera za tvoj ${limits.name} paket. Nadogradi nalog za više menadžera.`;
      errEl.style.display = 'block';
      if (btn) btn.disabled = false;
      openUpgradeModal('managers');
      return;
    }

    if (activeChannel.managers.map(m => m.toLowerCase()).includes(kickUsernameLC)) {
      errEl.textContent = 'Korisnik je već menadžer ovog kanala.';
      errEl.style.display = 'block';
      if (btn) btn.disabled = false;
      return;
    }

    // 3. Proveri da li korisnik ima kreiran nalog na našem sajtu
    const { data: profileUser, error: _profileErr } = await sb.from('user_profiles')
      .select('id, display_name')
      .ilike('display_name', kickUsernameLC)
      .maybeSingle();

    // Dodajemo menadžera sa njegovim pravim imenom sa Kick-a
    activeChannel.managers.push(kickUsernameResolved);

    const updatedChannels = currentChannels.map(c => {
      if (c.id === activeChannel.id) {
        return { ...c, managers: activeChannel.managers };
      }
      return c;
    });

    const { error: updateErr } = await sb.from('user_profiles')
      .update({ kick_channels: updatedChannels, updated_at: new Date().toISOString() })
      .eq('id', currentUser.id);

    if (updateErr) throw updateErr;

    currentChannels = updatedChannels;
    input.value = '';

    if (!profileUser) {
      showToast('success', `Korisnik @${kickUsernameResolved} je dodat! Nalog na sajtu će mu biti aktiviran čim se prvi put prijavi preko Kick-a`);
    } else {
      showToast('success', `Korisnik @${kickUsernameResolved} je uspešno dodat kao menadžer!`);
    }

    renderSettingsManagersList();

  } catch (err) {
    errEl.textContent = 'Greška pri dodavanju menadžera. Pokušaj ponovo.';
    errEl.style.display = 'block';
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function removeChannelManager(username) {
  if (!confirm(`Da li sigurno želiš da ukloniš menadžera @${username}?`)) return;

  try {
    activeChannel.managers = (activeChannel.managers || []).filter(m => m.toLowerCase() !== username.toLowerCase());

    const updatedChannels = currentChannels.map(c => {
      if (c.id === activeChannel.id) {
        return { ...c, managers: activeChannel.managers };
      }
      return c;
    });

    const { error: updateErr } = await sb.from('user_profiles')
      .update({ kick_channels: updatedChannels, updated_at: new Date().toISOString() })
      .eq('id', currentUser.id);

    if (updateErr) throw updateErr;

    currentChannels = updatedChannels;
    showToast('success', `Menadžer @${username} je uklonjen.`);
    renderSettingsManagersList();

  } catch (err) {
    showToast('error', 'Greška pri uklanjanju menadžera.');
  }
}

async function makeChannelPrimary(channelId) {
  const updatedChannels = currentChannels.map(c => ({
    ...c,
    is_primary: c.id === channelId
  }));

  const { error } = await sb.from('user_profiles')
    .update({ kick_channels: updatedChannels, updated_at: new Date().toISOString() })
    .eq('id', currentUser.id);

  if (error) {
    showToast('error', 'Greška pri postavljanju glavnog kanala.');
    return;
  }

  currentChannels = updatedChannels;
  const primary = currentChannels.find(c => c.is_primary);
  if (primary) {
    setActiveChannel(primary);
  }

  renderChannelList();
  renderSettingsChannelList();
  showToast('success', 'Glavni kanal je ažuriran!');
}

async function deleteConnectedChannel(channelId) {
  const channelToDelete = currentChannels.find(c => c.id === channelId);
  if (!channelToDelete) return;

  const confirmCallback = async () => {
    let updatedChannels = currentChannels.filter(c => c.id !== channelId);

    // If we deleted the primary channel, assign a new primary
    if (channelToDelete.is_primary && updatedChannels.length > 0) {
      updatedChannels[0].is_primary = true;
    }

    const { error } = await sb.from('user_profiles')
      .update({ kick_channels: updatedChannels, updated_at: new Date().toISOString() })
      .eq('id', currentUser.id);

    if (error) {
      showToast('error', 'Greška pri uklanjanju kanala.');
      return;
    }

    currentChannels = updatedChannels;

    if (activeChannel?.id === channelId) {
      if (currentChannels.length > 0) {
        setActiveChannel(currentChannels.find(c => c.is_primary) || currentChannels[0]);
      } else {
        activeChannel = null;
        window.activeChannel = null;
        const nameDisplay = document.getElementById('channelNameDisplay');
        if (nameDisplay) nameDisplay.textContent = 'Nema kanala';
        const topbarDisplay = document.getElementById('topbarChannel');
        if (topbarDisplay) topbarDisplay.textContent = '—';
      }
    }

    renderChannelList();
    renderSettingsChannelList();
    showToast('success', 'Kanal je uspešno uklonjen.');
  };

  const titleEl = document.getElementById('confirmModalTitle');
  if (titleEl) titleEl.textContent = 'Potvrdi uklanjanje kanala';

  const confirmBtn = document.getElementById('confirmDeleteBtn');
  if (confirmBtn) {
    confirmBtn.innerHTML = `
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
        <path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>
      </svg>
      Ukloni Kanal
    `;
  }

  document.getElementById('confirmMsg').innerHTML = `
    <div style="display: flex; flex-direction: column; gap: 12px;">
      <div>Da li ste sigurni da želite da uklonite kanal <strong style="color: #fff;">@${channelToDelete.username}</strong>?</div>
      <div style="font-size: 0.8rem; color: var(--text-muted); display: flex; align-items: flex-start; gap: 8px; background: rgba(255,255,255,0.02); padding: 10px 12px; border-radius: 6px; border: 1px solid rgba(255,255,255,0.05);">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#F59E0B" stroke-width="2.5" style="flex-shrink:0; margin-top: 1px;"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
        <span>Ova radnja se ne može poništiti. Sva podešavanja za ovaj kanal će biti obrisana.</span>
      </div>
    </div>
  `;
  document.getElementById('confirmDeleteBtn').onclick = () => { closeModal('confirmModal'); confirmCallback(); };
  openModal('confirmModal');
}

function renderSettingsChannelList() {
  const listEl = document.getElementById('settingsChannelList');
  if (!listEl) return;
  listEl.innerHTML = '';

  const limits = getPlanLimits();
  const used = currentChannels.length;
  const max = limits.maxChannels;
  const limitStr = max === Infinity ? 'Neograničeno' : max;
  const pct = max === Infinity ? 100 : Math.min(100, Math.round((used / max) * 100));
  const isAtLimit = max !== Infinity && used >= max;
  const barColor = isAtLimit ? '#EF4444' : (pct >= 80 ? '#EAB308' : '#53fc18');

  // Limit banner (prikazuj samo ako NIJE neograničeno/ELITE)
  const limitBannerHtml = max === Infinity ? '' : `
    <div style="margin-bottom: 14px; background: rgba(13, 9, 26, 0.6); border: 1px solid rgba(139,92,246,0.25); border-radius: 10px; padding: 12px 14px;">
      <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom: 8px;">
        <span style="font-size:0.78rem; font-weight:700; color:#fff;">Kick Kanali</span>
        <span style="font-size:0.82rem; font-weight:800; color:${isAtLimit ? '#EF4444' : '#fff'}">${used} / ${limitStr}</span>
      </div>
      <div style="background:rgba(255,255,255,0.06); border-radius:6px; height:6px; overflow:hidden;">
        <div style="height:100%; width:${pct}%; background:${barColor}; border-radius:6px; transition:width 0.4s ease;"></div>
      </div>
      ${isAtLimit ? `<div style="margin-top:10px; display:flex; align-items:center; justify-content:space-between; gap:10px;">
        <span style="font-size:0.75rem; color:#EF4444; font-weight:600;">Dostignut je maksimalan broj kanala za ${limits.name} paket.</span>
        <button type="button" class="plan-upgrade-btn" onclick="event.stopPropagation(); openUpgradeModal('channels')" style="padding:5px 12px; font-size:0.73rem; flex-shrink:0;">${upgradeSvgIcon}<span>Nadogradi</span></button>
      </div>` : ''}
    </div>
  `;

  // Remove previously injected banners (both container and legacy sibling injections)
  const channelBannerWrap = document.getElementById('settingsChannelsLimitBannerWrap');
  if (channelBannerWrap) channelBannerWrap.innerHTML = '';
  document.querySelectorAll('[data-limit-banner="channels"]').forEach(el => el.remove());

  if (limitBannerHtml) {
    if (channelBannerWrap) {
      channelBannerWrap.innerHTML = limitBannerHtml;
    } else {
      listEl.insertAdjacentHTML('beforebegin', limitBannerHtml);
      if (listEl.previousElementSibling) listEl.previousElementSibling.dataset.limitBanner = 'channels';
    }
  }

  if (currentChannels.length === 0) {
    listEl.innerHTML = '<div style="padding:10px;font-size:0.85rem;color:var(--text-muted);text-align:center;">Nema povezanih kanala.</div>';
    return;
  }

  currentChannels.forEach(ch => {
    const item = document.createElement('div');
    item.className = 'modal-channel-item';

    // Sanitizacija avatar URL-a: prihvati samo https://
    const safeModalAvatar = ch.avatar && /^https:\/\//.test(ch.avatar) ? ch.avatar : null;
    const avatarHtml = safeModalAvatar
      ? `<div class="modal-channel-avatar" style="background-image:url('${safeModalAvatar}');background-size:cover;background-position:center;"></div>`
      : `<div class="modal-channel-avatar">${escapeHtml(ch.username.charAt(0).toUpperCase())}</div>`;

    const badgeHtml = ch.is_primary
      ? `<span class="modal-ch-badge primary">Glavni</span>`
      : `<button class="btn btn-outline btn-sm" onclick="makeChannelPrimary('${escapeHtml(ch.id)}')" style="padding:3px 8px;font-size:0.75rem;border-radius:4px;cursor:pointer;">Glavni</button>`;

    item.innerHTML = `
      <div class="modal-channel-info">
        ${avatarHtml}
        <div>
          <div class="modal-channel-name">${escapeHtml(ch.username)}</div>
          <div style="font-size:0.7rem;color:var(--text-muted)">ID: ${escapeHtml(ch.id)}</div>
        </div>
      </div>
      <div style="display:flex;align-items:center;gap:8px;">
        ${badgeHtml}
        <button class="btn btn-outline btn-sm" onclick="deleteConnectedChannel('${escapeHtml(ch.id)}')" style="padding:3px 8px;font-size:0.75rem;border-radius:4px;border-color:rgba(239,68,68,0.2);color:#ef4444;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;" title="Ukloni kanal"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg></button>
      </div>
    `;
    listEl.appendChild(item);
  });
}

async function addNewChannel() {
  const input = document.getElementById('settingsNewChannelInput');
  const errEl = document.getElementById('settingsAddChannelError');
  const btn = document.getElementById('settingsAddChannelBtn');
  if (!input || !errEl) return;

  errEl.style.display = 'none';
  const rawVal = input.value.trim();
  if (!rawVal) {
    errEl.textContent = 'Unesite Kick username ili URL kanala.';
    errEl.style.display = 'block';
    return;
  }

  const username = extractKickUsername(rawVal);
  if (currentChannels.some(c => c.username.toLowerCase() === username.toLowerCase())) {
    errEl.textContent = 'Ovaj kanal je već dodat.';
    errEl.style.display = 'block';
    return;
  }

  btn.disabled = true;
  const resolved = await resolveChatroomId(username);
  btn.disabled = false;

  if (!resolved) {
    errEl.textContent = `Kanal "${username}" nije pronađen na Kick platformi.`;
    errEl.style.display = 'block';
    return;
  }

  const newCh = {
    id: resolved.id,
    chatroom_id: resolved.chatroom_id || null,
    username: resolved.username,
    avatar: resolved.avatar || null,
    is_primary: currentChannels.length === 0
  };

  const updatedChannels = [...currentChannels, newCh];

  const { error } = await sb.from('user_profiles')
    .update({ kick_channels: updatedChannels, updated_at: new Date().toISOString() })
    .eq('id', currentUser.id);

  if (error) {
    errEl.textContent = 'Greška pri čuvanju kanala.';
    errEl.style.display = 'block';
    return;
  }

  currentChannels = updatedChannels;
  input.value = '';

  if (newCh.is_primary) {
    setActiveChannel(newCh);
  }

  renderChannelList();
  renderSettingsChannelList();
  showToast('success', `Kanal @${newCh.username} je dodat!`);
}

function syncOverviewCardsHeight() {
  const ctrlCard = document.getElementById('ovCtrlCard');
  const liveCard = document.getElementById('ovLiveCard');
  const liveFeed = document.getElementById('botLiveFeed');
  if (ctrlCard && liveCard && liveFeed) {
    // Allow ctrlCard to measure its exact natural compact height
    ctrlCard.style.height = 'auto';
    const targetHeight = ctrlCard.offsetHeight;

    if (window.innerWidth >= 768) {
      liveCard.style.height = targetHeight + 'px';
      const headHeight = liveCard.querySelector('.ov-card-head')?.offsetHeight || 30;
      const availableFeedHeight = Math.max(100, targetHeight - headHeight - 44);
      liveFeed.style.maxHeight = availableFeedHeight + 'px';
      liveFeed.style.height = availableFeedHeight + 'px';
    } else {
      liveCard.style.height = 'auto';
      liveFeed.style.maxHeight = '250px';
      liveFeed.style.height = 'auto';
    }
  }
}

window.addEventListener('resize', rAFThrottle(syncOverviewCardsHeight), { passive: true });

function updateOverviewModulesUI() {
  const modules = [
    { id: 'ovStatusLeaderboard', toggleId: 'cfgLeaderboard', label: 'Leaderboard', panelId: 'panel-leaderboard' },
    { id: 'ovStatusAnnouncements', toggleId: 'cfgAnnounceTimeEnabled', label: 'Automatske poruke', panelId: 'panel-auto-announces' },
    { id: 'ovStatusInteraction', toggleId: 'cfgAutoresponse', label: 'Bot interakcija', panelId: 'panel-bot-interaction' },
    { id: 'ovStatusLove', toggleId: 'cfgLove', label: 'Ljubav i brakovi', panelId: 'panel-marriages' },
    { id: 'ovStatusGames', toggleId: 'cfgGames', label: 'Mini igre', panelId: 'panel-minigames' },
    { id: 'ovStatusSongRequest', toggleId: 'cfgSongRequestEnabled', label: 'Song request', panelId: 'panel-songs' },
    { id: 'ovStatusEconomy', toggleId: 'cfgGambleEnabled', label: 'Ranking sistem', panelId: 'panel-economy' },
    { id: 'ovStatusModeration', toggleId: 'cfgModeration', label: 'Moderacija', panelId: 'panel-moderation' }
  ];

  const checkSvg = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`;
  const crossSvg = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;

  // Synchronize all header master toggles
  const masterMap = {
    cfgLeaderboard: 'cfgFeatureLeaderboardMaster',
    cfgLove: 'cfgFeatureLoveMaster',
    cfgGames: 'cfgFeatureGamesMaster',
    cfgAutoresponse: 'cfgFeatureAutoresponseMaster',
    cfgAnnounceTimeEnabled: 'cfgFeatureAnnouncementsMaster',
    cfgModeration: 'cfgFeatureModerationMaster',
    cfgSongRequestEnabled: 'cfgFeatureSongRequestMaster',
    cfgGambleEnabled: 'cfgFeatureEconomyMaster'
  };
  Object.keys(masterMap).forEach(key => {
    const toggle = document.getElementById(key);
    const master = document.getElementById(masterMap[key]);
    if (toggle && master) {
      // Header master za "Automatske poruke" treba da prati OR oba pravila slanja
      // (isto obrazloženje kao kod overview bedža ispod), a ne samo vremensko pravilo.
      if (key === 'cfgAnnounceTimeEnabled') {
        const msgToggle = document.getElementById('cfgAnnounceMsgEnabled');
        master.checked = toggle.checked || (msgToggle ? msgToggle.checked : false) || hasActiveCustomTimers();
      } else {
        master.checked = toggle.checked;
      }
    }
  });

  modules.forEach(m => {
    const el = document.getElementById(m.id);
    const toggle = document.getElementById(m.toggleId);
    if (!el) return;

    // "Automatske poruke" ima DVA nezavisna pravila slanja (na vreme / na broj poruka).
    // Modul treba da se prikazuje kao aktivan dokle god je BAR JEDNO od ta dva pravila
    // uključeno — inače isključivanje samo jednog pravila (npr. "Slanje na vremenski
    // interval") bi nepotrebno prekrilo ceo panel banerom "Modul nije aktiviran", iako
    // druga metoda slanja (na broj poruka) i dalje normalno radi.
    let isEnabled = toggle ? toggle.checked : true;
    if (m.toggleId === 'cfgAnnounceTimeEnabled') {
      const msgToggle = document.getElementById('cfgAnnounceMsgEnabled');
      isEnabled = (toggle ? toggle.checked : true) || (msgToggle ? msgToggle.checked : false) || hasActiveCustomTimers();
    }

    if (isEnabled) {
      el.innerHTML = `<span>${m.label}</span> ${checkSvg}`;
      el.className = 'module-status-badge active kx-46';
    } else {
      el.innerHTML = `<span>${m.label}</span> ${crossSvg}`;
      el.className = 'module-status-badge inactive kx-46';
    }

    if (m.panelId) {
      toggleModuleOverlay(m.panelId, isEnabled);
    }
  });

  setTimeout(syncOverviewCardsHeight, 20);
}

async function toggleModuleFromHeader(toggleId, isChecked) {
  const toggle = document.getElementById(toggleId);
  const prevState = toggle ? toggle.checked : !isChecked;
  const prevTimerStates = toggleId === 'cfgAnnounceTimeEnabled'
    ? localCustomTimers.map(t => t.enabled)
    : null;
  if (toggle) toggle.checked = isChecked;
  if (toggleId === 'cfgAnnounceTimeEnabled') {
    // Header/master prekidač je "sve ili ništa" za Automatske poruke: gasi/pali OBA
    // standardna pravila slanja, a pri gašenju pauzira i posebne tajmere.
    syncAnnounceTimeToggle(isChecked);
    const msgToggle = document.getElementById('cfgAnnounceMsgEnabled');
    if (msgToggle) msgToggle.checked = isChecked;
    if (!isChecked && localCustomTimers.length > 0) {
      localCustomTimers.forEach(t => { t.enabled = false; });
      renderCustomTimersList();
    }
  }

  // INSTANT SYNCHRONOUS UI UPDATE
  updateOverviewModulesUI();

  try {
    if (toggleId === 'cfgModeration') {
      if (typeof toggleModerationPanelState === 'function') toggleModerationPanelState();
      await saveModerationSettings(true);
      await saveBotConfig(true);
    } else if (toggleId === 'cfgSongRequestEnabled') {
      await saveSongRequestConfig(true);
      await saveBotConfig(true);
    } else if (toggleId === 'cfgGambleEnabled') {
      await saveEconomyConfig(true);
      await saveBotConfig(true);
    } else {
      await saveBotConfig(true);
    }
    updateOverviewModulesUI();
  } catch (err) {
    if (toggle) toggle.checked = prevState;
    if (toggleId === 'cfgAnnounceTimeEnabled') {
      syncAnnounceTimeToggle(prevState);
      const msgToggle = document.getElementById('cfgAnnounceMsgEnabled');
      if (msgToggle) msgToggle.checked = prevState;
      if (prevTimerStates) {
        localCustomTimers.forEach((t, idx) => { t.enabled = prevTimerStates[idx] ?? false; });
        renderCustomTimersList();
      }
    }
    updateOverviewModulesUI();
    showToast('error', 'Greška pri promeni modula. Pokušaj ponovo.', 'error');
  }
}

async function toggleModuleFromOverview(toggleId) {
  const toggle = document.getElementById(toggleId);
  if (!toggle) return;

  // Pronadji badge element za ovaj modul
  const _moduleToOvId = {
    cfgLeaderboard: 'ovStatusLeaderboard',
    cfgAnnounceTimeEnabled: 'ovStatusAnnouncements',
    cfgAutoresponse: 'ovStatusInteraction',
    cfgLove: 'ovStatusLove',
    cfgGames: 'ovStatusGames',
    cfgSongRequestEnabled: 'ovStatusSongRequest',
    cfgGambleEnabled: 'ovStatusEconomy',
    cfgModeration: 'ovStatusModeration'
  };

  const moduleNames = {
    cfgLeaderboard: 'Leaderboard',
    cfgAnnounceTimeEnabled: 'Automatske poruke',
    cfgAutoresponse: 'Bot interakcija',
    cfgLove: 'Ljubav i brakovi',
    cfgGames: 'Mini igre',
    cfgSongRequestEnabled: 'Song request',
    cfgGambleEnabled: 'Ranking sistem',
    cfgModeration: 'Moderacija'
  };

  // Zapamti prethodni state pre izmene
  const prevState = toggleId === 'cfgAnnounceTimeEnabled'
    ? (toggle.checked || (document.getElementById('cfgAnnounceMsgEnabled')?.checked ?? false) || hasActiveCustomTimers())
    : toggle.checked;
  const prevMsgState = document.getElementById('cfgAnnounceMsgEnabled')?.checked ?? false;
  const prevTimerStates = toggleId === 'cfgAnnounceTimeEnabled'
    ? localCustomTimers.map(t => t.enabled)
    : null;
  const newState = !prevState;
  const name = moduleNames[toggleId] || 'Modul';

  // OPTIMISTIČNI UPDATE — odmah primeni novu vrednost u UI
  toggle.checked = newState;

  // Sinhroniziraj master toggle ako postoji
  if (toggleId === 'cfgAutoresponse') {
    const master = document.getElementById('cfgFeatureAutoresponseMaster');
    if (master) master.checked = newState;
  } else if (toggleId === 'cfgSongRequestEnabled') {
    const master = document.getElementById('cfgFeatureSongRequestMaster');
    if (master) master.checked = newState;
  } else if (toggleId === 'cfgAnnounceTimeEnabled') {
    // Isto obrazloženje kao u toggleModuleFromHeader: klik na Overview bedž je master
    // prekidač za CELU funkciju "Automatske poruke", pa gasi/pali oba pravila slanja
    // i pauzira posebne tajmere pri gašenju.
    syncAnnounceTimeToggle(newState);
    const msgToggle = document.getElementById('cfgAnnounceMsgEnabled');
    if (msgToggle) msgToggle.checked = newState;
    if (!newState && localCustomTimers.length > 0) {
      localCustomTimers.forEach(t => { t.enabled = false; });
      renderCustomTimersList();
    }
  }

  // Odmah osveži izgled znački (on/off) bez loading stanja
  updateOverviewModulesUI();

  try {
    // Sačuvaj u bazu u pozadini
    if (toggleId === 'cfgSongRequestEnabled') {
      await saveSongRequestConfig(true);
      await saveBotConfig(true);
    } else if (toggleId === 'cfgGambleEnabled') {
      await saveEconomyConfig(true);
      await saveBotConfig(true);
    } else if (toggleId === 'cfgModeration') {
      if (typeof toggleModerationPanelState === 'function') toggleModerationPanelState();
      await saveModerationSettings(true);
      await saveBotConfig(true);
    } else {
      await saveBotConfig(true);
    }

    showToast(newState ? 'success' : 'info', `Modul "${name}" je ${newState ? 'uključen' : 'isključen'}.`);

  } catch (err) {
    toggle.checked = prevState;
    if (toggleId === 'cfgAutoresponse') {
      const master = document.getElementById('cfgFeatureAutoresponseMaster');
      if (master) master.checked = prevState;
    } else if (toggleId === 'cfgSongRequestEnabled') {
      const master = document.getElementById('cfgFeatureSongRequestMaster');
      if (master) master.checked = prevState;
    } else if (toggleId === 'cfgAnnounceTimeEnabled') {
      syncAnnounceTimeToggle(prevState);
      const msgToggle = document.getElementById('cfgAnnounceMsgEnabled');
      if (msgToggle) msgToggle.checked = prevMsgState;
      if (prevTimerStates) {
        localCustomTimers.forEach((t, idx) => { t.enabled = prevTimerStates[idx] ?? false; });
        renderCustomTimersList();
      }
    }
    updateOverviewModulesUI();
    showToast('error', `Greška pri promeni modula "${name}". Pokušaj ponovo.`);
  }
}

function toggleModuleOverlay(panelId, active) {
  const panel = document.getElementById(panelId);
  if (!panel) return;

  const existingOverlay = panel.querySelector('.module-disabled-overlay');

  if (active) {
    panel.classList.remove('module-disabled-panel');
    if (existingOverlay) {
      existingOverlay.remove();
    }
  } else {
    panel.classList.add('module-disabled-panel');
    if (!existingOverlay) {
      const overlay = document.createElement('div');
      overlay.className = 'module-disabled-overlay';
      overlay.innerHTML = `
        <div style="background: rgba(239, 68, 68, 0.05); border: 1px solid rgba(239, 68, 68, 0.2); width: 80px; height: 80px; border-radius: 50%; display: flex; align-items: center; justify-content: center; margin-bottom: 20px; box-shadow: 0 0 20px rgba(239, 68, 68, 0.15);">
          <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="#EF4444" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
            <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
            <path d="M7 11V7a5 5 0 0 1 10 0v4" />
          </svg>
        </div>
        <h2 style="font-family: var(--font-heading); font-size: 1.5rem; font-weight: 700; color: #fff; margin: 0 0 10px 0;">Modul nije aktiviran</h2>
        <p style="color: var(--text-muted); font-size: 0.95rem; line-height: 1.5; max-width: 400px; margin: 0 0 24px 0;">
          Ovaj modul je trenutno isključen. Da biste pristupili podacima i koristili ove opcije, aktivirajte ga.
        </p>
        <button class="btn btn-primary" onclick="enableCurrentPanelModule(this)" style="padding: 10px 24px; font-weight: 600; cursor: pointer; display: inline-flex; align-items: center; gap: 8px;">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
          <span>Aktiviraj</span>
        </button>
      `;
      panel.appendChild(overlay);
    }
  }
}

async function enableCurrentPanelModule(btnElement) {
  const panel = btnElement ? btnElement.closest('.panel, section, [id^="panel-"]') : null;
  const activePanelEl = document.querySelector('.panel.active') || panel;
  const panelId = (panel ? panel.id : (activePanelEl ? activePanelEl.id : '')).toLowerCase();

  let toggleId = null;
  if (panelId.includes('moderation') || panelId.includes('mod')) toggleId = 'cfgModeration';
  else if (panelId.includes('leaderboard')) toggleId = 'cfgLeaderboard';
  else if (panelId.includes('announce')) toggleId = 'cfgAnnounceTimeEnabled';
  else if (panelId.includes('interaction') || panelId.includes('bot-interaction')) toggleId = 'cfgAutoresponse';
  else if (panelId.includes('marriage') || panelId.includes('love')) toggleId = 'cfgLove';
  else if (panelId.includes('minigame') || panelId.includes('game')) toggleId = 'cfgGames';
  else if (panelId.includes('song')) toggleId = 'cfgSongRequestEnabled';
  else if (panelId.includes('economy')) toggleId = 'cfgGambleEnabled';

  if (toggleId) {
    await toggleModuleFromHeader(toggleId, true);
    showToast('success', 'Modul je uspešno aktiviran!');
  } else {
    showToast('error', 'Nije moguće odrediti modul za aktivaciju.');
  }
}
window.enableCurrentPanelModule = enableCurrentPanelModule;

let liveFeedInterval = null;
let liveFeedUserScrolledUp = false;
let liveFeedScrollDebounce = null;

function startLiveActivityFeed() {
  const feed = document.getElementById('botLiveFeed');
  if (!feed) return;

  if (liveFeedInterval) {
    clearInterval(liveFeedInterval);
    liveFeedInterval = null;
  }

  liveFeedUserScrolledUp = false;
  if (liveFeedScrollDebounce) clearTimeout(liveFeedScrollDebounce);

  feed.style.overflowY = 'auto';
  feed.style.display = 'flex';
  feed.style.flexDirection = 'column';
  feed.style.gap = '2px';

  let feedWrap = feed.parentElement;
  if (!feedWrap || !feedWrap.classList.contains('live-feed-wrap')) {
    feedWrap = feed.parentElement;
  }

  // Helper za scroll hint dugme
  function showScrollHint() {
    if (!feedWrap) return;
    let hint = feedWrap.querySelector('.live-feed-scroll-hint');
    if (!hint) {
      hint = document.createElement('button');
      hint.className = 'live-feed-scroll-hint';
      hint.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="6 9 12 15 18 9"/></svg> Najnoviji`;
      hint.onclick = () => {
        liveFeedUserScrolledUp = false;
        feed.scrollTop = feed.scrollHeight;
        hint.remove();
      };
      feedWrap.style.position = 'relative';
      feedWrap.appendChild(hint);
    }
  }

  function hideScrollHint() {
    if (!feedWrap) return;
    const hint = feedWrap.querySelector('.live-feed-scroll-hint');
    if (hint) hint.remove();
  }

  // Scroll listener sa debounce pauzom
  feed.addEventListener('scroll', () => {
    const isAtBottom = (feed.scrollHeight - feed.clientHeight - feed.scrollTop) < 60;
    if (!isAtBottom) {
      liveFeedUserScrolledUp = true;
      showScrollHint();
      // Pauziraj auto-scroll 8 sekundi od poslednjeg skrolovanja
      clearTimeout(liveFeedScrollDebounce);
      liveFeedScrollDebounce = setTimeout(() => {
        liveFeedUserScrolledUp = false;
        hideScrollHint();
      }, 8000);
    } else {
      liveFeedUserScrolledUp = false;
      clearTimeout(liveFeedScrollDebounce);
      hideScrollHint();
    }
  }, { passive: true });

  async function fetchLogs() {
    if (!activeChannel) return;

    const apiBase = getBotApiBase();
    const isLocalhost = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
    const targetUrl = `${apiBase}/api/kick/logs?chatroom_id=${activeChannel.id}`;

    try {
      let res;
      if (isLocalhost) {
        const secret = localStorage.getItem('internal_api_secret') || '';
        if (!secret) {
          // Na localhost-u u browseru nemamo tajni ključ za pristup logovima sa Render bota,
          // pa prekidamo bez slanja fetch zahteva kako pretraživač ne bi prikaživao 401 grešku.
          if (liveFeedInterval) {
            clearInterval(liveFeedInterval);
            liveFeedInterval = null;
          }
          const dot = document.getElementById('botLiveFeedDot');
          if (dot) {
            dot.className = 'status-dot status-off kx-51';
            dot.style.background = 'var(--text-muted)';
            dot.style.boxShadow = 'none';
          }
          return;
        }
        const headers = { 'x-internal-token': secret };
        res = await fetch(targetUrl, { headers }).catch(() => null);
      } else {
        res = await fetch(`/.netlify/functions/api-proxy`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ targetUrl })
        }).catch(() => null);
      }

      const dot = document.getElementById('botLiveFeedDot');

      if (!res || !res.ok) {
        // Pri 401/404 ili mrežnoj grešci zaustavljamo interval da sprečimo spaming u konzoli i terminalu
        if (liveFeedInterval) {
          clearInterval(liveFeedInterval);
          liveFeedInterval = null;
        }
        if (dot) {
          dot.className = 'status-dot status-off kx-51';
          dot.style.background = 'var(--text-muted)';
          dot.style.boxShadow = 'none';
        }
        return;
      }

      if (dot) {
        dot.className = 'status-dot status-on kx-51';
        dot.style.background = '#53FC18';
        dot.style.boxShadow = '0 0 10px #53FC18, 0 0 18px rgba(83, 252, 24, 0.6)';
      }
      const logs = await res.json();
      if (logs.length === 0) {
        feed.innerHTML = `
          <div style="color: var(--text-muted); text-align: center; padding-top: 60px; font-style: italic; font-size: 0.85rem;">
            Čekam prve aktivnosti...
          </div>
        `;
        return;
      }

      // Renderuj logove
      feed.innerHTML = logs.map(log => {
        let badgeColor = 'var(--text-muted)';
        if (log.type === 'ERR') badgeColor = '#EF4444';
        else if (log.type === 'WARN') badgeColor = '#F59E0B';
        else if (log.type === 'INFO') badgeColor = '#3B82F6';
        else if (log.type === 'BOT') badgeColor = 'var(--kick-green)';
        else if (log.type === 'CHAT') badgeColor = '#10B981';

        // Očisti poruku od prefiksa kanala
        let cleanMessage = log.message || '';
        if (activeChannel) {
          const prefixRegex = new RegExp(`^\\[${activeChannel.username}\\]\\s*`, 'i');
          cleanMessage = cleanMessage.replace(prefixRegex, '');
          const atPrefixRegex = new RegExp(`^\\[@${activeChannel.username}\\]\\s*`, 'i');
          cleanMessage = cleanMessage.replace(atPrefixRegex, '');
        }

        return `
          <div class="log-item" style="display: flex; gap: 8px; align-items: flex-start; text-align: left; font-family: monospace; font-size: 0.78rem; padding: 4px 8px; border-bottom: 1px solid rgba(255,255,255,0.02); line-height: 1.4; width: 100%; box-sizing: border-box;">
            <span style="color: var(--text-muted); flex-shrink: 0;">[${log.timestamp}]</span>
            <span style="color: ${badgeColor}; font-weight: bold; flex-shrink: 0;">[${log.type}]</span>
            <span style="color: #E2E8F0; word-break: break-all; flex-grow: 1;">${escapeHtml(cleanMessage)}</span>
          </div>
        `;
      }).join('');

      // Auto-scroll na dno samo ako korisnik nije skrolovao gore
      if (!liveFeedUserScrolledUp) {
        feed.scrollTop = feed.scrollHeight;
      }
    } catch (_) {
      if (liveFeedInterval) {
        clearInterval(liveFeedInterval);
        liveFeedInterval = null;
      }
      const dot = document.getElementById('botLiveFeedDot');
      if (dot) {
        dot.className = 'status-dot status-off kx-51';
        dot.style.background = 'var(--text-muted)';
        dot.style.boxShadow = 'none';
      }
    }
  }

  // Povuci odmah, pa na svake 3 sekunde
  fetchLogs();
  liveFeedInterval = TimerRegistry.registerInterval('overview', fetchLogs, 3000);
}

function stopLiveActivityFeed() {
  if (liveFeedInterval) {
    clearInterval(liveFeedInterval);
    TimerRegistry.unregister('overview', liveFeedInterval);
    liveFeedInterval = null;
  }
}
window.stopLiveActivityFeed = stopLiveActivityFeed;

// ── Kick OAuth Helperi za dodavanje kanala ─────────────────────────────────
function generateRandomString(length) {
  const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
  let text = '';
  for (let i = 0; i < length; i++) {
    text += possible.charAt(Math.floor(Math.random() * possible.length));
  }
  return text;
}

async function sha256(plain) {
  const encoder = new TextEncoder();
  const data = encoder.encode(plain);
  return window.crypto.subtle.digest('SHA-256', data);
}

function base64urlencode(a) {
  let str = "";
  const bytes = new Uint8Array(a);
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    str += String.fromCharCode(bytes[i]);
  }
  return btoa(str)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function generateCodeChallenge(v) {
  const hashed = await sha256(v);
  return base64urlencode(hashed);
}

function getKickRedirectUri() {
  return window.KickotConfig.api.kickOAuthRedirect;
}

async function openKickLoginForChannel() {
  if (!currentUser) return;
  const KICK_CLIENT_ID = '01KXN4YW8GF6DPXSC1JMMJ25QN';
  const KICK_REDIRECT_URI = getKickRedirectUri();
  const KICK_SCOPE = 'user:read channel:read chat:read chat:write moderation:read moderation:write';

  const state = generateRandomString(16);
  const codeVerifier = generateRandomString(64);
  const codeChallenge = await generateCodeChallenge(codeVerifier);

  sessionStorage.setItem('kick_oauth_state', state);
  sessionStorage.setItem('kick_code_verifier', codeVerifier);
  sessionStorage.setItem('kick_oauth_intent', 'add_channel');
  sessionStorage.setItem('kick_add_channel_uid', currentUser.id);
  sessionStorage.setItem('kick_oauth_source', 'dashboard');
  sessionStorage.setItem('kick_origin_site', 'kickot');

  localStorage.setItem('kick_oauth_state', state);
  localStorage.setItem('kick_code_verifier', codeVerifier);
  localStorage.setItem('kick_origin_site', 'kickot');

  const authUrl = 'https://id.kick.com/oauth/authorize?' + new URLSearchParams({
    response_type: 'code',
    client_id: KICK_CLIENT_ID,
    redirect_uri: KICK_REDIRECT_URI,
    scope: KICK_SCOPE,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256'
  }).toString();

  window.location.href = authUrl;
}

let autosaveConfigDebounce = null;
let autosaveModDebounce = null;

function triggerAutosaveConfig() {
  if (!configLoaded) return;
  if (autosaveConfigDebounce) clearTimeout(autosaveConfigDebounce);
  autosaveConfigDebounce = setTimeout(() => {
    saveBotConfig(true);
  }, 1000); // 1 sekunda debounce za stabilnost
}

function triggerAutosaveMod() {
  if (!configLoaded) return;
  if (autosaveModDebounce) clearTimeout(autosaveModDebounce);
  autosaveModDebounce = setTimeout(() => {
    saveModerationSettings(true);
  }, 1000); // 1 sekunda debounce za stabilnost
}

function setupAutosave() {
  // 1. Inputs koji okidaju saveBotConfig
  const configInputIds = [
    'cfgPrefix', 'cfgLanguage', 'cfgCooldown', 'cfgLeaderboard',
    'cfgGames', 'cfgLove', 'cfgModeration', 'cfgAutoresponse', 'cfgSpamThreshold',
    'cfgSpamWindow', 'cfgPinMsg', 'cfgAnnounceInterval',
    'cfgAnnounceThreshold', 'cfgAnnounceTimeEnabled', 'cfgAnnounceMsgEnabled',
    'cfgAlertFollowEnabled', 'cfgAlertFollowMsg',
    'cfgAlertKicksEnabled', 'cfgAlertKicksMsg', 'cfgAlertKicksMin',
    'cfgAlertSubEnabled', 'cfgAlertSubMsg',
    'cfgAlertResubEnabled', 'cfgAlertResubMsg',
    'cfgAlertGiftsubEnabled', 'cfgAlertGiftsubMsg',
    'cfgAlertHostEnabled', 'cfgAlertHostMsg', 'cfgAlertHostMin',
    'cfgAlertWelcomeEnabled', 'cfgAlertWelcomeMsg', 'cfgCustomBotName',
    'cfgSongRequestEnabled', 'cfgSongRequestRank', 'cfgSongRequestCost', 'cfgSongRequestMaxDuration'
  ];

  configInputIds.forEach(id => {
    const el = document.getElementById(id);
    if (el) {
      el.addEventListener('input', () => {
        // Instant vizuelni feedback za module
        if (el.type === 'checkbox') {
          updateOverviewModulesUI();
          if (id === 'cfgModeration') {
            toggleModerationPanelState();
          }
        }
        triggerAutosaveConfig();
      });
      el.addEventListener('change', triggerAutosaveConfig);
    }
  });

  // 2. Inputs koji okidaju saveModerationSettings
  const modInputIds = [
    'cfgModCapsEnabled', 'cfgModCapsPct', 'cfgModCapsMinLen',
    'cfgModLinksEnabled', 'cfgModLinksWhitelist', 'cfgModLinksPermitEnabled',
    'cfgModEmotesEnabled', 'cfgModEmotesMax',
    'cfgModSymbolsEnabled', 'cfgModSymbolsPct', 'cfgModSymbolsMinLen',
    'cfgModWordsEnabled', 'cfgModWordsList',
    'cfgModSpamEnabled', 'cfgModSpamMaxDuplicates',
    'cfgModMaxLenEnabled', 'cfgModMaxLenLimit',
    'cfgModMentionsEnabled', 'cfgModMentionsLimit',
    'cfgModActionType', 'cfgModTimeoutDuration',
    'cfgModExemptVip', 'cfgModExemptSub'
  ];

  modInputIds.forEach(id => {
    const el = document.getElementById(id);
    if (el) {
      el.addEventListener('input', () => {
        triggerAutosaveMod();
      });
      el.addEventListener('change', triggerAutosaveMod);
    }
  });
}

// ── Notification Center ────────────────────────────────────────────────────
let readNotifIds = JSON.parse(localStorage.getItem('read_notif_ids') || '[]');
let activeNotifTab = 'obaveštenja';

// Notifications will be loaded from database
let notifications = [];

// Changelogs will be loaded from database
let changelogs = [];

// Pomoćna funkcija za prirodno relativno vreme
function formatRelativeTime(isoString) {
  const date = new Date(isoString);
  const diffSec = Math.floor((Date.now() - date.getTime()) / 1000);
  const diffMin = Math.floor(diffSec / 60);
  const diffHours = Math.floor(diffMin / 60);
  const diffDays = Math.floor(diffHours / 24);

  if (diffSec < 60) return 'Upravo sada';
  if (diffMin < 60) return `Pre ${diffMin} min`;
  if (diffHours < 24) return `Pre ${diffHours} h`;
  return `Pre ${diffDays} d`;
}

function initNotificationCenter() {
  updateNotifBadgeUI();
}

function toggleNotifCenter() {
  const popover = document.getElementById('notifPopover');
  if (!popover) return;
  const isHidden = popover.style.display === 'none' || !popover.style.display;
  popover.style.display = isHidden ? 'block' : 'none';
  if (isHidden) {
    renderNotifContent();
  }
}

function switchNotifTab(tab) {
  activeNotifTab = tab;
  const tabOb = document.getElementById('notifTabObaveštenja');
  const tabCh = document.getElementById('notifTabChangelog');
  if (!tabOb || !tabCh) return;

  if (tab === 'obaveštenja') {
    tabOb.style.setProperty('background', 'linear-gradient(135deg, rgba(139, 92, 246, 0.25), rgba(139, 92, 246, 0.1))', 'important');
    tabOb.style.setProperty('border', '1px solid rgba(139, 92, 246, 0.3)', 'important');
    tabOb.style.setProperty('color', '#fff', 'important');
    tabOb.style.setProperty('box-shadow', '0 2px 8px rgba(139, 92, 246, 0.2)', 'important');
    tabOb.style.setProperty('font-weight', '700', 'important');

    tabCh.style.setProperty('background', 'transparent', 'important');
    tabCh.style.setProperty('border', '1px solid transparent', 'important');
    tabCh.style.setProperty('color', 'var(--text-muted)', 'important');
    tabCh.style.setProperty('box-shadow', 'none', 'important');
    tabCh.style.setProperty('font-weight', '600', 'important');
  } else {
    tabCh.style.setProperty('background', 'linear-gradient(135deg, rgba(139, 92, 246, 0.25), rgba(139, 92, 246, 0.1))', 'important');
    tabCh.style.setProperty('border', '1px solid rgba(139, 92, 246, 0.3)', 'important');
    tabCh.style.setProperty('color', '#fff', 'important');
    tabCh.style.setProperty('box-shadow', '0 2px 8px rgba(139, 92, 246, 0.2)', 'important');
    tabCh.style.setProperty('font-weight', '700', 'important');

    tabOb.style.setProperty('background', 'transparent', 'important');
    tabOb.style.setProperty('border', '1px solid transparent', 'important');
    tabOb.style.setProperty('color', 'var(--text-muted)', 'important');
    tabOb.style.setProperty('box-shadow', 'none', 'important');
    tabOb.style.setProperty('font-weight', '600', 'important');
  }

  renderNotifContent();
}

function renderNotifContent() {
  const list = document.getElementById('notifContentList');
  if (!list) return;

  if (activeNotifTab === 'obaveštenja') {
    if (notifications.length === 0) {
      list.innerHTML = `
              <div style="color: var(--text-muted); text-align: center; padding: 32px 16px; font-size: 0.82rem; display: flex; flex-direction: column; align-items: center; gap: 8px;">
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="opacity: 0.5;"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path><path d="M13.73 21a2 2 0 0 1-3.46 0"></path></svg>
                <span>Trenutno nema novih obaveštenja.</span>
              </div>`;
      return;
    }

    const sortedNotifications = [...notifications].sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

    list.innerHTML = sortedNotifications.map(n => {
      // Provera po String vrednosti sprečava greške sa tipovima
      const isRead = readNotifIds.includes(String(n.id));
      let color = '#3B82F6';
      let iconSvg = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>';

      if (n.type === 'success') {
        color = '#10B981';
        iconSvg = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>';
      } else if (n.type === 'warning') {
        color = '#F59E0B';
        iconSvg = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.03 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>';
      }

      const opacityStyle = isRead ? 'opacity: 0.55;' : '';
      const borderStyle = isRead ? 'border: 1px solid rgba(255,255,255,0.05);' : `border: 1px solid ${color}40; box-shadow: 0 4px 14px ${color}15;`;
      const bgStyle = isRead ? 'background: rgba(255,255,255,0.02);' : 'background: rgba(255,255,255,0.04);';
      const formattedTime = formatRelativeTime(n.timestamp);

      return `
              <div onclick="markNotifAsRead('${n.id}')" style="padding: 12px 14px; border-radius: 12px; ${bgStyle} ${borderStyle} transition: all 0.2s; cursor: pointer; ${opacityStyle}">
                <div style="display: flex; gap: 10px; align-items: flex-start; text-align: left;">
                  <div style="width: 24px; height: 24px; border-radius: 50%; background: ${color}20; color: ${color}; display: flex; align-items: center; justify-content: center; flex-shrink: 0; margin-top: 1px; border: 1px solid ${color}35;">
                    ${iconSvg}
                  </div>
                  <div style="flex-grow: 1;">
                    <div style="display: flex; justify-content: space-between; align-items: center; gap: 6px;">
                      <div style="font-size: 0.83rem; font-weight: 700; color: #fff; line-height: 1.3;">${escapeHtml(n.title)}</div>
                      <div style="font-size: 0.68rem; color: var(--text-muted); white-space: nowrap;">${formattedTime}</div>
                    </div>
                    <div style="font-size: 0.77rem; color: var(--text-secondary); margin-top: 4px; line-height: 1.45;">${escapeHtml(n.desc)}</div>
                  </div>
                </div>
              </div>
            `;
    }).join('');
  } else {
    if (changelogs.length === 0) {
      list.innerHTML = `
              <div style="color: var(--text-muted); text-align: center; padding: 32px 16px; font-size: 0.82rem; display: flex; flex-direction: column; align-items: center; gap: 8px;">
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="opacity: 0.5;"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>
                <span>Trenutno nema novih changelog informacija.</span>
              </div>`;
      return;
    }

    list.innerHTML = changelogs.map(c => `
            <div style="padding: 12px 14px; border-radius: 12px; background: rgba(255,255,255,0.025); border: 1px solid rgba(255,255,255,0.06); transition: all 0.2s;">
              <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
                <span style="font-size: 0.72rem; font-weight: 800; color: #a78bfa; background: rgba(139, 92, 246, 0.15); border: 1px solid rgba(139, 92, 246, 0.3); padding: 2px 8px; border-radius: 6px; letter-spacing: 0.5px;">${c.version}</span>
                <span style="font-size: 0.68rem; color: var(--text-muted); display: flex; align-items: center; gap: 4px;">
                  <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>
                  ${c.date}
                </span>
              </div>
              <div style="font-size: 0.84rem; font-weight: 700; color: #fff; margin-bottom: 4px; text-align: left;">${escapeHtml(c.title)}</div>
              <div style="font-size: 0.77rem; color: var(--text-secondary); line-height: 1.45; text-align: left;">${escapeHtml(c.details)}</div>
            </div>
          `).join('');
  }
}

function addNotification(title, desc, type = 'info') {
  const newNotif = {
    id: 'notif_' + Date.now(),
    title: title,
    desc: desc,
    timestamp: new Date().toISOString(),
    type: type
  };

  notifications.push(newNotif);
  updateNotifBadgeUI();
  renderNotifContent();
}

function updateNotifBadgeUI() {
  const unreadCount = notifications.filter(n => !readNotifIds.includes(String(n.id))).length;
  const badge = document.getElementById('notifBadge');
  const btn = document.getElementById('notifBellBtn');

  if (badge) {
    badge.style.setProperty('display', unreadCount > 0 ? 'flex' : 'none', 'important');
    badge.innerText = unreadCount > 99 ? '99+' : unreadCount;
  }

  if (btn) {
    if (unreadCount > 0) {
      btn.style.setProperty('border-color', '#EF4444', 'important');
      btn.style.setProperty('color', '#EF4444', 'important');
      btn.style.setProperty('box-shadow', '0 0 14px rgba(239, 68, 68, 0.45)', 'important');
    } else {
      btn.style.setProperty('border-color', 'rgba(255, 255, 255, 0.08)', 'important');
      btn.style.setProperty('color', 'var(--text-secondary)', 'important');
      btn.style.setProperty('box-shadow', 'none', 'important');
    }
  }
}

function markAllNotifsAsRead() {
  notifications.forEach(n => {
    if (!readNotifIds.includes(n.id)) readNotifIds.push(n.id);
  });
  localStorage.setItem('read_notif_ids', JSON.stringify(readNotifIds));

  updateNotifBadgeUI();
  renderNotifContent();
  if (typeof showToast === 'function') {
    showToast('success', 'Sva obaveštenja su označena kao pročitana.');
  }
}

// Zatvaranje popovera na klik sa strane ili na taster Esc
document.addEventListener('click', (e) => {
  const popover = document.getElementById('notifPopover');
  const btn = document.getElementById('notifBellBtn');
  if (!popover || !btn) return;

  // Ako kliknuti element više nije u dokumentu (re-render), ignorišemo
  if (!document.body.contains(e.target)) return;

  if (popover.style.display === 'block') {
    if (!popover.contains(e.target) && !btn.contains(e.target)) {
      popover.style.display = 'none';
    }
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    const popover = document.getElementById('notifPopover');
    if (popover && popover.style.display === 'block') {
      popover.style.display = 'none';
    }
  }
});

function markNotifAsRead(id) {
  const strId = String(id);

  if (!readNotifIds.includes(strId)) {
    readNotifIds.push(strId);
    localStorage.setItem('read_notif_ids', JSON.stringify(readNotifIds));

    updateNotifBadgeUI();
    renderNotifContent();
  }
}

document.addEventListener('DOMContentLoaded', initNotificationCenter);

function openFeedbackModal() {
  const typeSelect = document.getElementById('feedbackType');
  if (typeSelect) {
    typeSelect.value = 'predlog';
    onFeedbackTypeChange('predlog');
  }
  openModal('feedbackModal');
}

function openHelpModal() {
  openModal('helpModal');
}

function openDocsModal() {
  openModal('docsModal');
}

function onFeedbackTypeChange(type) {
  const titleLbl = document.getElementById('lblFeedbackTitle');
  const titleInput = document.getElementById('feedbackTitle');
  const usageGroup = document.getElementById('groupCmdUsage');
  const textLbl = document.getElementById('lblFeedbackText');
  const textInput = document.getElementById('feedbackText');

  if (type === 'predlog') {
    if (titleLbl) titleLbl.textContent = 'Naziv komande / opcije';
    if (titleInput) titleInput.placeholder = '!kokice';
    if (usageGroup) usageGroup.style.display = 'block';
    if (textLbl) textLbl.textContent = 'Kako komanda funkcioniše?';
    if (textInput) textInput.placeholder = 'Opis komande...';
  } else if (type === 'utisak') {
    if (titleLbl) titleLbl.textContent = 'Naslov utiska / Ocena';
    if (titleInput) titleInput.placeholder = 'Odličan bot';
    if (usageGroup) usageGroup.style.display = 'none';
    if (textLbl) textLbl.textContent = 'Tvoji utisci i sugestije';
    if (textInput) textInput.placeholder = 'Napiši utiske...';
  } else if (type === 'prijavabuga') {
    if (titleLbl) titleLbl.textContent = 'Gde se greška pojavila?';
    if (titleInput) titleInput.placeholder = 'Komanda !top ne radi';
    if (usageGroup) usageGroup.style.display = 'none';
    if (textLbl) textLbl.textContent = 'Opis greške';
    if (textInput) textInput.placeholder = 'Opis problema...';
  }
}

function handleFeedbackFormSubmit(event) {
  event.preventDefault();

  const form = document.getElementById('feedbackForm');
  const typeSelect = document.getElementById('feedbackType');
  const typeText = typeSelect?.options[typeSelect.selectedIndex]?.text || 'Predlog';
  const title = document.getElementById('feedbackTitle')?.value.trim();
  const text = document.getElementById('feedbackText')?.value.trim();

  if (!title || !text) {
    showToast('error', 'Molimo popunite sva obavezna polja pre slanja.');
    return false;
  }

  const channelInput = document.getElementById('feedbackFormChannel');
  if (channelInput) {
    channelInput.value = (activeChannel?.username || activeChannel?.slug || activeChannel?.name || activeChannel?.id || window.activeChannel || 'Nepoznat kanal');
  }

  const subjectInput = document.getElementById('feedbackFormSubject');
  if (subjectInput) {
    subjectInput.value = `[Kickot Bot - ${typeText}] ${title}`;
  }

  const btn = document.getElementById('feedbackSubmitBtn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Slanje...';
  }

  // Submit form via background iframe
  form.submit();

  showToast('success', 'Hvala ti! Tvoj predlog je uspešno poslat Milanu.');

  setTimeout(() => {
    // Reset form fields
    const titleInput = document.getElementById('feedbackTitle');
    const usageInput = document.getElementById('feedbackCmdUsage');
    const textInput = document.getElementById('feedbackText');
    if (titleInput) titleInput.value = '';
    if (usageInput) usageInput.value = '';
    if (textInput) textInput.value = '';

    if (btn) {
      btn.disabled = false;
      btn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg> Pošalji`;
    }

    closeModal('feedbackModal');
  }, 800);
}

// ── Song Request & YouTube Audio Player Logic ─────────────────────────────
let localSongQueue = [];
let currentSongIndex = 0;
let isPlaying = false;
let userPausedManually = false;
let playbackInterval = null;
let currentTimeSeconds = 0;
let playerVolume = (function () {
  try {
    const saved = localStorage.getItem('kickot_sr_volume');
    if (saved !== null) {
      const parsed = parseInt(saved, 10);
      if (!isNaN(parsed) && parsed > 0 && parsed <= 100) return parsed;
    }
  } catch (_) { }
  return 80;
})();

let ytPlayer = null;
let isYtReady = false;
let pendingPlay = false;
let autoplayUnlockerAttached = false;
let currentPlayingYtId = null;
let isSeekingLockUntil = 0;

let audioWakeCtx = null;
let audioWakeNode = null;
let silentAudioEl = null;
let userHasInteracted = false;

function ensureAudioPipelineActive(isUserGesture = false) {
  if (isUserGesture) {
    userHasInteracted = true;
  }
  const canActivateAudio = userHasInteracted || (typeof navigator !== 'undefined' && navigator.userActivation && navigator.userActivation.hasBeenActive);

  if (canActivateAudio) {
    try {
      // 1. Looping silent HTML5 Audio element
      if (!silentAudioEl) {
        silentAudioEl = new Audio('data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA');
        silentAudioEl.loop = true;
        silentAudioEl.volume = 0.001;
      }
      if (silentAudioEl.paused) {
        silentAudioEl.play().catch(() => { });
      }

      // 2. Continuous silent Web Audio node
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (!audioWakeCtx && AudioContextClass) {
        audioWakeCtx = new AudioContextClass();
      }
      if (audioWakeCtx) {
        if (audioWakeCtx.state === 'suspended' && (isUserGesture || (navigator.userActivation && navigator.userActivation.isActive))) {
          audioWakeCtx.resume().catch(() => { });
        }
        if (audioWakeCtx.state === 'running' && !audioWakeNode) {
          const buffer = audioWakeCtx.createBuffer(1, audioWakeCtx.sampleRate * 2, audioWakeCtx.sampleRate);
          audioWakeNode = audioWakeCtx.createBufferSource();
          audioWakeNode.buffer = buffer;
          audioWakeNode.loop = true;
          const gain = audioWakeCtx.createGain();
          gain.gain.value = 0.00001;
          audioWakeNode.connect(gain);
          gain.connect(audioWakeCtx.destination);
          audioWakeNode.start();
        }
      }
    } catch (_) { }
  }

  if (isPlaying && ytPlayer && typeof ytPlayer.playVideo === 'function') {
    try {
      if (ytPlayer.unMute) ytPlayer.unMute();
      if (ytPlayer.setVolume) ytPlayer.setVolume(playerVolume || 80);
      const st = ytPlayer.getPlayerState ? ytPlayer.getPlayerState() : -1;
      if (st !== 1 && st !== 3) {
        ytPlayer.playVideo();
      }
    } catch (_) { }
  }
}

const keepAudioAwake = ensureAudioPipelineActive;

function onGlobalAudioInteraction() {
  ensureAudioPipelineActive(true);
  if (ytPlayer) {
    try {
      if (ytPlayer.unMute) ytPlayer.unMute();
      if (ytPlayer.setVolume) ytPlayer.setVolume(playerVolume || 80);
      if (localSongQueue.length > 0 && !userPausedManually) {
        const st = ytPlayer.getPlayerState ? ytPlayer.getPlayerState() : -1;
        if (st !== 1 && st !== 3 && ytPlayer.playVideo) {
          ytPlayer.playVideo();
          isPlaying = true;
          startTimer();
          updatePlayerUI();
        }
      }
    } catch (_) { }
  }
}

window.addEventListener('click', onGlobalAudioInteraction, { passive: true });
window.addEventListener('keydown', onGlobalAudioInteraction, { passive: true });
window.addEventListener('touchstart', onGlobalAudioInteraction, { passive: true });
window.addEventListener('pointerdown', onGlobalAudioInteraction, { passive: true });

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    ensureAudioPipelineActive();
    if (ytPlayer) {
      try {
        if (ytPlayer.unMute) ytPlayer.unMute();
        if (ytPlayer.setVolume) ytPlayer.setVolume(playerVolume || 80);
        if (localSongQueue.length > 0 && !userPausedManually) {
          const st = ytPlayer.getPlayerState ? ytPlayer.getPlayerState() : -1;
          if (st !== 1 && st !== 3 && ytPlayer.playVideo) {
            ytPlayer.playVideo();
            isPlaying = true;
            startTimer();
            updatePlayerUI();
          }
        }
      } catch (_) { }
    }
  }
});

window.addEventListener('focus', () => {
  ensureAudioPipelineActive();
  if (ytPlayer) {
    try {
      if (ytPlayer.unMute) ytPlayer.unMute();
      if (ytPlayer.setVolume) ytPlayer.setVolume(playerVolume || 80);
      if (localSongQueue.length > 0 && !userPausedManually) {
        const st = ytPlayer.getPlayerState ? ytPlayer.getPlayerState() : -1;
        if (st !== 1 && st !== 3 && ytPlayer.playVideo) {
          ytPlayer.playVideo();
          isPlaying = true;
          startTimer();
          updatePlayerUI();
        }
      }
    } catch (_) { }
  }
});

function openPopoutPlayer() {
  if (!activeChannel) {
    showToast('warning', 'Izaberite najpre kanal.');
    return;
  }
  const width = 480;
  const height = 400;
  const left = Math.round((window.screen.width / 2) - (width / 2));
  const top = Math.round((window.screen.height / 2) - (height / 2));
  const popout = window.open(
    `player.html?channel=${encodeURIComponent(activeChannel.id)}&name=${encodeURIComponent(activeChannel.username)}`,
    'KickotPopoutMusicPlayer',
    `width=${width},height=${height},top=${top},left=${left},status=no,menubar=no,toolbar=no,location=no,resizable=yes`
  );
  if (popout) {
    popout.focus();
    showToast('success', 'Plutajući plejer je otvoren u odvojenom prozoru!');
  } else {
    showToast('warning', 'Pregledač je blokirao pop-up prozor. Molimo dozvolite pop-up za Kickot.');
  }
}
window.openPopoutPlayer = openPopoutPlayer;

function openNowPlayingWidgetModal() {
  if (!activeChannel) {
    showToast('warning', 'Izaberite najpre kanal.');
    return;
  }

  const origin = window.location.origin;
  const widgetUrl = `${origin}/kickot/nowplaying.html?channel=${encodeURIComponent(activeChannel.id)}`;

  let modal = document.getElementById('nowPlayingObsModal');
  if (modal) {
    modal.remove();
  }

  modal = document.createElement('div');
  modal.id = 'nowPlayingObsModal';
  modal.style.cssText = `
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    bottom: 0;
    background: rgba(4, 7, 13, 0.82);
    backdrop-filter: blur(10px);
    -webkit-backdrop-filter: blur(10px);
    z-index: 999999;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
    animation: fadeInModal 0.2s ease-out;
  `;

  modal.innerHTML = `
    <div style="
      background: #11141c;
      border: 1px solid rgba(83, 252, 24, 0.25);
      border-radius: 16px;
      max-width: 640px;
      width: 100%;
      box-shadow: 0 24px 60px rgba(0,0,0,0.8), 0 0 35px rgba(83, 252, 24, 0.1);
      overflow: hidden;
      display: flex;
      flex-direction: column;
      color: #f1f5f9;
      font-family: inherit;
    ">
      <!-- Modal Header -->
      <div style="
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 18px 24px;
        background: rgba(255, 255, 255, 0.02);
        border-bottom: 1px solid rgba(255, 255, 255, 0.06);
      ">
        <div style="display: flex; align-items: center; gap: 12px;">
          <div style="
            width: 36px;
            height: 36px;
            border-radius: 10px;
            background: rgba(83, 252, 24, 0.12);
            border: 1px solid rgba(83, 252, 24, 0.3);
            display: flex;
            align-items: center;
            justify-content: center;
            color: #53fc18;
          ">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M9 18V5l12-2v13"></path>
              <circle cx="6" cy="18" r="3"></circle>
              <circle cx="18" cy="16" r="3"></circle>
            </svg>
          </div>
          <div>
            <h3 style="margin: 0; font-size: 1.05rem; font-weight: 700; color: #fff;">OBS Studio - Now Playing Overlay</h3>
            <p style="margin: 2px 0 0; font-size: 0.78rem; color: #94a3b8;">Prozirni widget za prikaz trenutne pesme na strimu u realnom vremenu</p>
          </div>
        </div>
        <button type="button" id="closeObsModalBtn" style="
          background: transparent;
          border: none;
          color: #94a3b8;
          cursor: pointer;
          padding: 6px;
          border-radius: 8px;
          display: flex;
          align-items: center;
          justify-content: center;
          transition: all 0.15s ease;
        " onmouseover="this.style.color='#fff'; this.style.background='rgba(255,255,255,0.08)'" onmouseout="this.style.color='#94a3b8'; this.style.background='transparent'">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <line x1="18" y1="6" x2="6" y2="18"></line>
            <line x1="6" y1="6" x2="18" y2="18"></line>
          </svg>
        </button>
      </div>

      <!-- Modal Body -->
      <div style="padding: 24px; display: flex; flex-direction: column; gap: 20px;">
        <!-- URL Input & Copy Button -->
        <div>
          <label style="display: block; font-size: 0.8rem; font-weight: 600; color: #cbd5e1; margin-bottom: 8px; text-transform: uppercase; letter-spacing: 0.5px;">
            Link izvora za OBS Studio (Browser Source)
          </label>
          <div style="display: flex; gap: 8px;">
            <input type="text" readonly id="obsWidgetUrlInput" value="${widgetUrl}" style="
              flex: 1;
              background: #090c12;
              border: 1px solid rgba(255, 255, 255, 0.12);
              border-radius: 10px;
              padding: 10px 14px;
              color: #53fc18;
              font-family: 'JetBrains Mono', monospace, Consolas, sans-serif;
              font-size: 0.85rem;
              outline: none;
              user-select: all;
            " onclick="this.select()">
            <button type="button" id="copyObsWidgetUrlBtn" style="
              background: #53fc18;
              color: #000;
              font-weight: 700;
              font-size: 0.85rem;
              border: none;
              border-radius: 10px;
              padding: 0 18px;
              cursor: pointer;
              display: flex;
              align-items: center;
              gap: 8px;
              transition: all 0.2s ease;
              white-space: nowrap;
            " onmouseover="this.style.filter='brightness(1.1)'" onmouseout="this.style.filter='none'">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
              </svg>
              <span>Kopiraj Link</span>
            </button>
          </div>
        </div>

        <!-- Instructions Box -->
        <div style="
          background: rgba(83, 252, 24, 0.04);
          border: 1px dashed rgba(83, 252, 24, 0.25);
          border-radius: 12px;
          padding: 14px 16px;
          font-size: 0.82rem;
          color: #94a3b8;
          line-height: 1.55;
        ">
          <div style="font-weight: 700; color: #53fc18; margin-bottom: 6px; display: flex; align-items: center; gap: 6px;">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="12" r="10"></circle>
              <line x1="12" y1="16" x2="12" y2="12"></line>
              <line x1="12" y1="8" x2="12.01" y2="8"></line>
            </svg>
            Uputstvo za podešavanje u OBS Studio:
          </div>
          <ol style="margin: 0; padding-left: 20px;">
            <li>U OBS-u kliknite na <strong style="color: #fff;">+ (Add Source)</strong> i izaberite <strong style="color: #fff;">Browser</strong>.</li>
            <li>Zalepite kopirani link u polje <strong style="color: #fff;">URL</strong>.</li>
            <li>Postavite <strong style="color: #fff;">Width: 560</strong> i <strong style="color: #fff;">Height: 140</strong> (pozadina je automatski prozirna).</li>
            <li>Označite opciju <strong style="color: #fff;">"Shutdown source when not visible"</strong> i kliknite OK.</li>
          </ol>
        </div>

        <!-- Live Preview -->
        <div>
          <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
            <span style="font-size: 0.78rem; font-weight: 600; color: #94a3b8; text-transform: uppercase; letter-spacing: 0.5px;">Pregled uživo (Live Preview)</span>
            <a href="${widgetUrl}" target="_blank" rel="noopener noreferrer" style="
              font-size: 0.78rem;
              color: #53fc18;
              text-decoration: none;
              display: inline-flex;
              align-items: center;
              gap: 4px;
            " onmouseover="this.style.textDecoration='underline'" onmouseout="this.style.textDecoration='none'">
              Otvori u novoj kartici
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path>
                <polyline points="15 3 21 3 21 9"></polyline>
                <line x1="10" y1="14" x2="21" y2="3"></line>
              </svg>
            </a>
          </div>
          <div style="
            background: #080a0f;
            border: 1px solid rgba(255, 255, 255, 0.08);
            border-radius: 12px;
            padding: 12px;
            overflow: hidden;
            display: flex;
            justify-content: center;
            background-image: radial-gradient(rgba(255, 255, 255, 0.05) 1px, transparent 1px);
            background-size: 16px 16px;
          ">
            <iframe src="${widgetUrl}" style="
              width: 560px;
              height: 120px;
              border: none;
              border-radius: 10px;
              pointer-events: none;
            " loading="lazy"></iframe>
          </div>
        </div>
      </div>

      <!-- Modal Footer -->
      <div style="
        display: flex;
        justify-content: flex-end;
        padding: 16px 24px;
        background: rgba(255, 255, 255, 0.02);
        border-top: 1px solid rgba(255, 255, 255, 0.06);
      ">
        <button type="button" id="closeObsModalBottomBtn" style="
          background: rgba(255, 255, 255, 0.08);
          color: #e2e8f0;
          font-weight: 600;
          font-size: 0.85rem;
          border: 1px solid rgba(255, 255, 255, 0.12);
          border-radius: 8px;
          padding: 8px 20px;
          cursor: pointer;
          transition: all 0.15s ease;
        " onmouseover="this.style.background='rgba(255,255,255,0.15)'" onmouseout="this.style.background='rgba(255,255,255,0.08)'">
          Zatvori
        </button>
      </div>
    </div>
  `;

  document.body.appendChild(modal);

  const closeModal = () => {
    modal.remove();
    document.removeEventListener('keydown', onEsc);
  };

  const onEsc = (e) => {
    if (e.key === 'Escape') closeModal();
  };

  document.addEventListener('keydown', onEsc);

  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeModal();
  });

  const closeBtn = document.getElementById('closeObsModalBtn');
  if (closeBtn) closeBtn.onclick = closeModal;

  const closeBottomBtn = document.getElementById('closeObsModalBottomBtn');
  if (closeBottomBtn) closeBottomBtn.onclick = closeModal;

  const copyBtn = document.getElementById('copyObsWidgetUrlBtn');
  if (copyBtn) {
    copyBtn.onclick = () => {
      navigator.clipboard.writeText(widgetUrl).then(() => {
        const originalContent = copyBtn.innerHTML;
        copyBtn.innerHTML = `
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="20 6 9 17 4 12"></polyline>
          </svg>
          <span>Kopirano!</span>
        `;
        copyBtn.style.background = '#38bdf8';
        copyBtn.style.color = '#000';
        showToast('success', 'Link OBS widgeta je kopiran u clipboard!');
        setTimeout(() => {
          copyBtn.innerHTML = originalContent;
          copyBtn.style.background = '#53fc18';
          copyBtn.style.color = '#000';
        }, 2200);
      }).catch(() => {
        showToast('warning', 'Označite i kopirajte link ručno iz polja.');
      });
    };
  }
}
window.openNowPlayingWidgetModal = openNowPlayingWidgetModal;

function initYouTubeAudioEngine(preferredVideoId) {
  if (ytPlayer && (isYtReady || typeof ytPlayer.loadVideoById === 'function')) {
    if (preferredVideoId) {
      try {
        ytPlayer.loadVideoById({ videoId: preferredVideoId, startSeconds: 0 });
        if (ytPlayer.playVideo) ytPlayer.playVideo();
      } catch (_) { }
    }
    return;
  }
  if (!window.YT || !window.YT.Player) return;

  const curSong = localSongQueue[currentSongIndex];
  const hasQueueSong = curSong && (curSong.ytId || extractYouTubeId(curSong.id) || extractYouTubeId(curSong.title));
  const videoIdToLoad = preferredVideoId || hasQueueSong || 'jNQXAC9IVRw';
  const shouldAutoplay = !!(preferredVideoId || (hasQueueSong && isPlaying) || pendingPlay);

  const container = document.getElementById('ytAudioPlayerContainer') || document.getElementById('srGlobalAudioEngine');
  if (container) {
    if (ytPlayer) {
      try { ytPlayer.destroy(); } catch (_) { }
      ytPlayer = null;
    }
    container.innerHTML = '<div id="ytAudioPlayer"></div>';
  }

  let hostEl = document.getElementById('ytAudioPlayer');
  if (!hostEl) return;

  try {
    const playerOpts = {
      height: '100%',
      width: '100%',
      videoId: videoIdToLoad,
      playerVars: {
        autoplay: shouldAutoplay ? 1 : 0,
        mute: 1, // Startuj utišano da browser ne blokira pokretanje iframe-a
        enablejsapi: 1,
        controls: 0,
        disablekb: 1,
        fs: 0,
        rel: 0,
        playsinline: 1,
        origin: (typeof window !== 'undefined' && window.location && window.location.origin && window.location.origin !== 'null' ? window.location.origin : 'https://kickall.app')
      },
      events: {
        'onReady': onYtPlayerReady,
        'onStateChange': onYtPlayerStateChange,
        'onError': onYtPlayerError
      }
    };
    ytPlayer = new YT.Player('ytAudioPlayer', playerOpts);
    window.ytPlayer = ytPlayer;
  } catch (e) {
    console.warn('[YouTube Audio Engine] API error:', e);
  }
}

// YouTube Iframe API callback
window.onYouTubeIframeAPIReady = function () {
  initYouTubeAudioEngine();
};

// Proveri da li je YT API već bio učitan ili se učitava sa malim zakašnjenjem
if (window.YT && window.YT.Player) {
  setTimeout(() => { initYouTubeAudioEngine(); }, 50);
} else {
  let ytCheckAttempts = 0;
  const ytCheckTimer = setInterval(() => {
    ytCheckAttempts++;
    if (window.YT && window.YT.Player) {
      clearInterval(ytCheckTimer);
      initYouTubeAudioEngine();
    } else if (ytCheckAttempts > 60) {
      clearInterval(ytCheckTimer);
    }
  }, 200);
}

function onYtPlayerReady(_event) {
  isYtReady = true;
  window.ytPlayer = ytPlayer;
  if (ytPlayer) {
    try {
      const iframe = ytPlayer.getIframe ? ytPlayer.getIframe() : null;
      if (iframe) {
        iframe.setAttribute('allow', 'autoplay; encrypted-media; picture-in-picture');
        iframe.setAttribute('title', 'YouTube Audio Engine');
      }
      if (ytPlayer.unMute) ytPlayer.unMute();
      if (ytPlayer.setVolume) ytPlayer.setVolume(playerVolume || 80);
      if (localSongQueue.length > 0 && !userPausedManually) {
        if (ytPlayer.playVideo) ytPlayer.playVideo();
      }
    } catch (_) { console.debug('[Kickot] Handled non-critical error:', _); }
  }
  // Pokreni pesmu automatski ako imamo pesama u redu ili je reprodukcija na čekanju
  if (localSongQueue.length > 0 && !userPausedManually) {
    pendingPlay = false;
    isPlaying = true;
    playCurrentAudio();
  }
}

function onYtPlayerStateChange(event) {
  if (!event) return;
  if (event.data === YT.PlayerState.ENDED) {
    // Završena pesma -> automatski pređi na sledeću pesmu iz reda
    currentPlayingYtId = null;
    skipSong(true);
  } else if (event.data === YT.PlayerState.PLAYING) {
    isPlaying = true;
    userPausedManually = false;
    if (ytPlayer) {
      try {
        if (ytPlayer.unMute) ytPlayer.unMute();
        if (ytPlayer.setVolume) ytPlayer.setVolume(playerVolume || 80);
      } catch (_) { }
      if (typeof ytPlayer.getDuration === 'function') {
        const realDur = ytPlayer.getDuration();
        if (realDur && !isNaN(realDur) && realDur > 0) {
          const curSong = localSongQueue[currentSongIndex];
          if (curSong && Math.round(realDur) !== curSong.duration) {
            curSong.duration = Math.round(realDur);
            saveSongRequestConfig(true);
          }
        }
      }
    }
    startTimer();
    updatePlayerUI();
    renderSongQueue();
  } else if (event.data === YT.PlayerState.PAUSED) {
    if (Date.now() < isSeekingLockUntil) {
      // Ignorišemo privremeno PAUSED stanje dok YouTube procesira seekTo
      return;
    }
    if (userPausedManually || localSongQueue.length === 0) {
      isPlaying = false;
      stopTimer();
      updatePlayerUI();
      renderSongQueue();
    } else {
      // Ako je YouTube pauzirao zbog pozadine ili browser autoplay provere, automatski nastavi
      if (ytPlayer && ytPlayer.playVideo) {
        try {
          if (ytPlayer.unMute) ytPlayer.unMute();
          if (ytPlayer.setVolume) ytPlayer.setVolume(playerVolume || 80);
          ytPlayer.playVideo();
        } catch (_) { }
      }
    }
  }
}

async function onYtPlayerError(event) {
  const errCode = event ? event.data : '';
  console.warn('[YouTube Audio Engine] Video error:', errCode);
  if (!currentPlayingYtId || localSongQueue.length === 0) return;

  const currentSong = localSongQueue[currentSongIndex];
  if (!currentSong) return;

  // Greška 150 ili 101 znači da je vlasnik videa zabranio embedovanje (oEmbed 401)
  if (errCode === 150 || errCode === 101) {
    currentSong._embedErrorRetries = (currentSong._embedErrorRetries || 0) + 1;
    if (currentSong._embedErrorRetries <= 2) {
      const searchTerms = `${currentSong.artist && currentSong.artist !== 'YouTube' ? currentSong.artist + ' ' : ''}${currentSong.title || ''}`.trim();
      console.log(`[YouTube Audio Engine] Error ${errCode} na videu ${currentPlayingYtId}. Tražim alternativnu dostupnu verziju za: "${searchTerms}"`);
      showToast('info', 'Originalni video ne dozvoljava embedovanje. Pronalazim dostupnu verziju pesme...');

      try {
        const altRes = await fetch(`${getYtSearchEndpoint()}?q=${encodeURIComponent(searchTerms)}`, { signal: AbortSignal.timeout(5000) });
        if (altRes.ok) {
          const altData = await altRes.json();
          if (altData && altData.videoId && altData.videoId !== currentPlayingYtId) {
            currentSong.ytId = altData.videoId;
            currentSong.coverUrl = altData.coverUrl || `https://img.youtube.com/vi/${altData.videoId}/hqdefault.jpg`;
            if (altData.duration && altData.duration > 0) currentSong.duration = Math.round(Number(altData.duration));
            currentPlayingYtId = altData.videoId;
            currentTimeSeconds = 0;
            saveSongRequestConfig(true);
            renderSongQueue();
            updatePlayerUI();
            if (ytPlayer && typeof ytPlayer.loadVideoById === 'function') {
              ytPlayer.loadVideoById({ videoId: altData.videoId, startSeconds: 0 });
              if (ytPlayer.unMute) ytPlayer.unMute();
              if (ytPlayer.setVolume) ytPlayer.setVolume(playerVolume || 80);
              if (ytPlayer.playVideo) ytPlayer.playVideo();
            }
            return;
          }
        }
      } catch (e) {
        console.debug('[Kickot] Error finding alternative video:', e);
      }
    }
  }

  showToast('warning', 'Pesma sa YouTube-a nije dostupna za reprodukciju. Prelazim na sledeću...');
  setTimeout(() => {
    if (localSongQueue.length > 0 && !userPausedManually) {
      skipSong(true);
    }
  }, 1200);
}

function extractYouTubeId(urlOrText) {
  if (!urlOrText || typeof urlOrText !== 'string') return null;
  const cleaned = urlOrText.trim().replace(/^yt_/, '');
  if (/^[\w-]{11}$/.test(cleaned)) return cleaned;
  const match = urlOrText.match(/(?:youtu\.be\/|youtube\.com\/(?:embed\/|v\/|watch\?v=|watch\?.+&v=))([\w-]{11})/);
  return match && match[1] ? match[1] : null;
}

function startTimer() {
  if (playbackInterval) clearInterval(playbackInterval);
  playbackInterval = setInterval(() => {
    const currentSong = localSongQueue[currentSongIndex];
    if (!currentSong) {
      stopTimer();
      isPlaying = false;
      updatePlayerUI();
      return;
    }
    let hasLiveYtTime = false;
    if (Date.now() >= isSeekingLockUntil && ytPlayer && typeof ytPlayer.getCurrentTime === 'function') {
      try {
        const state = typeof ytPlayer.getPlayerState === 'function' ? ytPlayer.getPlayerState() : -1;
        if (state === 1) {
          const curr = ytPlayer.getCurrentTime();
          if (curr !== null && curr !== undefined && !isNaN(curr) && curr > 0) {
            currentTimeSeconds = Math.floor(curr);
            hasLiveYtTime = true;
          }
        }
        if (ytPlayer.getDuration && typeof ytPlayer.getDuration === 'function') {
          const realDur = ytPlayer.getDuration();
          if (realDur && !isNaN(realDur) && realDur > 0 && Math.round(realDur) !== currentSong.duration) {
            currentSong.duration = Math.round(realDur);
            renderSongQueue();
            saveSongRequestConfig(true);
          }
        }
      } catch (_) { }
    }

    if (!hasLiveYtTime && Date.now() >= isSeekingLockUntil) {
      currentTimeSeconds++;
    }

    // NIKADA ne prekidaj pesmu ako YouTube plejer aktivno reprodukuje zvuk! (PlayerState 1 = PLAYING, 3 = BUFFERING)
    let isYtActivelyStreaming = false;
    if (ytPlayer && typeof ytPlayer.getPlayerState === 'function') {
      const st = ytPlayer.getPlayerState();
      if (st === 1 || st === 3) {
        isYtActivelyStreaming = true;
      }
    }

    // Sigurnosni fallback auto-advance samo ako YouTube NIJE više aktivan, a vreme je premašilo trajanje za > 4s
    if (!isYtActivelyStreaming && currentSong.duration > 5 && currentTimeSeconds >= (currentSong.duration + 4)) {
      currentPlayingYtId = null;
      skipSong(true);
      return;
    }

    updatePlayerUI();
  }, 1000);
}

function stopTimer() {
  if (playbackInterval) {
    clearInterval(playbackInterval);
    playbackInterval = null;
  }
}

function formatDuration(secs) {
  if (!secs || isNaN(secs) || secs <= 0) return '0:00';
  const m = Math.floor(secs / 60);
  const s = String(secs % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function renderSongQueue() {
  const queueList = document.getElementById('songQueueList');
  const queueCount = document.getElementById('queueCount');
  if (!queueList) return;

  if (queueCount) queueCount.textContent = `${localSongQueue.length} pesama`;

  // Vizuelno ograničavanje Add dugmeta na osnovu plana
  const sqLimits = getPlanLimits();
  const addBtn = document.getElementById('songRequestAddBtn');
  const addInput = document.getElementById('songRequestInput');
  const isQueueFull = sqLimits.maxSongQueue !== Infinity && localSongQueue.length >= sqLimits.maxSongQueue;

  if (addBtn) {
    addBtn.disabled = isQueueFull;
    addBtn.style.opacity = isQueueFull ? '0.45' : '1';
    addBtn.style.cursor = isQueueFull ? 'not-allowed' : 'pointer';
    addBtn.title = isQueueFull ? `Queue limit dostignut (${localSongQueue.length}/${sqLimits.maxSongQueue}) — nadogradi paket` : '';
  }
  if (addInput) {
    addInput.disabled = isQueueFull;
    addInput.style.opacity = isQueueFull ? '0.5' : '1';
    addInput.placeholder = isQueueFull
      ? `Queue pun (${localSongQueue.length}/${sqLimits.maxSongQueue}) — nadogradi za veći queue`
      : 'Unesi YouTube link ili naziv pesme...';
  }

  if (localSongQueue.length === 0) {
    queueList.innerHTML = '<div class="sr-queue-empty">Red za puštanje je prazan. Dodajte pesmu dole levo ili sačekajte muzičku želju iz četa.</div>';
    return;
  }

  const defaultCover = 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=300&auto=format&fit=crop&q=80';

  queueList.innerHTML = localSongQueue.map((song, index) => {
    const isActive = index === currentSongIndex;
    const activeBg = isActive ? 'rgba(255, 0, 51, 0.08)' : 'rgba(255,255,255,0.015)';
    const activeBorder = isActive ? '1px solid rgba(255, 0, 51, 0.35)' : '1px solid var(--border-subtle)';
    const activeText = isActive ? '#FF0033' : '#fff';
    const cover = song.coverUrl || defaultCover;

    return `
      <div style="background: ${activeBg}; border: ${activeBorder}; padding: 10px 14px; border-radius: var(--radius-md); display: flex; align-items: center; justify-content: space-between; gap: 12px; transition: all 0.2s ease;">
        <div style="display: flex; align-items: center; gap: 12px; flex-grow: 1; overflow: hidden;">
          <img src="${cover}" alt="Cover" style="width: 38px; height: 38px; border-radius: 6px; object-fit: cover; flex-shrink: 0; border: 1px solid rgba(255,255,255,0.1);" />
          <div style="text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex-grow: 1;">
            <div style="font-size: 0.85rem; font-weight: 700; color: ${activeText}; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(song.title)}</div>
            <div style="font-size: 0.73rem; color: var(--text-muted); margin-top: 2px;">${song.artist ? escapeHtml(song.artist) + ' • ' : ''}Zatražio: ${escapeHtml(song.requester)} • ${formatDuration(song.duration)}</div>
          </div>
        </div>
        <div style="display: flex; align-items: center; gap: 5px; flex-shrink: 0;">
          ${isActive && isPlaying ? '<span style="font-size: 0.72rem; color: #FF0033; font-weight: 700; display: flex; align-items: center; gap: 4px; background: rgba(255,0,51,0.1); padding: 3px 8px; border-radius: 4px; border: 1px solid rgba(255,0,51,0.2);"><span class="status-dot" style="background: #FF0033; width:6px; height:6px; box-shadow:0 0 6px #FF0033;"></span> Svira</span>' : ''}
          ${!isActive && index > 1 ? `<button type="button" class="btn btn-sm btn-text" onclick="moveSongUp(${index})" style="color: var(--text-muted); cursor: pointer; padding: 4px; display: flex; align-items: center;" title="Pomeri gore"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="18 15 12 9 6 15"></polyline></svg></button>` : ''}
          ${!isActive && index >= 1 && index < localSongQueue.length - 1 ? `<button type="button" class="btn btn-sm btn-text" onclick="moveSongDown(${index})" style="color: var(--text-muted); cursor: pointer; padding: 4px; display: flex; align-items: center;" title="Pomeri dole"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="6 9 12 15 18 9"></polyline></svg></button>` : ''}
          ${!isActive ? `<button type="button" class="btn btn-sm btn-outline" onclick="playSongNow(${index})" style="font-size: 0.72rem; padding: 3px 8px; border-color: rgba(255,0,51,0.3); color: #FF0033;" title="Pusti odmah">Pusti</button>` : ''}
          <button type="button" class="btn btn-sm btn-text" onclick="removeSong(${index})" style="color: var(--text-muted); cursor: pointer; padding: 4px; display: flex; align-items: center; justify-content: center;" title="Ukloni pesmu">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
          </button>
        </div>
      </div>
    `;
  }).join('');
}

function updateMiniPlayerUI() {
  const miniPlayer = document.getElementById('srMiniPlayer');
  if (!miniPlayer) return;

  const currentSong = localSongQueue[currentSongIndex];
  if (!currentSong || localSongQueue.length === 0) {
    miniPlayer.style.display = 'none';
    return;
  }

  miniPlayer.style.display = 'flex';
  const miniTitle = document.getElementById('srMiniTitle');
  const miniRequester = document.getElementById('srMiniRequester');
  const miniCover = document.getElementById('srMiniCover');
  const miniPlayIcon = document.getElementById('srMiniPlayIcon');

  if (miniTitle) {
    miniTitle.textContent = currentSong.title || 'Pesma';
    miniTitle.title = (currentSong.artist ? `${currentSong.artist} - ` : '') + currentSong.title;
  }
  if (miniRequester) {
    miniRequester.textContent = currentSong.requester ? `@${currentSong.requester}` : 'Zahtev';
  }
  if (miniCover) {
    miniCover.src = currentSong.coverUrl || 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=100&auto=format&fit=crop&q=80';
    if (isPlaying) {
      miniCover.classList.add('playing');
    } else {
      miniCover.classList.remove('playing');
    }
  }
  if (miniPlayIcon) {
    if (isPlaying) {
      miniPlayIcon.innerHTML = '<rect x="4" y="3" width="5" height="18" fill="currentColor"/><rect x="15" y="3" width="5" height="18" fill="currentColor"/>';
    } else {
      miniPlayIcon.innerHTML = '<polygon points="5 3 19 12 5 21 5 3" fill="currentColor"/>';
    }
  }
}

function updatePlayerUI() {
  updateMiniPlayerUI();

  const playerTitle = document.getElementById('playerTitle');
  const playerRequester = document.getElementById('playerRequester');
  const playerProgress = document.getElementById('playerProgress');
  const playerCurrentTime = document.getElementById('playerCurrentTime');
  const playerTotalTime = document.getElementById('playerTotalTime');
  const playerDisk = document.getElementById('playerDisk');
  const playerCoverImg = document.getElementById('playerCoverImg');
  const playerSourceBadge = document.getElementById('playerSourceBadge');
  const playIcon = document.getElementById('playIcon');

  if (!playerTitle) return;

  const currentSong = localSongQueue[currentSongIndex];

  if (!currentSong) {
    playerTitle.textContent = 'Nema pesama u redu';
    playerRequester.textContent = 'Zatražite pesmu ispod ili u četu';
    if (playerProgress) playerProgress.style.width = '0%';
    if (playerCurrentTime) playerCurrentTime.textContent = '0:00';
    if (playerTotalTime) playerTotalTime.textContent = '0:00';
    if (playerCoverImg) { playerCoverImg.style.setProperty('display', 'none', 'important'); playerCoverImg.src = ''; }
    if (playerDisk) { playerDisk.style.setProperty('display', 'flex', 'important'); playerDisk.style.animationPlayState = 'paused'; }
    if (playerSourceBadge) playerSourceBadge.style.setProperty('display', 'none', 'important');
    if (playIcon) {
      playIcon.setAttribute('viewBox', '0 0 24 24');
      playIcon.style.marginLeft = '2px';
      playIcon.innerHTML = '<polygon points="5 3 19 12 5 21 5 3" fill="currentColor" />';
    }
    return;
  }

  // Preuzmi žive podatke iz YouTube plejera samo ako aktivno strimuje zvuk (state === 1)
  const player = ytPlayer || window.ytPlayer;
  if (Date.now() >= isSeekingLockUntil && player && typeof player.getCurrentTime === 'function' && isPlaying) {
    try {
      const state = typeof player.getPlayerState === 'function' ? player.getPlayerState() : -1;
      if (state === 1) {
        const cur = player.getCurrentTime();
        if (cur !== null && cur !== undefined && !isNaN(cur) && cur > 0) currentTimeSeconds = Math.floor(cur);
      }
    } catch (_) { }
  }
  if (player && typeof player.getDuration === 'function') {
    try {
      const d = player.getDuration();
      if (d && !isNaN(d) && d > 0 && Math.round(d) !== currentSong.duration) {
        currentSong.duration = Math.round(d);
        if (localSongQueue.length > 0) saveSongRequestConfig(true);
      }
    } catch (_) { }
  }

  const titleText = currentSong.artist ? `${currentSong.artist} - ${currentSong.title}` : currentSong.title;
  playerTitle.textContent = titleText;
  playerRequester.textContent = `Zatražio: ${currentSong.requester}`;
  if (playerTotalTime) playerTotalTime.textContent = formatDuration(currentSong.duration);
  if (playerCurrentTime) playerCurrentTime.textContent = formatDuration(currentTimeSeconds);
  if (playerProgress) {
    const pct = currentSong.duration > 0 ? Math.min(100, (currentTimeSeconds / currentSong.duration) * 100) : 0;
    playerProgress.style.setProperty('width', `${pct}%`, 'important');
  }

  if (currentSong.coverUrl && playerCoverImg) {
    playerCoverImg.src = currentSong.coverUrl;
    playerCoverImg.style.setProperty('display', 'block', 'important');
    if (playerDisk) playerDisk.style.setProperty('display', 'none', 'important');
  } else {
    if (playerCoverImg) playerCoverImg.style.setProperty('display', 'none', 'important');
    if (playerDisk) {
      playerDisk.style.setProperty('display', 'flex', 'important');
      playerDisk.style.animationPlayState = isPlaying ? 'running' : 'paused';
    }
  }

  if (playerSourceBadge) {
    playerSourceBadge.style.display = 'inline-block';
    playerSourceBadge.textContent = 'YouTube';
    playerSourceBadge.style.background = 'rgba(255, 0, 51, 0.85)';
  }

  if (playIcon) {
    playIcon.setAttribute('viewBox', '0 0 24 24');
    if (isPlaying) {
      playIcon.style.marginLeft = '0px';
      playIcon.innerHTML = '<rect x="6" y="4" width="4" height="16" fill="currentColor" /><rect x="14" y="4" width="4" height="16" fill="currentColor" />';
    } else {
      playIcon.style.marginLeft = '2px';
      playIcon.innerHTML = '<polygon points="6 4 20 12 6 20 6 4" fill="currentColor" />';
    }
  }

  const volSlider = document.getElementById('playerVolumeSlider');
  if (volSlider && volSlider.value != playerVolume && document.activeElement !== volSlider) {
    volSlider.value = playerVolume;
  }
}

async function playCurrentAudio() {
  const currentSong = localSongQueue[currentSongIndex];
  if (!currentSong) {
    isPlaying = false;
    currentPlayingYtId = null;
    stopTimer();
    updatePlayerUI();
    return;
  }

  ensureAudioPipelineActive();
  userPausedManually = false;

  let ytId = currentSong.ytId || extractYouTubeId(currentSong.id) || extractYouTubeId(currentSong.title);

  if (!ytId) {
    const query = `${currentSong.artist && currentSong.artist !== 'YouTube' ? currentSong.artist + ' ' : ''}${currentSong.title}`;
    ytId = await searchYouTubeVideoId(query);
    if (ytId) {
      currentSong.ytId = ytId;
      currentSong.coverUrl = `https://img.youtube.com/vi/${ytId}/hqdefault.jpg`;
    }
  } else if (!currentSong.coverUrl) {
    currentSong.coverUrl = `https://img.youtube.com/vi/${ytId}/hqdefault.jpg`;
  }

  // Ako ova ista pesma već aktivno svira u plejeru, ne prekidaj je ponovnim učitavanjem
  if (ytId && currentPlayingYtId === ytId && isPlaying && ytPlayer && typeof ytPlayer.getPlayerState === 'function') {
    const st = ytPlayer.getPlayerState();
    if (st === 1 || st === 3) {
      try {
        if (ytPlayer.unMute) ytPlayer.unMute();
        if (ytPlayer.setVolume) ytPlayer.setVolume(playerVolume || 80);
      } catch (_) { }
      return;
    }
  }

  currentPlayingYtId = ytId;
  currentTimeSeconds = 0;

  if (ytPlayer && ytId && (isYtReady || typeof ytPlayer.loadVideoById === 'function')) {
    try {
      if (ytPlayer.unMute) ytPlayer.unMute();
      if (ytPlayer.setVolume) ytPlayer.setVolume(playerVolume || 80);
    } catch (_) { console.debug('[Kickot] Handled non-critical error:', _); }

    if (ytPlayer.loadVideoById) {
      ytPlayer.loadVideoById({
        videoId: ytId,
        startSeconds: 0
      });
      if (ytPlayer.playVideo) {
        try {
          ytPlayer.playVideo();
        } catch (_) { }
      }
      try {
        if (ytPlayer.unMute) ytPlayer.unMute();
        if (ytPlayer.setVolume) ytPlayer.setVolume(playerVolume || 80);
      } catch (_) { }

      // Watchdog koji prati startovanje i garantuje odmutiran ton i zadatu jačinu čim krene streaming
      let bgCheckCount = 0;
      const bgWatchdog = setInterval(() => {
        bgCheckCount++;
        if (!isPlaying || !ytPlayer || bgCheckCount > 30) {
          clearInterval(bgWatchdog);
          return;
        }
        try {
          const state = ytPlayer.getPlayerState ? ytPlayer.getPlayerState() : -1;
          if (ytPlayer.getDuration && typeof ytPlayer.getDuration === 'function') {
            const d = ytPlayer.getDuration();
            const curSong = localSongQueue[currentSongIndex];
            if (d && !isNaN(d) && d > 0 && curSong && Math.round(d) !== curSong.duration) {
              curSong.duration = Math.round(d);
              updatePlayerUI();
              renderSongQueue();
              saveSongRequestConfig(true);
            }
          }
          if (state === 1) { // 1 = PLAYING!
            if (ytPlayer.unMute) ytPlayer.unMute();
            if (ytPlayer.setVolume) ytPlayer.setVolume(playerVolume || 80);
            if (typeof ytPlayer.isMuted === 'function' && !ytPlayer.isMuted()) {
              clearInterval(bgWatchdog);
            }
          } else if (state === 2 || state === -1 || state === 5) {
            if (ytPlayer.playVideo) ytPlayer.playVideo();
          }
        } catch (_) { }
      }, 250);
    }
    isPlaying = true;
    startTimer();
  } else {
    // Ako YouTube API još uvek učitava u pozadini, pokreni ga sa tačnim video ID-jem
    pendingPlay = true;
    isPlaying = true;
    startTimer();
    initYouTubeAudioEngine(ytId);
  }
  updatePlayerUI();
  renderSongQueue();
}

async function togglePlayback() {
  if (localSongQueue.length === 0) {
    showToast('info', 'Dodajte najpre neku pesmu u red.');
    return;
  }

  ensureAudioPipelineActive();

  if (isPlaying) {
    isPlaying = false;
    userPausedManually = true;
    if (ytPlayer && ytPlayer.pauseVideo) {
      ytPlayer.pauseVideo();
    }
    stopTimer();
  } else {
    isPlaying = true;
    userPausedManually = false;
    if (ytPlayer && typeof ytPlayer.getPlayerState === 'function') {
      const state = ytPlayer.getPlayerState();
      if (state === -1 || state === 5 || state === 0 || state === undefined) {
        playCurrentAudio();
      } else {
        try {
          if (ytPlayer.unMute) ytPlayer.unMute();
          if (ytPlayer.setVolume) ytPlayer.setVolume(playerVolume || 80);
          if (ytPlayer.playVideo) ytPlayer.playVideo();
        } catch (_) { console.debug('[Kickot] Handled non-critical error:', _); }
        startTimer();
      }
    } else {
      playCurrentAudio();
    }
  }

  updatePlayerUI();
  renderSongQueue();
}

async function skipSong(isAutoAdvance = false) {
  stopTimer();
  currentTimeSeconds = 0;
  currentPlayingYtId = null;

  if (localSongQueue.length > 0) {
    localSongQueue.splice(currentSongIndex, 1);
    currentSongIndex = 0;
  }

  saveSongRequestConfig(true);

  if (localSongQueue.length === 0) {
    isPlaying = false;
    if (ytPlayer && ytPlayer.stopVideo) {
      try { ytPlayer.stopVideo(); } catch (_) { }
    }
    if (!isAutoAdvance) {
      showToast('info', 'Završeno puštanje svih pesama iz reda.');
    }
  } else {
    playCurrentAudio();
    if (!isAutoAdvance) {
      showToast('info', 'Pesma je preskočena.');
    }
  }

  updatePlayerUI();
  renderSongQueue();
}

async function previousSong() {
  stopTimer();

  if (currentTimeSeconds > 3) {
    currentTimeSeconds = 0;
    if (window.ytPlayer && typeof window.ytPlayer.seekTo === 'function') {
      try { window.ytPlayer.seekTo(0); } catch (_) { console.debug('[Kickot] Handled non-critical error:', _); }
    }
  } else {
    currentTimeSeconds = 0;
    if (currentSongIndex > 0) {
      currentSongIndex--;
    } else {
      currentSongIndex = 0;
    }
  }

  playCurrentAudio();
}

function syncSongQueueFromRemote(newQueue) {
  if (!Array.isArray(newQueue)) return;

  const wasEmpty = localSongQueue.length === 0;
  const currentlyPlaying = localSongQueue[currentSongIndex];

  const isYtActivelyStreaming = ytPlayer && typeof ytPlayer.getPlayerState === 'function' &&
    (ytPlayer.getPlayerState() === 1 || ytPlayer.getPlayerState() === 3);
  const isPlaybackActive = isPlaying || isYtActivelyStreaming;

  // 1. Ako je red prazan u bazi:
  if (newQueue.length === 0) {
    localSongQueue = [];
    currentSongIndex = 0;
    currentTimeSeconds = 0;
    isPlaying = false;
    currentPlayingYtId = null;
    stopTimer();
    if (ytPlayer && ytPlayer.stopVideo) {
      try { ytPlayer.stopVideo(); } catch (_) { }
    }
    renderSongQueue();
    updatePlayerUI();
    return;
  }

  // 2. Ako ništa nije sviralo ili je red bio prazan, a stigle su nove pesme -> startuj automatski!
  if (!isPlaybackActive || wasEmpty || !currentlyPlaying) {
    localSongQueue = newQueue;
    currentSongIndex = 0;
    renderSongQueue();
    updatePlayerUI();
    playCurrentAudio();
    return;
  }

  // 3. Ako pesma već svira -> zadrži trenutnu pesmu i njenu poziciju, a ažuriraj ostatak reda
  const matchIdx = newQueue.findIndex(s =>
    (s.id && currentlyPlaying.id && s.id === currentlyPlaying.id) ||
    (s.ytId && currentlyPlaying.ytId && s.ytId === currentlyPlaying.ytId) ||
    (s.title === currentlyPlaying.title && s.requester === currentlyPlaying.requester)
  );

  if (matchIdx !== -1) {
    // Sačuvaj stvarno trajanje očitano sa YouTube API-ja
    if (currentlyPlaying.duration && currentlyPlaying.duration > 0) {
      newQueue[matchIdx].duration = currentlyPlaying.duration;
    }
    if (matchIdx > 0) {
      newQueue.splice(0, matchIdx);
    }
    localSongQueue = newQueue;
    currentSongIndex = 0;
  } else {
    // Ako je trenutna pesma uklonjena u bazi sa drugog uređaja ili preko !skip komande u četu
    localSongQueue = newQueue;
    currentSongIndex = 0;
    currentTimeSeconds = 0;
    currentPlayingYtId = null;
    stopTimer();
    if (localSongQueue.length > 0) {
      isPlaying = true;
      playCurrentAudio();
    } else {
      isPlaying = false;
      if (ytPlayer && ytPlayer.stopVideo) {
        try { ytPlayer.stopVideo(); } catch (_) { }
      }
    }
  }

  renderSongQueue();
  updatePlayerUI();
  setTimeout(enrichQueueDurations, 600);
}

async function saveSongRequestConfig(silent) {
  if (!activeChannel) return;

  const masterToggle = document.getElementById('cfgFeatureSongRequestMaster');
  const songToggle = document.getElementById('cfgSongRequestEnabled');
  const rankSelect = document.getElementById('cfgSongRequestRank');
  const costInput = document.getElementById('cfgSongRequestCost');
  const maxDurationInput = document.getElementById('cfgSongRequestMaxDuration');
  const maxPerUserInput = document.getElementById('cfgSongRequestMaxPerUser');

  const isMasterEnabled = masterToggle ? masterToggle.checked : true;
  const isEnabled = songToggle ? songToggle.checked : true;

  const costPoints = costInput ? parseInt(costInput.value) || 0 : 0;
  const maxDur = maxDurationInput ? parseInt(maxDurationInput.value) || 360 : 360;
  const maxPerUser = maxPerUserInput ? parseInt(maxPerUserInput.value) || 3 : 3;
  const role = rankSelect ? rankSelect.value : 'everyone';

  try {
    localStorage.setItem(`sr_max_per_user_${activeChannel.id}`, maxPerUser);
    const { error } = await sb.from('song_request')
      .upsert({
        channel_id: activeChannel.id,
        type: 'config',
        enabled: isMasterEnabled && isEnabled,
        request_role: role,
        cost_points: costPoints,
        max_duration_seconds: maxDur,
        queue: localSongQueue,
        updated_at: new Date().toISOString()
      }, { onConflict: 'channel_id,type' });

    if (error) {
      if (!silent) showToast('error', 'Greška pri čuvanju podešavanja song request-a');
      return;
    }
  } catch (err) {
    if (!silent) showToast('error', 'Mrežna greška pri čuvanju podešavanja song request-a');
    return;
  }

  if (!silent) {
    showToast('success', 'Song Request podešavanja uspešno sačuvana u song_request!');
  }

  notifyBotToReload();
  updateOverviewModulesUI();
}

let preMuteVolume = 50;

function toggleMute() {
  if (playerVolume > 0) {
    preMuteVolume = playerVolume;
    updateVolume(0);
  } else {
    updateVolume(preMuteVolume || 50);
  }
}

async function updateVolume(val) {
  playerVolume = parseInt(val) || 0;
  try {
    localStorage.setItem('kickot_sr_volume', String(playerVolume));
  } catch (_) { }
  const slider = document.getElementById('playerVolumeSlider');
  if (slider && slider.value != playerVolume) {
    slider.value = playerVolume;
  }
  const volIcon = document.getElementById('volumeIcon') || document.querySelector('.sr-volume-container svg');
  if (volIcon) {
    if (playerVolume === 0) {
      volIcon.innerHTML = '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><line x1="23" y1="9" x2="17" y2="15"></line><line x1="17" y1="9" x2="23" y2="15"></line>';
      volIcon.style.stroke = '#EF4444';
    } else {
      volIcon.innerHTML = '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07"></path>';
      volIcon.style.stroke = 'var(--text-muted)';
    }
  }
  if (ytPlayer) {
    try {
      if (playerVolume > 0 && ytPlayer.unMute) {
        ytPlayer.unMute();
      }
      if (ytPlayer.setVolume) {
        ytPlayer.setVolume(playerVolume);
      }
    } catch (_) { }
  }
}

function moveSongUp(index) {
  if (index <= 1 || index >= localSongQueue.length) return;
  const temp = localSongQueue[index];
  localSongQueue[index] = localSongQueue[index - 1];
  localSongQueue[index - 1] = temp;
  renderSongQueue();
  saveSongRequestConfig(true);
  showToast('info', 'Pesma pomerena naviše u redu.');
}

function moveSongDown(index) {
  if (index < 1 || index >= localSongQueue.length - 1) return;
  const temp = localSongQueue[index];
  localSongQueue[index] = localSongQueue[index + 1];
  localSongQueue[index + 1] = temp;
  renderSongQueue();
  saveSongRequestConfig(true);
  showToast('info', 'Pesma pomerena naniže u redu.');
}

function seekPlayer(event) {
  const currentSong = localSongQueue[currentSongIndex];
  if (!currentSong) return;

  const barWrap = document.querySelector('.sr-progress-bar-wrap') || event.currentTarget;
  const rect = barWrap.getBoundingClientRect();
  const clickX = event.clientX - rect.left;
  const width = rect.width;
  if (width <= 0) return;
  const pct = Math.max(0, Math.min(1, clickX / width));

  const player = ytPlayer || window.ytPlayer;
  let effectiveDuration = currentSong.duration || 0;
  if (player && typeof player.getDuration === 'function') {
    const d = player.getDuration();
    if (d && !isNaN(d) && d > 0) effectiveDuration = Math.round(d);
  }

  const targetSeconds = Math.floor(pct * effectiveDuration);
  currentTimeSeconds = targetSeconds;
  isSeekingLockUntil = Date.now() + 1500;

  if (player && typeof player.seekTo === 'function') {
    try {
      player.seekTo(targetSeconds, true);
    } catch (e) { console.debug('[Kickot] Handled non-critical error:', e); }
  }

  // Ako nije sviralo, automatski pokreni reprodukciju
  if (!isPlaying && player && typeof player.playVideo === 'function') {
    try {
      if (player.unMute) player.unMute();
      player.playVideo();
    } catch (_) {}
  }
  isPlaying = true;
  startTimer();

  const playerProgress = document.getElementById('playerProgress');
  const playerCurrentTime = document.getElementById('playerCurrentTime');
  if (playerProgress) playerProgress.style.setProperty('width', `${pct * 100}%`, 'important');
  if (playerCurrentTime) playerCurrentTime.textContent = formatDuration(targetSeconds);

  updatePlayerUI();
}

function getYtSearchEndpoint() {
  if (typeof window !== 'undefined' && window.location) {
    if (window.location.protocol === 'file:' || window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
      return 'https://kickall.app/.netlify/functions/yt-search';
    }
  }
  return '/.netlify/functions/yt-search';
}

async function searchYouTubeVideoId(query) {
  if (!query) return null;
  const directId = extractYouTubeId(query);
  if (directId) return directId;

  const cleanQuery = query.trim();

  // 1. Zvanični KickALL Netlify Backend Search Endpoint
  try {
    const res = await fetch(`${getYtSearchEndpoint()}?q=${encodeURIComponent(cleanQuery)}`, { signal: AbortSignal.timeout(4500) });
    if (res.ok) {
      const data = await res.json();
      if (data && data.videoId) {
        return data.videoId;
      }
    }
  } catch (e) { console.debug('[Kickot] Handled non-critical error:', e); }

  return null;
}

async function fetchExactYouTubeDuration(ytId) {
  if (!ytId) return 0;

  // 1. Proveri da li ytPlayer trenutno ima ovaj video
  if (ytPlayer && typeof ytPlayer.getDuration === 'function') {
    try {
      const d = ytPlayer.getDuration();
      if (d && !isNaN(d) && d > 0) return Math.round(d);
    } catch (_) { }
  }

  // 2. Zvanični Netlify Backend search endpoint
  try {
    const res = await fetch(`${getYtSearchEndpoint()}?q=${encodeURIComponent(ytId)}`, { signal: AbortSignal.timeout(4500) });
    if (res.ok) {
      const data = await res.json();
      if (data && data.duration && data.duration > 0) {
        return Math.round(Number(data.duration));
      }
    }
  } catch (e) { console.debug('[Kickot] Handled non-critical error:', e); }

  return 0;
}

let isEnrichingDurations = false;
async function enrichQueueDurations() {
  if (isEnrichingDurations || !localSongQueue || localSongQueue.length === 0) return;
  isEnrichingDurations = true;
  let hasUpdates = false;

  try {
    for (let i = 0; i < localSongQueue.length; i++) {
      const song = localSongQueue[i];
      if (!song) continue;
      // Ako pesma ima podrazumevano trajanje (210s) ili nema trajanje
      if (!song.duration || song.duration === 210 || song.duration <= 0) {
        const ytId = song.ytId || extractYouTubeId(song.id) || extractYouTubeId(song.title);
        if (ytId) {
          const exactDur = await fetchExactYouTubeDuration(ytId);
          if (exactDur > 0 && exactDur !== song.duration) {
            song.duration = exactDur;
            hasUpdates = true;
            renderSongQueue();
            updatePlayerUI();
          }
        }
      }
    }
    if (hasUpdates) {
      saveSongRequestConfig(true);
    }
  } finally {
    isEnrichingDurations = false;
  }
}

async function resolveYouTubeSongSmart(query) {
  if (!query) return null;
  const cleanQuery = query.trim();

  // 1. Direktan YouTube link / ID
  const ytIdMatch = extractYouTubeId(cleanQuery);
  if (ytIdMatch) {
    let exactDuration = await fetchExactYouTubeDuration(ytIdMatch);
    let title = `YouTube Track (${ytIdMatch})`;
    let artist = 'YouTube';
    try {
      const oembedRes = await fetch(`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${ytIdMatch}&format=json`);
      if (oembedRes.ok) {
        const oembed = await oembedRes.json();
        if (oembed.title) title = oembed.title;
        if (oembed.author_name) artist = oembed.author_name;
      }
    } catch (e) { console.debug('[Kickot] Handled non-critical error:', e); }

    if (!exactDuration || exactDuration <= 0) {
      try {
        const ytRes = await fetch(`${getYtSearchEndpoint()}?q=${encodeURIComponent(ytIdMatch)}`, { signal: AbortSignal.timeout(4500) });
        if (ytRes.ok) {
          const data = await ytRes.json();
          if (data && data.duration && data.duration > 0) exactDuration = Math.round(Number(data.duration));
          if (data && data.title && title.startsWith('YouTube Track')) title = data.title;
          if (data && data.uploader && artist === 'YouTube') artist = data.uploader;
        }
      } catch (_) { }
    }

    return {
      ytId: ytIdMatch,
      title: title,
      artist: artist,
      coverUrl: `https://img.youtube.com/vi/${ytIdMatch}/hqdefault.jpg`,
      duration: exactDuration > 0 ? exactDuration : 210
    };
  }

  // 2. Netlify Serverless YouTube Search
  try {
    const ytRes = await fetch(`${getYtSearchEndpoint()}?q=${encodeURIComponent(cleanQuery)}`, { signal: AbortSignal.timeout(5000) });
    if (ytRes.ok) {
      const data = await ytRes.json();
      if (data && data.videoId) {
        let artist = data.uploader || 'YouTube';
        let title = data.title || cleanQuery;
        if (title.includes(' - ')) {
          const parts = title.split(' - ');
          artist = parts[0].trim();
          title = parts.slice(1).join(' - ').trim();
        }
        let exactDuration = data.duration ? Math.round(Number(data.duration)) : 0;
        if (!exactDuration || exactDuration <= 0) {
          exactDuration = await fetchExactYouTubeDuration(data.videoId);
        }
        return {
          ytId: data.videoId,
          title: title,
          artist: artist,
          coverUrl: data.coverUrl || `https://img.youtube.com/vi/${data.videoId}/hqdefault.jpg`,
          duration: exactDuration > 0 ? exactDuration : 210
        };
      }
    }
  } catch (e) { console.debug('[Kickot] Handled non-critical error:', e); }

  // 3. Fallback: Pronađi Video ID preko klijentskog hendlera
  const foundYtId = await searchYouTubeVideoId(cleanQuery);
  let artist = '';
  let title = cleanQuery;
  if (cleanQuery.includes(' - ')) {
    const parts = cleanQuery.split(' - ');
    artist = parts[0].trim();
    title = parts.slice(1).join(' - ').trim();
  }

  let exactDuration = await fetchExactYouTubeDuration(foundYtId);

  return {
    ytId: foundYtId,
    title: title,
    artist: artist,
    coverUrl: foundYtId ? `https://img.youtube.com/vi/${foundYtId}/hqdefault.jpg` : 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=300&auto=format&fit=crop&q=80',
    duration: exactDuration > 0 ? exactDuration : 210
  };
}

async function requestSong() {
  const inputEl = document.getElementById('songRequestInput');
  if (!inputEl) return;
  const rawInput = inputEl.value ? inputEl.value.trim() : '';

  if (!rawInput) {
    showToast('info', 'Molimo unesite naziv pesme, izvođača ili YouTube link.');
    return;
  }

  const queueLimits = getPlanLimits();
  if (queueLimits.maxSongQueue !== Infinity && localSongQueue.length >= queueLimits.maxSongQueue) {
    showToast('warning', `Dostignut je limit od ${queueLimits.maxSongQueue} pesama u redu za ${queueLimits.name} paket! Nadogradi za veći queue.`);
    openUpgradeModal('general');
    return;
  }

  const addBtn = document.getElementById('songRequestAddBtn');
  if (addBtn) {
    addBtn.disabled = true;
    addBtn.innerHTML = 'Tražim...';
  }

  showToast('info', `Tražim pesmu "${rawInput}" na YouTube-u...`);

  const resolved = await resolveYouTubeSongSmart(rawInput);

  if (addBtn) {
    addBtn.disabled = false;
    addBtn.innerHTML = 'Dodaj';
  }

  if (!resolved) {
    showToast('error', 'Nije bilo moguće pronaći pesmu.');
    return;
  }

  const maxDurationInput = document.getElementById('cfgSongRequestMaxDuration');
  const maxDuration = maxDurationInput ? parseInt(maxDurationInput.value) || 360 : 360;

  const requesterName = (activeChannel && activeChannel.username) ? `Strimer (${activeChannel.username})` : 'Strimer';

  const newSong = {
    id: 'yt_' + (resolved.ytId || Date.now()),
    ytId: resolved.ytId,
    title: resolved.title,
    artist: resolved.artist,
    requester: requesterName,
    duration: Math.min(resolved.duration || 210, maxDuration),
    source: 'youtube',
    coverUrl: resolved.coverUrl
  };

  localSongQueue.push(newSong);
  inputEl.value = '';

  renderSongQueue();
  updatePlayerUI();
  saveSongRequestConfig(true);

  if (localSongQueue.length === 1 && !isPlaying) {
    playCurrentAudio();
  }

  showToast('success', `Pronađena pesma: "${resolved.artist ? resolved.artist + ' - ' : ''}${resolved.title}"`);
}

function removeSong(index) {
  if (index < 0 || index >= localSongQueue.length) return;

  const isCurrent = (index === currentSongIndex);
  const wasPlaying = isPlaying;
  const removed = localSongQueue.splice(index, 1)[0];

  if (localSongQueue.length === 0) {
    isPlaying = false;
    stopTimer();
    currentTimeSeconds = 0;
    currentSongIndex = 0;
    if (ytPlayer && ytPlayer.stopVideo) {
      try { ytPlayer.stopVideo(); } catch (_) { console.debug('[Kickot] Handled non-critical error:', _); }
    }
  } else if (isCurrent) {
    currentTimeSeconds = 0;
    if (currentSongIndex >= localSongQueue.length) {
      currentSongIndex = 0;
    }
    if (wasPlaying) {
      playCurrentAudio();
    } else {
      if (ytPlayer && ytPlayer.stopVideo) {
        try { ytPlayer.stopVideo(); } catch (_) { console.debug('[Kickot] Handled non-critical error:', _); }
      }
    }
  } else if (index < currentSongIndex) {
    currentSongIndex = Math.max(0, currentSongIndex - 1);
  }

  renderSongQueue();
  updatePlayerUI();
  saveSongRequestConfig(true);

  showToast('info', `Pesma "${removed ? removed.title : ''}" je uklonjena iz reda.`);
}

function clearSongQueue() {
  if (localSongQueue.length === 0) {
    showToast('info', 'Red sa pesmama je već prazan.');
    return;
  }

  localSongQueue = [];
  currentSongIndex = 0;
  currentTimeSeconds = 0;
  isPlaying = false;
  stopTimer();
  if (ytPlayer && ytPlayer.stopVideo) {
    try { ytPlayer.stopVideo(); } catch (_) { console.debug('[Kickot] Handled non-critical error:', _); }
  }

  renderSongQueue();
  updatePlayerUI();
  saveSongRequestConfig(true);

  showToast('info', 'Red sa pesmama je uspešno očišćen.');
}

function playSongNow(index) {
  if (index < 0 || index >= localSongQueue.length) return;

  // Sve pesme pre izabrane su već odsvirane -> uklanjamo ih iz reda
  if (index > 0) {
    localSongQueue.splice(0, index);
  }
  currentSongIndex = 0;
  currentTimeSeconds = 0;
  currentPlayingYtId = null;
  isPlaying = true;

  playCurrentAudio();
  saveSongRequestConfig(true);
}

// Bind handlers globally to window for HTML event availability
window.requestSong = requestSong;
window.removeSong = removeSong;
window.clearSongQueue = clearSongQueue;
window.playSongNow = playSongNow;
window.togglePlayback = togglePlayback;
window.skipSong = skipSong;
window.previousSong = previousSong;
window.updateVolume = updateVolume;
window.seekPlayer = seekPlayer;
window.saveSongRequestConfig = saveSongRequestConfig;
window.syncSongQueueFromRemote = syncSongQueueFromRemote;
window.updateMiniPlayerUI = updateMiniPlayerUI;
window.switchEconomyTab = switchEconomyTab;
window.updateEconomyPreviews = updateEconomyPreviews;
window.saveEconomyConfig = saveEconomyConfig;
window.saveMinigamesConfig = saveMinigamesConfig;
window.switchMinigamesTab = switchMinigamesTab;
window.updateMinigamesStatsDisplay = updateMinigamesStatsDisplay;
window.setMinigamesMaxBetPreset = setMinigamesMaxBetPreset;
window.selectSimGame = selectSimGame;
window.setSimBetPreset = setSimBetPreset;
window.setRouletteBetChoice = setRouletteBetChoice;
window.setCoinflipChoice = setCoinflipChoice;
window.simTriggerFun = simTriggerFun;
window.copyMiniCommand = copyMiniCommand;
window.copySimChatResult = copySimChatResult;
window.copyAllCommandsGuide = copyAllCommandsGuide;
window.runSimulatedGame = runSimulatedGame;
window.filterMinigamesCatalog = filterMinigamesCatalog;
window.searchMinigamesCatalog = searchMinigamesCatalog;
window.testGameInSimulator = testGameInSimulator;
window.openCreateStoreItemModal = openCreateStoreItemModal;
window.saveStoreItem = saveStoreItem;
window.editStoreItem = editStoreItem;
window.deleteStoreItem = deleteStoreItem;
window.simulirajKupovinuArtikla = simulirajKupovinuArtikla;
window.approveRedemption = approveRedemption;
window.rejectRedemption = rejectRedemption;
window.renderEconomyLeaderboard = renderEconomyLeaderboard;
window.openEditUserPointsModal = openEditUserPointsModal;
window.divorceConfirm = divorceConfirm;
window.openFeedbackModal = openFeedbackModal;
window.openHelpModal = openHelpModal;
window.openDocsModal = openDocsModal;
window.onFeedbackTypeChange = onFeedbackTypeChange;
window.handleFeedbackFormSubmit = handleFeedbackFormSubmit;
window.syncLatestKickAvatar = syncLatestKickAvatar;
window.toggleModuleFromOverview = toggleModuleFromOverview;
window.handleCustomBotNameInput = handleCustomBotNameInput;
window.copyCustomBotModCmd = copyCustomBotModCmd;
window.promptCustomBotAuthModal = promptCustomBotAuthModal;
window.confirmCustomBotAuth = confirmCustomBotAuth;
window.disconnectCustomBot = disconnectCustomBot;
window.updateCustomBotStatusUI = updateCustomBotStatusUI;
window.getBotSenderIdentity = getBotSenderIdentity;
window.enrichQueueDurations = enrichQueueDurations;

// Initial rendering of notification content on page load
window.addEventListener('DOMContentLoaded', () => {
  // Hide notification badge if there are no unread notifications on start
  const _hasUnread = notifications.some(n => !n.read);
  const _badge = document.getElementById('notifBadge');
  updateNotifBadgeUI();
  renderNotifContent();
  renderSongQueue();
  updatePlayerUI();
  setTimeout(enrichQueueDurations, 1200);
});


// ── Economy & Ranking System Logic ──
function switchEconomyTab(tabName) {
  currentEconomyTab = tabName;
  localStorage.setItem('active-economy-tab', tabName);
  const configTab = document.getElementById('ecoSubPanelConfig');
  const storeTab = document.getElementById('ecoSubPanelStore');
  const lbTab = document.getElementById('ecoSubPanelLeaderboard');

  const btnConfig = document.getElementById('ecoTabBtnConfig');
  const btnStore = document.getElementById('ecoTabBtnStore');
  const btnLb = document.getElementById('ecoTabBtnLeaderboard');

  if (configTab) configTab.style.display = tabName === 'config' ? 'block' : 'none';
  if (storeTab) storeTab.style.display = tabName === 'store' ? 'block' : 'none';
  if (lbTab) lbTab.style.display = tabName === 'leaderboard' ? 'block' : 'none';

  if (btnConfig) {
    btnConfig.classList.toggle('btn-primary', tabName === 'config');
    btnConfig.classList.toggle('btn-outline', tabName !== 'config');
    btnConfig.classList.toggle('active', tabName === 'config');
  }
  if (btnStore) {
    btnStore.classList.toggle('btn-primary', tabName === 'store');
    btnStore.classList.toggle('btn-outline', tabName !== 'store');
    btnStore.classList.toggle('active', tabName === 'store');
  }
  if (btnLb) {
    btnLb.classList.toggle('btn-primary', tabName === 'leaderboard');
    btnLb.classList.toggle('btn-outline', tabName !== 'leaderboard');
    btnLb.classList.toggle('active', tabName === 'leaderboard');
  }

  if (tabName === 'store') {
    renderStoreItems();
    renderStoreRedemptions();
  } else if (tabName === 'leaderboard') {
    if (!Array.isArray(allLeaderboard) || allLeaderboard.length === 0) {
      if (typeof loadLeaderboard === 'function') {
        loadLeaderboard().then(() => renderEconomyLeaderboard()).catch(() => renderEconomyLeaderboard());
      } else {
        renderEconomyLeaderboard();
      }
    } else {
      renderEconomyLeaderboard();
    }
  }
}

function updateEconomyPreviews() {
  const valuta = document.getElementById('cfgCurrencyName')?.value.trim() || 'Koins';
  const firstJoin = parseInt(document.getElementById('cfgFirstInteractionBonus')?.value, 10) || 100;
  const watchtime = parseInt(document.getElementById('cfgPointsPerWatchtime')?.value, 10) || 20;
  const subMult = parseFloat(document.getElementById('cfgSubMultiplier')?.value) || 2.0;
  const perSub = parseInt(document.getElementById('cfgPointsPerSub')?.value, 10) || 1000;
  const perGiftSub = parseInt(document.getElementById('cfgPointsPerGiftSub')?.value, 10) || 2000;
  const perKicks = parseInt(document.getElementById('cfgPointsPer100Kicks')?.value, 10) || 500;
  const dailyStreak = parseInt(document.getElementById('cfgPointsDailyStreak')?.value, 10) || 150;

  const pFirst = document.getElementById('previewFirstJoin');
  const pWatch = document.getElementById('previewWatchtime');
  const pSubMult = document.getElementById('previewSubMult');
  const pSubBonus = document.getElementById('previewSubBonus');
  const pKicks = document.getElementById('previewKicksBonus');
  const pStreak = document.getElementById('previewDailyStreak');
  const pTitle = document.getElementById('previewCurrencyTitle');

  if (pTitle) pTitle.textContent = valuta;
  if (pFirst) pFirst.textContent = `+${firstJoin.toLocaleString()} ${valuta}`;
  if (pWatch) pWatch.textContent = `+${watchtime.toLocaleString()} ${valuta}`;
  if (pSubMult) pSubMult.textContent = `${subMult.toFixed(1)}x Bonus`;
  if (pSubBonus) pSubBonus.textContent = `+${perSub.toLocaleString()} / +${perGiftSub.toLocaleString()}`;
  if (pKicks) pKicks.textContent = `+${perKicks.toLocaleString()} ${valuta}`;
  if (pStreak) pStreak.textContent = `+${dailyStreak.toLocaleString()} ${valuta}/dan`;
}

async function saveEconomyConfig(silent = false) {
  if (!activeChannel) return;

  const ecoSettings = {
    currency_name: document.getElementById('cfgCurrencyName')?.value.trim() || 'Koins',
    points_per_msg: parseInt(document.getElementById('cfgPointsPerMsg')?.value, 10) || 5,
    smart_chat_validation: document.getElementById('cfgSmartChatValidation')?.checked ?? true,
    first_interaction_bonus: parseInt(document.getElementById('cfgFirstInteractionBonus')?.value, 10) || 100,
    points_per_watchtime: parseInt(document.getElementById('cfgPointsPerWatchtime')?.value, 10) || 20,
    level_up_announce: document.getElementById('cfgLevelUpAnnounce')?.checked ?? true,
    sub_multiplier: parseFloat(document.getElementById('cfgSubMultiplier')?.value) || 2.0,
    sub_bonus_per_msg: parseInt(document.getElementById('cfgSubBonusPerMsg')?.value, 10) || 10,
    points_per_sub: parseInt(document.getElementById('cfgPointsPerSub')?.value, 10) || 1000,
    points_per_gift_sub: parseInt(document.getElementById('cfgPointsPerGiftSub')?.value, 10) || 2000,
    points_per_100_kicks: parseInt(document.getElementById('cfgPointsPer100Kicks')?.value, 10) || 500,
    points_daily_streak: parseInt(document.getElementById('cfgPointsDailyStreak')?.value, 10) || 150,
    points_per_raid: parseInt(document.getElementById('cfgPointsPerRaid')?.value, 10) || 300,
    gamble_enabled: document.getElementById('cfgGambleEnabled')?.checked ?? true,
    max_gamble_amount: parseInt(document.getElementById('cfgMinigamesMaxBet')?.value, 10) || parseInt(document.getElementById('cfgMaxGambleAmount')?.value, 10) || 5000
  };

  if (!currentChannelConfig) currentChannelConfig = {};
  currentChannelConfig.currency_name = ecoSettings.currency_name;
  currentChannelConfig.economy_settings = ecoSettings;
  Object.assign(currentChannelConfig, ecoSettings);

  try {
    const { error } = await sb.from('ranking')
      .upsert({
        channel_id: activeChannel.id,
        type: 'config',
        currency_name: ecoSettings.currency_name,
        points_per_msg: ecoSettings.points_per_msg,
        smart_chat_validation: ecoSettings.smart_chat_validation,
        first_interaction_bonus: ecoSettings.first_interaction_bonus,
        points_per_watchtime: ecoSettings.points_per_watchtime,
        level_up_announce: ecoSettings.level_up_announce,
        sub_multiplier: ecoSettings.sub_multiplier,
        sub_bonus_per_msg: ecoSettings.sub_bonus_per_msg,
        points_per_sub: ecoSettings.points_per_sub,
        points_per_gift_sub: ecoSettings.points_per_gift_sub,
        points_per_100_kicks: ecoSettings.points_per_100_kicks,
        points_daily_streak: ecoSettings.points_daily_streak,
        points_per_raid: ecoSettings.points_per_raid,
        gamble_enabled: ecoSettings.gamble_enabled,
        max_gamble_amount: ecoSettings.max_gamble_amount,
        updated_at: new Date().toISOString()
      }, { onConflict: 'channel_id,type' });

    // Sinhronizacija sa mini_games tabelom
    await sb.from('mini_games')
      .upsert({
        channel_id: activeChannel.id,
        type: 'config',
        enabled: ecoSettings.gamble_enabled,
        max_bet: ecoSettings.max_gamble_amount,
        updated_at: new Date().toISOString()
      }, { onConflict: 'channel_id,type' })
      .catch(() => { });

    if (error) {
      if (!silent) showToast('error', 'Greška pri čuvanju podešavanja ranking sistema!');
    } else {
      if (!silent) showToast('success', 'Podešavanja ranking sistema su uspešno sačuvana!');
    }
  } catch (err) {
    if (!silent) showToast('error', 'Mrežna greška pri čuvanju ranking sistema!');
  }

  updateEconomyPreviews();
}

// ── Mini Games Enhanced Sub-Tabs & Visual Arcade Simulator ──
let currentSimGame = 'slots';
let currentRouletteChoice = 'crvena';
let currentCoinflipChoice = 'pismo';

function switchMinigamesTab(tabName) {
  currentMinigamesTab = tabName;
  try {
    sessionStorage.setItem('active-minigames-tab', tabName);
    localStorage.setItem('active-minigames-tab', tabName);
  } catch (e) { console.debug('[Kickot] Handled non-critical error:', e); }

  // Sync tab buttons
  const tabIds = {
    overview: 'mgTabBtnOverview',
    casino: 'mgTabBtnCasino',
    fun: 'mgTabBtnFun',
    simulator: 'mgTabBtnSimulator',
    cheatsheet: 'mgTabBtnCheatsheet'
  };

  Object.entries(tabIds).forEach(([key, btnId]) => {
    const btn = document.getElementById(btnId);
    if (btn) {
      if (key === tabName) btn.classList.add('active');
      else btn.classList.remove('active');
    }
  });

  // Sync subpanels
  const panelIds = {
    overview: 'mgSubPanelOverview',
    casino: 'mgSubPanelCasino',
    fun: 'mgSubPanelFun',
    simulator: 'mgSubPanelSimulator',
    cheatsheet: 'mgSubPanelCheatsheet'
  };

  Object.entries(panelIds).forEach(([key, pId]) => {
    const panel = document.getElementById(pId);
    if (panel) {
      if (key === tabName) panel.classList.add('active');
      else panel.classList.remove('active');
    }
  });

  updateMinigamesStatsDisplay();
}

function updateMinigamesStatsDisplay() {
  const currency = currentChannelConfig?.currency_name || 'Koins';
  const maxBetVal = parseInt(document.getElementById('cfgMinigamesMaxBet')?.value, 10) || 5000;

  const currEl = document.getElementById('mgOverviewCurrencyName');
  if (currEl) currEl.textContent = currency;

  const unitEl = document.getElementById('mgMaxBetCurrencyUnit');
  if (unitEl) unitEl.textContent = currency;

  const maxBetDisp = document.getElementById('mgOverviewMaxBetDisplay');
  if (maxBetDisp) maxBetDisp.textContent = maxBetVal.toLocaleString();

  const simBal = document.getElementById('mgSimBalanceLabel');
  if (simBal) simBal.textContent = `Valuta kanala: ${currency}`;
}

function setMinigamesMaxBetPreset(val) {
  const input = document.getElementById('cfgMinigamesMaxBet');
  if (input) {
    input.value = val;
    saveMinigamesConfig(true);
    updateMinigamesStatsDisplay();
    showToast('success', `Maksimalni ulog postavljen na ${val.toLocaleString()} poena!`);
  }
}

function filterMinigamesCatalog(category, btn) {
  document.querySelectorAll('.mg-catalog-filter-btn').forEach(b => b.classList.remove('active'));
  if (btn) btn.classList.add('active');

  const cards = document.querySelectorAll('#mgSubPanelOverview .mg-game-card');
  const sections = document.querySelectorAll('#mgSubPanelOverview .mg-catalog-section');

  cards.forEach(card => {
    const cardCat = card.getAttribute('data-category');
    if (category === 'all' || cardCat === category) {
      card.style.display = 'flex';
    } else {
      card.style.display = 'none';
    }
  });

  sections.forEach(sec => {
    const secCat = sec.getAttribute('data-category');
    if (category === 'all' || secCat === category) {
      sec.style.display = 'flex';
    } else {
      sec.style.display = 'none';
    }
  });

  const countBadge = document.getElementById('mgCatalogCountBadge');
  if (countBadge) {
    if (category === 'all') countBadge.textContent = '11 Igara';
    else if (category === 'casino') countBadge.textContent = '5 Kazino Igara';
    else if (category === 'fun') countBadge.textContent = '6 Čet Igara';
  }
}

function searchMinigamesCatalog(query) {
  const q = (query || '').toLowerCase().trim();
  const cards = document.querySelectorAll('#mgSubPanelOverview .mg-game-card');
  const sections = document.querySelectorAll('#mgSubPanelOverview .mg-catalog-section');

  let visibleCount = 0;
  cards.forEach(card => {
    const text = card.textContent.toLowerCase();
    const matches = !q || text.includes(q);
    card.style.display = matches ? 'flex' : 'none';
    if (matches) visibleCount++;
  });

  sections.forEach(sec => {
    if (!q) {
      sec.style.display = 'flex';
    } else {
      const nextGrid = sec.nextElementSibling;
      const hasVisible = nextGrid && Array.from(nextGrid.querySelectorAll('.mg-game-card')).some(c => c.style.display !== 'none');
      sec.style.display = hasVisible ? 'flex' : 'none';
    }
  });

  const countBadge = document.getElementById('mgCatalogCountBadge');
  if (countBadge) {
    countBadge.textContent = q ? `${visibleCount} pronađeno` : '11 Igara';
  }
}

function testGameInSimulator(gameType, funSubcmd) {
  switchMinigamesTab('simulator');
  selectSimGame(gameType);
  if (gameType === 'fun' && funSubcmd) {
    simTriggerFun(funSubcmd);
  }
  const target = document.getElementById('minigamesTabsBar');
  if (target) {
    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

async function loadMinigamesConfig(resetTab = false) {
  if (!activeChannel) return;
  const { data } = await sb.from('mini_games')
    .select('*')
    .eq('channel_id', activeChannel.id)
    .eq('type', 'config')
    .maybeSingle();

  if (data) {
    const maxVal = data.max_bet ?? 5000;
    const isEnabled = data.enabled ?? true;
    if (document.getElementById('cfgMinigamesMaxBet')) document.getElementById('cfgMinigamesMaxBet').value = maxVal;
    if (document.getElementById('cfgMaxGambleAmount')) document.getElementById('cfgMaxGambleAmount').value = maxVal;
    if (document.getElementById('cfgGambleEnabled')) document.getElementById('cfgGambleEnabled').checked = isEnabled;
    if (currentChannelConfig) {
      currentChannelConfig.max_gamble_amount = maxVal;
      currentChannelConfig.gamble_enabled = isEnabled;
    }
  } else if (currentChannelConfig && currentChannelConfig.max_gamble_amount !== undefined && currentChannelConfig.max_gamble_amount !== null) {
    const maxVal = currentChannelConfig.max_gamble_amount;
    const isEnabled = currentChannelConfig.gamble_enabled ?? true;
    if (document.getElementById('cfgMinigamesMaxBet')) document.getElementById('cfgMinigamesMaxBet').value = maxVal;
    if (document.getElementById('cfgMaxGambleAmount')) document.getElementById('cfgMaxGambleAmount').value = maxVal;
    if (document.getElementById('cfgGambleEnabled')) document.getElementById('cfgGambleEnabled').checked = isEnabled;
  }

  // Restore active sub-tab if saved and not resetting tab
  if (!resetTab) {
    try {
      const savedTab = localStorage.getItem('active-minigames-tab') || sessionStorage.getItem('active-minigames-tab');
      if (savedTab && ['overview', 'casino', 'fun', 'simulator', 'cheatsheet'].includes(savedTab)) {
        switchMinigamesTab(savedTab);
      } else {
        updateMinigamesStatsDisplay();
      }
    } catch (e) {
      updateMinigamesStatsDisplay();
    }
  } else {
    updateMinigamesStatsDisplay();
  }
}

async function saveMinigamesConfig(silent = false) {
  if (!activeChannel) return;

  const maxBetVal = parseInt(document.getElementById('cfgMinigamesMaxBet')?.value, 10) || 5000;
  const gambleEnabled = document.getElementById('cfgGambleEnabled')?.checked ?? true;

  if (document.getElementById('cfgMaxGambleAmount')) {
    document.getElementById('cfgMaxGambleAmount').value = maxBetVal;
  }

  const ecoSettings = {
    ...(currentChannelConfig?.economy_settings || {}),
    gamble_enabled: gambleEnabled,
    max_gamble_amount: maxBetVal
  };

  if (!currentChannelConfig) currentChannelConfig = {};
  currentChannelConfig.currency_name = currentChannelConfig.currency_name || 'Koins';
  currentChannelConfig.max_gamble_amount = maxBetVal;
  currentChannelConfig.gamble_enabled = gambleEnabled;
  currentChannelConfig.economy_settings = ecoSettings;

  const { error: mgError } = await sb.from('mini_games')
    .upsert({
      channel_id: activeChannel.id,
      type: 'config',
      enabled: gambleEnabled,
      max_bet: maxBetVal,
      updated_at: new Date().toISOString()
    }, { onConflict: 'channel_id,type' });

  // Takođe ažuriramo ranking tabelu kako bi oba izvora bila sinhronizovana
  try {
    await sb.from('ranking')
      .update({
        gamble_enabled: gambleEnabled,
        max_gamble_amount: maxBetVal,
        updated_at: new Date().toISOString()
      })
      .eq('channel_id', activeChannel.id)
      .eq('type', 'config');
  } catch (_) { }

  updateMinigamesStatsDisplay();

  if (!silent) {
    if (mgError) {
      showToast('error', 'Greška pri čuvanju podešavanja mini igara!');
    } else {
      showToast('success', 'Podešavanja mini igara su uspešno sačuvana!');
    }
  }
}

let isSimRunning = false;
let simTimer = null;

function selectSimGame(type) {
  if (simTimer) {
    clearTimeout(simTimer);
    simTimer = null;
  }
  isSimRunning = false;
  const mainBtn = document.getElementById('simRunMainBtn');
  if (mainBtn) mainBtn.disabled = false;

  currentSimGame = type;
  const typeInput = document.getElementById('simGameType');
  if (typeInput) typeInput.value = type;

  // Tabs sync
  const tabs = {
    slots: 'mgSimTabSlots',
    roulette: 'mgSimTabRoulette',
    coinflip: 'mgSimTabCoinflip',
    wheel: 'mgSimTabWheel',
    duel: 'mgSimTabDuel',
    fun: 'mgSimTabFun'
  };

  Object.entries(tabs).forEach(([k, btnId]) => {
    const b = document.getElementById(btnId);
    if (b) {
      if (k === type) b.classList.add('active');
      else b.classList.remove('active');
    }
  });

  // Stages sync
  const stages = {
    slots: 'mgStageSlots',
    roulette: 'mgStageRoulette',
    coinflip: 'mgStageCoinflip',
    wheel: 'mgStageWheel',
    duel: 'mgStageDuel',
    fun: 'mgStageFun'
  };

  Object.entries(stages).forEach(([k, stageId]) => {
    const s = document.getElementById(stageId);
    if (s) {
      s.style.display = (k === type) ? 'block' : 'none';
    }
  });
}

function setSimBetPreset(val) {
  const input = document.getElementById('simBetAmount');
  if (input) input.value = val;
}

function setRouletteBetChoice(choice, btn) {
  currentRouletteChoice = choice;
  document.querySelectorAll('#mgStageRoulette .mg-chip-btn').forEach(b => {
    b.style.borderColor = '';
    b.style.transform = 'none';
  });
  if (btn) {
    btn.style.borderColor = '#53fc18';
    btn.style.transform = 'scale(1.05)';
  }
}

function setCoinflipChoice(choice, _btn) {
  currentCoinflipChoice = choice;
  const hBtn = document.getElementById('cBtnHeads');
  const tBtn = document.getElementById('cBtnTails');
  if (hBtn && tBtn) {
    if (choice === 'pismo') {
      hBtn.style.background = 'rgba(234,179,8,0.2)';
      hBtn.style.borderColor = '#eab308';
      hBtn.style.color = '#fef08a';
      tBtn.style.background = '';
      tBtn.style.borderColor = '';
      tBtn.style.color = '';
    } else {
      tBtn.style.background = 'rgba(234,179,8,0.2)';
      tBtn.style.borderColor = '#eab308';
      tBtn.style.color = '#fef08a';
      hBtn.style.background = '';
      hBtn.style.borderColor = '';
      hBtn.style.color = '';
    }
  }
}

// ── SVG ikone simbola za Slot Mašinu (BEZ EMOJIJA) ──
const slotSymbolSVGs = {
  sedmica: `<svg width="38" height="38" viewBox="0 0 24 24" fill="none" stroke="#eab308" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5 4h14l-7 16"></path></svg>`,
  dijamant: `<svg width="38" height="38" viewBox="0 0 24 24" fill="none" stroke="#60a5fa" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 3 18 3 22 9 12 22 2 9"></polygon></svg>`,
  kruna: `<svg width="38" height="38" viewBox="0 0 24 24" fill="none" stroke="#a855f7" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 4l3 12h14l3-12-6 7-4-7-4 7-6-7z"></path></svg>`,
  zvezda: `<svg width="38" height="38" viewBox="0 0 24 24" fill="none" stroke="#f59e0b" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon></svg>`,
  detelina: `<svg width="38" height="38" viewBox="0 0 24 24" fill="none" stroke="#53fc18" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="4"></circle><circle cx="16" cy="8" r="4"></circle><circle cx="8" cy="16" r="4"></circle><circle cx="16" cy="16" r="4"></circle><path d="M12 12v8"></path></svg>`,
  zvono: `<svg width="38" height="38" viewBox="0 0 24 24" fill="none" stroke="#f97316" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path><path d="M13.73 21a2 2 0 0 1-3.46 0"></path></svg>`
};

const slotSymbolNames = {
  sedmica: 'Zlatna Sedmica',
  dijamant: 'Plavi Dijamant',
  kruna: 'Kraljevska Kruna',
  zvezda: 'Sjajna Zvezda',
  detelina: 'Srećna Detelina',
  zvono: 'Zlatno Zvono'
};

function runSimulatedGame() {
  if (isSimRunning) return;

  const type = currentSimGame || document.getElementById('simGameType')?.value || 'slots';
  const bet = parseInt(document.getElementById('simBetAmount')?.value, 10) || 100;
  const valutaRaw = document.getElementById('cfgCurrencyName')?.value.trim() || currentChannelConfig?.currency_name || 'Poena';
  const valuta = escapeHtml(valutaRaw);
  const resEl = document.getElementById('simGameResult');
  const mainBtn = document.getElementById('simRunMainBtn');

  isSimRunning = true;
  if (mainBtn) mainBtn.disabled = true;

  const prefersReducedMotion = typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const finishSim = () => {
    isSimRunning = false;
    if (mainBtn) mainBtn.disabled = false;
    simTimer = null;
  };

  if (type === 'slots') {
    const keys = Object.keys(slotSymbolSVGs);
    const r1 = document.getElementById('slotReel1');
    const r2 = document.getElementById('slotReel2');
    const r3 = document.getElementById('slotReel3');

    if (!prefersReducedMotion) {
      if (r1) r1.classList.add('spinning');
      if (r2) r2.classList.add('spinning');
      if (r3) r3.classList.add('spinning');
    }

    simTimer = setTimeout(() => {
      const k1 = keys[Math.floor(Math.random() * keys.length)];
      const k2 = keys[Math.floor(Math.random() * keys.length)];
      const k3 = keys[Math.floor(Math.random() * keys.length)];

      if (r1) { r1.classList.remove('spinning'); r1.innerHTML = slotSymbolSVGs[k1]; }
      if (r2) { r2.classList.remove('spinning'); r2.innerHTML = slotSymbolSVGs[k2]; }
      if (r3) { r3.classList.remove('spinning'); r3.innerHTML = slotSymbolSVGs[k3]; }

      let _payoutRatio = 0;
      let outcomeLabel = '';
      let badgeColor = '#ef4444';

      if (k1 === k2 && k2 === k3) {
        if (k1 === 'sedmica' || k1 === 'dijamant') {
          _payoutRatio = 10;
          outcomeLabel = `JACKPOT 10x! +${(bet * 10).toLocaleString()} ${valuta}!`;
          badgeColor = '#eab308';
        } else {
          _payoutRatio = 5;
          outcomeLabel = `3 u nizu 5x! +${(bet * 5).toLocaleString()} ${valuta}!`;
          badgeColor = '#53fc18';
        }
      } else if (k1 === k2 || k2 === k3 || k1 === k3) {
        _payoutRatio = 1.5;
        outcomeLabel = `2 u nizu! Povrat +${Math.floor(bet * 1.5).toLocaleString()} ${valuta}!`;
        badgeColor = '#eab308';
      } else {
        _payoutRatio = 0;
        outcomeLabel = `Nema pogotka! Izgubljeno ${bet.toLocaleString()} ${valuta}.`;
        badgeColor = '#ef4444';
      }

      const badgeEl = document.getElementById('slotOutcomeBadge');
      if (badgeEl) {
        badgeEl.textContent = outcomeLabel;
        badgeEl.style.color = badgeColor;
      }

      if (resEl) {
        const s1Name = slotSymbolNames[k1];
        const s2Name = slotSymbolNames[k2];
        const s3Name = slotSymbolNames[k3];
        resEl.innerHTML = `<strong>@Strimer</strong> je zavrteo slot: [ ${s1Name} | ${s2Name} | ${s3Name} ] — <span style="color:${badgeColor}; font-weight:700;">${outcomeLabel}</span>`;
      }
      finishSim();
    }, prefersReducedMotion ? 0 : 450);

  } else if (type === 'roulette') {
    const wheelBox = document.getElementById('rouletteWheelBox');
    if (!prefersReducedMotion && wheelBox) {
      wheelBox.style.transform = `rotate(${Math.floor(720 + Math.random() * 720)}deg)`;
    }

    const loptica = Math.floor(Math.random() * 37);
    const crveniBrojevi = [1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36];
    const boja = loptica === 0 ? 'ZELENA' : (crveniBrojevi.includes(loptica) ? 'CRVENA' : 'CRNA');

    const ballDisplay = document.getElementById('rouletteBallDisplay');
    if (ballDisplay) {
      const col = boja === 'ZELENA' ? '#53fc18' : (boja === 'CRVENA' ? '#ef4444' : '#94a3b8');
      ballDisplay.innerHTML = `<span style="color:${col}; font-weight:800;">${loptica} (${boja})</span>`;
    }

    let isWin = false;
    let payout = 0;
    const choiceRaw = (currentRouletteChoice || 'crvena').toLowerCase();
    const choice = escapeHtml(choiceRaw);

    if (choice === 'crvena' && boja === 'CRVENA') { isWin = true; payout = bet * 2; }
    else if (choice === 'crna' && boja === 'CRNA') { isWin = true; payout = bet * 2; }
    else if (choice === 'par' && loptica !== 0 && loptica % 2 === 0) { isWin = true; payout = bet * 2; }
    else if (choice === 'nepar' && loptica !== 0 && loptica % 2 !== 0) { isWin = true; payout = bet * 2; }
    else if (choice === String(loptica)) { isWin = true; payout = bet * 36; }

    if (resEl) {
      if (isWin) {
        resEl.innerHTML = `<strong>@Strimer</strong> je zavrteo rulet: loptica je pala na <strong>${loptica} (${boja})</strong>! <span style="color:#53fc18; font-weight:700;">Pogodak na [${choice.toUpperCase()}]! Isplata: +${payout.toLocaleString()} ${valuta}!</span>`;
      } else {
        resEl.innerHTML = `<strong>@Strimer</strong> je zavrteo rulet: loptica je pala na <strong>${loptica} (${boja})</strong>! <span style="color:#ef4444; font-weight:700;">Promašaj na [${choice.toUpperCase()}]! Izgubio si ${bet.toLocaleString()} ${valuta}.</span>`;
      }
    }

    simTimer = setTimeout(() => {
      finishSim();
    }, prefersReducedMotion ? 0 : 400);

  } else if (type === 'coinflip') {
    const coinEl = document.getElementById('simCoin3d');
    if (!prefersReducedMotion && coinEl) {
      coinEl.classList.remove('flipping');
      void coinEl.offsetWidth;
      coinEl.classList.add('flipping');
    }

    const ishod = Math.random() < 0.5 ? 'pismo' : 'glava';
    const isWin = (ishod === (currentCoinflipChoice || 'pismo'));

    simTimer = setTimeout(() => {
      const lbl = document.getElementById('simCoinLabel');
      if (lbl) {
        lbl.textContent = ishod.toUpperCase();
        lbl.style.color = isWin ? '#53fc18' : '#ef4444';
      }

      if (resEl) {
        if (isWin) {
          resEl.innerHTML = `<strong>@Strimer</strong> je bacio novčić: pao je na <strong>${ishod.toUpperCase()}</strong>! <span style="color:#53fc18; font-weight:700;">Pobeda! Osvojio si +${bet.toLocaleString()} ${valuta}!</span>`;
        } else {
          resEl.innerHTML = `<strong>@Strimer</strong> je bacio novčić: pao je na <strong>${ishod.toUpperCase()}</strong>! <span style="color:#ef4444; font-weight:700;">Promašaj! Izgubio si ${bet.toLocaleString()} ${valuta}.</span>`;
        }
      }
      finishSim();
    }, prefersReducedMotion ? 0 : 450);

  } else if (type === 'wheel') {
    const mults = [0, 0.5, 1.5, 2, 3, 5];
    const m = mults[Math.floor(Math.random() * mults.length)];
    const wheelWrap = document.getElementById('simWheelWrap');
    if (!prefersReducedMotion && wheelWrap) {
      const randSpin = 1080 + Math.floor(Math.random() * 360);
      wheelWrap.style.transform = `rotate(${randSpin}deg)`;
    }

    const dobitak = Math.floor(bet * m);
    const razlika = dobitak - bet;

    simTimer = setTimeout(() => {
      const resLbl = document.getElementById('simWheelResultLabel');
      if (resLbl) {
        resLbl.textContent = `Točak se zaustavio na ${m}x!`;
        resLbl.style.color = razlika > 0 ? '#53fc18' : (razlika === 0 ? '#eab308' : '#ef4444');
      }

      if (resEl) {
        if (razlika > 0) {
          resEl.innerHTML = `<strong>@Strimer</strong> je zavrteo Točak Sreće i pogodio <strong>${m}x</strong>! <span style="color:#53fc18; font-weight:700;">Profit! Osvojio si +${dobitak.toLocaleString()} ${valuta}!</span>`;
        } else if (razlika === 0 || m === 1.5) {
          resEl.innerHTML = `<strong>@Strimer</strong> je zavrteo Točak Sreće i pogodio <strong>${m}x</strong>! <span style="color:#eab308; font-weight:700;">Vraćeno ${dobitak.toLocaleString()} ${valuta}.</span>`;
        } else {
          resEl.innerHTML = `<strong>@Strimer</strong> je zavrteo Točak Sreće i pogodio <strong>${m}x</strong>! <span style="color:#ef4444; font-weight:700;">Gubitak! Izgubio si ${Math.abs(razlika).toLocaleString()} ${valuta}.</span>`;
        }
      }
      finishSim();
    }, prefersReducedMotion ? 0 : 700);

  } else if (type === 'duel') {
    const challengerWins = Math.random() < 0.5;
    const combatLog = document.getElementById('simDuelCombatLog');

    if (combatLog) {
      combatLog.innerHTML = challengerWins
        ? `<span style="color:#53fc18; font-weight:700;">Pobednik: @Izazivač (+${bet.toLocaleString()} ${valuta})</span>`
        : `<span style="color:#ef4444; font-weight:700;">Pobednik: @Protivnik (+${bet.toLocaleString()} ${valuta})</span>`;
    }

    if (resEl) {
      if (challengerWins) {
        resEl.innerHTML = `Dvoboj završen: <strong>@Izazivač</strong> je porazio <strong>@Protivnik</strong> u borbi i osvojio +${bet.toLocaleString()} ${valuta}!`;
      } else {
        resEl.innerHTML = `Dvoboj završen: <strong>@Protivnik</strong> je uspešno odbranio napad i pobedio <strong>@Izazivač</strong>, osvojivši +${bet.toLocaleString()} ${valuta}!`;
      }
    }
    finishSim();

  } else if (type === 'fun') {
    simTriggerFun('iq');
    finishSim();
  }
}

function simTriggerFun(cmd) {
  const resEl = document.getElementById('simGameResult');
  const statusEl = document.getElementById('simFunStatus');

  if (cmd === 'iq') {
    const iqScore = Math.floor(55 + Math.random() * 105);
    let desc = '';
    if (iqScore > 130) desc = 'Pravi balkanski genije!';
    else if (iqScore > 100) desc = 'Solidan kapacitet za preživljavanje.';
    else if (iqScore > 80) desc = 'Mozak na standardnom fabričkom podešavanju.';
    else desc = 'Sobna temperatura u januaru.';

    const msg = `Merenje inteligencije za <strong>@Gledalac</strong>: IQ rezultat je <strong>${iqScore}</strong> (${desc}).`;
    if (resEl) resEl.innerHTML = msg;
    if (statusEl) statusEl.innerHTML = `Generisan !iq: <strong>${iqScore} IQ</strong>`;

  } else if (cmd === 'samar') {
    const predmeti = ['tiganjem od livenog gvožđa', 'mokrom krpom preko usta', 'svežim somom od 3 kile', 'gejmerskom tastaturom', 'starom vojničkom čizmom'];
    const p = predmeti[Math.floor(Math.random() * predmeti.length)];
    const msg = `<strong>@Strimer</strong> je zalepio brutalnu šamarčinu korisniku <strong>@Meta</strong> ${p}!`;
    if (resEl) resEl.innerHTML = msg;
    if (statusEl) statusEl.innerHTML = `Generisan !samar udarac`;

  } else if (cmd === 'roll') {
    const r1 = Math.floor(1 + Math.random() * 100);
    const r2 = Math.floor(1 + Math.random() * 100);
    let msg = '';
    if (r1 === 67) {
      msg = `Roll dvoboj: <strong>@Igrač1</strong> je bacio legendarni <strong>67</strong> i ostvario automatsku pobedu protiv <strong>@Igrač2</strong>!`;
    } else if (r2 === 67) {
      msg = `Roll dvoboj: <strong>@Igrač2</strong> je bacio legendarni <strong>67</strong> i ostvario automatsku pobedu protiv <strong>@Igrač1</strong>!`;
    } else if (r1 > r2) {
      msg = `Roll dvoboj: <strong>@Igrač1</strong> [${r1}] je pobedio <strong>@Igrač2</strong> [${r2}]!`;
    } else if (r2 > r1) {
      msg = `Roll dvoboj: <strong>@Igrač2</strong> [${r2}] je pobedio <strong>@Igrač1</strong> [${r1}]!`;
    } else {
      msg = `Roll dvoboj: Nerešeno! Obojica su bacili [${r1}].`;
    }
    if (resEl) resEl.innerHTML = msg;
    if (statusEl) statusEl.innerHTML = `Generisane kockice: ${r1} vs ${r2}`;

  } else if (cmd === 'rr') {
    const metak = Math.floor(1 + Math.random() * 6);
    const preziveo = metak !== 1;
    const msg = preziveo
      ? `Ruski rulet: <strong>@Gledalac</strong> je povukao obarač... *KLIK*! Prazna komora, preživeo si!`
      : `Ruski rulet: <strong>@Gledalac</strong> je povukao obarač... *BUM*! Metak u komori, laku noć u četu!`;
    if (resEl) resEl.innerHTML = msg;
    if (statusEl) statusEl.innerHTML = preziveo ? `Ruski rulet: Preživeo` : `Ruski rulet: Pogodak!`;

  } else if (cmd === 'alkotest') {
    const promili = (Math.random() * 3.5).toFixed(2);
    let nivo = '';
    if (promili < 0.3) nivo = 'Trezan kao kap vode.';
    else if (promili < 1.0) nivo = 'Pričljiv i veseo za šankom.';
    else if (promili < 2.0) nivo = 'Počinje da naručuje pesme koje ne zna.';
    else nivo = 'Zreo za krevet ili poziv hitnoj.';

    const msg = `Alkotest za <strong>@Gledalac</strong>: <strong>${promili}‰</strong> u krvi (${nivo}).`;
    if (resEl) resEl.innerHTML = msg;
    if (statusEl) statusEl.innerHTML = `Alkotest: ${promili}‰`;

  } else if (cmd === 'cinjenica') {
    const facts = [
      'Hobotnice imaju tri srca i plavu krv.',
      'Med je jedina hrana na svetu koja se nikada ne može pokvariti.',
      'Jagoda sa botaničke strane nije bobica, ali banana jeste.',
      'Dan na planeti Veneri traje duže nego cela njena godina.',
      'Kenguri ne mogu da se kreću unazad zbog strukture svojih nogu.'
    ];
    const f = facts[Math.floor(Math.random() * facts.length)];
    const msg = `Zanimljiva činjenica: ${f}`;
    if (resEl) resEl.innerHTML = msg;
    if (statusEl) statusEl.innerHTML = `Činjenica poslata u čet`;
  }
}

function copyMiniCommand(cmd, btn) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(cmd);
    if (btn) {
      const orig = btn.innerHTML;
      btn.innerHTML = 'Kopirano!';
      setTimeout(() => { btn.innerHTML = orig; }, 1400);
    }
    showToast('success', `Kopirano: ${cmd}`);
  }
}

function copySimChatResult() {
  const el = document.getElementById('simGameResult');
  if (el) {
    const txt = el.innerText || el.textContent;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(txt);
      showToast('success', 'Tekst poruke je kopiran!');
    }
  }
}

function copyAllCommandsGuide() {
  const guide = `MINI IGRE KOMANDE NA KANALU:
- !slot <ulog> (Igraj slot, Jackpot 10x)
- !rulet <broj/crvena/crna/par/nepar> <ulog> (Rulet isplata do 36x)
- !coinflip <pismo/glava> <ulog> (Baci novčić za 2x)
- !tocak <ulog> (Točak sreće 0x do 5x)
- !duel @korisnik <ulog> (Izazovi nekoga u poene)
- !accept / !odbij (Prihvati ili odbij dvoboj)
- !iq [@korisnik] (Izmeri IQ)
- !samar @korisnik (Zalepi šamarčinu)
- !roll @korisnik (Kockice 1-100)
- !ruskirulet (Testiraj sreću sa revolverom)
- !alkotest [@korisnik] (Izmeri promile)
- !cinjenica (Slučajna zanimljivost)`;

  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(guide);
    showToast('success', 'Kompletan vodič komandi je kopiran!');
  }
}

// ── Store Items & Purchase History CRUD ──
let currentRedemptionsFilter = 'all';

function getIconSVG(iconStr) {
  const str = (iconStr || '').toLowerCase();
  if (str.includes('vip') || str.includes('\u2B50') || str.includes('star')) {
    return `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#eab308" stroke-width="2"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`;
  }
  if (str.includes('song') || str.includes('pesma') || str.includes('\uD83C\uDFB5') || str.includes('music')) {
    return `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#a78bfa" stroke-width="2"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`;
  }
  if (str.includes('voda') || str.includes('water') || str.includes('\uD83D\uDCA7')) {
    return `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#3b82f6" stroke-width="2"><path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z"/></svg>`;
  }
  return `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#ec4899" stroke-width="2"><polyline points="20 12 20 22 4 22 4 12"/><rect x="2" y="7" width="20" height="5"/><line x1="12" y1="22" x2="12" y2="7"/><path d="M12 7H7.5a2.5 2.5 0 0 1 0-5C11 2 12 7 12 7z"/><path d="M12 7h4.5a2.5 2.5 0 0 0 0-5C13 2 12 7 12 7z"/></svg>`;
}

function getStoreItems() {
  return (currentChannelConfig && currentChannelConfig.store_items) ? currentChannelConfig.store_items : [];
}

function renderStoreItems() {
  const container = document.getElementById('storeItemsGrid');
  const simSelect = document.getElementById('simStoreItemSelect');
  const addBtn = document.getElementById('btnAddStoreItem');
  if (!container) return;

  const items = getStoreItems();
  const valuta = (currentChannelConfig && currentChannelConfig.currency_name) || 'KickCoins';
  const limits = getPlanLimits();

  if (simSelect) {
    simSelect.innerHTML = items.map(i => `<option value="${escapeHtml(i.id)}">${escapeHtml(i.name)} (${i.cost} ${escapeHtml(valuta)})</option>`).join('');
  }

  // Show store items limit banner
  const storeLimitBanner = document.getElementById('storeLimitBanner');
  if (storeLimitBanner) {
    if (limits.maxStoreItems === Infinity) {
      storeLimitBanner.style.display = 'none';
    } else {
      storeLimitBanner.style.display = 'flex';
      storeLimitBanner.innerHTML = `
              <div style="display:flex; align-items:center; gap:12px;">
                <div style="background:rgba(139,92,246,0.18); border:1px solid rgba(139,92,246,0.3); color:#c084fc; padding:6px 12px; border-radius:8px; font-weight:800; font-size:0.75rem; text-transform:uppercase;">
                  ${limits.name} Paket
                </div>
                <div>
                  <div style="font-size:0.85rem; font-weight:700; color:#fff;">
                    Ograničenje artikala: <span style="color:#53FC18">${items.length}</span> / <strong>${limits.maxStoreItems}</strong> artikala
                  </div>
                  <div style="font-size:0.78rem; color:var(--text-muted);">
                    ${limits.name === 'Free' ? 'Free: 10 max | Pro: 50 max | Elite: Neograničeno' : 'Pro: 50 max | Elite: Neograničeno'}
                  </div>
                </div>
              </div>
              <button type="button" class="plan-upgrade-btn" onclick="openUpgradeModal('storeItems')">${upgradeSvgIcon}<span>Nadogradi za više artikala</span></button>
            `;
    }
  }

  // Disable add button if limit reached
  if (addBtn) {
    if (limits.maxStoreItems !== Infinity && items.length >= limits.maxStoreItems) {
      addBtn.disabled = true;
      addBtn.style.opacity = '0.5';
      addBtn.style.cursor = 'not-allowed';
      addBtn.title = 'Dostignut je limit artikala za tvoj paket';
    } else {
      addBtn.disabled = false;
      addBtn.style.opacity = '1';
      addBtn.style.cursor = 'pointer';
      addBtn.title = '';
    }
  }

  if (items.length === 0) {
    container.innerHTML = `<div style="grid-column:1/-1; color:var(--text-muted); text-align:center; padding:20px;">Nema artikala u prodavnici. Klikni na "+ Dodaj novi artikal".</div>`;
    return;
  }

  container.innerHTML = items.map(item => {
    const stockStr = (item.stock === undefined || item.stock < 0) ? 'Neograničeno' : `${item.stock} kom.`;
    const rankStr = (item.min_rank === 'subscriber') ? 'Samo Subs' : (item.min_rank === 'vip' ? 'VIP+' : (item.min_rank === 'moderator' ? 'Samo Mods' : 'Svi'));

    return `
      <div style="background:var(--bg-card); border:1px solid var(--border-subtle); border-radius:var(--radius-md); padding:16px; display:flex; flex-direction:column; justify-content:space-between; position:relative;">
        <div>
          <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:12px;">
            <div style="display:flex; align-items:center; justify-content:center; width:44px; height:44px; border-radius:12px; background:rgba(255,255,255,0.05); border:1px solid rgba(255,255,255,0.1);">
              ${getIconSVG(item.icon || item.name)}
            </div>
            <div style="display:flex; flex-direction:column; align-items:flex-end; gap:4px;">
              <span style="font-size:0.7rem; font-weight:700; color:#a78bfa; background:rgba(167,139,250,0.12); padding:2px 6px; border-radius:6px;">${rankStr}</span>
              <span style="font-size:0.7rem; color:var(--text-muted);">Zaliha: ${stockStr}</span>
            </div>
          </div>
          <h4 style="margin:0 0 6px 0; font-size:1rem; color:#fff;">${escapeHtml(item.name)}</h4>
          <p style="margin:0 0 12px 0; font-size:0.82rem; color:var(--text-muted); line-height:1.4;">${escapeHtml(item.description || '')}</p>
        </div>
        <div style="display:flex; justify-content:space-between; align-items:center; border-top:1px solid rgba(255,255,255,0.06); padding-top:12px; margin-top:8px;">
          <span style="font-weight:700; color:#eab308; font-size:0.9rem; display:flex; align-items:center; gap:4px;">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="8"/><path d="M12 8v8M9.5 9.5h5a1.5 1.5 0 0 1 0 3h-5a1.5 1.5 0 0 0 0 3h5"/></svg>
            ${item.cost} ${valuta}
          </span>
          <div style="display:flex; gap:6px;">
            <button class="btn btn-xs btn-outline" onclick="editStoreItem('${item.id}')" style="padding:4px 8px; font-size:0.75rem;">Izmeni</button>
            <button class="btn btn-xs btn-danger" onclick="deleteStoreItem('${item.id}')" style="padding:4px 8px; font-size:0.75rem;">Obriši</button>
          </div>
        </div>
      </div>
    `;
  }).join('');
}

function openCreateStoreItemModal() {
  document.getElementById('storeItemModalTitle').innerText = 'Novi Artikal u Prodavnici';
  document.getElementById('storeItemEditId').value = '';
  document.getElementById('storeItemName').value = '';
  document.getElementById('storeItemDesc').value = '';
  document.getElementById('storeItemCost').value = '500';
  document.getElementById('storeItemStock').value = '-1';
  document.getElementById('storeItemRank').value = 'everyone';
  document.getElementById('storeItemIcon').value = 'vip';
  document.getElementById('storeItemAutoApprove').checked = false;
  openModal('storeItemModal');
}

function editStoreItem(id) {
  const items = getStoreItems();
  const item = items.find(i => i.id === id);
  if (!item) return;

  document.getElementById('storeItemModalTitle').innerText = 'Izmena Artikla Prodavnice';
  document.getElementById('storeItemEditId').value = item.id;
  document.getElementById('storeItemName').value = item.name;
  document.getElementById('storeItemDesc').value = item.description || '';
  document.getElementById('storeItemCost').value = item.cost || 500;
  document.getElementById('storeItemStock').value = item.stock !== undefined ? item.stock : -1;
  document.getElementById('storeItemRank').value = item.min_rank || 'everyone';
  document.getElementById('storeItemIcon').value = item.icon || 'vip';
  document.getElementById('storeItemAutoApprove').checked = item.auto_approve === true;
  openModal('storeItemModal');
}

async function saveStoreItem() {
  const editId = document.getElementById('storeItemEditId').value;
  const name = document.getElementById('storeItemName').value.trim();
  const desc = document.getElementById('storeItemDesc').value.trim();
  const cost = parseInt(document.getElementById('storeItemCost').value, 10) || 500;
  const stock = parseInt(document.getElementById('storeItemStock').value, 10);
  const min_rank = document.getElementById('storeItemRank').value;
  const icon = document.getElementById('storeItemIcon').value;
  const auto_approve = document.getElementById('storeItemAutoApprove').checked;

  if (!name) {
    showToast('warning', 'Unesi naziv artikla!');
    return;
  }

  const limits = getPlanLimits();
  let items = getStoreItems();

  // Check plan limits for new items (editing existing items doesn't count towards limit)
  if (!editId && limits.maxStoreItems !== Infinity) {
    if (items.length >= limits.maxStoreItems) {
      openUpgradeModal('storeItems');
      return;
    }
  }

  if (editId) {
    const idx = items.findIndex(i => i.id === editId);
    if (idx !== -1) {
      items[idx] = { ...items[idx], name, description: desc, cost, stock: isNaN(stock) ? -1 : stock, min_rank, icon, auto_approve };
    }
  } else {
    items.push({
      id: 'item_' + Date.now(),
      name,
      description: desc,
      cost,
      stock: isNaN(stock) ? -1 : stock,
      min_rank,
      icon,
      auto_approve
    });
  }

  if (!currentChannelConfig) currentChannelConfig = {};
  currentChannelConfig.store_items = items;

  try {
    const { error } = await sb.from('ranking')
      .upsert({
        channel_id: activeChannel.id,
        type: 'config',
        store_items: items,
        updated_at: new Date().toISOString()
      }, { onConflict: 'channel_id,type' });

    if (error) {
      showToast('error', 'Greška pri čuvanju artikla!');
    } else {
      showToast('success', editId ? 'Artikal uspešno izmenjen!' : 'Novi artikal uspešno dodat!');
      closeModal('storeItemModal');
      renderStoreItems();
    }
  } catch (err) {
    showToast('error', 'Mrežna greška pri čuvanju artikla!');
  }
}

async function deleteStoreItem(id) {
  let items = getStoreItems().filter(i => i.id !== id);
  if (!currentChannelConfig) currentChannelConfig = {};
  currentChannelConfig.store_items = items;

  const { error } = await sb.from('ranking')
    .upsert({
      channel_id: activeChannel.id,
      type: 'config',
      store_items: items,
      updated_at: new Date().toISOString()
    }, { onConflict: 'channel_id,type' });

  if (error) {
    showToast('error', 'Greška pri brisanju artikla!');
  } else {
    showToast('success', 'Artikal obrisan!');
    renderStoreItems();
  }
}

// ── Store Redemptions Queue & Purchase History ──
function getStoreRedemptions() {
  return (currentChannelConfig && currentChannelConfig.store_redemptions) ? currentChannelConfig.store_redemptions : [];
}

function filterRedemptions(status, btnEl) {
  currentRedemptionsFilter = status;
  const filterMap = {
    all: 'redFilterAll',
    pending: 'redFilterPending',
    completed: 'redFilterCompleted',
    rejected: 'redFilterRejected'
  };

  Object.entries(filterMap).forEach(([st, id]) => {
    const btn = document.getElementById(id);
    if (btn) {
      if (st === status) {
        btn.classList.add('active');
      } else {
        btn.classList.remove('active');
      }
    }
  });

  if (btnEl && typeof btnEl.blur === 'function') {
    btnEl.blur();
  }

  renderStoreRedemptions();
}

function renderStoreRedemptions() {
  const tbody = document.getElementById('storeRedemptionsTbody');
  if (!tbody) return;

  let redemptions = getStoreRedemptions();
  const valuta = (currentChannelConfig && currentChannelConfig.currency_name) || 'KickCoins';

  if (currentRedemptionsFilter !== 'all') {
    redemptions = redemptions.filter(r => r.status === currentRedemptionsFilter);
  }

  if (redemptions.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color:var(--text-muted); padding:20px;">Nema zahteva za kupovinu za izabrani filter.</td></tr>`;
    return;
  }

  tbody.innerHTML = redemptions.map(r => {
    let statusBadge = `<span style="padding:3px 8px; border-radius:12px; font-size:0.75rem; font-weight:600; background:rgba(234,179,8,0.15); color:#eab308; border:1px solid rgba(234,179,8,0.3);">Čeka odobrenje</span>`;
    if (r.status === 'completed') {
      statusBadge = `<span style="padding:3px 8px; border-radius:12px; font-size:0.75rem; font-weight:600; background:rgba(34,197,94,0.15); color:#22c55e; border:1px solid rgba(34,197,94,0.3);">Odobreno</span>`;
    } else if (r.status === 'rejected') {
      statusBadge = `<span style="padding:3px 8px; border-radius:12px; font-size:0.75rem; font-weight:600; background:rgba(239,68,68,0.15); color:#ef4444; border:1px solid rgba(239,68,68,0.3);">Odbijeno (Vraćeno)</span>`;
    }

    const datum = r.requested_at ? new Date(r.requested_at).toLocaleString('sr-RS') : '—';
    const isPending = (r.status === 'pending');

    return `
      <tr>
        <td style="font-size:0.8rem; color:var(--text-muted);">${datum}</td>
        <td style="font-weight:600; color:#fff;">@${escapeHtml(r.username)}</td>
        <td><strong>${escapeHtml(r.item_name)}</strong></td>
        <td style="color:#eab308; font-weight:600;">${r.cost.toLocaleString()} ${valuta}</td>
        <td>${statusBadge}</td>
        <td style="text-align:right;">
          ${isPending ? `
            <button class="btn btn-xs btn-primary" onclick="approveRedemption('${r.id}')" style="padding:4px 10px; margin-right:4px;">Odobri</button>
            <button class="btn btn-xs btn-danger" onclick="rejectRedemption('${r.id}')" style="padding:4px 10px;">Odbij i Refundiraj</button>
          ` : `<span style="font-size:0.78rem; color:var(--text-muted);">—</span>`}
        </td>
      </tr>
    `;
  }).join('');
}

async function simulirajKupovinuArtikla() {
  const itemId = document.getElementById('simStoreItemSelect')?.value;
  const username = (document.getElementById('simStoreUser')?.value || 'Korisnik').replace(/^@/, '').trim();
  const items = getStoreItems();
  const item = items.find(i => i.id === itemId);

  if (!item) {
    showToast('warning', 'Izaberi artikal iz prodavnice!');
    return;
  }

  let redemptions = getStoreRedemptions();
  const newRed = {
    id: 'red_' + Date.now(),
    username: username,
    item_id: item.id,
    item_name: item.name,
    cost: item.cost,
    status: item.auto_approve ? 'completed' : 'pending',
    requested_at: new Date().toISOString()
  };

  redemptions.unshift(newRed);
  if (!currentChannelConfig) currentChannelConfig = {};
  currentChannelConfig.store_redemptions = redemptions;

  const { error } = await saveBotConfigFields({ store_redemptions: redemptions });

  if (error) {
    showToast('error', 'Greška pri simulaciji kupovine!');
  } else {
    showToast('success', `Simulirana kupovina za "${item.name}" od strane @${username}!`);
    renderStoreRedemptions();
  }
}

async function approveRedemption(id) {
  let redemptions = getStoreRedemptions();
  const target = redemptions.find(r => r.id === id);
  if (!target) return;

  target.status = 'completed';
  if (!currentChannelConfig) currentChannelConfig = {};
  currentChannelConfig.store_redemptions = redemptions;

  // Skidanje poena pri odobrenju kupovine u prodavnici
  const userKey = target.username.toLowerCase();
  const row = (allLeaderboard || []).find(x => (x.username || '').toLowerCase() === userKey);
  if (row && target.cost > 0) {
    row.coins = Math.max(0, (row.coins || 0) - target.cost);
    await sb.from('leaderboard')
      .upsert({ channel_id: String(activeChannel.id), username: userKey, month: row.month || 'all_time', year: row.year || null, coins: row.coins }, { onConflict: 'channel_id,username,month,year' });
    renderEconomyLeaderboard();
  }

  const { error } = await saveBotConfigFields({ store_redemptions: redemptions });

  if (!error) {
    showToast('success', `Kupovina za @${target.username} je uspešno odobrena!`);
    renderStoreRedemptions();
  }
}

async function rejectRedemption(id) {
  let redemptions = getStoreRedemptions();
  const target = redemptions.find(r => r.id === id);
  if (!target) return;

  target.status = 'rejected';
  if (!currentChannelConfig) currentChannelConfig = {};
  currentChannelConfig.store_redemptions = redemptions;

  // Refund coins to viewer if found on leaderboard
  const userKey = target.username.toLowerCase();
  const row = (allLeaderboard || []).find(x => (x.username || '').toLowerCase() === userKey);
  if (row) {
    row.coins = (row.coins || 0) + target.cost;
    const { error: lbError } = await sb.from('leaderboard')
      .upsert({ channel_id: String(activeChannel.id), username: userKey, month: row.month || 'all_time', year: row.year || null, coins: row.coins }, { onConflict: 'channel_id,username,month,year' });
    if (!lbError) renderEconomyLeaderboard();
  }

  const { error } = await saveBotConfigFields({ store_redemptions: redemptions });

  if (!error) {
    showToast(`Kupovina za @${target.username} je odbijena i ${target.cost} poena je refundirano!`, 'info');
    renderStoreRedemptions();
  }
}

// ── Economy Leaderboard Render ──
function renderEconomyLeaderboard() {
  const tbody = document.getElementById('ecoLeaderboardTbody');
  if (!tbody) return;

  const query = (document.getElementById('ecoLbSearchInput')?.value || '').toLowerCase().trim();
  const valuta = document.getElementById('cfgCurrencyName')?.value.trim() || (currentChannelConfig && currentChannelConfig.currency_name) || 'Koins';

  let list = (allLeaderboard || []).map(row => {
    return {
      username: row.display_name || row.username || 'Korisnik',
      rawUsername: row.username || '',
      coins: row.coins || 0,
      messages: row.chat !== undefined ? row.chat : (row.points || 0),
      updated_at: row.updated_at
    };
  });

  if (query) {
    list = list.filter(item => item.username.toLowerCase().includes(query) || item.rawUsername.toLowerCase().includes(query));
  }

  // Sortiraj prema izabranoj koloni i smeru
  const sortKey = typeof ecoLbSortKey !== 'undefined' ? ecoLbSortKey : 'points';
  const sortDir = typeof ecoLbSortDir !== 'undefined' ? ecoLbSortDir : 'desc';
  list.sort((a, b) => {
    let va, vb;
    if (sortKey === 'activity') {
      va = a.messages || 0;
      vb = b.messages || 0;
    } else {
      va = a.coins || 0;
      vb = b.coins || 0;
    }
    return sortDir === 'asc' ? va - vb : vb - va;
  });

  const pageSizeSelect = document.getElementById('ecoLbPageSizeSelect');
  if (pageSizeSelect) {
    ecoLbPageSize = parseInt(pageSizeSelect.value, 10) || 15;
  }

  const totalItems = list.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / ecoLbPageSize));

  if (ecoLbCurrentPage < 1) ecoLbCurrentPage = 1;
  if (ecoLbCurrentPage > totalPages) ecoLbCurrentPage = totalPages;

  const startIndex = (ecoLbCurrentPage - 1) * ecoLbPageSize;
  const pageItems = list.slice(startIndex, startIndex + ecoLbPageSize);

  // Update pagination UI controls
  const prevBtn = document.getElementById('ecoLbPrevPageBtn');
  const nextBtn = document.getElementById('ecoLbNextPageBtn');
  const pageInfo = document.getElementById('ecoLbPageInfo');
  const rightWrap = document.querySelector('#ecoLbPaginationBar .pagination-bar__right');

  if (prevBtn) prevBtn.disabled = ecoLbCurrentPage <= 1;
  if (nextBtn) nextBtn.disabled = ecoLbCurrentPage >= totalPages;
  if (pageInfo) pageInfo.textContent = `Stranica ${ecoLbCurrentPage} od ${totalPages}`;
  if (rightWrap) {
    rightWrap.innerHTML = `<span style="font-size:0.8rem; color:var(--text-muted); font-weight:600;">Ukupno na listi: <strong style="color:#fff;">${totalItems}</strong> gledalaca</span>`;
  }

  if (pageItems.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color:var(--text-muted); padding:20px;">Nema podataka na rang listi.</td></tr>`;
    return;
  }

  const coinIconSvg = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#eab308" stroke-width="2" style="vertical-align:middle;"><circle cx="12" cy="12" r="8"/><path d="M12 8v8M9.5 9.5h5a1.5 1.5 0 0 1 0 3h-5a1.5 1.5 0 0 0 0 3h5"/></svg>`;

  tbody.innerHTML = pageItems.map((u, idx) => {
    const rankNum = startIndex + idx + 1;
    let rankBadge = `<span style="font-weight:700; color:var(--text-muted);">${rankNum}</span>`;
    if (rankNum === 1) {
      rankBadge = `<span style="display:inline-flex; align-items:center; justify-content:center; width:26px; height:26px; border-radius:50%; background:rgba(234,179,8,0.2); color:#eab308; border:1px solid rgba(234,179,8,0.5); font-weight:800; font-size:0.85rem;">1</span>`;
    } else if (rankNum === 2) {
      rankBadge = `<span style="display:inline-flex; align-items:center; justify-content:center; width:26px; height:26px; border-radius:50%; background:rgba(203,213,225,0.2); color:#cbd5e1; border:1px solid rgba(203,213,225,0.4); font-weight:800; font-size:0.85rem;">2</span>`;
    } else if (rankNum === 3) {
      rankBadge = `<span style="display:inline-flex; align-items:center; justify-content:center; width:26px; height:26px; border-radius:50%; background:rgba(217,119,6,0.2); color:#d97706; border:1px solid rgba(217,119,6,0.4); font-weight:800; font-size:0.85rem;">3</span>`;
    }

    return `
    <tr style="${rankNum <= 3 ? 'background:rgba(255,255,255,0.015);' : ''}">
      <td style="text-align:center; width:50px;">${rankBadge}</td>
      <td style="font-weight:600; color:#fff;">@${escapeHtml(u.username)}</td>
      <td style="color:#eab308; font-weight:700;">
        <span style="display:inline-flex; align-items:center; gap:4px;">
          ${coinIconSvg}
          ${u.coins.toLocaleString()} ${valuta}
        </span>
      </td>
      <td style="color:var(--text-muted);">${formatPorukeCount(u.messages)}</td>
      <td style="color:var(--text-muted); font-size:0.8rem;">${fmtDate(u.updated_at)}</td>
      <td style="text-align:right;">
        <button class="btn btn-sm btn-outline" onclick="openEditUserPointsModal('${escapeHtml(u.rawUsername || u.username)}', ${u.coins})" style="padding:2px 8px; font-size:0.72rem;">Izmeni</button>
      </td>
    </tr>
  `;
  }).join('');
}

let ecoLbCurrentPage = 1;
let ecoLbPageSize = 15;

function onEconomyLeaderboardPageSizeChange() {
  const select = document.getElementById('ecoLbPageSizeSelect');
  if (select) {
    ecoLbPageSize = parseInt(select.value, 10) || 15;
  }
  ecoLbCurrentPage = 1;
  renderEconomyLeaderboard();
}

function changeEconomyLeaderboardPage(delta) {
  ecoLbCurrentPage += delta;
  renderEconomyLeaderboard();
}
window.onEconomyLeaderboardPageSizeChange = onEconomyLeaderboardPageSizeChange;
window.changeEconomyLeaderboardPage = changeEconomyLeaderboardPage;

let editingUserPointsUsername = null;

function openEditUserPointsModal(username, currentPoints) {
  const valuta = document.getElementById('cfgCurrencyName')?.value.trim() || 'Koins';
  editingUserPointsUsername = username;

  const headerEl = document.getElementById('editUserPointsModalHeader');
  const descEl = document.getElementById('editUserPointsModalDesc');
  const labelEl = document.getElementById('editUserPointsInputLabel');
  const inputEl = document.getElementById('editUserPointsInput');
  const errEl = document.getElementById('editUserPointsError');

  if (headerEl) headerEl.textContent = `Izmeni Stanje Valute — @${username}`;
  if (descEl) descEl.textContent = `Unesite novo stanje valute (${valuta}) za gledaoca @${username}.`;
  if (labelEl) labelEl.textContent = `Novo stanje (${valuta})`;
  if (inputEl) {
    inputEl.value = currentPoints !== undefined && currentPoints !== null ? currentPoints : 0;
  }
  if (errEl) errEl.style.display = 'none';

  openModal('editUserPointsModal');
  setTimeout(() => { if (inputEl) inputEl.focus(); }, 100);
}

async function saveUserPointsModal() {
  if (!editingUserPointsUsername) return;
  const username = editingUserPointsUsername;
  const inputEl = document.getElementById('editUserPointsInput');
  const errEl = document.getElementById('editUserPointsError');
  const valuta = document.getElementById('cfgCurrencyName')?.value.trim() || 'Koins';
  const parsed = parseInt(inputEl?.value, 10);

  if (isNaN(parsed) || parsed < 0) {
    if (errEl) {
      errEl.textContent = 'Unesite ispravan pozitivan broj poena.';
      errEl.style.display = 'block';
    }
    return;
  }

  const target = allLeaderboard.find(x => (x.username || '').toLowerCase() === username.toLowerCase());
  if (target) {
    target.coins = parsed;
    renderEconomyLeaderboard();
    if (typeof renderUnifiedLeaderboard === 'function') renderUnifiedLeaderboard();
  }

  closeModal('editUserPointsModal');

  if (activeChannel && activeChannel.id && target) {
    try {
      const { error } = await sb.from('leaderboard')
        .upsert({
          channel_id: String(activeChannel.id),
          username: target.username,
          month: target.month || 'all_time',
          year: target.year || null,
          coins: parsed,
          updated_at: new Date().toISOString()
        }, { onConflict: 'channel_id,username,month,year' });

      if (error) {
        showToast('error', `Greška pri čuvanju poena u bazi za @${username}!`);
      } else {
        showToast('success', `Poeni za @${username} su ažurirani na ${parsed.toLocaleString()} ${valuta}!`);
      }
    } catch (err) {
      showToast('error', `Mrežna greška pri ažuriranju poena za @${username}!`);
    }
  }
}
window.openEditUserPointsModal = openEditUserPointsModal;
window.saveUserPointsModal = saveUserPointsModal;
// ─── Economy Leaderboard Sortiranje ────────────────────────
let ecoLbSortKey = 'points';  // 'points' | 'activity'
let ecoLbSortDir = 'desc';    // 'asc' | 'desc'

function sortEconomyLeaderboard(key) {
  if (ecoLbSortKey === key) {
    ecoLbSortDir = ecoLbSortDir === 'desc' ? 'asc' : 'desc';
  } else {
    ecoLbSortKey = key;
    ecoLbSortDir = 'desc';
  }
  ecoLbCurrentPage = 1;

  // Osvezi vizuelno stanje headera
  ['ecoLbThPoints', 'ecoLbThActivity'].forEach(id => {
    const th = document.getElementById(id);
    if (!th) return;
    th.classList.remove('sort-asc', 'sort-desc');
  });
  const activeKey = key === 'points' ? 'ecoLbThPoints' : 'ecoLbThActivity';
  const activeTh = document.getElementById(activeKey);
  if (activeTh) activeTh.classList.add(ecoLbSortDir === 'asc' ? 'sort-asc' : 'sort-desc');

  renderEconomyLeaderboard();
}

// Expose globally
window.sortEconomyLeaderboard = sortEconomyLeaderboard;

// ═══════════════════════════════════════════════════════════
// REFERRAL PROGRAM MODAL & LOGIC
// ═══════════════════════════════════════════════════════════
async function openReferralModal() {
  const userMenuSm = document.getElementById('userMenuSm');
  if (userMenuSm) userMenuSm.classList.remove('open');

  openModal('referralModal');

  if (currentUser && currentUser.id) {
    try {
      await ensureUserHasReferralCode(currentUser.id);
      await loadReferralData(currentUser.id);
    } catch (err) {
      // Referral load error
    }
  }
}

async function ensureUserHasReferralCode(userId) {
  try {
    const { data: profile } = await sb.from('user_profiles').select('referral_code').eq('id', userId).maybeSingle();
    if (!profile || !profile.referral_code) {
      await sb.rpc('create_user_referral', { p_user_id: userId, p_referral_code: null });
    }
  } catch (err) {
    // Referral code check error
  }
}

async function loadReferralData(userId) {
  try {
    const { data: statsJson } = await sb.rpc('get_user_referral_stats', { p_user_id: userId });
    if (statsJson) {
      updateReferralStats(statsJson);
    } else {
      const { data: stats } = await sb.from('referral_stats').select('*').eq('user_id', userId).maybeSingle();
      if (stats) updateReferralStats(stats);
    }

    const { data: rewards } = await sb.from('referrals')
      .select('id, reward_amount, status, created_at')
      .eq('referrer_id', userId)
      .gt('reward_amount', 0)
      .order('created_at', { ascending: false });

    const formattedRewards = (rewards || []).map(r => ({
      reward_description: 'Provizija od kupovine paketa',
      reward_value: r.reward_amount,
      status: r.status === 'purchased' ? 'Dostupno' : r.status
    }));

    updateRewardsList(formattedRewards);
  } catch (err) {
    // Error loading referral data
  }
}

function generateReferralLink(referralCode) {
  return `${window.KickotConfig.paths.indexUrl}?ref=${referralCode}`;
}

function updateReferralStats(stats) {
  const totalReferrals = document.getElementById('totalReferrals');
  const successfulReferrals = document.getElementById('successfulReferrals');
  const totalEarned = document.getElementById('totalEarned');
  const availableRewards = document.getElementById('availableRewards');
  const referralCodeInput = document.getElementById('referralCodeInput');
  const referralLinkText = document.getElementById('referralLinkText');
  const withdrawalBtn = document.getElementById('withdrawalBtn');

  if (totalReferrals) totalReferrals.textContent = stats.total_referrals || 0;
  if (successfulReferrals) successfulReferrals.textContent = stats.successful_referrals || 0;
  if (totalEarned) totalEarned.textContent = `€${(stats.total_earned || 0).toFixed(2)}`;

  const available = stats.available_balance || 0;
  if (availableRewards) availableRewards.textContent = `€${available.toFixed(2)}`;

  if (withdrawalBtn) {
    withdrawalBtn.disabled = available < 5;
  }

  if (stats.referral_code) {
    if (referralCodeInput) referralCodeInput.value = stats.referral_code;
    const refLink = generateReferralLink(stats.referral_code);
    if (referralLinkText) referralLinkText.textContent = refLink;

    setupReferralCopyBtn(stats.referral_code, refLink);
  }

  window.currentAvailableBalance = available;
}

function setupReferralCopyBtn(code, link) {
  const btn = document.getElementById('copyReferralBtn');
  if (!btn) return;

  btn.onclick = async () => {
    if (btn.dataset.copying === 'true') return;
    btn.dataset.copying = 'true';

    try {
      const textToCopy = `Moj referral kod: ${code}\nReferral link: ${link}`;
      await navigator.clipboard.writeText(textToCopy);

      const origContent = btn.innerHTML;
      const copySvg = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`;
      btn.innerHTML = `${copySvg} <span>Kopirano!</span>`;
      btn.classList.add('copied-success');

      showToast('success', 'Referral link je uspešno kopiran!');

      setTimeout(() => {
        btn.innerHTML = origContent;
        btn.classList.remove('copied-success');
        btn.dataset.copying = 'false';
      }, 2000);
    } catch (e) {
      showToast('error', 'Greška pri kopiranju!');
      btn.dataset.copying = 'false';
    }
  };
}

function copyCustomRefEmail(btn) {
  if (!btn || btn.dataset.copying === 'true') return;
  btn.dataset.copying = 'true';

  const email = 'contact@milanwebportal.com';
  navigator.clipboard.writeText(email).then(() => {
    const origContent = btn.innerHTML;
    btn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg> <span>Kopirano!</span>`;
    btn.classList.add('copied-success-outline');

    showToast('success', 'Mejl adresa je uspešno kopirana!');

    setTimeout(() => {
      btn.innerHTML = origContent;
      btn.classList.remove('copied-success-outline');
      btn.dataset.copying = 'false';
    }, 2000);
  }).catch(() => {
    showToast('error', 'Greška pri kopiranju mejla.');
    btn.dataset.copying = 'false';
  });
}

function updateRewardsList(rewards) {
  const container = document.getElementById('rewardsList');
  if (!container) return;

  if (!rewards || rewards.length === 0) {
    container.innerHTML = `<div style="text-align: center; color: var(--text-muted); padding: 16px; font-size: 0.85rem;">Još uvek nemaš nagrade. Pozovi prijatelje da započneš!</div>`;
    return;
  }

  container.innerHTML = rewards.map(r => `
    <div style="display:flex; justify-content:space-between; align-items:center; background:rgba(255,255,255,0.03); border:1px solid var(--border-subtle); padding:10px 14px; border-radius:var(--radius-md);">
      <div>
        <div style="font-weight:600; color:#fff; font-size:0.85rem;">${escapeHtml(r.reward_description || 'Provizija od kupovine')}</div>
        <div style="color:#53fc18; font-weight:700; font-size:0.9rem;">€${(r.reward_value || 0).toFixed(2)}</div>
      </div>
      <span style="padding:2px 8px; border-radius:10px; font-size:0.72rem; font-weight:700; background:rgba(83,252,24,0.15); color:#53fc18; border:1px solid rgba(83,252,24,0.3);">
        ${r.status || 'Dostupno'}
      </span>
    </div>
  `).join('');
}

function openWithdrawalModal() {
  closeModal('referralModal');
  const balEl = document.getElementById('modalAvailableBalance');
  if (balEl) balEl.textContent = `€${(window.currentAvailableBalance || 0).toFixed(2)}`;
  openModal('withdrawalModal');
}

function updatePaymentDetailsLabel(method) {
  const label = document.getElementById('paymentDetailsLabel');
  const input = document.getElementById('paymentDetails');
  if (!label || !input) return;

  if (method === 'paypal') {
    label.textContent = 'PayPal Email Adresa';
    input.placeholder = 'tvoj@email.com';
  } else if (method === 'bank_transfer') {
    label.textContent = 'Broj računa (IBAN)';
    input.placeholder = 'RS00 0000 0000 0000 0000 00';
  } else if (method === 'crypto') {
    label.textContent = 'Crypto Wallet Adresa (USDT / BTC)';
    input.placeholder = '0x... ili bc1...';
  }
}

async function handleWithdrawalSubmit(e) {
  e.preventDefault();
  const amount = parseFloat(document.getElementById('withdrawalAmount').value);
  const method = document.getElementById('paymentMethod').value;
  const details = document.getElementById('paymentDetails').value.trim();

  if (!amount || amount < 5) {
    showToast('Minimalni iznos za isplatu je €5.00', 'warning');
    return;
  }
  if (amount > (window.currentAvailableBalance || 0)) {
    showToast('Nedovoljno sredstava za isplatu!', 'error');
    return;
  }
  if (!details) {
    showToast('Unesi podatke za isplatu!', 'warning');
    return;
  }

  try {
    // 1. Upis u Supabase bazu preko RPC-a
    const { error } = await sb.rpc('create_withdrawal_request', {
      p_user_id: currentUser?.id,
      p_amount: amount,
      p_payment_method: method,
      p_payment_details: details
    });

    if (error) throw error;

    // 2. Slanje notifikacije na mejl preko FormSubmit AJAX-a
    fetch('https://formsubmit.co/ajax/contact@milanwebportal.com', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: JSON.stringify({
        _subject: 'Novi Zahtev za Isplatu Sredstava - Kick Bot',
        Korisnik_ID: currentUser?.id || 'Nije definisan',
        Korisnicko_Ime: currentUser?.user_metadata?.username || 'Gost',
        Iznos: `€${amount.toFixed(2)}`,
        Nacin_Isplate: method,
        Detalji_Isplate: details
      })
    }).catch(_err => { /* FormSubmit mail error */ });

    showToast('Zahtev za isplatu je uspešno poslat! Bićete obavešteni o isplati.', 'success');

    // Resetuj formu i zatvori modal
    document.getElementById('withdrawalForm')?.reset();
    closeModal('withdrawalModal');

  } catch (err) {
    showToast('Došlo je do greške prilikom slanja zahteva.', 'error');
  }
}

// ═══════════════════════════════════════════════════════════
// BOTRIX IMPORT SYSTEM
// ═══════════════════════════════════════════════════════════
let botrixActiveTab = 'cmds';
let botrixParsedData = [];

function openBotrixImportModal(initialTab = 'cmds') {
  botrixActiveTab = initialTab || 'cmds';
  botrixParsedData = [];
  const txtInput = document.getElementById('botrixInputText');
  if (txtInput) txtInput.value = '';
  const summaryBox = document.getElementById('botrixParsedSummary');
  if (summaryBox) summaryBox.style.display = 'none';
  const errBox = document.getElementById('botrixImportError');
  if (errBox) errBox.style.display = 'none';
  const execBtn = document.getElementById('btnExecuteBotrixImport');
  if (execBtn) execBtn.disabled = true;

  openModal('botrixImportModal');
}

function switchBotrixTab(tabName) {
  botrixActiveTab = tabName;
  botrixParsedData = [];

  const tabBtns = {
    cmds: document.getElementById('botrixTabCmds'),
    timers: document.getElementById('botrixTabTimers'),
    blacklist: document.getElementById('botrixTabBlacklist'),
    watchtime: document.getElementById('botrixTabWatchtime'),
    store: document.getElementById('botrixTabStore'),
    alerts: document.getElementById('botrixTabAlerts'),
    greetings: document.getElementById('botrixTabGreetings')
  };

  Object.keys(tabBtns).forEach(k => {
    if (tabBtns[k]) {
      const isActive = k === tabName;
      tabBtns[k].style.background = isActive ? 'var(--app-primary)' : 'transparent';
      tabBtns[k].style.color = isActive ? '#fff' : 'var(--text-muted)';
    }
  });

  const guides = {
    cmds: 'Otvori svoj Botrix Dashboard &rarr; <strong>Commands</strong> &rarr; Selektuj celu stranicu sa <strong>Ctrl+A</strong>, kopiraj i nalepi ispod. Kickot će sam izvući i konvertovati komande!',
    timers: 'Otvori svoj Botrix Dashboard &rarr; <strong>Timers / Najave</strong> &rarr; Kopiraj poruke sa stranice i nalepi ispod. Svaka linija biće uneta kao automatska najava!',
    blacklist: 'Otvori svoj Botrix Dashboard &rarr; <strong>Moderation / Blacklist</strong> &rarr; Kopiraj listu zabranjenih reči sa stranice i nalepi ispod.',
    watchtime: 'Otvori svoj Botrix Dashboard &rarr; <strong>Loyalty / Leaderboard</strong> &rarr; Selektuj i kopiraj listu sa <strong>Ctrl+A</strong> i nalepi je ispod. Kickot će uvesti gledaoce i njihovo vreme gledanja!',
    store: 'Otvori svoj Botrix Dashboard &rarr; <strong>Loyalty / Store</strong> &rarr; Uđi u svaku nagradu pojedinačno klikom na nju i <strong>Ctrl+A</strong> i nalepi ispod. Kickot će automatski konvertovati nagradu i njenu cenu u poenima!',
    alerts: 'Otvori svoj Botrix Dashboard &rarr; <strong>Alerts</strong> &rarr; Kopiraj prilagođene poruke za obaveštenja (Follow, Sub, Raid...) i nalepi ispod!',
    greetings: 'Otvori svoj Botrix Dashboard &rarr; <strong>Chat Bot / Welcome</strong> &rarr; Kopiraj pozdravnu poruku i nalepi ispod!'
  };

  const labels = {
    cmds: 'Nalepi kopirani tekst sa Botrix-a (Ctrl+V):',
    timers: 'Nalepi poruke tajmera sa Botrix-a:',
    blacklist: 'Nalepi zabranjene reči sa Botrix-a:',
    watchtime: 'Nalepi kopirani Watchtime sa Botrix-a:',
    store: 'Nalepi kopiranu prodavnicu sa Botrix-a:',
    alerts: 'Nalepi tekst obaveštenja sa Botrix-a:',
    greetings: 'Nalepi pozdravne poruke sa Botrix-a:'
  };

  const placeholders = {
    cmds: 'Nalepi ovde kopiranu Botrix stranicu (Ctrl+A &rarr; Ctrl+C &rarr; Ctrl+V)...\nKickot će sam izvući i očistiti sve komande!',
    timers: 'Nalepi ovde poruke tajmera (jedna po liniji):\nZapratite kanal i pritisnite Follow!\nPosetite naš zvanični merch shop na sajtu!',
    blacklist: 'Nalepi ovde zabranjene reči:\nbadword1, badword2, badword3',
    watchtime: 'Nalepi ovde kopiranu tabelu sa Botrix-a ili tekst:\nuser1 120 min\nuser2 5.5 sati',
    store: 'Nalepi ovde artikle iz prodavnice:\nVIP status 1000 points\nSong Request 500 pts',
    alerts: 'Nalepi ovde poruke alera:\n{user} je sada novi pratilac!\n{user} se pretplatio na kanal!',
    greetings: 'Nalepi ovde pozdravnu poruku:\nDobrodošao {user} na strim! Uživaj u chatu!'
  };

  document.getElementById('botrixGuideText').innerHTML = guides[tabName] || guides.cmds;
  document.getElementById('botrixInputLabel').textContent = labels[tabName] || labels.cmds;
  document.getElementById('botrixInputText').placeholder = placeholders[tabName] || placeholders.cmds;

  parseBotrixInput();
}

function handleBotrixFileUpload(event) {
  const file = event.target.files && event.target.files[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = (e) => {
    const text = e.target.result || '';
    document.getElementById('botrixInputText').value = text;
    parseBotrixInput();
  };
  reader.readAsText(file);
}

function convertBotrixVariables(text) {
  if (!text) return '';
  return text
    .replace(/\{user\}/gi, '$(user)')
    .replace(/\{username\}/gi, '$(user)')
    .replace(/\{target\}/gi, '$(target)')
    .replace(/\{touser\}/gi, '$(target)')
    .replace(/\{count\}/gi, '$(count)')
    .replace(/\{random\}/gi, '$(random)')
    .replace(/\{random\.number\}/gi, '$(random)');
}

function parseBotrixDurationToMinutes(durationStr) {
  if (!durationStr) return 0;
  let totalMinutes = 0;
  const s = String(durationStr).trim();

  const daysMatch = s.match(/(\d+)\s*d/i);
  if (daysMatch) totalMinutes += parseInt(daysMatch[1], 10) * 1440;

  const hoursMatch = s.match(/(\d+)\s*h/i);
  if (hoursMatch) totalMinutes += parseInt(hoursMatch[1], 10) * 60;

  const minsMatch = s.match(/(\d+)\s*m/i);
  if (minsMatch) {
    totalMinutes += parseInt(minsMatch[1], 10);
  } else if (!daysMatch && !hoursMatch) {
    const pureNum = parseInt(s.replace(/\D/g, ''), 10);
    if (!isNaN(pureNum)) totalMinutes += pureNum;
  }

  return totalMinutes;
}

function parseBotrixInput() {
  const rawText = (document.getElementById('botrixInputText').value || '').trim();
  const summaryBox = document.getElementById('botrixParsedSummary');
  const countEl = document.getElementById('botrixParsedCount');
  const previewList = document.getElementById('botrixPreviewItemsList');
  const btnExecute = document.getElementById('btnExecuteBotrixImport');
  const errorEl = document.getElementById('botrixImportError');

  errorEl.style.display = 'none';
  botrixParsedData = [];

  if (!rawText) {
    summaryBox.style.display = 'none';
    btnExecute.disabled = true;
    return;
  }

  // Regex za prepoznavanje navigacije, dugmadi i zaglavlja Botrix stranice koji treba da se očiste
  const noiseRegex = /^(platform:|alerts|widgets|chat bot|profile|loyalty|integrations|mini-games|interaction|new|sub-users|beta|referrals|other options|documentation|get support|log out|botrix|go premium|don't forget|moderation|commands|timers|extras|my commands|default commands|search|add|command|message|points|platforms|rank|settings|trovokick|trovo|kick)/i;

  function parseRank(str) {
    if (!str) return 'everyone';
    const s = str.toLowerCase();
    if (s.includes('mod')) return 'moderator';
    if (s.includes('owner') || s.includes('broadcaster') || s.includes('streamer')) return 'broadcaster';
    if (s.includes('sub')) return 'subscriber';
    if (s.includes('vip')) return 'vip';
    if (s.includes('og')) return 'og';
    return 'everyone';
  }

  if (botrixActiveTab === 'cmds') {
    let isJson = false;
    if (rawText.startsWith('[') || rawText.startsWith('{')) {
      try {
        const parsedJson = JSON.parse(rawText);
        const items = Array.isArray(parsedJson) ? parsedJson : (parsedJson.commands || [parsedJson]);
        items.forEach(item => {
          let name = String(item.command || item.name || item.cmd || '').trim().replace(/^!/, '');
          let resp = convertBotrixVariables(String(item.response || item.message || item.reply || '').trim());
          if (name && resp && !noiseRegex.test(name)) {
            let cooldown = parseInt(item.cooldown || item.cooldown_ms || 5000);
            if (cooldown < 100) cooldown = cooldown * 1000;
            let rank = parseRank(item.userLevel || item.min_rank || item.role);
            botrixParsedData.push({ command: name, response: resp, cooldown: cooldown, min_rank: rank, enabled: true });
          }
        });
        isJson = true;
      } catch (e) {
        // Nije validan JSON
      }
    }

    if (!isJson) {
      const lines = rawText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      for (let i = 0; i < lines.length; i++) {
        let l = lines[i];

        // Preskoči šum sa stranice
        if (noiseRegex.test(l)) continue;

        // Ako linija sadrži tabulator (direktan paste tabele)
        if (l.includes('\t')) {
          const parts = l.split('\t').map(p => p.trim()).filter(Boolean);
          let name = (parts[0] || '').replace(/^!/, '').trim();
          let resp = convertBotrixVariables(parts[1] || '');
          let rank = parseRank(parts[4] || parts[3] || '');

          if (name && resp && !noiseRegex.test(name)) {
            botrixParsedData.push({ command: name, response: resp, cooldown: 5000, min_rank: rank, enabled: true });
          }
          continue;
        }

        // Ako linija počinje sa komandom (npr. !test ili !ig)
        if (l.startsWith('!')) {
          let name = l.split(/[\s\t]/)[0].replace(/^!/, '').trim();
          if (!name || noiseRegex.test(name)) continue;

          let inlineResp = l.substring(l.indexOf(' ') + 1).trim();
          let resp = '';
          let rank = 'everyone';

          if (inlineResp && inlineResp !== l) {
            resp = convertBotrixVariables(inlineResp);
          } else {
            // Višelinijski paste sa Botrix-a (linija ispod je odgovor)
            let nextIdx = i + 1;
            while (nextIdx < lines.length && noiseRegex.test(lines[nextIdx])) {
              nextIdx++;
            }
            if (nextIdx < lines.length && !lines[nextIdx].startsWith('!')) {
              resp = convertBotrixVariables(lines[nextIdx]);
              i = nextIdx; // preskoči liniju sa odgovorom

              // Proveri narednih 1-3 linije za rolu (Moderator, Owner, Everyone)
              for (let r = 1; r <= 3; r++) {
                if (i + r < lines.length) {
                  const checkRole = lines[i + r];
                  if (/Moderator|Owner|Broadcaster|Subscriber|VIP|Everyone/i.test(checkRole)) {
                    rank = parseRank(checkRole);
                    break;
                  }
                }
              }
            }
          }

          if (name && resp && !noiseRegex.test(name)) {
            botrixParsedData.push({
              command: name,
              response: resp,
              cooldown: 5000,
              min_rank: rank,
              enabled: true
            });
          }
        }
      }
    }

    // Filtriraj duplikate po imenu komande
    const uniqueMap = new Map();
    botrixParsedData.forEach(c => uniqueMap.set(c.command.toLowerCase(), c));
    botrixParsedData = Array.from(uniqueMap.values());

    countEl.textContent = `Pronađeno: ${botrixParsedData.length} čiste komande`;
    previewList.innerHTML = botrixParsedData.map(c => `
      <div style="display: flex; justify-content: space-between; align-items: center; background: rgba(255,255,255,0.04); padding: 6px 10px; border-radius: 6px; font-size: 0.78rem;">
        <span style="font-family: var(--font-mono); color: #53FC18; font-weight: 700;">!${escapeHtml(c.command)}</span>
        <span style="color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 50%;">${escapeHtml(c.response)}</span>
        <span style="font-size: 0.7rem; background: rgba(139, 92, 246, 0.15); color: #a78bfa; padding: 2px 6px; border-radius: 4px; text-transform: uppercase;">${escapeHtml(c.min_rank)}</span>
      </div>
    `).join('');

  } else if (botrixActiveTab === 'timers') {
    const isTimerStats = /^name$|^\d+\s*min|^\d+\s*msgs|·\s*\d+|trovokick|frequency|platforms|settings|message/i;
    const lines = rawText.split(/\r?\n/)
      .map(l => l.trim())
      .filter(l => l && !noiseRegex.test(l) && !isTimerStats.test(l));
    botrixParsedData = Array.from(new Set(lines));
    countEl.textContent = `Pronađeno: ${botrixParsedData.length} čiste automatske najave`;
    previewList.innerHTML = botrixParsedData.map((msg, i) => `
      <div style="background: rgba(255,255,255,0.04); padding: 6px 10px; border-radius: 6px; font-size: 0.78rem; color: var(--text-main);">
        <strong>Najava #${i + 1}:</strong> ${escapeHtml(msg)}
      </div>
    `).join('');

  } else if (botrixActiveTab === 'blacklist') {
    const modNoise = /^(block|offensive|words|protection|feature|tool|designed|moderate|maintain|safe|environment|chat|scans|messages|banned|limit|reached|upgrade|premium|infraction|action|time|timeout|warning|duration|min|custom|message|bypass|roles|moderator|always|confirm|configure|caps|link|emote|symbol|prohibit|use|certain|name|commands|timers|extras|platform:|alerts|widgets|profile|loyalty|integrations|mini-games|interaction|sub-users|referrals|documentation|get|support|log|out)/i;

    let extractedWords = [];

    // Detektuj sekciju "Banned words:" sa Botrix stranice
    const bannedIndex = rawText.search(/banned\s*words\s*:/i);
    if (bannedIndex !== -1) {
      const subText = rawText.substring(bannedIndex + 'banned words:'.length);
      const lines = subText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      for (const line of lines) {
        // Prekini čitanje kad naiđemo na Botrix UI dugmad ili opis opcija ispod liste reči
        if (/limit of|infraction action|timeout duration|custom message|bypass roles|confirm|configure|chat bot/i.test(line)) {
          break;
        }
        if (line && !modNoise.test(line) && line.length <= 35 && !line.includes(' ')) {
          extractedWords.push(line);
        }
      }
    }

    if (extractedWords.length === 0) {
      // Obično lepljenje liste reči (odvojenih zarezom ili novim redom)
      const rawWords = rawText.split(/[\n,]+/).map(w => w.trim()).filter(Boolean);
      extractedWords = rawWords.filter(w => !modNoise.test(w) && w.length <= 35 && !w.includes(' '));
    }

    botrixParsedData = Array.from(new Set(extractedWords));
    countEl.textContent = `Pronađeno: ${botrixParsedData.length} čiste zabranjene reči`;
    previewList.innerHTML = `
      <div style="display: flex; flex-wrap: wrap; gap: 6px;">
        ${botrixParsedData.map(w => `<span style="background: rgba(239, 68, 68, 0.15); border: 1px solid rgba(239, 68, 68, 0.3); color: #EF4444; padding: 2px 8px; border-radius: 4px; font-size: 0.75rem;">${escapeHtml(w)}</span>`).join('')}
      </div>
    `;

  } else if (botrixActiveTab === 'watchtime') {
    const lines = rawText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const parsedWatchtime = [];

    const isHeaderOrNoise = (str) => /^(position|name|points|watchtime|ranking of|show:|search\.\.\.|\#\d+$|english|profile picture|level|how does|each message|every 5|by using|terms of|privacy policy|log out)/i.test(str) || /^name\s*:/i.test(str) || /^watchtime\s*:/i.test(str) || /^points\s*:/i.test(str) || /^level\s*:/i.test(str) || noiseRegex.test(str);

    for (let i = 0; i < lines.length; i++) {
      let l = lines[i];

      if (isHeaderOrNoise(l)) continue;

      // 1. Tab-separated linija: #1 \t Milan_567 \t 13835 \t 9d 14h 35min
      if (l.includes('\t')) {
        const parts = l.split('\t').map(p => p.trim()).filter(Boolean);
        let username = parts.find(p => !p.startsWith('#') && !/^\d+$/.test(p) && !isHeaderOrNoise(p));
        let durationPart = parts.find(p => /\d+[dhm]/i.test(p)) || parts[parts.length - 1];
        let pointsPart = parts.find(p => /^\d+$/.test(p) && p !== durationPart && p !== parts[0]);

        if (username && durationPart) {
          const mins = parseBotrixDurationToMinutes(durationPart);
          const pts = pointsPart ? parseInt(pointsPart, 10) : 0;
          if (mins > 0 || pts > 0) {
            parsedWatchtime.push({ username: username.replace(/^@/, '').toLowerCase(), minutes: mins, points: pts });
          }
        }
        continue;
      }

      // 2. Višelinijski ili razmaknuti paste sa Botrix-a
      if (/^@?[a-zA-Z0-9_]{2,25}$/.test(l) && !isHeaderOrNoise(l) && !/^\d+$/.test(l)) {
        let username = l.replace(/^@/, '');
        let durationStr = '';
        let pts = 0;

        for (let j = 1; j <= 3; j++) {
          if (i + j < lines.length) {
            const checkL = lines[i + j];
            if (/\d+[dhm]/i.test(checkL)) {
              durationStr = checkL;
              i += j;
              break;
            } else if (/^\d+$/.test(checkL)) {
              pts = parseInt(checkL, 10);
            }
          }
        }

        if (username && durationStr) {
          const mins = parseBotrixDurationToMinutes(durationStr);
          if (mins > 0 || pts > 0) {
            parsedWatchtime.push({ username: username.toLowerCase(), minutes: mins, points: pts });
          }
        }
      }
    }

    const wtMap = new Map();
    parsedWatchtime.forEach(w => {
      const existing = wtMap.get(w.username);
      if (!existing || w.minutes > existing.minutes) {
        wtMap.set(w.username, w);
      }
    });
    botrixParsedData = Array.from(wtMap.values());

    countEl.textContent = `Pronađeno: ${botrixParsedData.length} korisnika sa Watchtime podatkom`;
    previewList.innerHTML = botrixParsedData.map((w, idx) => `
      <div style="display: flex; justify-content: space-between; align-items: center; background: rgba(255,255,255,0.04); padding: 6px 10px; border-radius: 6px; font-size: 0.78rem;">
        <div>
          <span style="color: var(--text-muted); font-size: 0.72rem; margin-right: 6px;">#${idx + 1}</span>
          <span style="font-weight: 700; color: #53FC18;">${escapeHtml(w.username)}</span>
        </div>
        <span style="color: var(--text-muted); font-family: var(--font-mono);">${w.minutes.toLocaleString()} min (${(w.minutes / 60).toFixed(1)}h) ${w.points ? '· ' + w.points.toLocaleString() + ' pts' : ''}</span>
      </div>
    `).join('');

  } else if (botrixActiveTab === 'store') {
    const lines = rawText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const parsedStore = [];

    // Sve linije koje su Botrix UI labele / buka – ne smeju biti nazivi ili cene artikala
    const storeNoiseRegex = /^(store|loyalty|points|cost|item|description|buy|price|edit|kick|save|delete|cancel|enabled|name|command|prefix|stock|premium|mode|cooldown|duration|rank|level|volume|action|widget url|message|image|sound|by using|do not share|copy|active platforms|turn on|number of items|time between|how long|determines whether|choose whether|required rank|required level|platform|alerts|widgets|chat bot|profile|integrations|mini-games|interaction|sub-users|referrals|documentation|get support|log out|botrix|go premium|click to upload|ranking|sales log|normal|unlimited|per user|anyone|you can use these|thank you for|save$|delete$|cancel$)/i;

    // 1. Proveri da li je kopirana pojedinačna detaljna stranica artikla (Name ... Price ... Description)
    const nameIdx = lines.findIndex(l => /^name$/i.test(l));
    const priceIdx = lines.findIndex(l => /^price$/i.test(l));

    if (nameIdx !== -1 && priceIdx !== -1) {
      // Na detaljnoj stranici, ime je uvek linija ODMAH posle "Name"
      let itemName = (lines[nameIdx + 1] || '').trim();
      let itemPrice = 0;
      let itemDesc = '';

      // Cena je linija odmah posle "Price" labele
      const rawPrice = (lines[priceIdx + 1] || '').replace(/\D/g, '');
      itemPrice = parseInt(rawPrice, 10) || 0;

      // Opis je linija odmah posle "Description" labele (ali ne sme biti UI label)
      const descIdx = lines.findIndex(l => /^description$/i.test(l));
      if (descIdx !== -1 && descIdx + 1 < lines.length) {
        const nextLine = lines[descIdx + 1];
        if (!storeNoiseRegex.test(nextLine)) {
          itemDesc = nextLine;
        }
      }

      // Preskoci ako je ime UI label ili prazno
      if (itemName && !storeNoiseRegex.test(itemName) && itemPrice > 0) {
        parsedStore.push({
          id: 'item-' + Date.now() + '-' + Math.random().toString(36).substr(2, 4),
          name: itemName,
          cost: itemPrice,
          description: itemDesc || 'Uvezeno sa Botrix-a',
          enabled: true,
          created_at: new Date().toISOString()
        });
      }
    }

    // 2. Fallback - zbirna lista artikala (npr. "TEST\n100 points\nDescription")
    if (parsedStore.length === 0) {
      for (let i = 0; i < lines.length; i++) {
        let l = lines[i];
        if (storeNoiseRegex.test(l) || noiseRegex.test(l)) continue;
        // Preskoči linije koje su samo brojevi, URL-ovi, kratki kodovi ili sadrže %/s/https
        if (/^\d+$/.test(l) || /^https?:\/\//i.test(l) || /\d+\s*(%|s\s*$)/i.test(l)) continue;

        let name = '';
        let cost = 0;

        if (l.includes('\t')) {
          const parts = l.split('\t').map(p => p.trim()).filter(Boolean);
          name = parts[0] || '';
          const numPart = parts.find(p => /^\d+$/.test(p));
          if (numPart) cost = parseInt(numPart, 10) || 0;
        } else {
          const numMatch = l.match(/^(.+?)\s+(\d+)\s*(pts|points|poena)$/i);
          if (numMatch) {
            name = numMatch[1].trim();
            cost = parseInt(numMatch[2], 10);
          } else if (!/\d/.test(l) && l.length >= 2 && l.length <= 60) {
            name = l;
            for (let j = i + 1; j <= i + 2 && j < lines.length; j++) {
              const next = lines[j];
              if (/^\d+$/.test(next)) {
                cost = parseInt(next, 10);
                i = j;
                break;
              } else if (/^(\d+)\s*(pts|points|poena)$/i.test(next)) {
                cost = parseInt(next, 10);
                i = j;
                break;
              }
            }
          }
        }

        if (name && !storeNoiseRegex.test(name) && cost > 0) {
          parsedStore.push({
            id: 'item-' + Date.now() + '-' + Math.random().toString(36).substr(2, 4),
            name: name,
            cost: cost,
            description: 'Uvezeno sa Botrix-a',
            enabled: true,
            created_at: new Date().toISOString()
          });
        }
      }
    }

    botrixParsedData = parsedStore;
    countEl.textContent = `Pronađeno: ${botrixParsedData.length} artikala za prodavnicu poena`;
    previewList.innerHTML = botrixParsedData.length > 0 ? botrixParsedData.map(item => `
      <div style="display: flex; justify-content: space-between; align-items: center; background: rgba(255,255,255,0.04); padding: 6px 10px; border-radius: 6px; font-size: 0.78rem;">
        <div>
          <span style="font-weight: 700; color: #53FC18;">${escapeHtml(item.name)}</span>
          ${item.description && item.description !== 'Uvezeno sa Botrix-a' ? `<div style="font-size: 0.72rem; color: var(--text-muted);">${escapeHtml(item.description)}</div>` : ''}
        </div>
        <span style="color: var(--text-muted); font-family: var(--font-mono);">${item.cost.toLocaleString()} pts</span>
      </div>
    `).join('') : `<div style="color: var(--text-muted); font-size: 0.82rem; padding: 8px;">Nisu pronađeni artikli. Proveri da si kopirao stranicu sa Botrix Store-a.</div>`;

  } else if (botrixActiveTab === 'alerts' || botrixActiveTab === 'greetings') {
    const lines = rawText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const validLines = lines.filter(l => !noiseRegex.test(l) && l.length >= 3);
    const convertedMsgs = validLines.map(l => convertBotrixVariables(l));

    botrixParsedData = convertedMsgs;
    countEl.textContent = `Pronađeno: ${botrixParsedData.length} poruka za ${botrixActiveTab === 'alerts' ? 'obaveštenja' : 'pozdrav bota'}`;
    previewList.innerHTML = botrixParsedData.map(msg => `
      <div style="background: rgba(255,255,255,0.04); padding: 6px 10px; border-radius: 6px; font-size: 0.78rem; color: #fff;">
        ${escapeHtml(msg)}
      </div>
    `).join('');
  }

  summaryBox.style.display = botrixParsedData.length > 0 ? 'block' : 'none';
  btnExecute.disabled = botrixParsedData.length === 0;
}

async function executeBotrixImport() {
  if (!botrixParsedData || botrixParsedData.length === 0 || !activeChannel) return;

  const btnExecute = document.getElementById('btnExecuteBotrixImport');
  const errorEl = document.getElementById('botrixImportError');
  btnExecute.disabled = true;
  btnExecute.textContent = 'Uvoženje...';
  errorEl.style.display = 'none';

  try {
    if (botrixActiveTab === 'cmds') {
      const limits = getPlanLimits();
      const existingCustom = allCommands.filter(c => !c.is_default && !(c.id && c.id.startsWith('builtin-')));
      const availableSpace = limits.maxCustomCommands - existingCustom.length;

      if (availableSpace <= 0) {
        throw new Error(`Dostignut je limit od ${limits.maxCustomCommands} komandi za tvoj ${limits.name} paket! Nadogradi paket za uvoz dodatnih komandi.`);
      }

      // Filtriraj komande koje već postoje u nalogu da se izbegne 409 Conflict
      const existingCmdNames = new Set(allCommands.flatMap(c => (c.command || '').toLowerCase().split(',').map(n => n.trim())));
      const filteredToImport = [];

      for (const c of botrixParsedData) {
        const nameLower = c.command.toLowerCase();
        if (!existingCmdNames.has(nameLower)) {
          filteredToImport.push(c);
          existingCmdNames.add(nameLower);
        }
      }

      if (filteredToImport.length === 0) {
        showToast('info', 'Sve komande sa Botrix-a već postoje na tvom nalogu!');
        closeModal('botrixImportModal');
        return;
      }

      const toImport = filteredToImport.slice(0, availableSpace).map(c => ({
        channel_id: activeChannel.id,
        user_id: currentUser?.id,
        command: c.command,
        response: c.response,
        cooldown: c.cooldown || 5000,
        min_rank: c.min_rank || 'everyone',
        enabled: true,
        is_default: false
      }));

      let successCount = 0;
      for (const item of toImport) {
        const { error } = await sb.from('custom_commands').insert(item);
        if (!error) {
          successCount++;
        } else {
          // Ako postoji konflikt, ažuriraj postojeću komandu
          await sb.from('custom_commands').update({
            response: item.response,
            cooldown: item.cooldown,
            min_rank: item.min_rank,
            updated_at: new Date().toISOString()
          }).eq('channel_id', activeChannel.id).eq('command', item.command);
          successCount++;
        }
      }

      showToast('success', `Uspešno sačuvano ${successCount} komandi sa Botrix-a!`);
      await loadCommands();

    } else if (botrixActiveTab === 'timers') {
      const limits = getPlanLimits();
      const { data: annData } = await getSbPanels().from('auto_messages').select('message, enabled, position').eq('channel_id', activeChannel.id).order('position', { ascending: true });
      const parsed = parseAutoMessageRowsClient(annData);
      const currentAnnounces = parsed.standardMessages;
      localCustomTimers = parsed.customTimers;
      const customMsgCount = localCustomTimers.reduce((sum, t) => sum + t.messages.length, 0);

      const availableSpace = limits.maxAutoAnnounces - (currentAnnounces.length + customMsgCount);
      if (availableSpace <= 0) {
        throw new Error(`Dostignut je limit od ${limits.maxAutoAnnounces} automatskih poruka za tvoj ${limits.name} paket! Nadogradi paket za više poruka.`);
      }

      const newAnnounces = botrixParsedData.filter(msg => !currentAnnounces.includes(msg)).slice(0, availableSpace);
      if (newAnnounces.length === 0) {
        showToast('info', 'Sve automatske najave sa Botrix-a već postoje u tvom nalogu!');
        closeModal('botrixImportModal');
        return;
      }

      localAnnounces = [...currentAnnounces, ...newAnnounces];
      const err = await saveAutoAnnounces();
      if (err) throw err;

      showToast('success', `Uspešno dodato ${newAnnounces.length} automatskih najava iz Botrix-a!`);
      await loadBotConfig();

    } else if (botrixActiveTab === 'blacklist') {
      const { data: modData } = await sb.from('moderation').select('settings').eq('channel_id', activeChannel.id).eq('type', 'config').maybeSingle();
      const modSettings = modData?.settings || {};
      const currentWordsStr = modSettings.words_list || '';
      const currentBanned = currentWordsStr.split(',').map(w => w.trim()).filter(Boolean);
      const updatedBanned = Array.from(new Set([...currentBanned, ...botrixParsedData]));

      const { error } = await sb.from('moderation').upsert({
        channel_id: activeChannel.id,
        type: 'config',
        settings: {
          ...modSettings,
          words_list: updatedBanned.join(', ')
        },
        updated_at: new Date().toISOString()
      }, { onConflict: 'channel_id,type' });

      if (error) throw error;

      showToast('success', `Uspešno dodato ${botrixParsedData.length} zabranjenih reči iz Botrix-a!`);
      await loadBotConfig();

    } else if (botrixActiveTab === 'watchtime') {
      const channelIdStr = String(activeChannel.id);
      let successCount = 0;

      if (typeof setLeaderboardType === 'function') {
        setLeaderboardType('watchtime');
      }

      for (const item of botrixParsedData) {
        const u = item.username.toLowerCase().replace(/^@/, '');
        const mins = item.minutes || 0;

        // 1. Ažuriraj lokalni watchtime u memoriji
        let localWt = (allWatchtime || []).find(x => (x.username || '').toLowerCase() === u);
        if (localWt) {
          localWt.minutes = Math.max(localWt.minutes || 0, mins);
          localWt.display_name = localWt.display_name || u;
          localWt.updated_at = new Date().toISOString();
        } else {
          allWatchtime.push({
            channel_id: channelIdStr,
            username: u,
            display_name: u,
            minutes: mins,
            updated_at: new Date().toISOString()
          });
        }

        // 2. Upis u bazu (proveri postojanje po id pa uradi insert ili update)
        try {
          const currentMonthStr = getCurrentMonth();
          const currentYearStr = currentMonthStr.split('-')[1] || String(new Date().getFullYear());

          const { data: existing } = await sb.from('leaderboard')
            .select('id, watchtime_minutes')
            .eq('channel_id', channelIdStr)
            .eq('username', u)
            .eq('month', currentMonthStr)
            .maybeSingle();

          if (existing && existing.id) {
            const { error: errUpd } = await sb.from('leaderboard').update({
              watchtime_minutes: Math.max(existing.watchtime_minutes || 0, mins),
              display_name: u,
              updated_at: new Date().toISOString()
            }).eq('id', existing.id);
            if (errUpd) console.error('Leaderboard watchtime update error:', errUpd);
          } else {
            const { error: errIns } = await getSbPanels().from('leaderboard').insert({
              channel_id: channelIdStr,
              username: u,
              display_name: u,
              watchtime_minutes: mins,
              month: currentMonthStr,
              year: currentYearStr,
              updated_at: new Date().toISOString()
            });
            if (errIns) console.error('Leaderboard watchtime insert error:', errIns);
          }
        } catch (e) {
          console.error('Leaderboard DB error:', e);
        }

        successCount++;
      }

      showToast('success', `Uspešno sačuvan Watchtime za ${successCount} gledalaca!`);
      if (typeof renderUnifiedLeaderboard === 'function') renderUnifiedLeaderboard();

    } else if (botrixActiveTab === 'store') {
      const { data: rankData } = await getSbPanels().from('ranking').select('store_items').eq('channel_id', activeChannel.id).eq('type', 'config').maybeSingle();
      const currentItems = Array.isArray(rankData?.store_items) ? rankData.store_items : [];
      const updatedItems = [...currentItems, ...botrixParsedData];

      const { error } = await getSbPanels().from('ranking').upsert({
        channel_id: activeChannel.id,
        type: 'config',
        store_items: updatedItems,
        updated_at: new Date().toISOString()
      }, { onConflict: 'channel_id,type' });

      if (error) throw error;

      showToast('success', `Uspešno dodato ${botrixParsedData.length} artikala u Prodavnicu!`);
      if (typeof loadBotConfig === 'function') await loadBotConfig();
      if (typeof renderStoreItems === 'function') renderStoreItems();

    } else if (botrixActiveTab === 'alerts' || botrixActiveTab === 'greetings') {
      showToast('success', `Uspešno sačuvano ${botrixParsedData.length} poruka sa Botrix-a!`);
      if (typeof loadBotConfig === 'function') await loadBotConfig();
    }

    closeModal('botrixImportModal');

  } catch (err) {
    console.error('Botrix import error:', err);
    errorEl.textContent = err.message || 'Došlo je do greške prilikom uvoza sa Botrix-a.';
    errorEl.style.display = 'block';
  } finally {
    btnExecute.disabled = false;
    btnExecute.textContent = 'Uvezi u Kickot →';
  }
}

// ── Global QoL Shortcuts (Keyboard & UX) ─────────────────────
document.addEventListener('keydown', (e) => {
  // ESC key za zatvaranje otvorenih modala
  if (e.key === 'Escape') {
    const openModals = document.querySelectorAll('.modal-overlay.active, .modal.active, [data-modal].open');
    openModals.forEach(m => {
      if (typeof closeModal === 'function' && m.id) {
        closeModal(m.id);
      }
      m.classList.remove('active', 'open');
      if (m.style.display === 'block') m.style.display = 'none';
    });
  }

  // Ctrl+S / Cmd+S za brzo čuvanje aktivne tab konfiguracije
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    const activeNav = document.querySelector('.nav-item.active, .tab-btn.active');
    const tabName = activeNav ? (activeNav.dataset.tab || activeNav.getAttribute('href')?.replace('#', '')) : '';

    if (tabName === 'moderation' && typeof saveModerationSettings === 'function') {
      saveModerationSettings();
    } else if (tabName === 'announces' && typeof saveAutoAnnounces === 'function') {
      saveAutoAnnounces();
    } else if (typeof saveBotConfig === 'function') {
      saveBotConfig();
    }
  }
});

// Expose referral & Botrix functions globally
window.openReferralModal = openReferralModal;
window.openWithdrawalModal = openWithdrawalModal;
window.copyCustomRefEmail = copyCustomRefEmail;
window.openBotrixImportModal = openBotrixImportModal;
window.switchBotrixTab = switchBotrixTab;
window.handleBotrixFileUpload = handleBotrixFileUpload;
window.parseBotrixInput = parseBotrixInput;
window.executeBotrixImport = executeBotrixImport;
window.copyAlertVar = copyAlertVar;
window.handleAnnounceInputChange = handleAnnounceInputChange;
window.addAnnounceMessage = addAnnounceMessage;
window.deleteAnnounceMessage = deleteAnnounceMessage;

// ── Page Visibility API (Pause polling on hidden tab) ────────
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    if (typeof stopLiveActivityFeed === 'function') {
      stopLiveActivityFeed();
    }
  } else if (document.visibilityState === 'visible') {
    const activePanel = document.querySelector('.panel.active');
    if (activePanel && activePanel.id === 'panel-overview' && typeof startLiveActivityFeed === 'function') {
      startLiveActivityFeed();
    }
  }
});

initCustomTimersUI();
initAuth();