(() => {
    'use strict';

    const PDFJS_VERSION = '3.11.174';
    const PDFJS_BASE = `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${PDFJS_VERSION}`;
    const COURSE_API_ORIGIN = 'https://site-competence-academy-backend.onrender.com';
    const COURSE_IDS = new Set([
        'bureautique', 'photographie', 'design', 'videographie',
        'montage', 'quickbooks', 'surveillance', 'reseaux',
        'depannage-ordinateur'
    ]);
    const PDF_CACHE_LIMIT = 4;
    const PDF_CACHE_MAX_BYTES = 80 * 1024 * 1024;
    const PDF_CACHE_TTL_MS = 15 * 60 * 1000;
    const ICONS = {
        minus: ['M5 12h14'],
        plus: ['M12 5v14', 'M5 12h14'],
        download: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'm7 10 5 5 5-5', 'M12 15V3'],
        fullscreen: ['M8 3H5a2 2 0 0 0-2 2v3', 'M16 3h3a2 2 0 0 1 2 2v3', 'M8 21H5a2 2 0 0 1-2-2v-3', 'M16 21h3a2 2 0 0 0 2-2v-3'],
        close: ['m18 6-12 12', 'm6 6 12 12'],
        leave: ['M15 3h6v6', 'M10 14 21 3', 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6']
    };

    let pdfjsPromise = null;
    let viewer = null;
    let pdfDocument = null;
    let sourceUrl = null;
    let sourceTitle = '';
    let pageStates = [];
    let pageObserver = null;
    let currentPageObserver = null;
    let activeRenderTasks = new Set();
    let currentPageNumber = 1;
    let totalPageCount = 0;
    let zoom = 1;
    let renderEpoch = 0;
    let resizeTimer = 0;
    let previousFocus = null;
    let isClosing = false;
    let pdfLoadingTask = null;
    let activeFetchController = null;
    let mountedCourseWrapper = null;
    const pdfMemoryCache = new Map();

    function accessToken() {
        try {
            const token = localStorage.getItem('ca_token') || sessionStorage.getItem('ca_token');
            return token && token !== 'undefined' ? token : '';
        } catch (error) {
            console.warn('Le jeton de session PDF ne peut pas être lu depuis le stockage local.', error);
            return '';
        }
    }

    function cacheKey(url) {
        const token = pdfHeaders(url).Authorization || '';
        let tokenHash = 2166136261;
        for (let index = 0; index < token.length; index += 1) {
            tokenHash ^= token.charCodeAt(index);
            tokenHash = Math.imul(tokenHash, 16777619);
        }
        return `${url.origin}${url.pathname}${tokenHash >>> 0}`;
    }

    function getCachedPdf(url) {
        const key = cacheKey(url);
        const entry = pdfMemoryCache.get(key);
        if (!entry) return null;
        if (entry.expiresAt <= Date.now()) {
            pdfMemoryCache.delete(key);
            return null;
        }
        pdfMemoryCache.delete(key);
        pdfMemoryCache.set(key, entry);
        return entry;
    }

    function cachePdf(url, bytes, fileName) {
        if (bytes.byteLength > PDF_CACHE_MAX_BYTES) return;
        const key = cacheKey(url);
        pdfMemoryCache.delete(key);
        pdfMemoryCache.set(key, {
            bytes,
            fileName,
            expiresAt: Date.now() + PDF_CACHE_TTL_MS
        });
        const cachedBytes = () => Array.from(pdfMemoryCache.values())
            .reduce((total, entry) => total + entry.bytes.byteLength, 0);
        while (pdfMemoryCache.size > PDF_CACHE_LIMIT || cachedBytes() > PDF_CACHE_MAX_BYTES) {
            pdfMemoryCache.delete(pdfMemoryCache.keys().next().value);
        }
    }

    function validatedPdfUrl(value) {
        const url = new URL(String(value || ''), window.location.href);
        const localHost = ['localhost', '127.0.0.1'].includes(url.hostname);
        const validOrigin = localHost
            ? ['http:', 'https:'].includes(url.protocol)
            : url.origin === COURSE_API_ORIGIN && url.protocol === 'https:';
        const apiPath = url.pathname.match(/^\/api\/(student\/documents|syllabi)\/([a-z0-9-]+)$/i);
        const allowedQuery = !url.search || url.search === '?disposition=inline';
        if (!validOrigin || url.username || url.password || url.hash || !apiPath
            || !COURSE_IDS.has(apiPath[2]) || !allowedQuery) {
            throw new Error('Adresse de document PDF non autorisée.');
        }
        return url;
    }

    function pdfHeaders(url) {
        const headers = {};
        if (url.pathname.includes('/student/documents/')) {
            const token = accessToken();
            if (token) headers.Authorization = `Bearer ${token}`;
        }
        return headers;
    }

    function fetchCredentials(url) {
        return url.pathname.includes('/student/documents/') ? 'include' : 'omit';
    }

    function icon(name) {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('aria-hidden', 'true');
        (ICONS[name] || []).forEach((pathData) => {
            const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            path.setAttribute('d', pathData);
            svg.appendChild(path);
        });
        return svg;
    }

    function setButtonIcon(button, name) {
        const oldIcon = button.querySelector('svg');
        if (oldIcon) oldIcon.replaceWith(icon(name));
    }

    function createButton(action, label, iconName, primary = false) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `pdf-viewer-button${primary ? ' pdf-viewer-button--primary' : ''}`;
        button.dataset.pdfAction = action;
        button.setAttribute('aria-label', label);
        button.title = label;
        if (iconName) button.appendChild(icon(iconName));
        if (action === 'download' || action === 'fullscreen' || action === 'close') {
            const text = document.createElement('span');
            text.textContent = label;
            button.appendChild(text);
        }
        return button;
    }

    function buildViewer() {
        if (viewer) return viewer;
        const root = document.createElement('section');
        root.className = 'pdf-viewer';
        root.setAttribute('role', 'region');
        root.setAttribute('aria-modal', 'false');
        root.setAttribute('aria-label', 'Lecteur PDF');
        root.setAttribute('aria-hidden', 'true');

        const toolbar = document.createElement('header');
        toolbar.className = 'pdf-viewer-toolbar';
        const title = document.createElement('strong');
        title.className = 'pdf-viewer-title';
        title.id = 'pdfViewerTitle';
        const pageCount = document.createElement('output');
        pageCount.className = 'pdf-viewer-page-count';
        pageCount.setAttribute('aria-live', 'polite');
        pageCount.textContent = '0 / 0';
        const controls = document.createElement('div');
        controls.className = 'pdf-viewer-controls';
        controls.setAttribute('role', 'toolbar');
        controls.setAttribute('aria-label', 'Commandes du lecteur PDF');
        controls.append(
            createButton('zoom-out', 'Zoom arrière', 'minus'),
            createButton('zoom-in', 'Zoom avant', 'plus'),
            createButton('download', 'Télécharger', 'download', true),
            createButton('fullscreen', 'Plein écran', 'fullscreen'),
            createButton('close', 'Fermer le PDF', 'close')
        );
        toolbar.append(title, pageCount, controls);

        const status = document.createElement('p');
        status.className = 'pdf-viewer-status';
        status.setAttribute('role', 'status');
        status.setAttribute('aria-live', 'polite');
        const scroll = document.createElement('div');
        scroll.className = 'pdf-viewer-scroll';
        scroll.tabIndex = 0;
        scroll.setAttribute('aria-label', 'Pages du document PDF');
        const pages = document.createElement('div');
        pages.className = 'pdf-viewer-pages';
        scroll.appendChild(pages);
        root.append(toolbar, status, scroll);
        root.addEventListener('click', (event) => {
            const button = event.target.closest('[data-pdf-action]');
            if (button) handleAction(button.dataset.pdfAction);
        });
        window.addEventListener('resize', scheduleResize, { passive: true });
        window.addEventListener('orientationchange', scheduleResize, { passive: true });
        viewer = {
            root,
            title,
            pageCount,
            controls,
            status,
            scroll,
            pages,
            zoomOut: controls.querySelector('[data-pdf-action="zoom-out"]'),
            zoomIn: controls.querySelector('[data-pdf-action="zoom-in"]'),
            download: controls.querySelector('[data-pdf-action="download"]'),
            fullscreen: controls.querySelector('[data-pdf-action="fullscreen"]'),
            close: controls.querySelector('[data-pdf-action="close"]')
        };
        return viewer;
    }

    function setStatus(message, isError = false) {
        viewer.status.textContent = message;
        viewer.status.setAttribute('aria-live', isError ? 'assertive' : 'polite');
    }

    function loadingTaskOptions(url) {
        return {
            url: url.href,
            httpHeaders: pdfHeaders(url),
            withCredentials: true,
            rangeChunkSize: 65536,
            disableStream: false,
            disableAutoFetch: false,
            isEvalSupported: false,
            useWorkerFetch: true
        };
    }

    function loadPdfJs() {
        if (!pdfjsPromise) {
            pdfjsPromise = new Promise((resolve, reject) => {
                if (window.pdfjsLib?.getDocument) {
                    resolve(window.pdfjsLib);
                    return;
                }
                const script = document.createElement('script');
                script.src = `${PDFJS_BASE}/pdf.min.js`;
                script.async = true;
                script.onload = () => window.pdfjsLib?.getDocument
                    ? resolve(window.pdfjsLib)
                    : reject(new Error('PDF.js est chargé, mais son API est indisponible.'));
                script.onerror = () => reject(new Error('Impossible de charger la bibliothèque PDF.js.'));
                document.head.appendChild(script);
            }).then((lib) => {
                lib.GlobalWorkerOptions.workerSrc = `${PDFJS_BASE}/pdf.worker.min.js`;
                return lib;
            }).catch((error) => {
                pdfjsPromise = null;
                throw error;
            });
        }
        return pdfjsPromise;
    }

    function cancelRenders() {
        activeRenderTasks.forEach((task) => {
            try {
                task.cancel();
            } catch (error) {
                console.warn('Une tâche de rendu PDF n’a pas pu être annulée.', error);
            }
        });
        activeRenderTasks.clear();
    }

    function clearPageObservers() {
        pageObserver?.disconnect();
        currentPageObserver?.disconnect();
        pageObserver = null;
        currentPageObserver = null;
    }

    function closePdf() {
        if (!viewer || isClosing) return;
        isClosing = true;
        renderEpoch += 1;
        clearTimeout(resizeTimer);
        clearPageObservers();
        cancelRenders();
        if (activeFetchController) {
            activeFetchController.abort();
            activeFetchController = null;
        }
        if (pdfDocument) {
            const oldDocument = pdfDocument;
            pdfDocument = null;
            oldDocument.destroy().catch((error) => {
                console.warn('Le document PDF n’a pas pu être détruit proprement.', error);
            });
        }
        if (pdfLoadingTask) {
            const oldLoadingTask = pdfLoadingTask;
            pdfLoadingTask = null;
            oldLoadingTask.destroy().catch((error) => {
                console.warn('Le chargement PDF n’a pas pu être annulé proprement.', error);
            });
        }
        if (sourceUrl?.protocol === 'blob:') URL.revokeObjectURL(sourceUrl.href);
        sourceUrl = null;
        sourceTitle = '';
        pageStates = [];
        totalPageCount = 0;
        viewer.pages.replaceChildren();
        viewer.root.classList.remove('is-open', 'is-fullscreen');
        viewer.root.setAttribute('aria-hidden', 'true');
        viewer.root.removeAttribute('aria-busy');
        viewer.status.textContent = '';
        viewer.pageCount.textContent = '0 / 0';
        const fullscreenLabel = viewer.fullscreen.querySelector('span');
        if (fullscreenLabel) fullscreenLabel.textContent = 'Plein écran';
        viewer.fullscreen.setAttribute('aria-label', 'Plein écran');
        document.body.classList.remove('pdf-viewer-fullscreen-open');
        if (mountedCourseWrapper) {
            mountedCourseWrapper.classList.remove('has-course-document-reader');
            mountedCourseWrapper = null;
        }
        if (previousFocus?.isConnected && typeof previousFocus.focus === 'function') {
            previousFocus.focus({ preventScroll: true });
        }
        previousFocus = null;
        isClosing = false;
    }

    function currentPageAnchor() {
        const state = pageStates[currentPageNumber - 1];
        if (!state) return { page: 1, offset: 0 };
        return {
            page: currentPageNumber,
            offset: state.shell.getBoundingClientRect().top - viewer.scroll.getBoundingClientRect().top
        };
    }

    function setPageGeometry(state) {
        const availableWidth = Math.max(100, viewer.scroll.clientWidth - 26);
        const fitScale = availableWidth / state.baseViewport.width;
        const width = Math.max(100, state.baseViewport.width * fitScale * zoom);
        const height = width * state.baseViewport.height / state.baseViewport.width;
        state.scale = fitScale * zoom;
        state.shell.style.setProperty('--pdf-page-width', `${width}px`);
        state.shell.style.height = `${height}px`;
        state.placeholder.style.aspectRatio = `${state.baseViewport.width} / ${state.baseViewport.height}`;
    }

    function isNearViewport(state) {
        const bounds = state.shell.getBoundingClientRect();
        const root = viewer.scroll.getBoundingClientRect();
        const margin = 650;
        return bounds.bottom >= root.top - margin && bounds.top <= root.bottom + margin;
    }

    function releasePageCanvas(state) {
        const task = state.renderTask;
        if (task) {
            state.cancelPending = true;
            try { task.cancel(); } catch (error) { console.warn('Le rendu PDF distant ne s’est pas annulé.', error); }
        }
        const finishRelease = () => {
            if (state.renderTask) return;
            if (state.canvas) {
                state.canvas.width = 0;
                state.canvas.height = 0;
                state.canvas.remove();
                state.canvas = null;
            }
            state.renderedScale = 0;
        };
        if (state.renderPromise) state.renderPromise.then(finishRelease, finishRelease);
        else finishRelease();
    }

    function renderPage(state) {
        if (!pdfDocument || !viewer.root.classList.contains('is-open')) return Promise.resolve();
        const requestedEpoch = renderEpoch;
        const targetScale = state.scale;
        if (state.canvas && Math.abs(state.renderedScale - targetScale) < .001 && !state.renderTask) {
            return Promise.resolve();
        }
        if (state.renderTask && !state.cancelPending
            && state.renderingEpoch === requestedEpoch
            && Math.abs(state.renderingScale - targetScale) < .001) {
            return state.renderPromise;
        }
        if (state.renderTask) {
            try { state.renderTask.cancel(); } catch (error) { console.warn('Le rendu précédent ne s’est pas annulé.', error); }
        }
        const previousRender = state.renderPromise || Promise.resolve();
        const renderPromise = previousRender.catch(() => {}).then(async () => {
            if (!pdfDocument || requestedEpoch !== renderEpoch || !viewer.root.classList.contains('is-open')) return;
            if (state.canvas) {
                state.canvas.width = 0;
                state.canvas.height = 0;
                state.canvas.remove();
            }
            const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
            const viewport = state.page.getViewport({ scale: targetScale });
            const outputViewport = state.page.getViewport({ scale: targetScale * pixelRatio });
            const canvas = document.createElement('canvas');
            canvas.className = 'pdf-viewer-page-canvas';
            canvas.width = Math.ceil(outputViewport.width);
            canvas.height = Math.ceil(outputViewport.height);
            canvas.style.width = `${Math.ceil(viewport.width)}px`;
            canvas.style.height = `${Math.ceil(viewport.height)}px`;
            state.shell.appendChild(canvas);
            state.canvas = canvas;
            const task = state.page.render({
                canvasContext: canvas.getContext('2d', { alpha: false }),
                viewport: outputViewport
            });
            state.renderTask = task;
            state.renderingScale = targetScale;
            state.renderingEpoch = requestedEpoch;
            state.cancelPending = false;
            activeRenderTasks.add(task);
            try {
                await task.promise;
                if (requestedEpoch === renderEpoch && state.canvas === canvas) {
                    state.renderedScale = targetScale;
                } else {
                    canvas.width = 0;
                    canvas.height = 0;
                    canvas.remove();
                    if (state.canvas === canvas) state.canvas = null;
                }
            } catch (error) {
                canvas.width = 0;
                canvas.height = 0;
                canvas.remove();
                if (state.canvas === canvas) state.canvas = null;
                if (error?.name !== 'RenderingCancelledException' && requestedEpoch === renderEpoch) {
                    console.error(`Erreur de rendu de la page PDF ${state.number}.`, error);
                    setStatus(`Impossible d’afficher la page ${state.number}. Utilisez Télécharger pour consulter le document.`, true);
                }
            } finally {
                activeRenderTasks.delete(task);
                if (state.renderTask === task) {
                    state.renderTask = null;
                    state.renderingScale = 0;
                    state.cancelPending = false;
                }
            }
        }).catch((error) => {
            if (requestedEpoch === renderEpoch) {
                console.error(`Erreur de rendu de la page PDF ${state.number}.`, error);
                setStatus(`Impossible d’afficher la page ${state.number}. Utilisez Télécharger pour consulter le document.`, true);
            }
        });
        state.renderPromise = renderPromise;
        return renderPromise;
    }

    function observePages() {
        clearPageObservers();
        pageObserver = new IntersectionObserver((entries) => {
            entries.forEach((entry) => {
                const state = pageStates[Number(entry.target.dataset.pageIndex)];
                if (!state) return;
                if (entry.isIntersecting) renderPage(state);
                else if (!isNearViewport(state)) releasePageCanvas(state);
            });
        }, { root: viewer.scroll, rootMargin: '600px 0px', threshold: 0.01 });
        currentPageObserver = new IntersectionObserver((entries) => {
            const visible = entries.filter((entry) => entry.isIntersecting)
                .sort((a, b) => b.intersectionRatio - a.intersectionRatio)[0];
            if (!visible) return;
            currentPageNumber = Number(visible.target.dataset.pageIndex) + 1;
            viewer.pageCount.textContent = `${currentPageNumber} / ${totalPageCount}`;
        }, { root: viewer.scroll, rootMargin: '-15% 0px -65% 0px', threshold: [0, .1, .35, .6, .9] });
        pageStates.forEach((state) => {
            pageObserver.observe(state.shell);
            currentPageObserver.observe(state.shell);
        });
    }

    function createPageState(page, number, total) {
        const baseViewport = page.getViewport({ scale: 1 });
        const shell = document.createElement('div');
        shell.className = 'pdf-viewer-page';
        shell.dataset.pageIndex = String(number - 1);
        shell.setAttribute('role', 'group');
        shell.setAttribute('aria-label', `Page ${number} sur ${total}`);
        const placeholder = document.createElement('div');
        placeholder.className = 'pdf-viewer-page-placeholder';
        shell.appendChild(placeholder);
        const state = {
            number,
            page,
            baseViewport,
            shell,
            placeholder,
            scale: 1,
            renderedScale: 0,
            renderingScale: 0,
            renderingEpoch: 0,
            cancelPending: false,
            canvas: null,
            renderTask: null,
            renderPromise: null
        };
        setPageGeometry(state);
        return state;
    }

    async function createPages(documentProxy, requestEpoch) {
        pageStates = [];
        viewer.pages.replaceChildren();

        const firstPage = await documentProxy.getPage(1);
        if (requestEpoch !== renderEpoch || !viewer.root.classList.contains('is-open')) return;
        const firstState = createPageState(firstPage, 1, documentProxy.numPages);
        totalPageCount = documentProxy.numPages;
        pageStates[0] = firstState;
        viewer.pages.appendChild(firstState.shell);
        viewer.pageCount.textContent = `1 / ${documentProxy.numPages}`;
        viewer.root.setAttribute('aria-busy', 'false');
        setStatus('Affichage de la première page…');
        observePages();
        renderPage(firstState).then(() => {
            if (requestEpoch === renderEpoch && firstState.canvas && firstState.renderedScale > 0) {
                setStatus('');
            } else if (requestEpoch === renderEpoch && !viewer.status.textContent) {
                setStatus('La première page n’a pas pu être affichée. Utilisez Télécharger pour consulter le document.', true);
            }
        });

        const remainingPages = [];
        for (let number = 2; number <= documentProxy.numPages; number += 1) {
            remainingPages.push(documentProxy.getPage(number).then((page) => {
                if (requestEpoch !== renderEpoch || !viewer.root.classList.contains('is-open')) return;
                const state = createPageState(page, number, documentProxy.numPages);
                pageStates[number - 1] = state;
                const nextState = pageStates.find((item) => item && item.number > number);
                viewer.pages.insertBefore(state.shell, nextState?.shell || null);
                pageObserver?.observe(state.shell);
                currentPageObserver?.observe(state.shell);
                if (!pageObserver) renderPage(state);
            }));
        }
        Promise.all(remainingPages).catch((error) => {
            if (requestEpoch !== renderEpoch || error?.name === 'RenderingCancelledException') return;
            console.error('Certaines pages PDF n’ont pas pu être préparées.', error);
            setStatus('Certaines pages du document ne sont pas disponibles. Utilisez Télécharger pour consulter le PDF.', true);
        });
    }

    async function downloadSource() {
        if (!sourceUrl) return;
        viewer.download.disabled = true;
        setStatus('Préparation du téléchargement…');
        try {
            let cachedPdf = getCachedPdf(sourceUrl);
            if (!cachedPdf) {
                const controller = new AbortController();
                activeFetchController = controller;
                const response = await fetch(sourceUrl.href, {
                    method: 'GET',
                    credentials: fetchCredentials(sourceUrl),
                    cache: 'no-store',
                    headers: pdfHeaders(sourceUrl),
                    signal: controller.signal
                });
                if (!response.ok) throw new Error(`Le téléchargement a échoué (HTTP ${response.status}).`);
                const contentType = (response.headers.get('Content-Type') || '').split(';', 1)[0].toLowerCase();
                if (contentType !== 'application/pdf') throw new Error('Le serveur n’a pas retourné un PDF valide.');
                const bytes = await response.arrayBuffer();
                cachedPdf = { bytes, fileName: filenameFromResponse(response) };
                cachePdf(sourceUrl, bytes, cachedPdf.fileName);
                if (activeFetchController === controller) activeFetchController = null;
            }
            const blob = new Blob([cachedPdf.bytes], { type: 'application/pdf' });
            const objectUrl = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = objectUrl;
            link.download = cachedPdf.fileName || sourceTitle || 'document.pdf';
            document.body.appendChild(link);
            link.click();
            link.remove();
            window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
            setStatus('Téléchargement lancé.');
        } catch (error) {
            if (activeFetchController?.signal.aborted) {
                activeFetchController = null;
                return;
            }
            console.error('Échec du téléchargement PDF.', error);
            setStatus(error.message || 'Impossible de télécharger le document. Vérifiez votre accès puis réessayez.', true);
        } finally {
            if (viewer?.root.classList.contains('is-open')) viewer.download.disabled = false;
        }
    }

    function filenameFromResponse(response) {
        const value = response.headers.get('Content-Disposition') || '';
        const extended = value.match(/filename\*=UTF-8''([^;]+)/i);
        const normal = value.match(/filename="?([^";]+)"?/i);
        if (extended) {
            try { return decodeURIComponent(extended[1]); } catch (error) {
                console.warn('Nom de fichier PDF encodé invalide.', error);
            }
        }
        return normal?.[1] || '';
    }

    function showLoadingSkeleton() {
        const skeletons = document.createDocumentFragment();
        for (let index = 0; index < 2; index += 1) {
            const page = document.createElement('div');
            page.className = 'pdf-viewer-skeleton-page';
            page.setAttribute('aria-hidden', 'true');
            const line = document.createElement('span');
            line.className = 'pdf-viewer-skeleton-line';
            const block = document.createElement('span');
            block.className = 'pdf-viewer-skeleton-block';
            page.append(line, block);
            skeletons.appendChild(page);
        }
        viewer.pages.replaceChildren(skeletons);
    }

    function updateZoom(nextZoom) {
        const anchor = currentPageAnchor();
        zoom = Math.max(.5, Math.min(3, Math.round(nextZoom * 100) / 100));
        renderEpoch += 1;
        cancelRenders();
        pageStates.forEach(setPageGeometry);
        window.requestAnimationFrame(() => {
            const state = pageStates[anchor.page - 1];
            if (state) viewer.scroll.scrollTop += state.shell.getBoundingClientRect().top
                - viewer.scroll.getBoundingClientRect().top - anchor.offset;
            pageStates.forEach((page) => {
                if (isNearViewport(page)) renderPage(page);
                else releasePageCanvas(page);
            });
            viewer.zoomOut.disabled = zoom <= .5;
            viewer.zoomIn.disabled = zoom >= 3;
        });
    }

    function leaveFullscreen() {
        if (!viewer) return;
        viewer.root.classList.remove('is-fullscreen');
        viewer.root.setAttribute('aria-modal', 'false');
        document.body.classList.remove('pdf-viewer-fullscreen-open');
        viewer.fullscreen.setAttribute('aria-label', 'Plein écran');
        viewer.fullscreen.title = 'Plein écran';
        const label = viewer.fullscreen.querySelector('span');
        if (label) label.textContent = 'Plein écran';
        setButtonIcon(viewer.fullscreen, 'fullscreen');
        if (pdfDocument) scheduleResize();
    }

    function enterFullscreen() {
        viewer.root.classList.add('is-fullscreen');
        viewer.root.setAttribute('aria-modal', 'true');
        document.body.classList.add('pdf-viewer-fullscreen-open');
        viewer.fullscreen.setAttribute('aria-label', 'Quitter le plein écran');
        viewer.fullscreen.title = 'Quitter le plein écran';
        const label = viewer.fullscreen.querySelector('span');
        if (label) label.textContent = 'Quitter';
        setButtonIcon(viewer.fullscreen, 'leave');
        scheduleResize();
    }

    function handleAction(action) {
        if (action === 'close') return closePdf();
        if (action === 'zoom-out') return updateZoom(zoom - .1);
        if (action === 'zoom-in') return updateZoom(zoom + .1);
        if (action === 'download') return downloadSource();
        if (action === 'fullscreen') {
            return viewer.root.classList.contains('is-fullscreen') ? leaveFullscreen() : enterFullscreen();
        }
    }

    function scheduleResize() {
        if (!pdfDocument || !viewer) return;
        clearTimeout(resizeTimer);
        resizeTimer = window.setTimeout(() => {
            const anchor = currentPageAnchor();
            renderEpoch += 1;
            cancelRenders();
            pageStates.forEach(setPageGeometry);
            window.requestAnimationFrame(() => {
                const state = pageStates[anchor.page - 1];
                if (state) viewer.scroll.scrollTop += state.shell.getBoundingClientRect().top
                    - viewer.scroll.getBoundingClientRect().top - anchor.offset;
                pageStates.forEach((page) => {
                    if (isNearViewport(page)) renderPage(page);
                    else releasePageCanvas(page);
                });
            });
        }, 250);
    }

    async function openPdf(url, title, mountAfter) {
        const target = validatedPdfUrl(url);
        const app = buildViewer();
        if (app.root.classList.contains('is-open')) closePdf();
        const mountNode = mountAfter instanceof Element
            ? mountAfter
            : document.activeElement?.closest?.('.course-card-wrapper, .course-card') || document.activeElement;
        if (mountNode?.parentElement) {
            mountNode.insertAdjacentElement('afterend', app.root);
        } else {
            document.body.appendChild(app.root);
        }
        mountedCourseWrapper = mountNode?.closest?.('.course-card-wrapper') || null;
        if (mountedCourseWrapper) mountedCourseWrapper.classList.add('has-course-document-reader');
        previousFocus = document.activeElement;
        sourceUrl = target;
        sourceTitle = String(title || 'Document PDF');
        zoom = 1;
        currentPageNumber = 1;
        isClosing = false;
        app.root.classList.add('is-open');
        app.root.setAttribute('aria-hidden', 'false');
        app.root.setAttribute('aria-busy', 'true');
        app.title.textContent = sourceTitle;
        showLoadingSkeleton();
        app.pageCount.textContent = '0 / 0';
        app.zoomOut.disabled = false;
        app.zoomIn.disabled = false;
        app.download.disabled = false;
        app.fullscreen.setAttribute('aria-label', 'Plein écran');
        const fullLabel = app.fullscreen.querySelector('span');
        if (fullLabel) fullLabel.textContent = 'Plein écran';
        setButtonIcon(app.fullscreen, 'fullscreen');
        app.root.classList.remove('is-fullscreen');
        setStatus('Chargement…');
        app.close.focus({ preventScroll: true });

        const epoch = ++renderEpoch;
        try {
            const pdfjsLib = await loadPdfJs();
            if (epoch !== renderEpoch || !app.root.classList.contains('is-open')) return;
            let cachedPdf = getCachedPdf(target);
            if (!cachedPdf) {
                const controller = new AbortController();
                activeFetchController = controller;
                const response = await fetch(target.href, {
                    method: 'GET',
                    credentials: fetchCredentials(target),
                    cache: 'no-store',
                    headers: pdfHeaders(target),
                    signal: controller.signal
                });
                if (!response.ok) throw new Error(`Le PDF n’a pas pu être chargé (HTTP ${response.status}).`);
                const contentType = (response.headers.get('Content-Type') || '').split(';', 1)[0].trim().toLowerCase();
                if (contentType !== 'application/pdf') throw new Error('Le serveur n’a pas retourné un document PDF valide.');
                const bytes = await response.arrayBuffer();
                if (epoch !== renderEpoch || !app.root.classList.contains('is-open')) return;
                cachedPdf = { bytes, fileName: filenameFromResponse(response) };
                cachePdf(target, bytes, cachedPdf.fileName);
                if (activeFetchController === controller) activeFetchController = null;
            }
            if (epoch !== renderEpoch || !app.root.classList.contains('is-open')) return;
            pdfLoadingTask = pdfjsLib.getDocument({
                data: cachedPdf.bytes.slice(0),
                isEvalSupported: false
            });
            const loadedDocument = await pdfLoadingTask.promise;
            if (epoch !== renderEpoch || !app.root.classList.contains('is-open')) {
                await loadedDocument.destroy();
                return;
            }
            pdfLoadingTask = null;
            pdfDocument = loadedDocument;
            await createPages(pdfDocument, epoch);
        } catch (error) {
            if (epoch !== renderEpoch || !app.root.classList.contains('is-open')) return;
            if (activeFetchController?.signal.aborted) return;
            activeFetchController = null;
            if (pdfLoadingTask) {
                const failedTask = pdfLoadingTask;
                pdfLoadingTask = null;
                failedTask.destroy().catch((cleanupError) => {
                    console.warn('Le chargement PDF en erreur n’a pas pu être libéré.', cleanupError);
                });
            }
            console.error('Impossible de charger le document PDF.', error);
            app.root.setAttribute('aria-busy', 'false');
            app.pages.replaceChildren();
            setStatus(error.message || 'Le PDF n’a pas pu être chargé. Vérifiez votre accès ou la connexion, puis utilisez Télécharger pour réessayer.', true);
            app.pageCount.textContent = '— / —';
            app.download.disabled = false;
        }
    }

    document.addEventListener('keydown', (event) => {
        if (!viewer?.root.classList.contains('is-open')) return;
        if (event.key === 'Escape') {
            event.preventDefault();
            if (viewer.root.classList.contains('is-fullscreen')) leaveFullscreen();
            else closePdf();
        } else if (event.key === '+' || event.key === '=') {
            updateZoom(zoom + .1);
        } else if (event.key === '-') {
            updateZoom(zoom - .1);
        }
    });

    window.openPdf = openPdf;
    window.closePdf = closePdf;
    loadPdfJs().catch((error) => {
        console.warn('Le chargement anticipé de PDF.js a échoué; il sera réessayé à l’ouverture.', error);
    });
})();
