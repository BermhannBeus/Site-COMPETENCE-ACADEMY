(() => {
  'use strict';

  const CONNECTION_CHECK_TIMEOUT_MS = 5000;
  const CONNECTION_CHECK_INTERVAL_MS = 30000;
  const CONNECTION_RETRY_INTERVAL_MS = 3000;
  const DIALOG_DISMISS_SUPPRESSION_MS = 5 * 60 * 1000;

  let connectionDialog;
  let connectionCheckRunning = false;
  let connectionCheckTimer = 0;
  let retryRequested = false;
  let suppressDialogUntil = 0;
  let consecutiveNetworkFailures = 0;
  let firstNetworkFailureAt = 0;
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
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), CONNECTION_CHECK_TIMEOUT_MS);
    try {
      await fetch(`/ping.txt?t=${Date.now()}`, {
        cache: 'no-store',
        signal: controller.signal
      });
      return true;
    } catch (error) {
      return false;
    } finally {
      window.clearTimeout(timeoutId);
    }
  }

  async function checkConnection() {
    if (connectionCheckRunning || !pageLoaded || document.visibilityState !== 'visible') {
      resetRetryButton();
      return;
    }
    if (navigator.onLine === false) {
      showConnectionInterruptedDialog('Pas de connexion', true);
      resetRetryButton();
      return;
    }

    connectionCheckRunning = true;
    let networkAvailable;
    try {
      networkAvailable = await testConnection();
    } finally {
      connectionCheckRunning = false;
      resetRetryButton();
    }

    if (document.visibilityState !== 'visible') return;
    if (navigator.onLine === false) {
      showConnectionInterruptedDialog('Pas de connexion', true);
      return;
    }

    if (networkAvailable) {
      consecutiveNetworkFailures = 0;
      firstNetworkFailureAt = 0;
      closeConnectionDialogImmediately();
    } else {
      consecutiveNetworkFailures += 1;
      if (consecutiveNetworkFailures === 1) {
        firstNetworkFailureAt = Date.now();
        scheduleConnectionCheck(CONNECTION_RETRY_INTERVAL_MS);
      } else if (Date.now() - firstNetworkFailureAt >= CONNECTION_RETRY_INTERVAL_MS) {
        showConnectionInterruptedDialog();
      } else {
        scheduleConnectionCheck(CONNECTION_RETRY_INTERVAL_MS - (Date.now() - firstNetworkFailureAt));
      }
    }
    if (consecutiveNetworkFailures !== 1) {
      scheduleConnectionCheck(CONNECTION_CHECK_INTERVAL_MS);
    }
  }

  window.addEventListener('offline', () => {
    window.clearTimeout(connectionCheckTimer);
    if (navigator.onLine === false) {
      showConnectionInterruptedDialog('Pas de connexion', true);
      return;
    }
    checkConnectionImmediately();
  });
  window.addEventListener('online', () => {
    consecutiveNetworkFailures = 0;
    firstNetworkFailureAt = 0;
    window.clearTimeout(connectionCheckTimer);
    closeConnectionDialogImmediately();
    checkConnectionImmediately();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      if (navigator.onLine === false) showConnectionInterruptedDialog('Pas de connexion', true);
      else checkConnectionImmediately();
    } else {
      window.clearTimeout(connectionCheckTimer);
    }
  });
  window.addEventListener('load', () => {
    pageLoaded = true;
    if (navigator.onLine === false) showConnectionInterruptedDialog('Pas de connexion', true);
    else checkConnectionImmediately();
  }, { once: true });
  if (!navigator.onLine) showConnectionInterruptedDialog('Pas de connexion', true);
  if (pageLoaded) {
    if (navigator.onLine === false) showConnectionInterruptedDialog('Pas de connexion', true);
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
