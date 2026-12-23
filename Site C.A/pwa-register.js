(() => {
  'use strict';

  const CONNECTION_CHECK_TIMEOUT_MS = 10000;
  const CONNECTION_CHECK_INTERVAL_MS = 20000;
  const CONNECTION_RETRY_INTERVAL_MS = 5000;
  const SLOW_DELAY_MS = 120000;
  const OFFLINE_CONFIRMATION_DELAY_MS = 3000;
  const VISIBILITY_GRACE_PERIOD_MS = 5000;
  const DIALOG_DISMISS_SUPPRESSION_MS = 5 * 60 * 1000;

  let connectionDialog;
  let connectionCheckRunning = false;
  let connectionCheckTimer = 0;
  let offlineCheckTimer = 0;
  let retryRequested = false;
  let suppressDialogUntil = 0;
  let offlineStartedAt = 0;
  let badConnectionStartedAt = 0;
  let visibilityGraceUntil = 0;
  let visibilityChangeCount = 0;
  let pageLoaded = document.readyState === 'complete';

  function scheduleConnectionCheck(delay) {
    window.clearTimeout(connectionCheckTimer);
    connectionCheckTimer = window.setTimeout(() => {
      void checkConnection();
    }, delay);
  }

  function checkConnectionImmediately() {
    scheduleConnectionCheck(0);
  }

  function canRunConnectionCheck() {
    return pageLoaded
      && document.visibilityState === 'visible'
      && Date.now() >= visibilityGraceUntil;
  }

  function scheduleOfflineCheck() {
    if (!offlineStartedAt) return;
    window.clearTimeout(offlineCheckTimer);
    if (!pageLoaded || document.visibilityState !== 'visible') return;
    const delay = Math.max(
      offlineStartedAt + OFFLINE_CONFIRMATION_DELAY_MS,
      visibilityGraceUntil
    ) - Date.now();
    offlineCheckTimer = window.setTimeout(() => {
      void checkConnection();
    }, Math.max(0, delay));
  }

  function getConnectionDialog() {
    if (connectionDialog) return connectionDialog;

    connectionDialog = document.createElement('dialog');
    connectionDialog.className = 'ca-connection-dialog';
    connectionDialog.setAttribute('aria-modal', 'true');
    connectionDialog.setAttribute('aria-labelledby', 'caConnectionTitle');
    connectionDialog.setAttribute('aria-describedby', 'caConnectionMessage');
    connectionDialog.innerHTML = `
      <div class="ca-connection-dialog-inner">
        <button class="ca-connection-close" type="button" data-ca-connection-close aria-label="Fermer">×</button>
        <span class="ca-connection-icon" aria-hidden="true">
          <svg viewBox="0 0 32 32" fill="none">
            <path d="M3 11.5c7.4-6.4 18.6-6.4 26 0M7.5 16c4.8-4.1 12.2-4.1 17 0M12.5 21c2-1.7 5-1.7 7 0M16 25h.02" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/>
            <path d="m5 5 22 22" stroke="currentColor" stroke-width="2.8" stroke-linecap="round"/>
          </svg>
        </span>
        <h2 id="caConnectionTitle">Connexion faible</h2>
        <p id="caConnectionMessage">Vérifiez votre internet.</p>
        <button class="ca-connection-retry" type="button" data-ca-connection-retry>Réessayer</button>
      </div>
    `;
    connectionDialog.addEventListener('click', (event) => {
      if (event.target === connectionDialog) dismissConnectionDialog();
    });
    connectionDialog.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        dismissConnectionDialog();
      }
    });
    connectionDialog.addEventListener('close', () => {
      scheduleConnectionCheck(CONNECTION_CHECK_INTERVAL_MS);
    });
    connectionDialog.querySelector('[data-ca-connection-close]').addEventListener('click', () => {
      dismissConnectionDialog();
    });
    connectionDialog.querySelector('[data-ca-connection-retry]').addEventListener('click', async (event) => {
      const button = event.currentTarget;
      retryRequested = true;
      button.disabled = true;
      button.textContent = 'Vérification...';
      await checkConnection();
    });
    document.body.appendChild(connectionDialog);
    return connectionDialog;
  }

  function dismissConnectionDialog() {
    suppressDialogUntil = Date.now() + DIALOG_DISMISS_SUPPRESSION_MS;
    if (connectionDialog?.open) connectionDialog.close();
  }

  function showConnectionInterruptedDialog(title = 'Connexion faible', isConfirmedOffline = false) {
    if (!isConfirmedOffline && Date.now() < suppressDialogUntil) return;
    const dialog = getConnectionDialog();
    dialog.querySelector('#caConnectionTitle').textContent = title;
    if (!dialog.open) {
      dialog.showModal();
    }
    dialog.querySelector('[data-ca-connection-retry]').focus({ preventScroll: true });
  }

  function closeConnectionDialogImmediately() {
    if (!connectionDialog?.open) return;
    connectionDialog.style.animation = 'none';
    connectionDialog.close();
    window.requestAnimationFrame(() => connectionDialog.style.removeProperty('animation'));
  }

  function resetRetryButton() {
    if (!retryRequested) return;
    retryRequested = false;
    const retryButton = connectionDialog?.querySelector('[data-ca-connection-retry]');
    if (retryButton) {
      retryButton.disabled = false;
      retryButton.textContent = 'Réessayer';
    }
  }

  async function testConnection() {
    const startedAt = performance.now();
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), CONNECTION_CHECK_TIMEOUT_MS);
    try {
      const response = await fetch(`/ping.txt?t=${Date.now()}`, {
        cache: 'no-store',
        signal: controller.signal
      });
      const body = await response.text();
      return response.ok && body.trim() === 'ok';
    } catch (error) {
      return false;
    } finally {
      window.clearTimeout(timeoutId);
    }
  }

  async function testConnectionWithRetry() {
    if (await testConnection()) return true;
    await new Promise(resolve => window.setTimeout(resolve, 1000));
    return testConnection();
  }

  async function checkConnection() {
    if (connectionCheckRunning) {
      resetRetryButton();
      return;
    }
    if (!canRunConnectionCheck()) {
      resetRetryButton();
      if (offlineStartedAt) scheduleOfflineCheck();
      else if (pageLoaded && document.visibilityState === 'visible') {
        scheduleConnectionCheck(Math.max(0, visibilityGraceUntil - Date.now()));
      }
      return;
    }
    if (!offlineStartedAt && !navigator.onLine) {
      offlineStartedAt = Date.now();
      scheduleOfflineCheck();
      return;
    }

    const outageStartedAt = offlineStartedAt;
    const visibilityChangeCountAtStart = visibilityChangeCount;
    if (outageStartedAt
      && Date.now() - outageStartedAt < OFFLINE_CONFIRMATION_DELAY_MS) {
      scheduleOfflineCheck();
      return;
    }

    const connectionTestStartedAt = Date.now();
    connectionCheckRunning = true;
    let healthy;
    try {
      healthy = await testConnectionWithRetry();
    } finally {
      connectionCheckRunning = false;
      resetRetryButton();
    }

    if (!healthy
      && (visibilityChangeCount !== visibilityChangeCountAtStart || !canRunConnectionCheck())) {
      if (offlineStartedAt) scheduleOfflineCheck();
      else if (document.visibilityState === 'visible') {
        scheduleConnectionCheck(Math.max(0, visibilityGraceUntil - Date.now()));
      }
      return;
    }

    if (healthy) {
      offlineStartedAt = 0;
      badConnectionStartedAt = 0;
      window.clearTimeout(offlineCheckTimer);
      closeConnectionDialogImmediately();
    } else {
      if (offlineStartedAt !== outageStartedAt) {
        if (offlineStartedAt) scheduleOfflineCheck();
        else scheduleConnectionCheck(0);
        return;
      }
      if (!badConnectionStartedAt) {
        badConnectionStartedAt = outageStartedAt || connectionTestStartedAt;
      }
      const badDuration = Date.now() - badConnectionStartedAt;
      if (badDuration >= SLOW_DELAY_MS) {
        const title = outageStartedAt ? 'Pas de connexion' : 'Connexion faible';
        showConnectionInterruptedDialog(title, Boolean(outageStartedAt));
      }
    }
    scheduleConnectionCheck(badConnectionStartedAt
      ? CONNECTION_RETRY_INTERVAL_MS
      : CONNECTION_CHECK_INTERVAL_MS);
  }

  window.addEventListener('offline', () => {
    offlineStartedAt = Date.now();
    window.clearTimeout(connectionCheckTimer);
    scheduleOfflineCheck();
  });
  window.addEventListener('online', () => {
    offlineStartedAt = 0;
    window.clearTimeout(offlineCheckTimer);
    checkConnectionImmediately();
  });
  const networkConnection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  networkConnection?.addEventListener('change', checkConnectionImmediately);
  document.addEventListener('visibilitychange', () => {
    visibilityChangeCount += 1;
    if (document.visibilityState === 'visible') {
      visibilityGraceUntil = Date.now() + VISIBILITY_GRACE_PERIOD_MS;
      if (offlineStartedAt) scheduleOfflineCheck();
      else scheduleConnectionCheck(VISIBILITY_GRACE_PERIOD_MS);
    } else {
      window.clearTimeout(connectionCheckTimer);
      window.clearTimeout(offlineCheckTimer);
    }
  });
  window.addEventListener('load', () => {
    pageLoaded = true;
    if (!navigator.onLine && !offlineStartedAt) offlineStartedAt = Date.now();
    if (offlineStartedAt) scheduleOfflineCheck();
    else checkConnectionImmediately();
  }, { once: true });
  if (!navigator.onLine) offlineStartedAt = Date.now();
  if (pageLoaded) {
    if (offlineStartedAt) scheduleOfflineCheck();
    else checkConnectionImmediately();
  }

  if (!('serviceWorker' in navigator)) {
    console.warn('Ce navigateur ne prend pas en charge les Service Workers.');
    return;
  }

  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    const path = window.location.pathname.toLowerCase().replace(/\/+$/, '') || '/';
    if (reloading || path === '/login' || path === '/login.html') return;
    reloading = true;
    window.location.reload();
  });

  window.addEventListener('load', async () => {
    try {
      const registration = await navigator.serviceWorker.register('/sw.js', {
        scope: '/',
        updateViaCache: 'none'
      });

      registration.addEventListener('updatefound', () => {
        const newWorker = registration.installing;
        if (!newWorker) return;
        newWorker.addEventListener('statechange', () => {
          if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
            newWorker.postMessage({ type: 'SKIP_WAITING' });
          }
        });
      });

      const checkForUpdate = async () => {
        if (document.visibilityState === 'hidden') return;
        try {
          await registration.update();
        } catch (error) {
          console.error('Échec de la vérification de mise à jour du Service Worker.', error);
        }
      };

      await checkForUpdate();
      window.setInterval(checkForUpdate, 5 * 60 * 1000);

    } catch (error) {
      console.error('Échec de l’enregistrement du Service Worker.', error);
    }
  }, { once: true });
})();
