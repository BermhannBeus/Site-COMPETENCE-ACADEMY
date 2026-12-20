(() => {
  'use strict';

  const splash = document.getElementById('splash-screen');
  const startedAt = Number.isFinite(window.caSplashStartedAt) ? window.caSplashStartedAt : performance.now();
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const debugEnabled = new URLSearchParams(window.location.search).get('pwa-debug') === '1';
  const dismissedKey = 'ca-install-dismissed-until';
  let deferredInstall = window.__deferredInstall || null;
  let splashClosed = !splash || document.documentElement.classList.contains('ca-splash-seen');
  let installed = false;
  let splashTimer = 0;
  let transitionTimer = 0;
  let banner = null;
  let bannerLabel = null;
  let bannerInstallButton = null;
  let bannerResizeObserver = null;
  let guideShown = false;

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

  function getInstallGuide() {
    const userAgent = window.navigator.userAgent || '';
    const isIos = /iPhone|iPad|iPod/i.test(userAgent)
      || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    if (isIos && /Safari/i.test(userAgent) && !/CriOS|FxiOS|EdgiOS/i.test(userAgent)) {
      return 'Touchez Partager, puis « Sur l’écran d’accueil ».';
    }
    return 'Ouvrez le menu du navigateur, puis choisissez « Installer » ou « Ajouter à l’écran d’accueil ».';
  }

  function getBannerText() {
    return window.matchMedia('(max-width: 480px)').matches
      ? 'Competence Academy'
      : 'Competence Academy — Vos cours en un clic.';
  }

  function setBannerMessage(message) {
    if (!bannerLabel) return;
    bannerLabel.textContent = message;
  }

  function syncBannerHeight(element) {
    if (!document.body.classList.contains('course-pwa-banner-flow')) return;
    document.documentElement.style.setProperty(
      '--pwa-banner-height',
      `${element.getBoundingClientRect().height}px`
    );
  }

  function resetBannerHeight() {
    if (!document.body.classList.contains('course-pwa-banner-flow')) return;
    document.documentElement.style.setProperty('--pwa-banner-height', '0px');
  }

  function removeBanner() {
    if (!banner) return;
    const removingBanner = banner;
    const duration = reducedMotion ? 1 : 240;
    banner = null;
    bannerLabel = null;
    bannerInstallButton = null;
    guideShown = false;
    removingBanner.style.height = `${removingBanner.getBoundingClientRect().height}px`;
    removingBanner.style.overflow = 'hidden';
    removingBanner.style.transition = `height ${duration}ms ease, opacity ${duration}ms ease, padding ${duration}ms ease, border-width ${duration}ms ease`;
    removingBanner.getBoundingClientRect();
    window.requestAnimationFrame(() => {
      removingBanner.classList.add('is-closing');
      removingBanner.style.height = '0px';
      removingBanner.style.paddingBlock = '0px';
      removingBanner.style.borderWidth = '0px';
    });
    let removalTimer = 0;
    const finishRemoval = () => {
      if (!removingBanner.isConnected) return;
      window.clearTimeout(removalTimer);
      if (bannerResizeObserver) {
        bannerResizeObserver.disconnect();
        bannerResizeObserver = null;
      }
      removingBanner.remove();
      document.body.classList.remove('ca-pwa-banner-visible');
      resetBannerHeight();
    };
    if (window.getComputedStyle(removingBanner).display === 'none') {
      finishRemoval();
    } else {
      removingBanner.addEventListener('transitionend', finishRemoval, { once: true });
      removalTimer = window.setTimeout(finishRemoval, duration + 80);
    }
  }

  function dismissBanner() {
    writeStorage('local', dismissedKey, String(Date.now() + 7 * 24 * 60 * 60 * 1000));
    document.documentElement.classList.add('pwa-banner-hidden');
    removeBanner();
    debug('bannière fermée : délai de 7 jours enregistré');
  }

  function accountFormIsVisible(element) {
    const rect = element.getBoundingClientRect();
    const controls = document.querySelectorAll('input, select, textarea, form button');
    return [...controls].some(control => {
      const controlRect = control.getBoundingClientRect();
      return controlRect.width > 0 && controlRect.height > 0
        && controlRect.bottom > rect.top && controlRect.top < rect.bottom
        && controlRect.right > rect.left && controlRect.left < rect.right;
    });
  }

  function createBanner() {
    if (document.documentElement.classList.contains('pwa-banner-hidden')) {
      debug('affichage ignoré : bannière masquée par le mode installé ou le délai de fermeture');
      return false;
    }
    if (banner || document.querySelector('.ca-install-card')) {
      debug('affichage ignoré : bannière déjà affichée ou en cours de fermeture');
      return false;
    }
    if (installed || detectInstalled()) {
      debug('affichage ignoré : application déjà installée');
      return false;
    }

    const installBanner = document.createElement('div');
    installBanner.className = 'ca-install-card';
    installBanner.setAttribute('role', 'dialog');
    installBanner.setAttribute('aria-modal', 'false');
    installBanner.setAttribute('aria-labelledby', 'ca-install-label');

    const logo = document.createElement('img');
    logo.className = 'ca-install-logo';
    logo.src = './ico/apple-touch-icon.png?v=5';
    logo.alt = '';
    logo.setAttribute('aria-hidden', 'true');

    const label = document.createElement('span');
    label.className = 'ca-install-copy';
    label.id = 'ca-install-label';
    label.textContent = getBannerText();

    const installButton = document.createElement('button');
    installButton.className = 'ca-install-button';
    installButton.type = 'button';
    installButton.textContent = 'Installer';
    installButton.addEventListener('click', async () => {
      if (guideShown) {
        removeBanner();
        return;
      }
      if (detectInstalled()) {
        installed = true;
        setBannerMessage("L'application est déjà installée sur votre appareil.");
        installButton.textContent = 'Déjà installée';
        installButton.disabled = true;
        debug('installation ignorée au clic : application déjà installée');
        return;
      }

      if (!deferredInstall) {
        setBannerMessage(getInstallGuide());
        installButton.textContent = 'Compris';
        guideShown = true;
        debug('aucune invite native : guide d’installation affiché');
        return;
      }

      installButton.disabled = true;
      try {
        const installEvent = deferredInstall;
        deferredInstall = null;
        await installEvent.prompt();
        const choice = await installEvent.userChoice;
        debug('résultat de la demande d’installation', choice);
        if (choice?.outcome === 'accepted') {
          writeStorage('local', 'pwa_installed', '1');
          installed = true;
        } else {
          setBannerMessage(getInstallGuide());
          installButton.textContent = 'Compris';
          installButton.disabled = false;
          guideShown = true;
          return;
        }
        removeBanner();
      } catch (error) {
        console.error('Échec de la demande d’installation PWA.', error);
        setBannerMessage(getInstallGuide());
        installButton.textContent = 'Compris';
        installButton.disabled = false;
        guideShown = true;
      }
    });

    const closeButton = document.createElement('button');
    closeButton.className = 'ca-install-close';
    closeButton.type = 'button';
    closeButton.textContent = '×';
    closeButton.setAttribute('aria-label', 'Fermer la bannière d’installation');
    closeButton.addEventListener('click', dismissBanner);

    installBanner.append(logo, label, installButton, closeButton);
    document.body.insertBefore(installBanner, document.body.firstChild);

    if (accountFormIsVisible(installBanner)
      || /\/(?:login|inscription)\.html$/i.test(window.location.pathname)) {
      installBanner.remove();
      resetBannerHeight();
      debug('affichage ignoré : un champ de connexion ou inscription serait recouvert');
      return false;
    }

    banner = installBanner;
    bannerLabel = label;
    bannerInstallButton = installButton;
    guideShown = false;
    document.body.classList.add('ca-pwa-banner-visible');
    syncBannerHeight(installBanner);
    if (typeof ResizeObserver === 'function') {
      bannerResizeObserver = new ResizeObserver(() => syncBannerHeight(installBanner));
      bannerResizeObserver.observe(installBanner);
    }
    debug('bannière d’installation affichée');
    return true;
  }

  function scheduleBanner() {
    if (detectInstalled()) {
      installed = true;
      debug('affichage ignoré : application déjà installée');
      return;
    }
    if (Number(readStorage('local', dismissedKey) || 0) > Date.now()) {
      document.documentElement.classList.add('pwa-banner-hidden');
      debug('affichage ignoré : délai de fermeture de 7 jours actif');
      return;
    }

    createBanner();
    debug('bannière affichée immédiatement');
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
      scheduleBanner();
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
    scheduleBanner();
  }

  function initializeSplash() {
    if (splashClosed) {
      window.dispatchEvent(new CustomEvent('ca:splash-hidden'));
      scheduleBanner();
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
    deferredInstall = event?.detail || window.__deferredInstall || deferredInstall;
    if (banner && bannerLabel && bannerInstallButton) {
      bannerLabel.textContent = getBannerText();
      bannerInstallButton.textContent = 'Installer';
      bannerInstallButton.disabled = false;
      guideShown = false;
    }
    scheduleBanner();
  }

  function onAppInstalled() {
    installed = true;
    deferredInstall = null;
    writeStorage('local', 'pwa_installed', '1');
    removeBanner();
    debug('bannière masquée : événement appinstalled reçu');
  }

  window.addEventListener('ca:install-ready', onInstallReady);
  window.addEventListener('beforeinstallprompt', event => {
    if (!event.defaultPrevented) return;
    deferredInstall = window.__deferredInstall || event;
    scheduleBanner();
  });
  window.addEventListener('appinstalled', onAppInstalled);
  window.addEventListener('resize', () => {
    if (banner && bannerLabel) bannerLabel.textContent = getBannerText();
  });
  window.addEventListener('ca:splash-hidden', () => {
    splashClosed = true;
    scheduleBanner();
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
  scheduleBanner();
  window.setTimeout(hideSplashImmediately, Math.max(0, 3200 - (performance.now() - startedAt) - 280));

  if (window.__deferredInstall) {
    deferredInstall = window.__deferredInstall;
    scheduleBanner();
  }
})();
