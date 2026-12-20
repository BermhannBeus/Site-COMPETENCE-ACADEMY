(() => {
  'use strict';

  const splash = document.getElementById('splash-screen');
  const startedAt = Number.isFinite(window.caSplashStartedAt) ? window.caSplashStartedAt : performance.now();
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const debugEnabled = new URLSearchParams(window.location.search).get('pwa-debug') === '1';
  const dismissedKey = 'ca-install-dismissed-until';
  const sessionShownKey = 'ca-install-session-shown';
  let deferredPrompt = window.__deferredInstall || null;
  let splashClosed = !splash || document.documentElement.classList.contains('ca-splash-seen');
  let installed = false;
  let promptTimer = 0;
  let splashTimer = 0;
  let transitionTimer = 0;
  let card = null;

  function debug(message, details) {
    if (debugEnabled) console.info(`[PWA] ${message}`, details || '');
  }

  function readStorage(storageName, key) {
    try {
      const storage = storageName === 'session' ? window.sessionStorage : window.localStorage;
      return storage.getItem(key);
    } catch (error) {
      console.warn('Impossible de lire une préférence PWA enregistrée.', error);
      return null;
    }
  }

  function writeStorage(storageName, key, value) {
    try {
      const storage = storageName === 'session' ? window.sessionStorage : window.localStorage;
      storage.setItem(key, value);
    } catch (error) {
      console.warn('Impossible d’enregistrer une préférence PWA.', error);
    }
  }

  function detectInstalled() {
    const displayModes = ['standalone', 'fullscreen', 'window-controls-overlay'];
    const displayModeInstalled = displayModes.some(mode => window.matchMedia(`(display-mode: ${mode})`).matches);
    return displayModeInstalled
      || window.navigator.standalone === true
      || document.referrer.startsWith('android-app://')
      || readStorage('local', 'pwa_installed') === '1';
  }

  function isInAppBrowser(userAgent) {
    return /;\s*wv\)|WebView|Electron|FBAN|FBAV|Instagram|Line\/|TikTok/i.test(userAgent);
  }

  function getBrowserSupport() {
    const userAgent = window.navigator.userAgent || '';
    if (isInAppBrowser(userAgent) || window.navigator.brave) return 'unsupported';

    const isEdge = /Edg(e|A|iOS)?\//i.test(userAgent);
    const isChrome = /Chrome\//i.test(userAgent) && !isEdge
      && !/OPR\/|Opera|SamsungBrowser/i.test(userAgent);
    if (isEdge || isChrome) return 'chromium';

    const isIos = /iPhone|iPad|iPod/i.test(userAgent)
      || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const isIosSafari = isIos && /Safari/i.test(userAgent) && !/CriOS|FxiOS|EdgiOS/i.test(userAgent);
    return isIosSafari ? 'ios-safari' : 'unsupported';
  }

  function removeCard() {
    if (!card) return;
    const removingCard = card;
    card = null;
    removingCard.classList.add('is-closing');
    window.setTimeout(() => removingCard.remove(), reducedMotion ? 1 : 260);
  }

  function dismissCard() {
    writeStorage('local', dismissedKey, String(Date.now() + 7 * 24 * 60 * 60 * 1000));
    removeCard();
    debug('bannière masquée pour 7 jours');
  }

  function createCard(browserSupport) {
    if (card || installed || detectInstalled()) {
      debug('affichage ignoré : application déjà installée');
      return false;
    }

    const installCard = document.createElement('div');
    installCard.className = 'ca-install-card';
    installCard.setAttribute('role', 'dialog');
    installCard.setAttribute('aria-modal', 'false');
    installCard.setAttribute('aria-labelledby', 'ca-install-title');
    installCard.setAttribute('aria-describedby', 'ca-install-description');

    const logo = document.createElement('img');
    logo.className = 'ca-install-logo';
    logo.src = '/icons/icon-192.png';
    logo.alt = '';
    logo.setAttribute('aria-hidden', 'true');

    const copy = document.createElement('div');
    copy.className = 'ca-install-copy';
    const title = document.createElement('strong');
    title.className = 'ca-install-title';
    title.id = 'ca-install-title';
    title.textContent = "Installez Competence Academy";
    const description = document.createElement('p');
    description.className = 'ca-install-description';
    description.id = 'ca-install-description';
    description.textContent = browserSupport === 'ios-safari'
      ? 'Touchez Partager, puis « Sur l’écran d’accueil ».'
      : 'Accédez à vos cours en un clic, même avec une connexion lente.';
    copy.append(title, description);

    const actions = document.createElement('div');
    actions.className = 'ca-install-actions';
    const primaryButton = document.createElement('button');
    primaryButton.className = 'ca-install-button';
    primaryButton.type = 'button';
    primaryButton.textContent = browserSupport === 'ios-safari' ? 'Compris' : "Installer l'app";

    if (browserSupport === 'chromium') {
      primaryButton.addEventListener('click', async () => {
        if (!deferredPrompt) {
          debug('installation ignorée : invite du navigateur indisponible');
          removeCard();
          return;
        }

        primaryButton.disabled = true;
        try {
          const installEvent = deferredPrompt;
          deferredPrompt = null;
          await installEvent.prompt();
          const choice = await installEvent.userChoice;
          debug('résultat de la demande d’installation', choice);
          removeCard();
        } catch (error) {
          console.error('Échec de la demande d’installation PWA.', error);
          primaryButton.disabled = false;
        }
      });
    } else {
      primaryButton.addEventListener('click', dismissCard);
    }

    const laterButton = document.createElement('button');
    laterButton.className = 'ca-install-later';
    laterButton.type = 'button';
    laterButton.textContent = 'Plus tard';
    laterButton.addEventListener('click', dismissCard);

    const closeButton = document.createElement('button');
    closeButton.className = 'ca-install-close';
    closeButton.type = 'button';
    closeButton.textContent = '×';
    closeButton.setAttribute('aria-label', 'Fermer la notification d’installation');
    closeButton.addEventListener('click', dismissCard);

    actions.append(primaryButton, laterButton, closeButton);
    installCard.append(logo, copy, actions);
    document.body.appendChild(installCard);
    const cardRect = installCard.getBoundingClientRect();
    const overlapsFormControl = [...document.querySelectorAll('input, select, textarea, form button')]
      .some(element => {
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0
          && rect.bottom > cardRect.top && rect.top < cardRect.bottom
          && rect.right > cardRect.left && rect.left < cardRect.right;
      });
    const isAccountFormPage = /\/(?:login|inscription)\.html$/i.test(window.location.pathname);

    if (overlapsFormControl || isAccountFormPage) {
      installCard.remove();
      debug('affichage ignoré : formulaire de connexion ou inscription à l’écran');
      return false;
    }

    card = installCard;
    debug('bannière affichée', browserSupport);
    return true;
  }

  function scheduleCard() {
    window.clearTimeout(promptTimer);
    if (!splashClosed) {
      debug('affichage différé : écran de démarrage encore visible');
      return;
    }
    if (detectInstalled()) {
      installed = true;
      debug('affichage ignoré : application déjà installée');
      return;
    }
    if (readStorage('session', sessionShownKey) === '1') {
      debug('affichage ignoré : déjà affiché pendant cette session');
      return;
    }
    if (Number(readStorage('local', dismissedKey) || 0) > Date.now()) {
      debug('affichage ignoré : délai de masquage de 7 jours actif');
      return;
    }

    const browserSupport = getBrowserSupport();
    if (browserSupport === 'unsupported') {
      debug('affichage ignoré : navigateur non pris en charge ou navigateur intégré');
      return;
    }
    if (browserSupport === 'chromium' && !deferredPrompt) {
      debug('affichage ignoré : invitation beforeinstallprompt indisponible');
      return;
    }

    promptTimer = window.setTimeout(() => {
      if (detectInstalled()) {
        installed = true;
        debug('affichage annulé : application installée avant le délai');
        return;
      }
      if (createCard(browserSupport)) {
        writeStorage('session', sessionShownKey, '1');
      }
    }, 2000);
    debug('bannière programmée dans 2000 ms après la fin du splash');
  }

  function finishSplash() {
    if (splashClosed) return;
    splashClosed = true;
    window.clearTimeout(splashTimer);
    splash.classList.add('hide');

    const finish = () => {
      window.clearTimeout(transitionTimer);
      splash.hidden = true;
      window.dispatchEvent(new CustomEvent('ca:splash-hidden'));
      scheduleCard();
    };

    if (reducedMotion) {
      finish();
      return;
    }
    transitionTimer = window.setTimeout(finish, 280);
  }

  function hideSplashImmediately() {
    if (splashClosed) return;
    splashClosed = true;
    window.clearTimeout(splashTimer);
    splash.classList.add('hide');
    splash.hidden = true;
    window.dispatchEvent(new CustomEvent('ca:splash-hidden'));
    scheduleCard();
  }

  function initializeSplash() {
    if (splashClosed) {
      window.dispatchEvent(new CustomEvent('ca:splash-hidden'));
      scheduleCard();
      return;
    }

    const connection = navigator.connection;
    const navigation = performance.getEntriesByType('navigation')[0];
    const domContentLoadedMs = navigation?.domContentLoadedEventEnd || performance.now() - startedAt;
    const fastNetwork = connection?.effectiveType === '4g'
      || (Number.isFinite(connection?.rtt) && connection.rtt > 0 && connection.rtt < 120)
      || domContentLoadedMs < 400;
    const targetDuration = fastNetwork ? 2000 : 3000;
    const elapsed = performance.now() - startedAt;
    const fadeDuration = reducedMotion ? 0 : 280;
    const targetDelay = Math.max(0, targetDuration - elapsed - fadeDuration);
    const safetyDelay = Math.max(0, 3200 - elapsed - fadeDuration);
    splashTimer = window.setTimeout(finishSplash, Math.min(targetDelay, safetyDelay));
  }

  function onInstallReady(event) {
    deferredPrompt = event?.detail || window.__deferredInstall || deferredPrompt;
    scheduleCard();
  }

  function onAppInstalled() {
    installed = true;
    deferredPrompt = null;
    writeStorage('local', 'pwa_installed', '1');
    window.clearTimeout(promptTimer);
    removeCard();
    debug('affichage masqué : événement appinstalled reçu');
  }

  window.addEventListener('ca:install-ready', onInstallReady);
  window.addEventListener('beforeinstallprompt', event => {
    if (event.defaultPrevented) {
      deferredPrompt = window.__deferredInstall || event;
      scheduleCard();
    }
  });
  window.addEventListener('appinstalled', onAppInstalled);
  window.addEventListener('ca:splash-hidden', () => {
    splashClosed = true;
    scheduleCard();
  });

  installed = detectInstalled();
  if (installed) debug('affichage ignoré : application déjà installée');

  if (splash) {
    splash.addEventListener('pointerdown', event => {
      if (!event.target.closest('#splash-screen')) return;
      event.preventDefault();
      finishSplash();
    });
    splash.addEventListener('keydown', event => {
      if (!['Enter', ' '].includes(event.key)) return;
      event.preventDefault();
      finishSplash();
    });
  }

  window.addEventListener('DOMContentLoaded', initializeSplash, { once: true });
  if (document.readyState !== 'loading') initializeSplash();
  window.setTimeout(hideSplashImmediately, Math.max(0, 3200 - (performance.now() - startedAt) - 280));

  if (window.__deferredInstall) {
    deferredPrompt = window.__deferredInstall;
    scheduleCard();
  }
})();
