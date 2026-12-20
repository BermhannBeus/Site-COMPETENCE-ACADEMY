(() => {
  'use strict';

  let connectionDialog;
  let pendingNavigation = '';
  let pendingRetryAction = null;

  function getConnectionDialog() {
    if (connectionDialog) return connectionDialog;

    const style = document.createElement('style');
    style.textContent = `
      .ca-connection-dialog {
        width: min(92vw, 420px);
        max-width: none;
        margin: auto;
        padding: 24px;
        border: 1px solid #e3e7ef;
        border-radius: 18px;
        background: #fff;
        color: #00033f;
        box-shadow: 0 24px 70px rgba(0, 3, 63, .24);
        font: 400 15px/1.5 "Plus Jakarta Sans", Inter, system-ui, sans-serif;
      }
      .ca-connection-dialog::backdrop { background: rgba(0, 3, 63, .58); }
      .ca-connection-dialog-inner { display: grid; justify-items: center; text-align: center; }
      .ca-connection-icon { width: 48px; height: 48px; margin-bottom: 12px; color: #0056b3; }
      .ca-connection-dialog h2 { margin: 0 0 8px; color: #00033f; font-size: 1.2rem; line-height: 1.3; }
      .ca-connection-dialog p { margin: 0; color: #475569; }
      .ca-connection-actions { display: flex; justify-content: center; gap: 10px; width: 100%; margin-top: 22px; }
      .ca-connection-actions button {
        min-width: 120px;
        min-height: 42px;
        padding: 9px 16px;
        border: 1px solid #0056b3;
        border-radius: 9px;
        background: #fff;
        color: #0056b3;
        font: inherit;
        font-weight: 700;
        cursor: pointer;
      }
      .ca-connection-actions [data-ca-connection-retry] { background: #0056b3; color: #fff; }
      .ca-connection-actions [data-ca-connection-retry]:hover { border-color: #003d82; background: #003d82; }
      .ca-connection-actions button:focus-visible { outline: 3px solid rgba(0, 86, 179, .3); outline-offset: 2px; }
      .ca-connection-actions button:disabled { cursor: wait; opacity: .7; }
      @media (max-width: 480px) {
        .ca-connection-dialog { padding: 22px 18px; }
        .ca-connection-actions { display: grid; grid-template-columns: 1fr; }
        .ca-connection-actions button { width: 100%; }
      }
    `;
    document.head.appendChild(style);

    connectionDialog = document.createElement('dialog');
    connectionDialog.className = 'ca-connection-dialog';
    connectionDialog.setAttribute('aria-modal', 'true');
    connectionDialog.setAttribute('aria-labelledby', 'caConnectionTitle');
    connectionDialog.setAttribute('aria-describedby', 'caConnectionMessage');
    connectionDialog.innerHTML = `
      <div class="ca-connection-dialog-inner">
        <svg class="ca-connection-icon" viewBox="0 0 48 48" fill="none" aria-hidden="true">
          <path d="M5 17.5c10.8-9.2 27.2-9.2 38 0M11 24c7.4-6.3 18.6-6.3 26 0M17.5 31c3.7-3.1 9.3-3.1 13 0M24 37h.02" stroke="currentColor" stroke-width="3.5" stroke-linecap="round"/>
          <path d="m8 7 32 34" stroke="#003d82" stroke-width="4" stroke-linecap="round"/>
        </svg>
        <h2 id="caConnectionTitle">Connexion interrompue</h2>
        <p id="caConnectionMessage">Vérifiez votre connexion internet ou Wi-Fi, puis réessayez.</p>
        <div class="ca-connection-actions">
          <button type="button" data-ca-connection-retry>Réessayer</button>
          <button type="button" data-ca-connection-close>Fermer</button>
        </div>
      </div>
    `;
    connectionDialog.addEventListener('click', (event) => {
      if (event.target === connectionDialog) connectionDialog.close();
    });
    connectionDialog.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        connectionDialog.close();
      }
    });
    connectionDialog.addEventListener('close', () => {
      pendingNavigation = '';
      pendingRetryAction = null;
    });
    connectionDialog.querySelector('[data-ca-connection-close]').addEventListener('click', () => {
      connectionDialog.close();
    });
    connectionDialog.querySelector('[data-ca-connection-retry]').addEventListener('click', async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      button.textContent = 'Vérification…';
      try {
        if (pendingRetryAction) {
          const retryAction = pendingRetryAction;
          connectionDialog.close();
          retryAction();
          return;
        }
        if (pendingNavigation) {
          await checkNavigation(pendingNavigation);
          return;
        }
        connectionDialog.close();
        window.location.reload();
      } finally {
        button.disabled = false;
        button.textContent = 'Réessayer';
      }
    });
    document.body.appendChild(connectionDialog);
    return connectionDialog;
  }

  function showConnectionInterruptedDialog(retryAction) {
    pendingRetryAction = typeof retryAction === 'function' ? retryAction : null;
    if (pendingRetryAction) pendingNavigation = '';
    const dialog = getConnectionDialog();
    if (!dialog.open) dialog.showModal();
    dialog.querySelector('[data-ca-connection-retry]').focus({ preventScroll: true });
  }

  async function checkNavigation(target) {
    const url = new URL(target, window.location.href);
    if (!navigator.onLine) {
      pendingNavigation = url.href;
      showConnectionInterruptedDialog();
      return;
    }

    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(url.href, {
        method: 'HEAD',
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal
      });
      if (response.status >= 500) throw new Error('Navigation check failed');
      window.location.assign(url.href);
    } catch (error) {
      pendingNavigation = url.href;
      showConnectionInterruptedDialog();
    } finally {
      window.clearTimeout(timeoutId);
    }
  }

  document.addEventListener('click', (event) => {
    if (!event.isTrusted || event.defaultPrevented
      || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target.closest('a[href]');
    if (!link || link.hasAttribute('download') || (link.target && link.target !== '_self')) return;

    const url = new URL(link.href, window.location.href);
    if (url.origin !== window.location.origin || url.protocol !== 'http:' && url.protocol !== 'https:') return;
    const path = url.pathname.toLowerCase().replace(/\/+$/, '');
    if (!path || path === '/index' || path === '/index.html' || path.endsWith('/index.html')) return;
    if (/\/api(?:\/|$)/i.test(url.pathname)) return;
    const extension = path.match(/\.[^/]+$/)?.[0];
    if (extension && !/\.html?$/.test(extension)) return;

    event.preventDefault();
    void checkNavigation(url.href);
  });

  window.showConnectionInterruptedDialog = showConnectionInterruptedDialog;

  if (!('serviceWorker' in navigator)) {
    console.warn('Ce navigateur ne prend pas en charge les Service Workers.');
    return;
  }

  window.addEventListener('load', async () => {
    try {
      const registration = await navigator.serviceWorker.register('/sw.js', {
        scope: '/',
        updateViaCache: 'none'
      });

      let reloading = false;
      registration.addEventListener('updatefound', () => {
        const newWorker = registration.installing;
        if (!newWorker) return;
        newWorker.addEventListener('statechange', () => {
          if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
            newWorker.postMessage({ type: 'SKIP_WAITING' });
          }
        });
      });

      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (reloading) return;
        reloading = true;
        window.location.reload();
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
