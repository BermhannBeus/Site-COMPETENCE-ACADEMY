(() => {
    'use strict';

    const splash = document.getElementById('splash-screen');
    const splashStartedAt = Number.isFinite(window.caSplashStartedAt)
        ? window.caSplashStartedAt
        : performance.now();
    const splashWasSeen = document.documentElement.classList.contains('ca-splash-seen');
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let splashClosed = splashWasSeen || !splash;
    let deferredInstallPrompt = null;
    let installCard = null;
    let isInstalled = false;
    let splashInitialized = false;
    let promptTimer = 0;
    let hideTimer = 0;
    let transitionTimer = 0;

    const storageGet = (key) => {
        try {
            return localStorage.getItem(key);
        } catch (error) {
            console.warn('Impossible de lire la préférence PWA enregistrée.', error);
            return null;
        }
    };

    const storageSet = (key, value) => {
        try {
            localStorage.setItem(key, value);
        } catch (error) {
            console.warn('Impossible d’enregistrer la préférence PWA.', error);
        }
    };

    function detectInstalledApp() {
        const displayModeInstalled = ['standalone', 'fullscreen']
            .some((mode) => window.matchMedia(`(display-mode: ${mode})`).matches);
        const androidReferrer = document.referrer.startsWith('android-app://');
        return displayModeInstalled || window.navigator.standalone === true || androidReferrer;
    }

    function refreshInstalledState() {
        if (!isInstalled && detectInstalledApp()) {
            isInstalled = true;
            deferredInstallPrompt = null;
            window.clearTimeout(promptTimer);
            installCard?.remove();
            installCard = null;
        }
        return isInstalled;
    }

    function isEligibleBrowser() {
        const userAgent = window.navigator.userAgent || '';
        const isEdge = /Edg(e|A|iOS)?\//i.test(userAgent);
        const isChrome = /Chrome\/|CriOS\//i.test(userAgent);
        const unsupportedBrowser = /OPR\/|Opera|Brave|SamsungBrowser|;\s*wv\)|WebView|FBAN|FBAV|Instagram/i.test(userAgent)
            || Boolean(window.navigator.brave);
        return !unsupportedBrowser && (isEdge || (!isEdge && isChrome));
    }

    function wasShownThisSession() {
        try {
            return window.sessionStorage.getItem('ca-install-session-shown') === '1';
        } catch (error) {
            console.warn('Impossible de lire la préférence PWA de cette session.', error);
            return false;
        }
    }

    function markShownThisSession() {
        try {
            window.sessionStorage.setItem('ca-install-session-shown', '1');
        } catch (error) {
            console.warn('Impossible d’enregistrer la préférence PWA de cette session.', error);
        }
    }

    function dismissSplash() {
        if (splashClosed) return;
        splashClosed = true;
        window.clearTimeout(hideTimer);
        splash.classList.add('hide');
        const finish = () => {
            window.clearTimeout(transitionTimer);
            splash.hidden = true;
            window.dispatchEvent(new CustomEvent('ca:splash-hidden'));
            scheduleInstallCard();
        };
        if (reducedMotion) {
            finish();
            return;
        }
        transitionTimer = window.setTimeout(finish, 280);
    }

    function hideImmediately() {
        if (splashClosed) return;
        splashClosed = true;
        window.clearTimeout(hideTimer);
        splash.classList.add('hide');
        splash.hidden = true;
        window.dispatchEvent(new CustomEvent('ca:splash-hidden'));
        scheduleInstallCard();
    }

    function createInstallCard() {
        if (installCard || refreshInstalledState() || document.getElementById('ca-install-card')) return;

        const card = document.createElement('section');
        card.id = 'ca-install-card';
        card.className = 'ca-install-card';
        card.setAttribute('role', 'status');
        card.setAttribute('aria-live', 'polite');

        const logo = document.createElement('img');
        logo.className = 'ca-install-logo';
        logo.src = '/icon-192.png?v=20261219';
        logo.alt = '';
        logo.setAttribute('aria-hidden', 'true');

        const copy = document.createElement('div');
        copy.className = 'ca-install-copy';
        const title = document.createElement('strong');
        title.className = 'ca-install-title';
        title.textContent = 'Competence Academy sur votre écran d’accueil';
        const description = document.createElement('p');
        description.className = 'ca-install-description';
        description.textContent = 'Installez l’application pour accéder plus rapidement à vos formations.';
        copy.append(title, description);

        const actions = document.createElement('div');
        actions.className = 'ca-install-actions';
        const installButton = document.createElement('button');
        installButton.className = 'ca-install-button';
        installButton.type = 'button';
        installButton.textContent = 'Installer';
        installButton.setAttribute('aria-label', 'Installer Competence Academy');
        installButton.addEventListener('click', async () => {
            if (!deferredInstallPrompt) {
                removeInstallCard();
                return;
            }
            installButton.disabled = true;
            try {
                const installPrompt = deferredInstallPrompt;
                deferredInstallPrompt = null;
                await installPrompt.prompt();
                await installPrompt.userChoice;
                removeInstallCard();
            } catch (error) {
                console.error('Échec de l’installation PWA.', error);
                description.textContent = 'L’installation n’a pas abouti. Réessayez depuis le menu du navigateur.';
                window.setTimeout(removeInstallCard, 2500);
            }
        });

        const closeButton = document.createElement('button');
        closeButton.className = 'ca-install-close';
        closeButton.type = 'button';
        closeButton.textContent = '×';
        closeButton.setAttribute('aria-label', 'Fermer la notification d’installation');
        closeButton.addEventListener('click', closeInstallCard);

        actions.append(installButton, closeButton);
        card.append(logo, copy, actions);
        document.body.appendChild(card);
        installCard = card;
    }

    function removeInstallCard() {
        if (!installCard) return;
        installCard.classList.add('is-closing');
        const card = installCard;
        installCard = null;
        window.setTimeout(() => card.remove(), 220);
    }

    function closeInstallCard() {
        if (!installCard) return;
        storageSet('ca-install-dismissed-until', String(Date.now() + 7 * 24 * 60 * 60 * 1000));
        removeInstallCard();
    }

    function scheduleInstallCard() {
        if (!isEligibleBrowser() || refreshInstalledState() || !deferredInstallPrompt || wasShownThisSession()) return;
        const dismissedUntil = Number(storageGet('ca-install-dismissed-until') || 0);
        if (dismissedUntil > Date.now()) return;
        window.clearTimeout(promptTimer);
        promptTimer = window.setTimeout(() => {
            if (!isEligibleBrowser() || refreshInstalledState() || !deferredInstallPrompt) return;
            markShownThisSession();
            createInstallCard();
        }, 2000);
    }

    function handleInstallPrompt(event) {
        if (!isEligibleBrowser() || refreshInstalledState()) return;
        event.preventDefault();
        deferredInstallPrompt = event;
        if (splashClosed) scheduleInstallCard();
    }

    function initializeSplash() {
        if (splashInitialized) return;
        splashInitialized = true;
        if (splashClosed) {
            window.dispatchEvent(new CustomEvent('ca:splash-hidden'));
            scheduleInstallCard();
            return;
        }

        const network = navigator.connection;
        const navigationEntry = performance.getEntriesByType('navigation')[0];
        const domContentLoadedMs = navigationEntry?.domContentLoadedEventEnd || performance.now() - splashStartedAt;
        const effectiveType = network?.effectiveType || '';
        const isFastNetwork = effectiveType === '4g'
            || (Number.isFinite(network?.rtt) && network.rtt > 0 && network.rtt < 120)
            || domContentLoadedMs < 400;
        const targetDuration = isFastNetwork ? 2000 : 3000;
        const elapsed = performance.now() - splashStartedAt;
        const fadeDuration = reducedMotion ? 0 : 280;
        const targetDelay = Math.max(0, targetDuration - elapsed - fadeDuration);
        const hardCapDelay = Math.max(0, 3200 - elapsed - fadeDuration);
        hideTimer = window.setTimeout(dismissSplash, Math.min(targetDelay, hardCapDelay));
    }

    isInstalled = refreshInstalledState();
    window.addEventListener('beforeinstallprompt', handleInstallPrompt);
    window.addEventListener('appinstalled', () => {
        isInstalled = true;
        deferredInstallPrompt = null;
        window.clearTimeout(promptTimer);
        installCard?.remove();
        installCard = null;
    });

    if (splash) {
        splash.addEventListener('pointerdown', (event) => {
            if (!event.target.closest('#splash-screen')) return;
            event.preventDefault();
            dismissSplash();
        });
        splash.addEventListener('keydown', (event) => {
            if (!['Enter', ' '].includes(event.key)) return;
            event.preventDefault();
            dismissSplash();
        });
    }

    window.addEventListener('DOMContentLoaded', initializeSplash, { once: true });
    if (document.readyState !== 'loading') initializeSplash();
    window.setTimeout(hideImmediately, Math.max(0, 3200 - (performance.now() - splashStartedAt) - 280));
})();
