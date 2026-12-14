/* 
 * Kickov Tip Page Script - Real PayPal Smart Checkout & OBS Alert Dispatcher
 * UTF-8 clean encoding without BOM - Serbian Latin: č, ć, š, đ, ž
 * Zero browser alerts - 100% Real Seamless PayPal Checkout
 */

(function () {
  'use strict';

  /* ── Global Error Handling ── */
  window.addEventListener('unhandledrejection', function (event) {
    console.warn('[Kickov Tip] Unhandled promise rejection:', event.reason);
  });

  // Rate limiting — sprečava spam submitova
  const MIN_SUBMIT_INTERVAL_MS = 3000;
  let lastSubmitTime = 0;

  const urlParams = new URLSearchParams(window.location.search);
  const targetUserToken = urlParams.get('u') || urlParams.get('user') || urlParams.get('token');

  const supabaseUrl = window.CONFIG?.SUPABASE?.URL;
  const supabaseAnonKey = window.CONFIG?.SUPABASE?.ANON_KEY;

  let sb = null;
  if (window.supabase && supabaseUrl && supabaseAnonKey) {
    sb = window.supabase.createClient(supabaseUrl, supabaseAnonKey);
  }

  let selectedAmount = 5;
  let streamerConfig = null;
  let streamerName = 'Streamer';
  let donorName = '';
  let donorMessage = '';
  let alertDispatched = false;

  function parseJsonMaybe(val) {
    if (!val) return null;
    if (typeof val === 'object') return val;
    if (typeof val === 'string') {
      try { return JSON.parse(val); } catch (_) { return null; }
    }
    return null;
  }

  function showToast(arg1, arg2) {
    const knownTypes = new Set(['error', 'warning', 'success', 'info']);
    let type = 'info';
    let message = '';
    if (knownTypes.has(String(arg1 || '').toLowerCase()) && arg2) {
      type = String(arg1).toLowerCase();
      message = String(arg2);
    } else {
      message = String(arg1 || '');
      if (knownTypes.has(String(arg2 || '').toLowerCase())) {
        type = String(arg2).toLowerCase();
      }
    }
    if (!message) return;

    const banner = document.getElementById('tipStatusBanner');
    if (banner) {
      const palette = {
        error: { bg: 'rgba(239,68,68,0.14)', border: 'rgba(239,68,68,0.45)', color: '#fca5a5' },
        warning: { bg: 'rgba(245,158,11,0.14)', border: 'rgba(245,158,11,0.45)', color: '#fcd34d' },
        success: { bg: 'rgba(83,252,24,0.14)', border: 'rgba(83,252,24,0.45)', color: '#86efac' },
        info: { bg: 'rgba(96,165,250,0.14)', border: 'rgba(96,165,250,0.45)', color: '#93c5fd' }
      }[type] || { bg: 'rgba(96,165,250,0.14)', border: 'rgba(96,165,250,0.45)', color: '#93c5fd' };

      banner.textContent = message;
      banner.style.background = palette.bg;
      banner.style.border = `1px solid ${palette.border}`;
      banner.style.color = palette.color;
      banner.hidden = false;
    }

    if (typeof document.ariaNotify === 'function') {
      try { document.ariaNotify(message); } catch (_) {}
    }
  }

  document.addEventListener('DOMContentLoaded', async () => {
    initPresetChips();
    await loadStreamerProfile();
    initTipForm();
  });

  function initPresetChips() {
    const chips = document.querySelectorAll('.amount-chip');
    chips.forEach(chip => {
      chip.addEventListener('click', () => {
        chips.forEach(c => c.classList.remove('active'));
        chip.classList.add('active');
        selectedAmount = parseFloat(chip.dataset.amount || '5');
        const customInp = document.getElementById('tipAmountInput');
        if (customInp) customInp.value = selectedAmount;
      });
    });

    const customInp = document.getElementById('tipAmountInput');
    if (customInp) {
      customInp.addEventListener('input', (e) => {
        selectedAmount = parseFloat(e.target.value) || 0;
        chips.forEach(c => c.classList.remove('active'));
      });
    }
  }

  async function loadStreamerProfile() {
    if (!sb || !targetUserToken) return;

    try {
      const { data, error } = await sb
        .from('user_profiles')
        .select('*')
        .eq('id', targetUserToken)
        .maybeSingle();

      if (!error && data) {
        const legacyConfig = parseJsonMaybe(data.kickov_config) || {};
        const alertSettings = parseJsonMaybe(data.kickov_settings) || legacyConfig.alertSettings || null;
        const paypalSettings = parseJsonMaybe(data.paypal_settings) || legacyConfig.paypalSettings || null;
        streamerConfig = {
          ...legacyConfig,
          alertSettings,
          paypalSettings
        };
        if (data.kick_channels && Array.isArray(data.kick_channels) && data.kick_channels[0]) {
          streamerName = data.kick_channels[0].username || data.display_name || 'Streamer';
        } else {
          streamerName = data.display_name || data.kick_username || 'Streamer';
        }

        const nameEl = document.getElementById('tipStreamerName');
        if (nameEl) nameEl.textContent = streamerName;

        const avatarEl = document.getElementById('tipStreamerAvatar');
        const avatarUrl = data.avatar_url || (data.kick_channels && data.kick_channels[0]?.avatar);
        if (avatarEl) {
          if (avatarUrl && /^https?:\/\//i.test(avatarUrl)) {
            const safeUrl = encodeURI(avatarUrl).replace(/["'()<>]/g, '');
            avatarEl.style.backgroundImage = `url("${safeUrl}")`;
            avatarEl.style.backgroundSize = 'cover';
            avatarEl.textContent = '';
          } else {
            avatarEl.textContent = streamerName.charAt(0).toUpperCase();
          }
        }
      }
    } catch (e) {
      console.warn('Streamer profile fetch info:', e);
    }
  }

  function initTipForm() {
    const form = document.getElementById('tipSubmissionForm');
    if (!form) return;

    form.addEventListener('submit', (e) => {
      e.preventDefault();

      // Rate limiting: sprečava spam
      const now = Date.now();
      if (now - lastSubmitTime < MIN_SUBMIT_INTERVAL_MS) {
        showToast('warning', 'Sačekajte trenutak pre ponovnog slanja.');
        return;
      }
      lastSubmitTime = now;

      const banner = document.getElementById('tipStatusBanner');
      if (banner) banner.hidden = true;

      donorName = document.getElementById('donorNameInput').value.trim() || 'Anoniman Gledalac';
      selectedAmount = parseFloat(document.getElementById('tipAmountInput').value) || selectedAmount;
      donorMessage = document.getElementById('donorMessageInput').value.trim();

      if (selectedAmount < 1) {
        showToast('error', 'Minimalan iznos donacije je 1 €.');
        return;
      }

      // Reveal PayPal Stage 2
      form.style.display = 'none';

      const summaryStreamer = document.getElementById('summaryStreamer');
      const summaryAmount = document.getElementById('summaryAmount');
      const summaryDonor = document.getElementById('summaryDonor');
      const stage2 = document.getElementById('paypalCheckoutStage');

      if (summaryStreamer) summaryStreamer.textContent = streamerName;
      if (summaryAmount) summaryAmount.textContent = `${selectedAmount.toFixed(2)} €`;
      if (summaryDonor) summaryDonor.textContent = `Od: ${donorName}`;

      if (stage2) stage2.style.display = 'flex';

      const btn = document.getElementById('btnProceedToPaypal');
      btn.disabled = true;
      btn.textContent = 'Pripremam PayPal...';

      // Initialize real PayPal SDK Smart Payment Buttons
      renderPaypalSmartButtons();
    });
  }

  function dispatchObsAlert() {
    if (!targetUserToken || alertDispatched) return;
    alertDispatched = true;

    const alertConfig = streamerConfig?.alertSettings?.donation || {
      enabled: true,
      duration: 6,
      entryAnim: 'entry-bounceIn',
      exitAnim: 'exit-bounceOut',
      layout: 'layout-image-above',
      accentColor: '#53fc18',
      highlightColor: '#53fc18',
      textColor: '#ffffff',
      fontFamily: 'Space Grotesk',
      fontSize: 28,
      fontWeight: '700',
      textAnim: 'anim-wiggle',
      soundVolume: 90,
      ttsEnabled: true,
      ttsVoice: 'sr-RS',
      ttsVolume: 80,
      messageTemplate: '{name} je donirao {amount} €!'
    };

    // Koristi server-side funkciju sa rate limitingom umesto direktnog Supabase broadcastinga
    fetch('/.netlify/functions/kickov-dispatch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: targetUserToken,
        donorName: donorName,
        amount: selectedAmount,
        message: donorMessage,
        alertConfig: alertConfig
      })
    }).catch((err) => {
      // Neuspešan broadcast nije fatalan — donacija je već prošla kroz PayPal
      console.warn('[Kickov Tip] Alert dispatch greška:', err);
    });
  }


  function showSuccessScreen() {
    const stage2 = document.getElementById('paypalCheckoutStage');
    const successScreen = document.getElementById('tipSuccessScreen');
    if (stage2) stage2.style.display = 'none';
    if (successScreen) successScreen.style.display = 'flex';
  }

  function buildPaypalMeUrl(paypalMe, amount) {
    const cleanHandle = String(paypalMe || '')
      .trim()
      .replace(/^https?:\/\/(www\.)?paypal\.me\//i, '')
      .replace(/^\/+|\/+$/g, '');
    if (!cleanHandle) return '';
    return `https://paypal.me/${encodeURIComponent(cleanHandle)}/${encodeURIComponent(amount)}EUR`;
  }

  function loadPaypalSdk(clientId) {
    return new Promise((resolve, reject) => {
      if (window.paypal) return resolve(window.paypal);
      const script = document.createElement('script');
      script.src = `https://www.paypal.com/sdk/js?client-id=${encodeURIComponent(clientId)}&currency=EUR`;
      script.async = true;
      script.onload = () => (window.paypal ? resolve(window.paypal) : reject(new Error('PayPal SDK unavailable')));
      script.onerror = () => reject(new Error('Failed to load PayPal SDK'));
      document.head.appendChild(script);
    });
  }

  function renderPaypalSmartButtons() {
    const paypalContainer = document.getElementById('paypal-button-container');
    const meBtn = document.getElementById('btnPaypalMeDirect');

    const paypalMe = streamerConfig?.paypalSettings?.paypalMe || '';
    const paypalEmail = streamerConfig?.paypalSettings?.email || '';
    const paypalClientId = streamerConfig?.paypalSettings?.clientId || '';

    if (!paypalMe && !paypalEmail && !paypalClientId) {
      showToast('warning', 'Strimer još nije podesio PayPal nalog za primanje donacija.');
      const form = document.getElementById('tipSubmissionForm');
      const stage2 = document.getElementById('paypalCheckoutStage');
      const btn = document.getElementById('btnProceedToPaypal');
      if (form) form.style.display = '';
      if (stage2) stage2.style.display = 'none';
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Nastavi na PayPal Plaćanje';
      }
      return;
    }

    if (paypalMe && meBtn) {
      const meUrl = buildPaypalMeUrl(paypalMe, selectedAmount);
      if (meUrl) {
        meBtn.href = meUrl;
        meBtn.style.display = 'flex';
        meBtn.onclick = () => {
          showToast('info', 'Otvoren je PayPal.me link. Nakon završetka uplate, tvoj alert će se pojaviti na strimu.');
          dispatchObsAlert();
          setTimeout(() => { showSuccessScreen(); }, 1200);
        };
      }
    }

    if (paypalClientId && paypalClientId !== 'sb' && paypalContainer) {
      paypalContainer.innerHTML = '';
      loadPaypalSdk(paypalClientId).then(() => {
        window.paypal.Buttons({
          style: {
            layout: 'vertical',
            color: 'gold',
            shape: 'rect',
            label: 'paypal'
          },
          createOrder: function (_data, actions) {
            return actions.order.create({
              purchase_units: [{
                amount: {
                  value: selectedAmount.toFixed(2)
                },
                description: `Napojnica za streamera ${streamerName}`
              }]
            });
          },
          onApprove: function (_data, actions) {
            return actions.order.capture().then(function (_details) {
              dispatchObsAlert();
              showSuccessScreen();
            });
          },
          onError: function (err) {
            console.warn('PayPal Smart Buttons error:', err);
            showToast('error', 'PayPal plaćanje nije uspelo. Pokušajte ponovo ili koristite direktan PayPal link.');
          }
        }).render('#paypal-button-container');
      }).catch((err) => {
        console.warn('PayPal SDK fallback:', err);
        if (!paypalMe && paypalEmail) {
          triggerDirectPaypalRedirect(paypalMe, paypalEmail);
        }
      });
    } else if (!paypalMe && paypalEmail) {
      if (paypalContainer) {
        paypalContainer.innerHTML = '';
        const directBtn = document.createElement('button');
        directBtn.type = 'button';
        directBtn.className = 'btn-icon-text';
        directBtn.style.cssText = 'width:100%; justify-content:center; padding:14px; background:#0070ba; color:#ffffff; font-weight:700; border:none; border-radius:12px; font-size:0.95rem; cursor:pointer;';
        directBtn.textContent = 'Plati direktno putem PayPal-a';
        directBtn.addEventListener('click', () => {
          triggerDirectPaypalRedirect('', paypalEmail);
          dispatchObsAlert();
          setTimeout(() => { showSuccessScreen(); }, 1200);
        });
        paypalContainer.appendChild(directBtn);
      }
    }
  }

  function triggerDirectPaypalRedirect(paypalMe, paypalEmail) {
    if (paypalMe) {
      const meUrl = buildPaypalMeUrl(paypalMe, selectedAmount);
      if (meUrl) window.open(meUrl, '_blank', 'noopener,noreferrer');
    } else if (paypalEmail) {
      const businessInp = document.getElementById('paypalBusinessInput');
      const amountInp = document.getElementById('paypalAmountInput');
      const stdForm = document.getElementById('paypalStandardForm');

      if (businessInp) businessInp.value = paypalEmail;
      if (amountInp) amountInp.value = selectedAmount.toFixed(2);
      if (stdForm) stdForm.submit();
    }
  }

})();
