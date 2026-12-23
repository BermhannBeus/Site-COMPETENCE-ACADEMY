(() => {
  'use strict';

  function ensureSharedSplash() {
    if (window.location.pathname.toLowerCase().replace(/\/+$/, '') === '/'
      || window.location.pathname.toLowerCase().replace(/\/+$/, '') === '/index.html') {
      return document.getElementById('splash-screen');
    }
    let sharedSplash = document.getElementById('splash-screen');
    if (!sharedSplash) {
      sharedSplash = document.createElement('div');
      sharedSplash.id = 'splash-screen';
      sharedSplash.className = 'ca-page-splash';
      sharedSplash.setAttribute('role', 'status');
      sharedSplash.setAttribute('aria-live', 'polite');
      sharedSplash.setAttribute('aria-label', 'Chargement de la page');
      sharedSplash.innerHTML = '<span class="ca-page-splash-ring"><img src="/Logo.png" alt="" aria-hidden="true"></span>';
      document.body.insertBefore(sharedSplash, document.body.firstChild);
    }
    return sharedSplash;
  }

  const splash = ensureSharedSplash();
  const startedAt = Number.isFinite(window.caSplashStartedAt) ? window.caSplashStartedAt : performance.now();
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const debugEnabled = new URLSearchParams(window.location.search).get('pwa-debug') === '1';
  const dismissedKey = 'ca-install-dismissed-until';
  const homeRestoreReloadKey = 'ca-home-bfcache-reload';
  let deferredInstall = window.__deferredInstall || null;
  let splashClosed = !splash || document.documentElement.classList.contains('ca-splash-seen');
  let installed = false;
  let splashTimer = 0;
  let transitionTimer = 0;
  let banner = null;
  let bannerLabel = null;
  let bannerInstallButton = null;
  let bannerResizeObserver = null;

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
    return window.matchMedia('(display-mode: standalone)').matches
      || window.navigator.standalone === true;
  }

  function isLoginPage() {
    const path = window.location.pathname.toLowerCase().replace(/\/+$/, '') || '/';
    return path === '/login' || path === '/login.html';
  }

  function isHomePage() {
    const path = window.location.pathname.toLowerCase().replace(/\/+$/, '') || '/';
    return path === '/' || path === '/index.html';
  }

  function getBannerText() {
    return window.matchMedia('(max-width: 480px)').matches
      ? 'Competence Academy'
      : 'Competence Academy — Vos cours en un clic.';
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
      if (detectInstalled()) {
        installed = true;
        document.documentElement.classList.add('pwa-banner-hidden');
        removeBanner();
        debug('installation ignorée au clic : application déjà installée');
        return;
      }

      if (!deferredInstall) {
        removeBanner();
        return;
      }

      installButton.disabled = true;
      try {
        const installEvent = deferredInstall;
        deferredInstall = null;
        window.__deferredInstall = null;
        installEvent.prompt();
        const choice = await installEvent.userChoice;
        debug('résultat de la demande d’installation', choice);
        if (choice?.outcome === 'accepted') {
          writeStorage('local', 'pwa_installed', '1');
          installed = true;
          document.documentElement.classList.add('pwa-banner-hidden');
        } else {
          debug('demande d’installation refusée par l’utilisateur');
        }
        removeBanner();
      } catch (error) {
        console.error('Échec de la demande d’installation PWA.', error);
        removeBanner();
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

    banner = installBanner;
    bannerLabel = label;
    bannerInstallButton = installButton;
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
    if (isLoginPage()) {
      document.documentElement.classList.add('pwa-banner-hidden');
      removeBanner();
      debug('affichage ignoré : page de connexion');
      return;
    }

    if (detectInstalled()) {
      installed = true;
      document.documentElement.classList.add('pwa-banner-hidden');
      debug('affichage ignoré : application déjà installée');
      return;
    }
    if (!deferredInstall) {
      document.documentElement.classList.add('pwa-banner-hidden');
      removeBanner();
      debug('affichage ignoré : invite beforeinstallprompt indisponible');
      return;
    }
    if (Number(readStorage('local', dismissedKey) || 0) > Date.now()) {
      document.documentElement.classList.add('pwa-banner-hidden');
      debug('affichage ignoré : délai de fermeture de 7 jours actif');
      return;
    }

    installed = false;
    document.documentElement.classList.remove('pwa-banner-hidden');
    createBanner();
    debug('bannière affichée immédiatement');
  }

  function finishSplash() {
    if (splashClosed) return;
    if (performance.now() - startedAt >= 3720) {
      hideSplashImmediately();
      return;
    }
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

  function clearHomeRestoreReloadFlag() {
    try {
      window.sessionStorage.removeItem(homeRestoreReloadKey);
    } catch (error) {
      console.warn('Impossible de réinitialiser le marqueur de restauration de l’accueil.', error);
    }
  }

  function showSplashForReload() {
    if (!splash) return;
    splash.hidden = false;
    splash.classList.remove('hide');
    splashClosed = false;
  }

  function onInstallReady(event) {
    const installEvent = event?.detail || window.__deferredInstall;
    if (!installEvent || isLoginPage()) return;
    deferredInstall = installEvent;
    if (banner && bannerLabel && bannerInstallButton) {
      bannerLabel.textContent = getBannerText();
      bannerInstallButton.textContent = 'Installer';
      bannerInstallButton.disabled = false;
    }
    scheduleBanner();
  }

  function onAppInstalled() {
    installed = true;
    deferredInstall = null;
    document.documentElement.classList.add('pwa-banner-hidden');
    writeStorage('local', 'pwa_installed', '1');
    removeBanner();
    debug('bannière masquée : événement appinstalled reçu');
  }

  window.addEventListener('ca:install-ready', onInstallReady);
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

  window.addEventListener('load', finishSplash, { once: true });
  if (document.readyState === 'complete') finishSplash();
  scheduleBanner();
  window.addEventListener('pageshow', event => {
    if (!event.persisted) {
      if (isHomePage()) clearHomeRestoreReloadFlag();
      return;
    }
    if (!isHomePage()) {
      hideSplashImmediately();
      return;
    }
    if (readStorage('session', homeRestoreReloadKey) === '1') {
      clearHomeRestoreReloadFlag();
      hideSplashImmediately();
      return;
    }
    writeStorage('session', homeRestoreReloadKey, '1');
    showSplashForReload();
    window.location.reload();
  });
  splashTimer = window.setTimeout(hideSplashImmediately, Math.max(0, 4000 - (performance.now() - startedAt)));

  if (window.__deferredInstall) {
    deferredInstall = window.__deferredInstall;
    scheduleBanner();
  }
})();
