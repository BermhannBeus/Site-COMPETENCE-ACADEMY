(() => {
    if (window.__caGlobalLoadingInstalled) return;
    window.__caGlobalLoadingInstalled = true;

    const SHOW_DELAY_MS = 300;
    const MIN_VISIBLE_MS = 400;
    const SAFETY_TIMEOUT_MS = 15000;
    const BACKGROUND_PATH = /(?:^|\/)(?:auth\/heartbeat|heartbeat|presence|live-presence|online(?:-users?)?|poll(?:ing)?)(?:\/|$)|(?:^|\/)socket\.io(?:\/|$)/i;
    let overlay;
    let showTimer = 0;
    let hideTimer = 0;
    let safetyTimer = 0;
    let visibleSince = 0;
    let visible = false;
    let navigationPending = false;
    let activeRequests = 0;
    let userActionExpiresAt = 0;

    function ensureOverlay() {
        if (overlay) return overlay;
        overlay = document.getElementById('caGlobalLoading');
        if (overlay) return overlay;
        if (!document.body) return null;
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

    function pageHasOwnLoadingState() {
        return document.documentElement.classList.contains('course-loading')
            || document.documentElement.classList.contains('auth-pending')
            || Boolean(document.querySelector('[data-ca-loading-owned]'));
    }

    function clearTimer(timerName) {
        if (timerName === 'show' && showTimer) {
            window.clearTimeout(showTimer);
            showTimer = 0;
        } else if (timerName === 'hide' && hideTimer) {
            window.clearTimeout(hideTimer);
            hideTimer = 0;
        } else if (timerName === 'safety' && safetyTimer) {
            window.clearTimeout(safetyTimer);
            safetyTimer = 0;
        }
    }

    function resetOverlay() {
        clearTimer('show');
        clearTimer('hide');
        clearTimer('safety');
        document.documentElement.classList.remove('ca-global-loading-active');
        navigationPending = false;
        activeRequests = 0;
        userActionExpiresAt = 0;
        if (overlay) {
            overlay.classList.remove('is-visible');
            overlay.hidden = true;
        }
        visible = false;
        visibleSince = 0;
    }

    function forceHideAfterSafetyTimeout() {
        clearTimer('show');
        clearTimer('hide');
        safetyTimer = 0;
        document.documentElement.classList.remove('ca-global-loading-active');
        navigationPending = false;
        activeRequests = 0;
        userActionExpiresAt = 0;
        if (overlay) {
            overlay.classList.remove('is-visible');
            overlay.hidden = true;
        }
        visible = false;
        visibleSince = 0;
    }

    function hideWhenReady(force) {
        clearTimer('show');
        if (!visible || !overlay) return;
        const remaining = MIN_VISIBLE_MS - (Date.now() - visibleSince);
        if (!force && remaining > 0) {
            clearTimer('hide');
            hideTimer = window.setTimeout(() => hideWhenReady(true), remaining);
            return;
        }
        clearTimer('hide');
        clearTimer('safety');
        overlay.classList.remove('is-visible');
        overlay.hidden = true;
        overlay.removeAttribute('data-ca-loading-initial');
        document.documentElement.classList.remove('ca-global-loading-active');
        visible = false;
        visibleSince = 0;
    }

    function scheduleShow() {
        if (visible || showTimer || pageHasOwnLoadingState()) return;
        showTimer = window.setTimeout(() => {
            showTimer = 0;
            if ((!navigationPending && activeRequests === 0) || pageHasOwnLoadingState()) return;
            const element = ensureOverlay();
            if (!element) return;
            document.documentElement.classList.add('ca-global-loading-active');
            element.hidden = false;
            element.classList.add('is-visible');
            visible = true;
            visibleSince = Date.now();
            safetyTimer = window.setTimeout(forceHideAfterSafetyTimeout, SAFETY_TIMEOUT_MS);
        }, SHOW_DELAY_MS);
    }

    function initializeInitialOverlay() {
        overlay = document.getElementById('caGlobalLoading');
        if (!overlay || !overlay.hasAttribute('data-ca-loading-initial')) return;
        visible = true;
        visibleSince = Date.now();
        overlay.hidden = false;
        overlay.classList.add('is-visible');
        window.setTimeout(() => {
            if (!overlay || !overlay.hasAttribute('data-ca-loading-initial')) return;
            hideWhenReady(false);
        }, MIN_VISIBLE_MS);
    }

    function beginRequest() {
        activeRequests += 1;
        clearTimer('hide');
        scheduleShow();
    }

    function finishRequest() {
        activeRequests = Math.max(0, activeRequests - 1);
        if (activeRequests === 0 && !navigationPending) hideWhenReady(false);
    }

    function markUserAction() {
        userActionExpiresAt = Date.now() + SAFETY_TIMEOUT_MS;
    }

    function getRequestUrl(input) {
        const value = typeof input === 'string' || input instanceof URL
            ? input
            : input && typeof input.url === 'string'
                ? input.url
                : '';
        try {
            return new URL(value, window.location.href);
        } catch {
            return null;
        }
    }

    function isBackgroundRequest(input) {
        const url = getRequestUrl(input);
        return !url || BACKGROUND_PATH.test(url.pathname);
    }

    function shouldTrackRequest(input) {
        return Date.now() <= userActionExpiresAt && !isBackgroundRequest(input);
    }

    function isDownloadAction(element) {
        if (element.hasAttribute('download')) return true;
        const accessibleName = element.getAttribute('aria-label') || '';
        const label = element.innerText || element.value || '';
        return /télécharg|download|export(?:er)?|imprimer|print\b/i.test(`${accessibleName} ${label}`);
    }

    function isSamePageAnchor(link, url) {
        return url.origin === window.location.origin
            && url.pathname === window.location.pathname
            && url.search === window.location.search;
    }

    function shouldTrackNavigation(link) {
        if (link.hasAttribute('download') || isDownloadAction(link)) return false;
        const target = (link.getAttribute('target') || '').toLowerCase();
        if (target && target !== '_self') return false;
        const href = link.getAttribute('href');
        if (!href || href.trim() === '#' || href.trim().startsWith('#')) return false;
        if (/^(?:mailto:|tel:|javascript:|data:|blob:)/i.test(href.trim())) return false;
        try {
            const url = new URL(href, window.location.href);
            if (!['http:', 'https:'].includes(url.protocol)) return false;
            return !isSamePageAnchor(link, url);
        } catch {
            return false;
        }
    }

    document.addEventListener('click', (event) => {
        const target = event.target instanceof Element ? event.target : null;
        const control = target && target.closest('a, area, button, input[type="button"], input[type="submit"], input[type="image"]');
        if (!control || control.matches(':disabled,[aria-disabled="true"]')) return;
        if (control.closest('#signupCaptcha, #googleSignInButton, #googleSignupSignInButton, .g_id_signin')) return;

        if (control.matches('a, area')) {
            if (!shouldTrackNavigation(control)) return;
            markUserAction();
            const clickEvent = event;
            queueMicrotask(() => {
                if (clickEvent.defaultPrevented) return;
                navigationPending = true;
                scheduleShow();
            });
            return;
        }

        if (control.matches('button[type="submit"], input[type="submit"], input[type="image"]')) return;
        if (isDownloadAction(control)) return;
        markUserAction();
    }, true);

    document.addEventListener('submit', (event) => {
        const form = event.target;
        if (!(form instanceof HTMLFormElement) || !form.checkValidity()) return;
        if ((form.getAttribute('target') || '').toLowerCase() === '_blank'
            || (form.getAttribute('method') || 'get').toLowerCase() === 'dialog'
            || isDownloadAction(form)) {
            return;
        }
        markUserAction();
        const submitEvent = event;
        queueMicrotask(() => {
            if (submitEvent.defaultPrevented) return;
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
        const nativeXhrOpen = XMLHttpRequest.prototype.open;
        const nativeXhrSend = XMLHttpRequest.prototype.send;
        XMLHttpRequest.prototype.open = function(method, url) {
            this.__caGlobalLoadingUrl = url;
            return nativeXhrOpen.apply(this, arguments);
        };
        XMLHttpRequest.prototype.send = function() {
            if (!shouldTrackRequest(this.__caGlobalLoadingUrl)) {
                return nativeXhrSend.apply(this, arguments);
            }
            beginRequest();
            let requestFinished = false;
            const finishThisRequest = () => {
                if (requestFinished) return;
                requestFinished = true;
                finishRequest();
            };
            this.addEventListener('loadend', finishThisRequest, { once: true });
            try {
                return nativeXhrSend.apply(this, arguments);
            } catch (error) {
                this.removeEventListener('loadend', finishThisRequest);
                finishThisRequest();
                throw error;
            }
        };
    }

    initializeInitialOverlay();
    window.addEventListener('pageshow', event => {
        if (event.persisted) resetOverlay();
    });
})();
