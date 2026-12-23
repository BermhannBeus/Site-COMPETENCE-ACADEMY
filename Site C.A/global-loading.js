(() => {
    if (window.__caGlobalLoadingInstalled) return;
    window.__caGlobalLoadingInstalled = true;

    const SHOW_DELAY_MS = 300;
    const MIN_VISIBLE_MS = 400;
    const SAFETY_TIMEOUT_MS = 15000;
    const ACTION_WINDOW_MS = 5000;
    const BACKGROUND_PATH = /(?:^|\/)(?:auth\/heartbeat|heartbeat|presence|live-presence|online(?:-users?)?|poll(?:ing)?)(?:\/|$)|(?:^|\/)socket\.io(?:\/|$)/i;
    let overlay = document.getElementById('caGlobalLoading');
    let showTimer = 0;
    let hideTimer = 0;
    let safetyTimer = 0;
    let visibleSince = 0;
    let visible = false;
    let navigationPending = false;
    let activeRequests = 0;
    let userActionExpiresAt = 0;

    function clearTimer(timer) {
        if (timer) window.clearTimeout(timer);
        return 0;
    }

    function pageHasOwnLoadingState() {
        return document.documentElement.classList.contains('course-loading')
            || document.documentElement.classList.contains('auth-pending')
            || Boolean(document.querySelector('[data-ca-loading-owned]'));
    }

    function ensureOverlay() {
        if (overlay || !document.body) return overlay;
        overlay = document.createElement('div');
        overlay.id = 'caGlobalLoading';
        overlay.hidden = true;
        overlay.setAttribute('role', 'status');
        overlay.setAttribute('aria-live', 'polite');
        overlay.setAttribute('aria-atomic', 'true');
        const ring = document.createElement('span');
        ring.className = 'ca-global-loading-ring';
        ring.setAttribute('aria-hidden', 'true');
        const logo = document.createElement('img');
        logo.className = 'ca-global-loading-logo';
        logo.src = '/Logo.png';
        logo.alt = '';
        ring.appendChild(logo);
        const label = document.createElement('span');
        label.className = 'ca-visually-hidden';
        label.textContent = 'Chargement en cours';
        overlay.append(ring, label);
        document.body.appendChild(overlay);
        return overlay;
    }

    function forceHide() {
        showTimer = clearTimer(showTimer);
        hideTimer = clearTimer(hideTimer);
        safetyTimer = clearTimer(safetyTimer);
        document.documentElement.classList.remove('ca-global-loading-active');
        if (overlay) {
            overlay.hidden = true;
            overlay.removeAttribute('data-ca-loading-initial');
        }
        visible = false;
        visibleSince = 0;
        navigationPending = false;
        activeRequests = 0;
        userActionExpiresAt = 0;
    }

    function hideWhenReady() {
        if (!visible || !overlay) return;
        const remaining = MIN_VISIBLE_MS - (Date.now() - visibleSince);
        if (remaining > 0) {
            hideTimer = clearTimer(hideTimer);
            hideTimer = window.setTimeout(hideWhenReady, remaining);
            return;
        }
        forceHide();
    }

    function showNow() {
        showTimer = 0;
        if ((!navigationPending && activeRequests === 0) || pageHasOwnLoadingState()) return;
        const element = ensureOverlay();
        if (!element) return;
        document.documentElement.classList.add('ca-global-loading-active');
        element.hidden = false;
        visible = true;
        visibleSince = Date.now();
        safetyTimer = window.setTimeout(forceHide, SAFETY_TIMEOUT_MS);
    }

    function scheduleShow() {
        if (visible || showTimer || pageHasOwnLoadingState()) return;
        showTimer = window.setTimeout(showNow, SHOW_DELAY_MS);
    }

    function beginRequest() {
        activeRequests += 1;
        hideTimer = clearTimer(hideTimer);
        scheduleShow();
    }

    function finishRequest() {
        activeRequests = Math.max(0, activeRequests - 1);
        if (activeRequests === 0 && !navigationPending) hideWhenReady();
    }

    function isBackgroundRequest(input) {
        const value = typeof input === 'string' || input instanceof URL
            ? input
            : input && typeof input.url === 'string' ? input.url : '';
        try {
            return BACKGROUND_PATH.test(new URL(value, window.location.href).pathname);
        } catch {
            return true;
        }
    }

    function shouldTrackRequest(input) {
        return Date.now() <= userActionExpiresAt && !isBackgroundRequest(input);
    }

    function isDownloadAction(element) {
        const text = `${element.getAttribute('aria-label') || ''} ${element.innerText || element.value || ''}`;
        return element.hasAttribute('download')
            || /télécharg|download|export(?:er)?|imprimer|print\b/i.test(text);
    }

    function isTrackableNavigation(link) {
        const href = (link.getAttribute('href') || '').trim();
        const target = (link.getAttribute('target') || '').toLowerCase();
        if (!href || href === '#' || href.startsWith('#') || isDownloadAction(link)
            || (target && target !== '_self')
            || /^(?:mailto:|tel:|javascript:|data:|blob:)/i.test(href)) return false;
        try {
            const url = new URL(href, window.location.href);
            return ['http:', 'https:'].includes(url.protocol)
                && !(url.origin === location.origin
                    && url.pathname === location.pathname
                    && url.search === location.search);
        } catch {
            return false;
        }
    }

    document.addEventListener('click', event => {
        const target = event.target instanceof Element ? event.target : null;
        const control = target?.closest('a, area, button, input[type="button"], input[type="submit"], input[type="image"]');
        if (!control || control.matches(':disabled,[aria-disabled="true"]')) return;
        if (control.closest('#signupCaptcha, #googleSignInButton, #googleSignupSignInButton, .g_id_signin')) return;
        if (control.matches('a, area')) {
            if (!isTrackableNavigation(control)) return;
            queueMicrotask(() => {
                if (event.defaultPrevented) return;
                navigationPending = true;
                scheduleShow();
            });
            return;
        }
        if (isDownloadAction(control)) return;
        userActionExpiresAt = Date.now() + ACTION_WINDOW_MS;
    }, true);

    document.addEventListener('submit', event => {
        const form = event.target;
        if (!(form instanceof HTMLFormElement) || !form.checkValidity()
            || (form.getAttribute('target') || '').toLowerCase() === '_blank'
            || (form.getAttribute('method') || 'get').toLowerCase() === 'dialog'
            || isDownloadAction(form)) return;
        userActionExpiresAt = Date.now() + ACTION_WINDOW_MS;
        queueMicrotask(() => {
            if (event.defaultPrevented) return;
            navigationPending = true;
            scheduleShow();
        });
    }, true);

    const nativeFetch = window.fetch;
    if (typeof nativeFetch === 'function') {
        window.fetch = function(input, init) {
            if (!shouldTrackRequest(input)) return nativeFetch.call(this, input, init);
            beginRequest();
            try {
                return Promise.resolve(nativeFetch.call(this, input, init)).finally(finishRequest);
            } catch (error) {
                finishRequest();
                throw error;
            }
        };
    }

    if (window.XMLHttpRequest) {
        const nativeOpen = XMLHttpRequest.prototype.open;
        const nativeSend = XMLHttpRequest.prototype.send;
        XMLHttpRequest.prototype.open = function(method, url) {
            this.__caLoadingUrl = url;
            return nativeOpen.apply(this, arguments);
        };
        XMLHttpRequest.prototype.send = function() {
            if (!shouldTrackRequest(this.__caLoadingUrl)) return nativeSend.apply(this, arguments);
            beginRequest();
            let finished = false;
            const finish = () => {
                if (finished) return;
                finished = true;
                finishRequest();
            };
            this.addEventListener('loadend', finish, { once: true });
            try {
                return nativeSend.apply(this, arguments);
            } catch (error) {
                this.removeEventListener('loadend', finish);
                finish();
                throw error;
            }
        };
    }

    if (overlay?.hasAttribute('data-ca-loading-initial')) {
        visible = true;
        visibleSince = Date.now();
        safetyTimer = window.setTimeout(forceHide, SAFETY_TIMEOUT_MS);
        const hideInitialOverlay = () => {
            if (overlay?.hasAttribute('data-ca-loading-initial')) hideWhenReady();
        };
        if (document.readyState === 'complete') {
            hideInitialOverlay();
        } else {
            window.addEventListener('load', hideInitialOverlay, { once: true });
        }
    }

    window.addEventListener('pageshow', event => {
        if (event.persisted) forceHide();
    });
})();
