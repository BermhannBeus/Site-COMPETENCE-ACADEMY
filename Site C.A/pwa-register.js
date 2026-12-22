(() => {
  'use strict';

  let connectionDialog;
  let pendingNavigation = '';
  let pendingRetryAction = null;
  let consecutiveBadChecks = 0;
  let connectionCheckRunning = false;
  let connectionCheckTimer = 0;
  let retryRequested = false;
  let suppressDialogUntil = 0;

  function scheduleConnectionCheck(delay) {
    window.clearTimeout(connectionCheckTimer);
    connectionCheckTimer = window.setTimeout(() => {
      void checkConnection();
    }, delay);
  }

  function checkConnectionImmediately() {
    window.clearTimeout(connectionCheckTimer);
    void checkConnection(true);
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
      pendingNavigation = '';
      pendingRetryAction = null;
      scheduleConnectionCheck(20000);
    });
    connectionDialog.querySelector('[data-ca-connection-close]').addEventListener('click', () => {
      dismissConnectionDialog();
    });
    connectionDialog.querySelector('[data-ca-connection-retry]').addEventListener('click', async (event) => {
      const button = event.currentTarget;
      if (pendingRetryAction) {
        const retryAction = pendingRetryAction;
        connectionDialog.close();
        retryAction();
        return;
      }
      if (pendingNavigation) {
        const target = pendingNavigation;
        connectionDialog.close();
        window.location.assign(target);
        return;
      }

      retryRequested = true;
      button.disabled = true;
      button.textContent = 'Vérification...';
      await checkConnection(true);
    });
    document.body.appendChild(connectionDialog);
    return connectionDialog;
  }

  function dismissConnectionDialog() {
    suppressDialogUntil = Date.now() + 60 * 1000;
    if (connectionDialog?.open) connectionDialog.close();
  }

  function showConnectionInterruptedDialog(retryAction, title = 'Connexion faible') {
    if (Date.now() < suppressDialogUntil) return;
    pendingRetryAction = typeof retryAction === 'function' ? retryAction : null;
    if (pendingRetryAction) pendingNavigation = '';
    const dialog = getConnectionDialog();
    dialog.querySelector('#caConnectionTitle').textContent = title;
    if (!dialog.open) {
      dialog.showModal();
      scheduleConnectionCheck(1000);
    }
    dialog.querySelector('[data-ca-connection-retry]').focus({ preventScroll: true });
  }

  function showOfflineDialog() {
    if (!navigator.onLine) {
      consecutiveBadChecks = 2;
      showConnectionInterruptedDialog(null, 'Pas de connexion');
    }
  }

  function hasSlowConnectionType() {
    const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    return ['2g', 'slow-2g'].includes(String(connection?.effectiveType || '').toLowerCase());
  }

  async function checkConnection(force = false) {
    if (connectionCheckRunning || (!force && document.visibilityState === 'hidden')) return;
    connectionCheckRunning = true;
    let healthy = false;
    try {
      if (navigator.onLine) {
        const startedAt = performance.now();
        const controller = new AbortController();
        const timeoutId = window.setTimeout(() => controller.abort(), 3000);
        try {
          const response = await fetch(`/ping.txt?t=${Date.now()}`, {
            cache: 'no-store',
            signal: controller.signal
          });
          const body = await response.text();
          healthy = response.ok
            && body.trim() === 'ok'
            && performance.now() - startedAt <= 2500
            && !hasSlowConnectionType()
            && navigator.onLine;
        } finally {
          window.clearTimeout(timeoutId);
        }
      }
    } catch (error) {
      healthy = false;
    } finally {
      connectionCheckRunning = false;
      if (retryRequested) {
        retryRequested = false;
        const retryButton = connectionDialog?.querySelector('[data-ca-connection-retry]');
        if (retryButton) {
          retryButton.disabled = false;
          retryButton.textContent = 'Réessayer';
        }
      }
    }

    if (!navigator.onLine) {
      consecutiveBadChecks = 2;
      showConnectionInterruptedDialog(null, 'Pas de connexion');
    } else if (healthy) {
      consecutiveBadChecks = 0;
      if (connectionDialog?.open) {
        connectionDialog.style.animation = 'none';
        connectionDialog.close();
      }
    } else {
      consecutiveBadChecks += 1;
      if (consecutiveBadChecks >= 2) {
        showConnectionInterruptedDialog(null, 'Connexion faible');
      }
    }
    scheduleConnectionCheck(connectionDialog?.open ? 1000 : 20000);
  }

  window.addEventListener('offline', showOfflineDialog);
  window.addEventListener('online', checkConnectionImmediately);
  const networkConnection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  networkConnection?.addEventListener('change', checkConnectionImmediately);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') checkConnectionImmediately();
  });
  if (!navigator.onLine) showOfflineDialog();
  void checkConnection(true);

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data?.type !== 'CA_NAVIGATION_NETWORK_FAILURE') return;
      try {
        const target = new URL(event.data.url, window.location.href);
        if (target.origin !== window.location.origin) return;
        pendingNavigation = target.href;
        showConnectionInterruptedDialog();
      } catch (error) {
        console.error('Échec de lecture de la destination hors connexion.', error);
      }
    });
  }

  window.showConnectionInterruptedDialog = showConnectionInterruptedDialog;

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
