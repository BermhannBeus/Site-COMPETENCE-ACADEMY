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
    let iosGuideShown = false;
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

    function isIosSafari() {
        const userAgent = window.navigator.userAgent || '';
        const isAppleMobile = /iPhone|iPad|iPod/i.test(userAgent)
            || (window.navigator.platform === 'MacIntel' && window.navigator.maxTouchPoints > 1);
        const isSafari = /Safari/i.test(userAgent) && !/(CriOS|FxiOS|EdgiOS|OPiOS)/i.test(userAgent);
        return isAppleMobile && isSafari;
    }

    async function checkRelatedInstalledApps() {
        if (typeof navigator.getInstalledRelatedApps !== 'function') return;
        try {
            const apps = await navigator.getInstalledRelatedApps();
            if (apps.length) {
                isInstalled = true;
                deferredInstallPrompt = null;
                installCard?.remove();
                installCard = null;
            }
        } catch (error) {
            console.warn('Impossible de vérifier les applications associées.', error);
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
        if (installCard || isInstalled || document.getElementById('ca-install-card')) return;

        const card = document.createElement('section');
        card.id = 'ca-install-card';
        card.className = 'ca-install-card';
        card.setAttribute('role', 'status');
        card.setAttribute('aria-live', 'polite');

        const copy = document.createElement('div');
        copy.className = 'ca-install-copy';
        const title = document.createElement('strong');
        title.className = 'ca-install-title';
        title.textContent = 'Competence Academy sur votre écran d’accueil';
        const description = document.createElement('p');
        description.className = 'ca-install-description';
        description.textContent = isIosSafari()
            ? 'Ajoutez l’application pour retrouver vos formations plus rapidement.'
            : 'Installez l’application pour accéder plus rapidement à vos formations.';
        copy.append(title, description);

        const actions = document.createElement('div');
        actions.className = 'ca-install-actions';
        const installButton = document.createElement('button');
        installButton.className = 'ca-install-button';
        installButton.type = 'button';
        installButton.textContent = isIosSafari() ? 'Comment installer' : 'Installer';
        installButton.setAttribute('aria-label', isIosSafari()
            ? 'Afficher comment ajouter l’application à l’écran d’accueil'
            : 'Installer Competence Academy');
        installButton.addEventListener('click', async () => {
            if (isIosSafari()) {
                if (iosGuideShown) {
                    closeInstallCard();
                    return;
                }
                iosGuideShown = true;
                description.textContent = 'Dans Safari, touchez Partager, puis « Sur l’écran d’accueil ».';
                installButton.textContent = 'Compris';
                installButton.setAttribute('aria-label', 'Fermer les instructions d’installation');
                return;
            }
            if (!deferredInstallPrompt) {
                description.textContent = 'Ouvrez le menu de votre navigateur et choisissez « Installer l’application ».';
                return;
            }
            installButton.disabled = true;
            try {
                const installPrompt = deferredInstallPrompt;
                deferredInstallPrompt = null;
                await installPrompt.prompt();
                const choice = await installPrompt.userChoice;
                if (choice?.outcome === 'accepted') {
                    closeInstallCard();
                } else {
                    installButton.disabled = false;
                }
            } catch (error) {
                console.error('Échec de l’installation PWA.', error);
                installButton.disabled = false;
                description.textContent = 'L’installation n’a pas abouti. Réessayez depuis le menu du navigateur.';
            }
        });

        const closeButton = document.createElement('button');
        closeButton.className = 'ca-install-close';
        closeButton.type = 'button';
        closeButton.textContent = '×';
        closeButton.setAttribute('aria-label', 'Fermer la notification d’installation');
        closeButton.addEventListener('click', closeInstallCard);

        actions.append(installButton, closeButton);
        card.append(copy, actions);
        document.body.appendChild(card);
        installCard = card;
    }

    function closeInstallCard() {
        if (!installCard) return;
        storageSet('ca-install-dismissed-until', String(Date.now() + 7 * 24 * 60 * 60 * 1000));
        installCard.classList.add('is-closing');
        const card = installCard;
        installCard = null;
        window.setTimeout(() => card.remove(), 220);
    }

    function scheduleInstallCard() {
        if (isInstalled || storageGet('ca-install-session-shown') === '1') return;
        const dismissedUntil = Number(storageGet('ca-install-dismissed-until') || 0);
        if (dismissedUntil > Date.now()) return;
        if (!deferredInstallPrompt && !isIosSafari()) return;
        window.clearTimeout(promptTimer);
        promptTimer = window.setTimeout(() => {
            if (isInstalled) return;
            storageSet('ca-install-session-shown', '1');
            createInstallCard();
        }, 3000);
    }

    function handleInstallPrompt(event) {
        if (detectInstalledApp()) return;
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

    isInstalled = detectInstalledApp();
    window.addEventListener('beforeinstallprompt', handleInstallPrompt);
    window.addEventListener('appinstalled', () => {
        isInstalled = true;
        deferredInstallPrompt = null;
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
    void checkRelatedInstalledApps();
})();
