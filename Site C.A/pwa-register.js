(() => {
  'use strict';

  const CONNECTION_CHECK_TIMEOUT_MS = 5000;
  const CONNECTION_CHECK_INTERVAL_MS = 30000;
  const CONNECTION_RETRY_INTERVAL_MS = 3000;

  let connectionCheckRunning = false;
  let connectionCheckTimer = 0;
  let consecutiveNetworkFailures = 0;
  let firstNetworkFailureAt = 0;
  let pageLoaded = document.readyState === 'complete';
  let actionDialog;
  let activeActionId = '';
  const timedOutActionIds = new Set();
  const dismissedActionIds = new Set();
  const queuedActionIds = [];

  function scheduleConnectionCheck(delay) {
    window.clearTimeout(connectionCheckTimer);
    connectionCheckTimer = window.setTimeout(() => {
      void checkConnection();
    }, delay);
  }

  function checkConnectionImmediately() {
    scheduleConnectionCheck(0);
  }

  function publishConnectionStatus(available) {
    window.dispatchEvent(new CustomEvent('ca:connection-check-result', {
      detail: { available }
    }));
  }

  function getActionDialog() {
    if (actionDialog) return actionDialog;

    actionDialog = document.createElement('dialog');
    actionDialog.className = 'ca-connection-dialog';
    actionDialog.setAttribute('aria-modal', 'true');
    actionDialog.setAttribute('aria-labelledby', 'caConnectionTitle');
    actionDialog.setAttribute('aria-describedby', 'caConnectionMessage');
    actionDialog.innerHTML = `
      <div class="ca-connection-dialog-inner">
        <button class="ca-connection-close" type="button" data-ca-connection-close aria-label="Fermer">×</button>
        <span class="ca-connection-icon" aria-hidden="true">
          <svg viewBox="0 0 32 32" fill="none">
            <path d="M3 11.5c7.4-6.4 18.6-6.4 26 0M7.5 16c4.8-4.1 12.2-4.1 17 0M12.5 21c2-1.7 5-1.7 7 0M16 25h.02" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/>
            <path d="m5 5 22 22" stroke="currentColor" stroke-width="2.8" stroke-linecap="round"/>
          </svg>
        </span>
        <h2 id="caConnectionTitle">Connexion faible</h2>
        <p id="caConnectionMessage">Cette action prend plus de temps que prévu.</p>
        <button class="ca-connection-retry" type="button" data-ca-connection-retry>Réessayer</button>
      </div>
    `;
    actionDialog.addEventListener('click', (event) => {
      if (event.target === actionDialog) dismissActionDialog();
    });
    actionDialog.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        dismissActionDialog();
      }
    });
    actionDialog.querySelector('[data-ca-connection-close]').addEventListener('click', () => {
      dismissActionDialog();
    });
    actionDialog.querySelector('[data-ca-connection-retry]').addEventListener('click', async (event) => {
      const button = event.currentTarget;
      const actionId = activeActionId;
      button.disabled = true;
      button.textContent = 'Vérification...';
      try {
        if (!window.caActionTracker) throw new Error('Le suivi de cette action est indisponible.');
        const retried = await window.caActionTracker.retry(actionId);
        if (!retried && activeActionId === actionId && actionDialog?.open) {
          throw new Error('Cette action n’est plus en cours.');
        }
      } catch (error) {
        const message = actionDialog.querySelector('#caConnectionMessage');
        if (message) message.textContent = error.message || 'Impossible de relancer cette action en toute sécurité.';
        button.disabled = false;
        button.textContent = 'Réessayer';
      }
    });
    document.body.appendChild(actionDialog);
    return actionDialog;
  }

  function showNextTimedOutAction() {
    if (activeActionId || !queuedActionIds.length) return;
    while (queuedActionIds.length) {
      const id = queuedActionIds.shift();
      if (dismissedActionIds.has(id) || !timedOutActionIds.has(id)) continue;
      activeActionId = id;
      const dialog = getActionDialog();
      dialog.querySelector('#caConnectionTitle').textContent = 'Connexion faible';
      dialog.querySelector('#caConnectionMessage').textContent = 'Cette action prend plus de temps que prévu.';
      const retryButton = dialog.querySelector('[data-ca-connection-retry]');
      retryButton.disabled = false;
      retryButton.textContent = 'Réessayer';
      if (!dialog.open) dialog.showModal();
      retryButton.focus({ preventScroll: true });
      return;
    }
  }

  function closeActionDialog() {
    if (!actionDialog?.open) return;
    activeActionId = '';
    actionDialog.style.animation = 'none';
    actionDialog.close();
    window.requestAnimationFrame(() => actionDialog.style.removeProperty('animation'));
  }

  function dismissActionDialog() {
    if (activeActionId) dismissedActionIds.add(activeActionId);
    closeActionDialog();
    showNextTimedOutAction();
  }

  function onActionTimeout(event) {
    const id = event.detail?.id;
    if (!id) return;
    timedOutActionIds.add(id);
    dismissedActionIds.delete(id);
    if (activeActionId === id) {
      const message = actionDialog?.querySelector('#caConnectionMessage');
      const retryButton = actionDialog?.querySelector('[data-ca-connection-retry]');
      if (message) message.textContent = 'Cette action prend plus de temps que prévu.';
      if (retryButton) {
        retryButton.disabled = false;
        retryButton.textContent = 'Réessayer';
      }
      return;
    }
    if (!queuedActionIds.includes(id)) queuedActionIds.push(id);
    showNextTimedOutAction();
  }

  function onActionSettled(event) {
    const id = event.detail?.id;
    if (!id) return;
    timedOutActionIds.delete(id);
    dismissedActionIds.delete(id);
    const queueIndex = queuedActionIds.indexOf(id);
    if (queueIndex >= 0) queuedActionIds.splice(queueIndex, 1);
    if (activeActionId === id) closeActionDialog();
    showNextTimedOutAction();
  }

  window.addEventListener('ca:action-timeout', onActionTimeout);
  window.addEventListener('ca:action-settled', onActionSettled);
  window.addEventListener('ca:action-retry-started', (event) => {
    if (event.detail?.id !== activeActionId) return;
    const retryButton = actionDialog?.querySelector('[data-ca-connection-retry]');
    if (retryButton) {
      retryButton.disabled = true;
      retryButton.textContent = 'En cours...';
    }
  });
  window.addEventListener('ca:action-retry-failed', (event) => {
    if (event.detail?.id !== activeActionId) return;
    const message = actionDialog?.querySelector('#caConnectionMessage');
    const retryButton = actionDialog?.querySelector('[data-ca-connection-retry]');
    if (message) message.textContent = event.detail.message || 'Impossible de relancer cette action en toute sécurité.';
    if (retryButton) {
      retryButton.disabled = false;
      retryButton.textContent = 'Réessayer';
    }
  });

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
    if (connectionCheckRunning || !pageLoaded || document.visibilityState !== 'visible') return;
    if (navigator.onLine === false) {
      publishConnectionStatus(false);
      return;
    }

    connectionCheckRunning = true;
    let networkAvailable;
    try {
      networkAvailable = await testConnection();
    } finally {
      connectionCheckRunning = false;
    }

    if (document.visibilityState !== 'visible') return;
    if (navigator.onLine === false) {
      publishConnectionStatus(false);
      return;
    }

    publishConnectionStatus(networkAvailable);
    if (networkAvailable) {
      consecutiveNetworkFailures = 0;
      firstNetworkFailureAt = 0;
    } else {
      consecutiveNetworkFailures += 1;
      if (consecutiveNetworkFailures === 1) {
        firstNetworkFailureAt = Date.now();
        scheduleConnectionCheck(CONNECTION_RETRY_INTERVAL_MS);
      } else if (Date.now() - firstNetworkFailureAt >= CONNECTION_RETRY_INTERVAL_MS) {
        scheduleConnectionCheck(CONNECTION_CHECK_INTERVAL_MS);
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
    checkConnectionImmediately();
  });
  window.addEventListener('online', () => {
    consecutiveNetworkFailures = 0;
    firstNetworkFailureAt = 0;
    window.clearTimeout(connectionCheckTimer);
    checkConnectionImmediately();
  });
  window.addEventListener('ca:request-connection-check', checkConnectionImmediately);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      if (navigator.onLine === false) publishConnectionStatus(false);
      else checkConnectionImmediately();
    } else {
      window.clearTimeout(connectionCheckTimer);
    }
  });
  window.addEventListener('load', () => {
    pageLoaded = true;
    if (navigator.onLine === false) publishConnectionStatus(false);
    else checkConnectionImmediately();
  }, { once: true });
  if (!navigator.onLine) publishConnectionStatus(false);
  if (pageLoaded) {
    if (navigator.onLine === false) publishConnectionStatus(false);
    else checkConnectionImmediately();
  }

  if (!document.querySelector('script[data-ca-visitor-tracker]')) {
    const visitorTracker = document.createElement('script');
    visitorTracker.src = '/features/visiteurs/tracker.js?v=20261224-visitors1';
    visitorTracker.async = true;
    visitorTracker.dataset.caVisitorTracker = 'true';
    document.head.appendChild(visitorTracker);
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

