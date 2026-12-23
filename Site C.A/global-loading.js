(() => {
    if (window.__caGlobalLoadingInstalled) return;
    window.__caGlobalLoadingInstalled = true;

    const SHOW_DELAY_MS = 300;
    const MIN_VISIBLE_MS = 400;
    const SAFETY_TIMEOUT_MS = 15000;
    const ACTION_WINDOW_MS = 5000;
    const LONG_ACTION_TIMEOUT_MS = 180000;
    const BACKGROUND_PATH = /(?:^|\/)(?:auth\/heartbeat|heartbeat|presence|live-presence|online(?:-users?)?|poll(?:ing)?)(?:\/|$)|(?:^|\/)socket\.io(?:\/|$)/i;
    const longActions = new Map();
    const controlStates = new WeakMap();
    let overlay = document.getElementById('caGlobalLoading');
    let showTimer = 0;
    let hideTimer = 0;
    let safetyTimer = 0;
    let visibleSince = 0;
    let visible = false;
    let navigationPending = false;
    let activeRequests = 0;
    let userActionExpiresAt = 0;
    let actionSequence = 0;
    let activeActionScope = null;

    function clearTimer(timer) {
        if (timer) window.clearTimeout(timer);
        return 0;
    }

    function dispatchActionEvent(name, detail) {
        window.dispatchEvent(new CustomEvent(name, { detail }));
    }

    function setControlLoading(scope) {
        const control = scope?.control;
        if (!control || controlStates.has(control)) return;
        const state = {
            disabled: 'disabled' in control ? control.disabled : null,
            value: control.tagName === 'INPUT' ? control.value : null,
            ariaBusy: control.getAttribute('aria-busy')
        };
        controlStates.set(control, state);
        control.classList.add('ca-action-loading');
        control.setAttribute('aria-busy', 'true');
        if ('disabled' in control) control.disabled = true;
        if (control.tagName === 'INPUT' && ['button', 'submit'].includes(control.type)) {
            control.value = 'Chargement…';
        }
    }

    function clearControlLoading(scope) {
        const control = scope?.control;
        const state = control && controlStates.get(control);
        if (!state) return;
        controlStates.delete(control);
        control.classList.remove('ca-action-loading');
        if (state.ariaBusy === null) control.removeAttribute('aria-busy');
        else control.setAttribute('aria-busy', state.ariaBusy);
        if (state.disabled !== null) control.disabled = state.disabled;
        if (state.value !== null) control.value = state.value;
    }

    function createActionScope(control) {
        const scope = {
            id: `ca-user-action-${++actionSequence}`,
            control: control || null,
            requestCount: 0,
            releaseTimer: 0
        };
        activeActionScope = scope;
        return scope;
    }

    function createTrackedAction(options) {
        if (!options || typeof options.execute !== 'function') {
            throw new TypeError('Une action suivie doit fournir une fonction execute.');
        }
        const id = options.id || `ca-action-${++actionSequence}`;
        if (longActions.has(id)) throw new Error(`L’action ${id} est déjà suivie.`);

        let resolveCompletion;
        let rejectCompletion;
        const completion = new Promise((resolve, reject) => {
            resolveCompletion = resolve;
            rejectCompletion = reject;
        });
        const record = {
            id,
            label: options.label || 'Cette action',
            actionScope: options.actionScope || null,
            execute: options.execute,
            retrySafe: options.retrySafe === true,
            verify: typeof options.verify === 'function' ? options.verify : null,
            externalSignal: options.signal || null,
            controller: null,
            timer: 0,
            attempt: 0,
            ignoredAttempts: new Set(),
            retryPromise: null,
            timedOut: false,
            settled: false
        };

        function settle(outcome, value) {
            if (record.settled) return;
            record.settled = true;
            record.timer = clearTimer(record.timer);
            longActions.delete(record.id);
            if (record.externalSignal && record.abortListener) {
                record.externalSignal.removeEventListener('abort', record.abortListener);
            }
            dispatchActionEvent('ca:action-settled', {
                id: record.id,
                outcome
            });
            if (outcome === 'success') resolveCompletion(value);
            else rejectCompletion(value);
        }

        function cancel(reason) {
            if (record.settled) return false;
            record.ignoredAttempts.add(record.attempt);
            record.controller?.abort();
            const error = reason instanceof Error
                ? reason
                : new DOMException('L’action a été annulée.', 'AbortError');
            settle('cancelled', error);
            return true;
        }

        function startAttempt() {
            if (record.settled) return;
            record.attempt += 1;
            const attempt = record.attempt;
            record.timedOut = false;
            record.timer = clearTimer(record.timer);
            record.timer = window.setTimeout(() => {
                if (record.settled || record.attempt !== attempt) return;
                record.timedOut = true;
                dispatchActionEvent('ca:action-timeout', {
                    id: record.id,
                    label: record.label,
                    attempt
                });
            }, LONG_ACTION_TIMEOUT_MS);
            record.controller = new AbortController();

            let result;
            try {
                result = record.execute({
                    signal: record.controller.signal,
                    attempt,
                    id: record.id,
                    actionScope: record.actionScope
                });
            } catch (error) {
                settle('error', error);
                return;
            }

            Promise.resolve(result).then(
                (value) => {
                    if (record.ignoredAttempts.delete(attempt)
                        || attempt !== record.attempt
                        || record.settled) return;
                    settle('success', value);
                },
                (error) => {
                    if (record.ignoredAttempts.delete(attempt) || record.settled) return;
                    settle('error', error);
                }
            );
        }

        function retry() {
            if (record.settled) return Promise.resolve(false);
            if (record.retryPromise) return record.retryPromise;
            if (!record.timedOut) return Promise.resolve(false);

            record.retryPromise = (async () => {
                if (!record.retrySafe && !record.verify) {
                    throw new Error('Impossible de relancer cette écriture sans vérifier son état.');
                }

                const previousAttempt = record.attempt;
                if (record.retrySafe) {
                    record.ignoredAttempts.add(previousAttempt);
                    record.controller?.abort();
                } else {
                    const verification = await record.verify({
                        id: record.id,
                        attempt: previousAttempt
                    });
                    if (verification && typeof verification.status === 'number'
                        && typeof verification.clone === 'function') {
                        record.ignoredAttempts.add(previousAttempt);
                        record.controller?.abort();
                        settle('success', verification);
                        return true;
                    }
                    if (verification !== 'retryable') {
                        throw new Error('L’état de cette écriture n’est pas confirmé; elle n’a pas été relancée.');
                    }
                    record.ignoredAttempts.add(previousAttempt);
                    record.controller?.abort();
                }

                if (record.externalSignal?.aborted) {
                    cancel(record.externalSignal.reason);
                    return false;
                }
                record.timer = clearTimer(record.timer);
                dispatchActionEvent('ca:action-retry-started', { id: record.id });
                startAttempt();
                return true;
            })().catch((error) => {
                if (!record.settled) {
                    dispatchActionEvent('ca:action-retry-failed', {
                        id: record.id,
                        message: error.message || 'Impossible de relancer cette action en toute sécurité.'
                    });
                }
                throw error;
            }).finally(() => {
                record.retryPromise = null;
            });
            return record.retryPromise;
        }

        record.retry = retry;
        record.cancel = cancel;
        if (record.externalSignal?.aborted) {
            cancel(record.externalSignal.reason);
        } else {
            if (record.externalSignal) {
                record.abortListener = () => cancel(record.externalSignal.reason);
                record.externalSignal.addEventListener('abort', record.abortListener, { once: true });
            }
            longActions.set(id, record);
            dispatchActionEvent('ca:action-started', { id, label: record.label });
            startAttempt();
        }

        return {
            id,
            promise: completion,
            retry,
            cancel
        };
    }

    window.caActionTracker = Object.freeze({
        register: createTrackedAction,
        arm() {
            userActionExpiresAt = Date.now() + ACTION_WINDOW_MS;
            return createActionScope(null);
        },
        retry(id) {
            return longActions.get(id)?.retry() || Promise.resolve(false);
        },
        cancel(id, reason) {
            return longActions.get(id)?.cancel(reason) || false;
        }
    });

    function pageHasOwnLoadingState() {
        return window.__caGlobalLoadingTrackingOnly === true
            || document.documentElement.classList.contains('course-loading')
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

    function beginRequest(actionScope) {
        activeRequests += 1;
        hideTimer = clearTimer(hideTimer);
        scheduleShow();
        if (actionScope) {
            actionScope.releaseTimer = clearTimer(actionScope.releaseTimer);
            actionScope.requestCount += 1;
            setControlLoading(actionScope);
        }
    }

    function finishRequest(actionScope) {
        activeRequests = Math.max(0, activeRequests - 1);
        if (actionScope) {
            actionScope.requestCount = Math.max(0, actionScope.requestCount - 1);
            if (actionScope.requestCount === 0) {
                actionScope.releaseTimer = window.setTimeout(() => {
                    if (actionScope.requestCount !== 0) return;
                    clearControlLoading(actionScope);
                    if (activeActionScope === actionScope) activeActionScope = null;
                }, 250);
            }
        }
        if (activeRequests === 0 && !navigationPending) hideWhenReady();
    }

    function isBackgroundRequest(input) {
        const value = typeof input === 'string' || input instanceof URL
            ? input
            : input && typeof input.url === 'string' ? input.url : '';
        try {
            const pathname = new URL(value, window.location.href).pathname;
            return pathname === '/ping.txt' || BACKGROUND_PATH.test(pathname);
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
        if (control.classList.contains('ca-action-loading')) {
            event.preventDefault();
            event.stopImmediatePropagation();
            return;
        }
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
        activeActionScope = createActionScope(control);
        userActionExpiresAt = Date.now() + ACTION_WINDOW_MS;
    }, true);

    document.addEventListener('submit', event => {
        const form = event.target;
        if (!(form instanceof HTMLFormElement) || !form.checkValidity()
            || (form.getAttribute('target') || '').toLowerCase() === '_blank'
            || (form.getAttribute('method') || 'get').toLowerCase() === 'dialog'
            || isDownloadAction(form)) return;
        const submitter = event.submitter instanceof Element ? event.submitter : form;
        if (!submitter.classList.contains('ca-action-loading')) {
            activeActionScope = createActionScope(submitter);
        }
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

            const fetchContext = this;
            const actionInit = { ...init };
            const explicitlyRetrySafe = actionInit.caActionRetrySafe === true;
            const verify = actionInit.caActionVerify;
            const label = actionInit.caActionLabel || 'Cette action';
            const actionScope = activeActionScope;
            delete actionInit.caActionRetrySafe;
            delete actionInit.caActionVerify;
            delete actionInit.caActionLabel;

            let request;
            try {
                request = new Request(input, actionInit);
            } catch (error) {
                return nativeFetch.call(fetchContext, input, actionInit);
            }

            const retrySafe = explicitlyRetrySafe
                || ['GET', 'HEAD'].includes(request.method.toUpperCase());
            const action = createTrackedAction({
                label,
                actionScope,
                retrySafe,
                verify,
                signal: request.signal,
                execute: ({ signal, actionScope: requestScope }) => {
                    beginRequest(requestScope);
                    let requestAttempt;
                    try {
                        requestAttempt = request.clone();
                    } catch (error) {
                        finishRequest(requestScope);
                        throw error;
                    }
                    try {
                        return Promise.resolve(nativeFetch.call(fetchContext, requestAttempt, { signal }))
                            .finally(() => finishRequest(requestScope));
                    } catch (error) {
                        finishRequest(requestScope);
                        throw error;
                    }
                }
            });
            return action.promise;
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
            const actionScope = activeActionScope;
            beginRequest(actionScope);
            let finished = false;
            const finish = () => {
                if (finished) return;
                finished = true;
                finishRequest(actionScope);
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
    window.addEventListener('pagehide', () => {
        [...longActions.values()].forEach((action) => {
            action.cancel(new DOMException('La page a été quittée.', 'AbortError'));
        });
    });

    const currentPath = String(window.location.pathname || '/').toLowerCase().replace(/\/+$/, '') || '/';
    if (currentPath !== '/' && currentPath !== '/index.html') {
        let splashWasHidden = false;
        document.querySelectorAll('.ca-page-splash').forEach((splash) => {
            splashWasHidden = splashWasHidden || !splash.hidden;
            splash.classList.add('hide');
            splash.style.pointerEvents = 'none';
            splash.style.display = 'none';
            splash.hidden = true;
        });
        if (splashWasHidden) window.dispatchEvent(new CustomEvent('ca:splash-hidden'));
    }
})();
