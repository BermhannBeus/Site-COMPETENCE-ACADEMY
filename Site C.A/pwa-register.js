(() => {
  'use strict';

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

      if (typeof window.setupPushNotifications === 'function') {
        try {
          await window.setupPushNotifications(registration);
        } catch (error) {
          console.error('Échec de la configuration des notifications.', error);
        }
      }
    } catch (error) {
      console.error('Échec de l’enregistrement du Service Worker.', error);
    }
  }, { once: true });
})();
