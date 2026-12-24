(() => {
    'use strict';

    const apiBase = window.COURSE_API_BASE_URL || (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
        ? 'http://localhost:5000/api'
        : 'https://api.competenceacademyht.com/api');
    const quizApiBase = `${apiBase.replace(/\/+$/, '')}/quiz-proxy`;
    const courses = [
        { id: 'bureautique', name: 'Informatique Bureautique', description: 'Introduction à Microsoft Word Professionnel', videoIds: ['bureautique-word'], quiz: 'informatique' },
        { id: 'photographie', name: 'Photographie', description: 'Exposition, lumière et composition', videoIds: ['photographie-manuel'], quiz: 'photographie' },
        { id: 'design', name: 'Design Graphic', description: 'Identité visuelle et logos', videoIds: ['design-logo'], quiz: 'infographie' },
        { id: 'videographie', name: 'Vidéographie', description: 'Tournage, cadrage et son', videoIds: ['videographie-cadrage'], quiz: 'videographie' },
        { id: 'montage', name: 'Montage Vidéo', description: 'Du rush au film final', videoIds: ['montage-rythmique'], quiz: 'montage' },
        { id: 'quickbooks', name: 'QuickBooks', description: 'Comptabilité pratique de A à Z', videoIds: ['quickbooks-introduction'], quiz: 'quickbooks' },
        { id: 'surveillance', name: 'Surveillance', description: 'Installation et configuration de caméras', videoIds: ['surveillance-installation'], quiz: 'surveillance' }
    ];
    const tabs = [
        ['courses', 'book', 'Mes cours'],
        ['documents', 'file', 'Documents'],
        ['homework', 'task', 'Devoirs'],
        ['quizzes', 'quiz', 'Quiz'],
        ['issued-certificates', 'certificate', 'Certificats']
    ];
    const allowedMimeTypesByExtension = new Map([
        ['.pdf', new Set(['application/pdf'])],
        ['.doc', new Set(['application/msword', 'application/vnd.ms-word'])],
        ['.docx', new Set(['application/vnd.openxmlformats-officedocument.wordprocessingml.document'])],
        ['.xls', new Set(['application/vnd.ms-excel', 'application/msexcel'])],
        ['.xlsx', new Set(['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'])],
        ['.zip', new Set(['application/zip', 'application/x-zip-compressed', 'multipart/x-zip'])],
        ['.jpg', new Set(['image/jpeg', 'image/pjpeg'])],
        ['.jpeg', new Set(['image/jpeg', 'image/pjpeg'])],
        ['.png', new Set(['image/png'])],
        ['.mp4', new Set(['video/mp4', 'application/mp4'])]
    ]);
    const allowedExtensions = new Set(allowedMimeTypesByExtension.keys());
    const assignmentFileAccept = Array.from(new Set([
        ...allowedExtensions,
        ...Array.from(allowedMimeTypesByExtension.values()).flatMap((types) => [...types])
    ])).join(',');
    const maxFileSize = 20 * 1024 * 1024;
    const drawer = document.getElementById('sdDrawer');
    const scrim = document.getElementById('sdScrim');
    const openButton = document.getElementById('sdOpenButton');
    const closeButton = document.getElementById('sdCloseButton');
    const themeButton = document.getElementById('sdThemeButton');
    const logoutButton = document.getElementById('sdLogoutButton');
    const tabsElement = document.getElementById('sdTabs');
    const panel = document.getElementById('sdPanel');
    const status = document.getElementById('sdStatus');
    const resumeTitle = document.getElementById('sdResumeTitle');
    const resumeButton = document.getElementById('sdContinueButton');
    const resumeProgress = document.getElementById('sdResumeProgress');
    const resumePercent = document.getElementById('sdResumePercent');
    const metricCourses = document.getElementById('sdMetricCourses');
    const metricWeek = document.getElementById('sdMetricWeek');
    const metricStreak = document.getElementById('sdMetricStreak');
    const metricAverage = document.getElementById('sdMetricAverage');
    const title = document.getElementById('sdTitle');
    const emailElement = document.getElementById('sdEmail');
    const avatarImage = document.getElementById('sdAvatarImage');
    const avatarFallback = document.getElementById('sdAvatarFallback');
    let activeTab = 'courses';
    function setActiveTab(nextTab) {
        activeTab = nextTab;
        if (window.__CA_CONFIG__) {
            window.__CA_CONFIG__.studentQuizViewActive = activeTab === 'quizzes';
        }
        return true;
    }

    let dashboard = null;
    let sessionUser = window.__CA_CONFIG__?.verifiedStudent || null;
    let dashboardLoading = false;
    let dashboardLoadError = null;
    let dashboardLoadErrorToken = '';
    let quizDashboard = null;
    let quizDashboardError = '';
    let quizDashboardState = 'idle';
    let quizDashboardPromise = null;
    let quizDashboardToken = '';
    let quizCertificates = [];
    let quizCertificatesState = 'idle';
    let quizCertificatesLoading = false;
    let quizCertificatesRequestId = 0;
    let quizCertificatesPromise = null;
    let quizCertificatesToken = '';
    let studentSessionState = 'unknown';
    let lastStudentSessionToken = '';
    let studentModuleProgress = new Map();
    let moduleQuizAttempts = new Map();
    let moduleQuizStartRequests = new Set();
    let moduleProgressRequestId = 0;
    const moduleProgressRequests = new Map();
    let upcomingLiveSession = null;
    let liveSessionLoadState = 'idle';
    let liveSessionRequestId = 0;
    let previousFocus = null;
    const homeworkFileSelections = new Map();
    const homeworkUploadsInFlight = new Set();
    const homeworkUploadIdempotencyKeys = new Map();
    const homeworkUploadsNeedingStatusCheck = new Set();
    const homeworkGracePeriodMs = 15 * 60 * 1000;
    let homeworkServerTimeAtSync = NaN;
    let homeworkServerTimePerformanceAtSync = 0;

    const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    }[character]));

    function sanitizeUiErrorMessage(message, fallback = 'Contenu momentanément indisponible.') {
        const text = String(message ?? '');
        const technicalDetails = /HTTP\s*\d{3}|non authentifié|Erreur du service Quiz|délai de réponse|\b404\b|\bError\s*:|https?:\/\/|stack(?:\s+trace)?|(?:Type|Reference|Syntax|Abort)Error\b|ECONN(?:REFUSED|RESET|ABORTED)?|failed to fetch|unexpected token/i;
        return technicalDetails.test(text) ? fallback : text;
    }

    function isExpiredStudentSessionError(error) {
        return error?.status === 401;
    }

    function redirectExpiredStudentSession(error) {
        if (!isExpiredStudentSessionError(error)
            || window.__CA_CONFIG__?.courseSessionVerified !== true) return false;

        studentSessionState = 'expired';
        sessionUser = null;
        dashboard = null;
        quizDashboard = null;
        quizDashboardError = '';
        quizDashboardState = 'idle';
        quizDashboardToken = '';
        quizCertificates = [];
        quizCertificatesState = 'idle';
        quizCertificatesToken = '';
        quizCertificatesRequestId += 1;
        quizCertificatesPromise = null;
        quizCertificatesLoading = false;
        studentModuleProgress.clear();
        moduleProgressRequestId += 1;
        moduleProgressRequests.clear();
        upcomingLiveSession = null;
        liveSessionLoadState = 'idle';
        liveSessionRequestId += 1;

        return true;
    }

    const icon = (name) => `<svg class="sd-icon" aria-hidden="true"><use href="#sd-i-${name}"></use></svg>`;

    function parseLiveHttpUrl(value) {
        try {
            const rawUrl = String(value || '').trim();
            if (!/^https?:\/\//i.test(rawUrl)) return null;
            const url = new URL(rawUrl);
            if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) {
                return null;
            }
            return url;
        } catch (error) {
            return null;
        }
    }

    function getStudentIdentity() {
        let token = '';
        const email = typeof sessionUser?.email === 'string'
            ? sessionUser.email.trim().toLowerCase()
            : '';
        const storages = [localStorage, sessionStorage];

        for (const storage of storages) {
            const storedToken = storage.getItem('ca_token');
            const candidate = typeof storedToken === 'string'
                ? storedToken.trim().replace(/^Bearer\s+/i, '')
                : '';
            if (!token && candidate && !/^(?:undefined|null)$/i.test(candidate)) token = candidate;
        }

        if (token && token !== lastStudentSessionToken) {
            lastStudentSessionToken = token;
            studentSessionState = 'authenticated';
        } else if (token) {
            lastStudentSessionToken = token;
        } else if (dashboard) {
            lastStudentSessionToken = '';
            if (studentSessionState !== 'expired') studentSessionState = 'authenticated';
        } else {
            lastStudentSessionToken = '';
            studentSessionState = 'anonymous';
        }
        return {
            token,
            email,
            state: studentSessionState,
            authenticated: studentSessionState === 'authenticated'
        };
    }

    function renderSessionIdentity() {
        const displayName = typeof sessionUser?.name === 'string' ? sessionUser.name : '';
        title.textContent = displayName || 'Compte étudiant';
        emailElement.textContent = typeof sessionUser?.email === 'string' ? sessionUser.email : '';
        window.__CA_CONFIG__?.renderStudentAvatar?.(avatarImage, avatarFallback, sessionUser);
    }

    function authHeaders(identity = getStudentIdentity()) {
        const token = window.caStudentAccessToken || identity.token;
        return token ? { Authorization: `Bearer ${token}` } : {};
    }

    async function apiRequest(path, options = {}) {
        if (window.location.protocol === 'file:') {
            throw new Error('Connexion momentanément indisponible. Réessayez.');
        }

        const { timeoutMs = 25000, ...requestOptions } = options;
        const buildHeaders = () => ({ Accept: 'application/json', ...requestOptions.headers, ...authHeaders() });
        if (requestOptions.body && !(requestOptions.body instanceof FormData)) {
            requestOptions.headers = { ...requestOptions.headers, 'Content-Type': 'application/json' };
        }
        const controller = new AbortController();
        const timeoutId = window.setTimeout(() => controller.abort(), timeoutMs);
        try {
            let response = await fetch(`${apiBase}${path}`, {
                ...requestOptions,
                credentials: 'include',
                headers: buildHeaders(),
                signal: controller.signal
            });
            if (response.status === 401 && window.caRefreshStudentSession) {
                await window.caRefreshStudentSession(apiBase);
                response = await fetch(`${apiBase}${path}`, {
                    ...requestOptions,
                    credentials: 'include',
                    headers: buildHeaders(),
                    signal: controller.signal
                });
            }
            const data = await response.json().catch(() => ({}));
            if (!response.ok || data.success === false) {
                const error = new Error(data.message || '');
                error.status = response.status;
                error.code = data.code || '';
                throw error;
            }
            return data;
        } finally {
            window.clearTimeout(timeoutId);
        }
    }

    async function quizApiRequest(path, options = {}) {
        const headers = { Accept: 'application/json', ...authHeaders(), ...options.headers };
        if (options.body) headers['Content-Type'] = 'application/json';
        const controller = new AbortController();
        const timeout = window.setTimeout(() => controller.abort(), 25000);
        try {
            let response = await fetch(`${quizApiBase}${path}`, {
                ...options,
                cache: options.cache || 'no-store',
                credentials: 'include',
                headers,
                signal: options.signal || controller.signal
            });
            if (response.status === 401 && window.caRefreshStudentSession) {
                await window.caRefreshStudentSession(apiBase);
                const refreshedHeaders = authHeaders();
                response = await fetch(`${quizApiBase}${path}`, {
                    ...options,
                    cache: options.cache || 'no-store',
                    credentials: 'include',
                    headers: { Accept: 'application/json', ...refreshedHeaders, ...options.headers },
                    signal: options.signal || controller.signal
                });
            }
            const responseText = await response.text();
            let data = {};
            try {
                data = responseText ? JSON.parse(responseText) : {};
            } catch (error) {
                data = {};
            }
            if (!response.ok || data.success !== true) {
                const contentType = response.headers.get('content-type') || '';
                const readableResponseText = responseText.trim()
                    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
                    .replace(/<[^>]*>/g, ' ')
                    .replace(/&nbsp;|&#160;/gi, ' ')
                    .replace(/\s+/g, ' ')
                    .trim();
                const htmlTitle = /text\/html/i.test(contentType)
                    ? responseText.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]
                        ?.replace(/<[^>]*>/g, '')
                        .trim()
                    : '';
                const responseMessage = data.message || data.error || htmlTitle
                    || readableResponseText.slice(0, 300);
                const error = new Error(responseMessage
                    || `Réponse HTTP sans message JSON${contentType ? ` (${contentType})` : ''}.`);
                error.status = response.status;
                error.code = data.code;
                error.url = `${quizApiBase}${path}`;
                error.method = options.method || 'GET';
                throw error;
            }
            return data;
        } catch (error) {
            if (error.name === 'AbortError') {
                error.message = 'Délai dépassé après 25 secondes lors de la requête au service Quiz.';
            }
            throw error;
        } finally {
            window.clearTimeout(timeout);
        }
    }

    function quizServiceErrorMessage(error, resource = 'le service Quiz') {
        const detail = typeof error?.message === 'string' ? error.message.trim() : '';
        const status = Number.isInteger(error?.status) ? ` (HTTP ${error.status})` : '';
        if (detail) return `Erreur du service Quiz pour ${resource}${status} : ${detail}`;
        if (status) return `Erreur du service Quiz pour ${resource}${status}.`;
        const errorType = typeof error?.name === 'string' ? ` (${error.name})` : '';
        return `Erreur du service Quiz pour ${resource}${errorType}.`;
    }

    async function downloadFile(path, fileName) {
        const response = await fetch(`${apiBase}${path}`, {
            credentials: 'include',
            headers: { ...authHeaders() }
        });
        if (!response.ok) {
            const data = await response.json().catch(() => ({}));
            const error = new Error(data.message || '');
            error.status = response.status;
            throw error;
        }
        const blob = await response.blob();
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        const contentDisposition = response.headers.get('Content-Disposition') || '';
        const encodedFileName = contentDisposition.match(/filename\*=UTF-8''([^;]+)/i);
        const plainFileName = contentDisposition.match(/filename="?([^";]+)"?/i);
        link.download = encodedFileName
            ? decodeURIComponent(encodedFileName[1])
            : plainFileName?.[1] || fileName;
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    async function downloadQuizCertificate(certificateId) {
        if (!/^[a-f\d]{24}$/i.test(certificateId)) {
            throw new Error('Certificat ou format invalide.');
        }
        const response = await fetch(`${quizApiBase}/student/certificates/${encodeURIComponent(certificateId)}/png`, {
            cache: 'no-store',
            credentials: 'include',
            headers: { ...authHeaders() }
        });
        if (!response.ok) {
            const data = await response.json().catch(() => ({}));
            const error = new Error(data.message || 'Impossible de télécharger le certificat PNG.');
            error.status = response.status;
            if (response.status === 401) studentSessionState = 'expired';
            throw error;
        }
        const blob = await response.blob();
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = 'certificate.png';
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    function studentDocumentUrl(courseId, disposition) {
        if (!courses.some((course) => course.id === courseId)
            || !['inline', 'attachment'].includes(disposition)) {
            throw new Error('Document de formation invalide.');
        }
        const baseUrl = new URL(apiBase, window.location.href);
        const isLocalApi = ['localhost', '127.0.0.1'].includes(baseUrl.hostname);
        const validOrigin = isLocalApi
            ? ['http:', 'https:'].includes(baseUrl.protocol)
            : baseUrl.origin === 'https://api.competenceacademyht.com';
        if (!validOrigin
            || baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) {
            throw new Error('Adresse sécurisée du document invalide.');
        }
        const basePath = baseUrl.pathname.replace(/\/+$/, '');
        if (!basePath.endsWith('/api')) throw new Error('Adresse sécurisée du document invalide.');
        const url = new URL(`${basePath}/student/documents/${encodeURIComponent(courseId)}`, baseUrl.origin);
        url.searchParams.set('disposition', disposition);
        if (url.origin !== baseUrl.origin || url.pathname !== `${basePath}/student/documents/${encodeURIComponent(courseId)}`) {
            throw new Error('Adresse du document refusée.');
        }
        return url;
    }

    async function fetchCourseDocument(courseId, disposition) {
        if (!courseAccessIds().has(courseId)) {
            throw new Error('Vous n’avez pas accès à cette formation.');
        }
        const response = await fetch(studentDocumentUrl(courseId, disposition).href, {
            credentials: 'include',
            cache: 'no-store',
            headers: { ...authHeaders() }
        });
        if (!response.ok) {
            const data = await response.json().catch(() => ({}));
            const error = new Error(data.message || 'Impossible de charger ce document PDF.');
            error.status = response.status;
            throw error;
        }
        const contentType = (response.headers.get('Content-Type') || '').split(';', 1)[0].trim().toLowerCase();
        if (contentType !== 'application/pdf') {
            throw new Error('Le serveur n’a pas renvoyé un document PDF valide.');
        }
        return { response, blob: await response.blob() };
    }

    function courseDocumentFileName(response, fallbackName) {
        const contentDisposition = response.headers.get('Content-Disposition') || '';
        const encodedFileName = contentDisposition.match(/filename\*=UTF-8''([^;]+)/i);
        const plainFileName = contentDisposition.match(/filename="?([^";]+)"?/i);
        if (encodedFileName) {
            try {
                return decodeURIComponent(encodedFileName[1]);
            } catch (error) {
                console.warn('Le nom encodé du document n’est pas valide.');
            }
        }
        return plainFileName?.[1] || fallbackName;
    }

    async function downloadCourseDocument(courseId, fallbackName) {
        const { response, blob } = await fetchCourseDocument(courseId, 'attachment');
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = courseDocumentFileName(response, fallbackName);
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    async function openCourseDocumentInPage(courseId) {
        if (!courses.some((course) => course.id === courseId) || !courseAccessIds().has(courseId)) {
            throw new Error('Vous n’avez pas accès à ce document PDF.');
        }
        if (typeof window.openCourseDocumentReader !== 'function') {
            throw new Error('Le lecteur PDF du cours n’est pas disponible.');
        }
        const opening = window.openCourseDocumentReader(courseId);
        closeDrawer();
        document.querySelector('.pdf-viewer.is-open')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        await opening;
    }

    function setStatus(message, isError = false) {
        status.textContent = isError
            ? sanitizeUiErrorMessage(message)
            : message;
        status.classList.toggle('sd-error', isError);
    }

    function userFacingError(error, notFoundMessage = 'Ce contenu n’est pas disponible pour le moment.', options = {}) {
        if (!options.suppressSessionRedirect) redirectExpiredStudentSession(error);
        if (isExpiredStudentSessionError(error)) return 'Contenu momentanément indisponible.';
        if (error?.status === 504) {
            return 'La synchronisation prend un peu plus de temps que prévu. Réessayez dans un instant.';
        }
        if (error?.status === 404) {
            return notFoundMessage;
        }
        if (error?.status === 413) {
            return 'Le fichier dépasse la limite autorisée de 20 Mo.';
        }
        if (error?.status >= 500 || !Number.isInteger(error?.status)) {
            return 'La synchronisation prend un peu plus de temps que prévu. Réessayez dans un instant.';
        }
        const message = String(error.message || '');
        if (!message || /failed to fetch|https?:\/\/|http\s*\d{3}|stack|trace|route|endpoint|mongodb|render/i.test(message)) {
            return 'Une erreur est survenue. Vérifiez les informations et réessayez.';
        }
        return message;
    }

    function dashboardErrorMessage(error) {
        const detail = typeof error?.message === 'string' && error.message.trim()
            ? error.message.trim()
            : 'La requête du tableau de bord a échoué.';
        return Number.isInteger(error?.status) ? `${detail} (HTTP ${error.status})` : detail;
    }

    function courseAccessIds() {
        return new Set((dashboard?.courses || []).map((course) => course.id));
    }

    function percentFor(course) {
        const serverProgress = (dashboard?.courseProgress || []).find((item) => item.courseId === course.id);
        if (Number.isFinite(serverProgress?.percent)) return serverProgress.percent;
        const completed = new Set(dashboard?.progress?.completedVideoIds || []);
        return Math.round(course.videoIds.filter((videoId) => completed.has(videoId)).length / course.videoIds.length * 100);
    }

    function videoIdsFor(course) {
        const serverProgress = (dashboard?.courseProgress || []).find((item) => item.courseId === course.id);
        return Array.isArray(serverProgress?.videoIds) && serverProgress.videoIds.length
            ? serverProgress.videoIds
            : course.videoIds;
    }

    function formatDeadline(value) {
        const date = value ? new Date(value) : null;
        return date && Number.isFinite(date.getTime())
            ? new Intl.DateTimeFormat('fr-FR', { dateStyle: 'full', timeStyle: 'short' }).format(date)
            : 'non communiquée';
    }

    function formatFileSize(value) {
        if (!Number.isFinite(value) || value < 0) return '';
        if (value < 1024 * 1024) return `${Math.max(1, Math.round(value / 1024))} Ko`;
        return `${(value / (1024 * 1024)).toFixed(1)} Mo`;
    }

    function syncHomeworkServerClock(data) {
        const serverTimes = [
            ...(Array.isArray(data?.homeworkTaskStates) ? data.homeworkTaskStates : []),
            ...(Array.isArray(data?.homeworkTasks) ? data.homeworkTasks : [])
        ].map((task) => Date.parse(task?.serverNow));
        const serverTime = serverTimes.find((value) => Number.isFinite(value));
        if (!Number.isFinite(serverTime)) return;
        homeworkServerTimeAtSync = serverTime;
        homeworkServerTimePerformanceAtSync = performance.now();
    }

    function getHomeworkServerNow() {
        if (!Number.isFinite(homeworkServerTimeAtSync)) return NaN;
        return homeworkServerTimeAtSync + (performance.now() - homeworkServerTimePerformanceAtSync);
    }

    function formatHomeworkRemaining(milliseconds) {
        const totalSeconds = Math.max(0, Math.ceil(milliseconds / 1000));
        const days = Math.floor(totalSeconds / 86400);
        const hours = Math.floor((totalSeconds % 86400) / 3600);
        const minutes = Math.floor((totalSeconds % 3600) / 60);
        const seconds = totalSeconds % 60;
        const clock = `${String(hours).padStart(2, '0')} h ${String(minutes).padStart(2, '0')} min ${String(seconds).padStart(2, '0')} s`;
        return days ? `${days} j ${clock}` : clock;
    }

    function getHomeworkDeadlinePresentation(deadlineAt, state, taskStatus) {
        const deadlineTime = Date.parse(deadlineAt);
        const serverNow = getHomeworkServerNow();
        const status = state?.status || 'open';
        const penalty = Number(state?.penalty) || 0;
        const message = String(state?.message || '');
        if (!Number.isFinite(deadlineTime)) return null;
        if (status === 'submitted' && taskStatus !== 'refuse') {
            return { text: 'Devoir envoyé', expired: false, deadlineRefusal: false };
        }
        if (status === 'refused' && (message || penalty > 0)) {
            return {
                text: `Refusé : délai dépassé, -${penalty || 15} %`,
                expired: true,
                deadlineRefusal: true
            };
        }
        if (!Number.isFinite(serverNow)) {
            return { text: `Échéance : ${formatDeadline(deadlineAt)}`, expired: false, deadlineRefusal: false };
        }
        const graceEndsAt = deadlineTime + homeworkGracePeriodMs;
        if (serverNow > graceEndsAt) {
            const submittedWindow = status === 'submitted';
            return {
                text: submittedWindow
                    ? 'Refusé : délai de renvoi dépassé'
                    : `Refusé : délai dépassé, -${penalty || 15} %`,
                expired: true,
                deadlineRefusal: !submittedWindow
            };
        }
        if (serverNow > deadlineTime) {
            return {
                text: `Tolérance 15 min · reste ${formatHomeworkRemaining(graceEndsAt - serverNow)}`,
                expired: false,
                deadlineRefusal: false
            };
        }
        return {
            text: `Temps restant : ${formatHomeworkRemaining(deadlineTime - serverNow)}`,
            expired: false,
            deadlineRefusal: false
        };
    }

    function updateHomeworkCountdowns() {
        if (!dashboard || activeTab !== 'homework') return;
        panel.querySelectorAll('[data-sd-homework-countdown]').forEach((countdown) => {
            const state = {
                status: countdown.dataset.windowStatus,
                message: countdown.dataset.deadlineMessage,
                penalty: Number(countdown.dataset.penalty)
            };
            const presentation = getHomeworkDeadlinePresentation(
                countdown.dataset.deadlineAt,
                state,
                countdown.dataset.taskStatus
            );
            if (!presentation) return;
            countdown.textContent = presentation.text;
            const card = countdown.closest('.sd-homework-card');
            const statusChip = card?.querySelector('.sd-chip');
            if (presentation.deadlineRefusal && statusChip) {
                statusChip.textContent = 'Refusé';
                statusChip.classList.add('sd-due-badge');
            }
            const form = card?.querySelector('.sd-assignment-form');
            if (!form) return;
            form.dataset.sdDeadlineExpired = String(presentation.expired);
            syncHomeworkFormState(form);
        });
    }

    function resumeCourse() {
        const authorized = courseAccessIds();
        const unlocked = new Set(dashboard?.progress?.unlockedVideoIds || []);
        const completed = new Set(dashboard?.progress?.completedVideoIds || []);
        return courses.find((course) => authorized.has(course.id)
            && videoIdsFor(course).some((videoId) => unlocked.has(videoId) && !completed.has(videoId)))
            || courses.find((course) => authorized.has(course.id)
                && videoIdsFor(course).some((videoId) => completed.has(videoId)))
            || null;
    }

    function renderResume() {
        const course = dashboard && resumeCourse();
        const progress = course ? percentFor(course) : 0;
        resumeTitle.textContent = course ? course.description : 'Aucune formation accessible';
        resumePercent.textContent = `${progress}%`;
        resumeProgress.setAttribute('aria-valuenow', String(progress));
        resumeProgress.style.setProperty('--sd-progress', `${progress}%`);
        resumeButton.disabled = !course;
        resumeButton.dataset.sdResume = course?.id || '';
    }

    function renderStats() {
        const metrics = dashboard?.metrics || {};
        const accessibleCourses = Array.isArray(dashboard?.courses) ? dashboard.courses : [];
        metricCourses.textContent = dashboard ? String(accessibleCourses.length) : '—';
        metricWeek.textContent = Number.isFinite(metrics.weeklyHours) && metrics.weeklyHours >= 0
            ? `${metrics.weeklyHours} h`
            : '—';
        metricStreak.textContent = Number.isInteger(metrics.studyStreakDays) && metrics.studyStreakDays >= 0
            ? `${metrics.studyStreakDays} ${metrics.studyStreakDays === 1 ? 'jour' : 'jours'}`
            : '—';
        const average = Number.isFinite(quizDashboard?.metrics?.average)
            ? quizDashboard.metrics.average
            : metrics.average;
        metricAverage.textContent = Number.isFinite(average) && average >= 0 && average <= 100
            ? `${average} %`
            : '—';
    }

    function renderTabs() {
        const pendingHomework = Array.isArray(dashboard?.homeworkTasks) ? dashboard.homeworkTasks.length : 0;
        tabsElement.innerHTML = tabs.map(([key, symbol, label]) => {
            const badge = key === 'homework' && pendingHomework
                ? `<span class="sd-tab-badge" aria-label="${pendingHomework} devoirs">${pendingHomework}</span>`
                : '';
            return `<button class="sd-tab" type="button" role="tab" aria-selected="${key === activeTab}" data-sd-tab="${key}">${icon(symbol)}<span>${label}</span>${badge}</button>`;
        }).join('');
    }

    function renderIssuedCertificates() {
        const refreshButtons = `<div class="sd-certificate-actions">
            <button class="sd-button sd-secondary" type="button" data-sd-refresh-certificates${quizCertificatesLoading ? ' disabled' : ''}>
                ${quizCertificatesLoading ? 'Actualisation…' : 'Actualiser'}
            </button>
            </div>`;
        const dashboardCertificates = (Array.isArray(dashboard?.certificates) ? dashboard.certificates : [])
            .filter((certificate) => certificate?.id && certificate?.certificateNumber)
            .map((certificate) => ({ ...certificate, source: 'dashboard' }));
        const certificateMap = new Map([
            ...dashboardCertificates,
            ...quizCertificates
        ].map((certificate) => [
            certificate.id
                ? `id:${certificate.id}`
                : `course:${certificate.courseId}:${certificate.certificateNumber || certificate.validationNo || ''}`,
            certificate
        ]));
        const certificates = [...certificateMap.values()];
        const statusMessage = certificates.length
            ? ''
            : quizCertificatesState === 'idle' || quizCertificatesState === 'loading'
                ? '<p class="sd-empty sd-status" role="status">Chargement des certificats…</p>'
                : `<p class="sd-empty sd-status sd-error" role="status">${sanitizeUiErrorMessage('Certificats momentanément indisponibles.', 'Certificats momentanément indisponibles.')}</p>`;
        if (!certificates.length) {
            return `${statusMessage}${refreshButtons}`;
        }
        const courseNames = new Map(courses.map((course) => [course.id, course.name]));
        return certificates.map((certificate) => {
            const date = certificate.issuedAt && Number.isFinite(new Date(certificate.issuedAt).getTime())
                ? new Intl.DateTimeFormat('fr-FR', { dateStyle: 'medium' }).format(new Date(certificate.issuedAt))
                : '';
            const quizCertificate = certificate.source === 'quiz';
            const certificateName = certificate.courseName || courseNames.get(certificate.courseId) || 'Certificat';
            return `<article class="sd-card sd-card-row sd-diploma-card">
                <span class="sd-card-icon">${icon('certificate')}</span>
                <div class="sd-card-copy">
                    <h3>${escapeHtml(certificateName)}</h3>
                    <p>${date ? `Délivré le ${escapeHtml(date)}` : 'Certificat délivré'}</p>
                    <p>Numéro : ${escapeHtml(certificate.certificateNumber || certificate.validationNo || '—')}</p>
                </div>
                ${certificate.id && quizCertificate
                    ? `<button class="sd-button sd-secondary" type="button" data-sd-quiz-certificate="${escapeHtml(certificate.id)}">${icon('download')}Télécharger PNG</button>`
                    : certificate.id
                        ? `<button class="sd-button sd-secondary" type="button" data-sd-certificate="${escapeHtml(certificate.id)}">${icon('download')}Télécharger</button>`
                        : ''}
            </article>`;
        }).join('') + statusMessage + refreshButtons;
    }

    function renderCourses() {
        const authorized = courseAccessIds();
        const unlockedVideos = new Set(dashboard?.progress?.unlockedVideoIds || []);
        const completedVideos = new Set(dashboard?.progress?.completedVideoIds || []);
        const documents = new Map((Array.isArray(dashboard?.documents) ? dashboard.documents : [])
            .map((document) => [document.courseId, document]));
        const courseProgress = new Map((Array.isArray(dashboard?.courseProgress) ? dashboard.courseProgress : [])
            .map((item) => [item.courseId, item]));
        const accessibleCourses = courses.filter((course) => authorized.has(course.id));
        const lockedCourses = courses.filter((course) => !authorized.has(course.id));
        const coursesToUnlock = accessibleCourses.filter((course) =>
            !videoIdsFor(course).some((videoId) => unlockedVideos.has(videoId))
        );
        const accessForm = coursesToUnlock.length ? `<form class="sd-unlock-card" data-sd-unlock>
            <div class="sd-card-copy">
                <h3>Débloquer une nouvelle formation</h3>
                <p>Saisissez le code d’accès reçu après votre inscription.</p>
            </div>
            <label class="sd-visually-hidden" for="sdCourseToUnlock">Formation à débloquer</label>
            <select id="sdCourseToUnlock" name="courseId" required>
                <option value="">Choisir une formation</option>
                ${coursesToUnlock.map((course) => `<option value="${escapeHtml(course.id)}">${escapeHtml(course.name)}</option>`).join('')}
            </select>
            <div class="sd-unlock-controls">
                <input type="password" name="accessCode" maxlength="128" autocomplete="off" placeholder="Code d’accès" aria-label="Code d’accès" required>
                <button class="sd-button" type="submit">${icon('lock')}Débloquer</button>
            </div>
        </form>` : '';
        const activeCards = accessibleCourses.map((course) => {
            const courseVideoIds = videoIdsFor(course);
            const hasUnlockedLesson = courseVideoIds.some((videoId) => unlockedVideos.has(videoId));
            const progress = courseProgress.get(course.id)?.percent ?? percentFor(course);
            const completedCount = courseProgress.get(course.id)?.completedLessons
                ?? courseVideoIds.filter((videoId) => completedVideos.has(videoId)).length;
            const lessonCount = courseProgress.get(course.id)?.lessonCount || course.videoIds.length;
            return `<article class="sd-card sd-course-card">
                <div class="sd-card-row">
                    <span class="sd-card-icon">${icon('book')}</span>
                    <div class="sd-card-copy">
                        <h3>${escapeHtml(course.name)}</h3>
                        <p>${escapeHtml(course.description)} · ${completedCount}/${lessonCount} leçon${lessonCount === 1 ? '' : 's'} terminée${lessonCount === 1 ? '' : 's'}</p>
                    </div>
                    <span class="sd-chip sd-active">${hasUnlockedLesson ? 'En cours' : 'Accès actif'}</span>
                </div>
                <div class="sd-course-document-highlight">
                    ${renderCourseDocumentActions(course, documents.get(course.id))}
                </div>
                <div class="sd-progress" role="progressbar" aria-label="Progression de ${escapeHtml(course.name)}" aria-valuenow="${progress}" aria-valuemin="0" aria-valuemax="100">
                    <span style="width:${progress}%"></span>
                </div>
                ${renderCourseModules(course)}
                <div class="sd-actions">
                    ${hasUnlockedLesson ? `<button class="sd-button" type="button" data-sd-continue="${escapeHtml(course.id)}">${icon('play')}Continuer</button>` : '<span class="sd-chip">Code à vérifier</span>'}
                    <button class="sd-button sd-secondary" type="button" data-sd-tab-switch="documents">${icon('file')}Documents</button>
                    <button class="sd-button sd-secondary" type="button" data-sd-tab-switch="homework">${icon('task')}Devoir</button>
                </div>
            </article>`;
        }).join('');
        const lockedCards = lockedCourses.map((course) => `<article class="sd-card sd-course-locked">
            <div class="sd-card-row">
                <span class="sd-card-icon">${icon('book')}</span>
                <div class="sd-card-copy"><h3>${escapeHtml(course.name)}</h3><p>${escapeHtml(course.description)}</p></div>
                <span class="sd-chip">${icon('lock')}Premium</span>
            </div>
        </article>`).join('');
        return `${accessForm}
            ${activeCards ? `<h3 class="sd-section-title">Mes formations</h3>${activeCards}` : '<p class="sd-empty">Aucune formation n’est encore accessible à votre compte.</p>'}
            ${lockedCards ? `<h3 class="sd-section-title">Autres formations disponibles</h3>${lockedCards}` : ''}
            ${renderLiveCard()}`;
    }

    function renderCourseModules(course) {
        const state = studentModuleProgress.get(course.id);
        if (!state || state.status === 'loading') {
            return '<p class="sd-module-loading">Chargement de la progression des modules…</p>';
        }
        if (state.status === 'error') {
            return `<div class="sd-module-error"><p>${escapeHtml(sanitizeUiErrorMessage(state.message, 'Progression momentanément indisponible.'))}</p>
                <button class="sd-button sd-secondary" type="button" data-sd-quiz-refresh="${escapeHtml(course.id)}" ${state.status === 'loading' ? 'disabled' : ''}>Actualiser</button>
            </div>`;
        }
        if (!state.modules.length) {
            return '<p class="sd-module-loading">Aucun module de quiz n’est configuré pour le moment.</p>';
        }
        return `<div class="sd-module-list">${state.modules.map((module) => renderModuleQuizCard(course, module)).join('')}</div>`;
    }

    function moduleProgressLabel(module) {
        if (module.status === 'reussi') {
            return Number.isFinite(module.bestScore)
                ? `Module réussi · meilleure note ${module.bestScore} %`
                : 'Module réussi';
        }
        if (module.status === 'verrouille') return 'Verrouillé jusqu’à la réussite du module précédent.';
        if (module.hasActiveAttempt) return 'Tentative en cours · reprise automatique disponible.';
        if (module.quizRequired && module.attemptsRemaining === 0) {
            return 'Nombre maximal de tentatives atteint. Contactez l’administration.';
        }
        if (module.canStart) {
            const remaining = module.attemptsRemaining === null ? '' : ` · ${module.attemptsRemaining} tentative(s) restante(s)`;
            return `Quiz à passer · ${module.questionCount} questions · réussite à ${module.passingPercentage} %${remaining}`;
        }
        if (!module.quizRequired) return 'Aucun quiz actif ou suffisamment configuré · progression non bloquée.';
        return 'Terminez les leçons associées pour débloquer le quiz.';
    }

    function renderModuleQuizCard(course, module) {
        const moduleId = String(module.id);
        const attempt = moduleQuizAttempts.get(moduleQuizStateKey(moduleId));
        const canResume = module.hasActiveAttempt && module.quizRequired && module.status === 'quiz_a_passer';
        const canStart = canResume
            || (module.canStart && module.attemptsRemaining !== 0);
        const action = canStart
            ? `<button class="sd-button" type="button" data-sd-quiz-start="${escapeHtml(moduleId)}" data-sd-quiz-course="${escapeHtml(course.id)}">${icon('quiz')}${canResume ? 'Reprendre le quiz' : attempt?.result ? 'Nouvelle tentative' : 'Commencer le quiz'}</button>`
            : '';
        return `<article class="sd-module-card">
            <div class="sd-module-heading">
                <div><h4>${escapeHtml(module.title)}</h4><p>${escapeHtml(moduleProgressLabel(module))}</p></div>
                ${action}
            </div>
            ${attempt ? renderModuleQuizAttempt(course, module, attempt) : ''}
        </article>`;
    }

    function renderModuleQuizAttempt(course, module, attempt) {
        if (attempt.result) {
            const result = attempt.result;
            const review = Array.isArray(attempt.review) ? attempt.review : [];
            return `<div class="sd-quiz-result ${result.passed ? 'is-passed' : 'is-failed'}">
                <p><strong>${result.passed ? 'Bravo, module réussi !' : 'Continuez vos efforts.'}</strong>
                    ${escapeHtml(String(result.score))}/${escapeHtml(String(result.total))} (${escapeHtml(String(result.percentage))} %)</p>
                ${review.length ? `<ol class="sd-quiz-review">${review.map((item) => `<li>
                    <strong>${escapeHtml(item.question)}</strong>
                    <span>Votre réponse : ${escapeHtml(item.chosen || 'Sans réponse')}</span>
                    <span>Bonne réponse : ${escapeHtml(item.correctAnswer)}</span>
                    ${item.explanation ? `<span>${escapeHtml(item.explanation)}</span>` : ''}
                </li>`).join('')}</ol>` : ''}
            </div>`;
        }

        const questions = Array.isArray(attempt.questions) ? attempt.questions : [];
        return `<form class="sd-module-quiz-form" data-sd-quiz-submit="${escapeHtml(String(module.id))}" data-sd-quiz-course="${escapeHtml(course.id)}">
            <ol class="sd-module-quiz-questions">${questions.map((question, questionIndex) => {
                const options = Array.isArray(question.options) ? question.options : [];
                const questionName = `sd-quiz-${escapeHtml(String(module.id))}-${questionIndex}`;
                return `<li><fieldset>
                    <legend>${escapeHtml(question.question)}</legend>
                    <div class="sd-module-quiz-options">${options.map((option, optionIndex) => {
                        const checked = attempt.answers[questionIndex] === optionIndex ? ' checked' : '';
                        return `<label><input class="sd-module-quiz-answer" type="radio" name="${questionName}" value="${optionIndex}" data-sd-quiz-module="${escapeHtml(String(module.id))}" data-sd-quiz-index="${questionIndex}"${checked}>
                            <span>${escapeHtml(option)}</span></label>`;
                    }).join('')}</div>
                </fieldset></li>`;
            }).join('')}</ol>
            <button class="sd-button" type="submit">${icon('check')}Soumettre mes réponses</button>
        </form>`;
    }

    function moduleQuizStateKey(moduleId) {
        return `${getStudentIdentity().email}:${moduleId}`;
    }

    function renderLiveCard() {
        let subject = 'Aucune session planifiée pour vos formations accessibles.';
        let details = '';
        let badge = 'Aucune session';
        let badgeClass = 'is-unavailable';
        let joinButton = `<button class="sd-button sd-live-button" type="button" disabled>${icon('play')}Rejoindre</button>`;

        if (liveSessionLoadState === 'loading' || liveSessionLoadState === 'idle') {
            subject = 'Recherche d’une session en direct…';
            badge = 'Chargement';
        } else if (liveSessionLoadState === 'error') {
            subject = 'Les sessions en direct ne peuvent pas être chargées pour le moment.';
        } else if (upcomingLiveSession) {
            const sessionUrl = upcomingLiveSession.linkAvailable
                ? parseLiveHttpUrl(upcomingLiveSession.url)
                : null;
            const statusLabel = upcomingLiveSession.status === 'live' ? 'En cours' : 'À venir';
            const courseNames = Array.isArray(upcomingLiveSession.courseNames)
                ? upcomingLiveSession.courseNames.filter((name) => typeof name === 'string')
                : [];
            const scheduledAt = new Date(upcomingLiveSession.startsAt);
            const scheduleText = Number.isFinite(scheduledAt.getTime())
                ? new Intl.DateTimeFormat('fr-FR', { dateStyle: 'medium', timeStyle: 'short' }).format(scheduledAt)
                : 'Horaire à confirmer';
            subject = upcomingLiveSession.title || 'Session en direct';
            details = `${courseNames.length ? `${courseNames.join(', ')} · ` : ''}${scheduleText} · ${statusLabel}`;
            badge = statusLabel;
            badgeClass = upcomingLiveSession.status === 'live' ? 'is-live' : 'is-upcoming';
            if (sessionUrl) {
                joinButton = `<button class="sd-button sd-live-button" type="button" data-sd-join-live="${escapeHtml(upcomingLiveSession.id)}">${icon('play')}Rejoindre</button>`;
            } else {
                details += ' · Lien du live non valide ou indisponible.';
            }
        }

        return `<article class="sd-live-card">
            <div class="sd-live-date"><strong>•</strong><span>DIRECT</span></div>
            <div class="sd-live-copy">
                <h3>Prochaine session en direct</h3>
                <p class="sd-live-subject">${escapeHtml(subject)}</p>
                ${details ? `<p>${escapeHtml(details)}</p>` : ''}
            </div>
            <span class="sd-chip sd-live-badge ${badgeClass}">${escapeHtml(badge)}</span>
            ${joinButton}
        </article>`;
    }

    function renderHomework() {
        const authorized = courseAccessIds();
        const accessibleCourses = courses.filter((course) => authorized.has(course.id));
        if (!accessibleCourses.length) {
            return '<p class="sd-empty">Aucune formation accessible n’est associée à votre compte.</p>';
        }
        const tasks = Array.isArray(dashboard.homeworkTasks) ? dashboard.homeworkTasks : [];
        const homeworkTaskStates = Array.isArray(dashboard.homeworkTaskStates) ? dashboard.homeworkTaskStates : [];
        const taskStatesById = new Map(homeworkTaskStates.map((state) => [String(state.taskId), state]));
        const taskIds = new Set(tasks.map((task) => String(task.id)));
        const scheduledCourseIds = new Set(dashboard.homeworkCourseIds || []);
        const lockedTaskCards = homeworkTaskStates
            .filter((state) => state.status === 'locked' && !taskIds.has(String(state.taskId)))
            .map((state) => {
                const course = courses.find((item) => item.id === state.courseId);
                if (!course || !authorized.has(course.id)) return '';
                const moduleTitle = state.moduleTitle ? ` · ${escapeHtml(state.moduleTitle)}` : '';
                return `<article class="sd-card sd-homework-card">
                    <div class="sd-card-row">
                        <span class="sd-card-icon">${icon('task')}</span>
                        <div class="sd-card-copy">
                            <h3>${escapeHtml(state.title)}</h3>
                            <p>${escapeHtml(course.name)}${moduleTitle}</p>
                            <p class="sd-deadline">Ce devoir se débloquera lorsque vous atteindrez l’étape devoir du module.</p>
                        </div>
                        <span class="sd-chip">${icon('lock')}Verrouillé</span>
                    </div>
                </article>`;
            }).join('');
        const taskCards = tasks.map((task) => {
            const course = courses.find((item) => item.id === task.courseId);
            if (!course || !authorized.has(course.id)) return '';
            const taskStatus = task.status || 'a_rendre';
            const deadlineState = taskStatesById.get(String(task.id)) || {
                status: task.deadlineStatus || 'open',
                deadlineAt: task.deadlineAt,
                serverNow: task.serverNow,
                penalty: task.penalty,
                message: task.deadlineMessage
            };
            const deadlineAt = deadlineState.deadlineAt || task.deadlineAt || '';
            const deadlinePresentation = deadlineAt
                ? getHomeworkDeadlinePresentation(deadlineAt, deadlineState, taskStatus)
                : null;
            const serverDeadlineRefusal = deadlineState.status === 'refused'
                && (deadlineState.message || Number(deadlineState.penalty) > 0);
            const isDeadlineExpired = Boolean(serverDeadlineRefusal || deadlinePresentation?.expired);
            const isLocked = deadlineState.status === 'locked';
            const status = isDeadlineExpired
                ? 'refuse'
                : deadlineState.status === 'submitted' && taskStatus === 'a_rendre'
                    ? 'submitted'
                    : taskStatus;
            const statusLabels = {
                a_rendre: 'À rendre',
                en_attente: 'En attente',
                approuve: 'Approuvé',
                refuse: 'Refusé',
                submitted: 'Envoyé'
            };
            const statusAllowsSubmission = taskStatus === 'a_rendre' || taskStatus === 'refuse';
            const alreadySubmitted = deadlineState.status === 'submitted' && taskStatus !== 'refuse';
            const canSubmit = statusAllowsSubmission && !isLocked && !isDeadlineExpired && !alreadySubmitted;
            const moduleTitle = task.moduleTitle ? ` · ${escapeHtml(task.moduleTitle)}` : '';
            const deadlineMarkup = deadlineAt
                ? `<p class="sd-deadline">Échéance : ${escapeHtml(formatDeadline(deadlineAt))}</p>
                    <p class="sd-deadline" data-sd-homework-countdown
                        data-deadline-at="${escapeHtml(deadlineAt)}"
                        data-window-status="${escapeHtml(deadlineState.status || 'open')}"
                        data-deadline-message="${escapeHtml(deadlineState.message || '')}"
                        data-penalty="${Number(deadlineState.penalty) || 0}"
                        data-task-status="${escapeHtml(taskStatus)}">${escapeHtml(deadlinePresentation?.text || 'Calcul du délai…')}</p>`
                : task.dueAt
                    ? `<p class="sd-deadline">Date de référence : ${escapeHtml(formatDeadline(task.dueAt))}</p>`
                    : '';
            return `<article class="sd-card sd-homework-card">
                <div class="sd-card-row">
                    <span class="sd-card-icon">${icon('task')}</span>
                    <div class="sd-card-copy">
                        <h3>${escapeHtml(task.title)}</h3>
                        <p>${escapeHtml(course.name)}${moduleTitle}</p>
                        ${deadlineMarkup}
                        <p>${escapeHtml(task.instructions || '')}</p>
                        ${taskStatus === 'refuse' && task.reviewComment ? `<p class="sd-deadline">Commentaire : ${escapeHtml(task.reviewComment)}</p>` : ''}
                    </div>
                    <span class="sd-chip ${status === 'approuve' ? 'sd-active' : 'sd-due-badge'}">${escapeHtml(statusLabels[status] || 'En attente')}</span>
                </div>
                ${canSubmit ? renderAssignmentForm(course, task, { deadlineExpired: isDeadlineExpired, locked: isLocked }) : ''}
            </article>`;
        }).join('');
        const assignmentItems = (dashboard.assignments || []).map((assignment) => {
            const reviewStatus = {
                en_attente: 'En attente de vérification',
                approuve: 'Devoir approuvé',
                refuse: 'Devoir refusé'
            }[assignment.status] || '';
            const reviewDetails = reviewStatus || assignment.reviewComment
                ? `<p class="sd-deadline">${escapeHtml(reviewStatus)}${assignment.reviewComment ? ` · Commentaire : ${escapeHtml(assignment.reviewComment)}` : ''}</p>`
                : '';
            return `<article class="sd-card sd-card-row">
                <span class="sd-card-icon">${icon('file')}</span>
                <div class="sd-card-copy">
                    <h3>${escapeHtml(assignment.fileName)}</h3>
                    <p>${escapeHtml(assignment.taskTitle || courses.find((course) => course.id === assignment.courseId)?.name || assignment.courseId)} · Déposé le ${escapeHtml(formatDeadline(assignment.createdAt))}</p>
                    <p class="sd-deadline">Échéance : ${escapeHtml(formatDeadline(assignment.dueAt))}</p>
                    ${reviewDetails}
                </div>
                <button class="sd-button sd-secondary" type="button" data-sd-assignment="${escapeHtml(assignment.id)}" data-sd-filename="${escapeHtml(assignment.fileName)}">${icon('download')}Télécharger</button>
            </article>`;
        }).join('');
        const coursesWithoutTasks = accessibleCourses
            .filter((course) => !scheduledCourseIds.has(course.id))
            .map((course) => `<article class="sd-card sd-homework-card">
                <div class="sd-card-row"><span class="sd-card-icon">${icon('task')}</span><div class="sd-card-copy"><h3>${escapeHtml(course.name)}</h3><p>Aucun devoir planifié pour le moment.</p></div></div>
                ${renderAssignmentForm(course)}
            </article>`).join('');
        const emptyTasks = !tasks.length && !lockedTaskCards
            ? scheduledCourseIds.size
                ? '<p class="sd-empty">Les devoirs apparaîtront lorsque vous atteindrez les modules concernés.</p>'
                : '<p class="sd-empty">Aucun devoir planifié pour le moment.</p>'
            : '';
        return `${emptyTasks}${lockedTaskCards}${taskCards}${coursesWithoutTasks}${assignmentItems}${renderLiveCard()}`;
    }

    function renderAssignmentForm(course, task = null, { deadlineExpired = false, locked = false } = {}) {
        const uploadKey = homeworkUploadKey(course.id, task?.id);
        const selectedFile = homeworkFileSelections.get(uploadKey);
        const uploadInFlight = homeworkUploadsInFlight.has(uploadKey);
        const disabled = deadlineExpired || locked;
        return `<form class="sd-assignment-form" data-sd-upload="${escapeHtml(course.id)}" data-sd-deadline-expired="${deadlineExpired}" data-sd-homework-locked="${locked}" ${task ? `data-sd-task-id="${escapeHtml(task.id)}"` : ''}>
            <label class="sd-file-drop">
                ${icon('upload')}
                <span class="sd-file-name">${escapeHtml(selectedFile?.name || 'Déposer ou choisir un fichier')}</span>
                <input class="sd-file-input" type="file" name="file" accept="${assignmentFileAccept}" required${disabled ? ' disabled' : ''}>
            </label>
            <div class="sd-assignment-footer">
                <span>PDF, Word, Excel, ZIP, image ou MP4 · 20 Mo maximum</span>
                <button class="sd-button${selectedFile ? ' btn-upload-ready' : ''}" type="submit"${uploadInFlight || disabled ? ' disabled' : ''}>${icon('upload')}Envoyer</button>
            </div>
        </form>`;
    }

    function homeworkUploadKey(courseId, taskId = '') {
        return `${courseId}:${taskId || ''}`;
    }

    function homeworkUploadFileSignature(file) {
        return JSON.stringify({ name: file.name, size: file.size, lastModified: file.lastModified });
    }

    async function hashHomeworkFile(file) {
        const digest = await window.crypto.subtle.digest('SHA-256', await file.arrayBuffer());
        return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    }

    function homeworkUploadPersistenceKey(uploadKey) {
        return `ca_student_assignment_upload:${encodeURIComponent(uploadKey)}`;
    }

    function readPersistedHomeworkUpload(uploadKey, file) {
        try {
            const persisted = JSON.parse(localStorage.getItem(homeworkUploadPersistenceKey(uploadKey)) || 'null');
            if (persisted?.fileSignature === homeworkUploadFileSignature(file)
                && typeof persisted.idempotencyKey === 'string'
                && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(persisted.idempotencyKey)) {
                return persisted;
            }
        } catch (error) {
            console.warn('La clé de reprise du devoir ne peut pas être lue.', error);
        }
        return null;
    }

    function persistHomeworkUpload(uploadKey, file, idempotencyKey, needsStatusCheck = false) {
        try {
            localStorage.setItem(homeworkUploadPersistenceKey(uploadKey), JSON.stringify({
                fileSignature: homeworkUploadFileSignature(file),
                idempotencyKey,
                needsStatusCheck
            }));
        } catch (error) {
            console.warn('La clé de reprise du devoir ne peut pas être mémorisée.', error);
        }
    }

    function clearPersistedHomeworkUpload(uploadKey) {
        try {
            localStorage.removeItem(homeworkUploadPersistenceKey(uploadKey));
        } catch (error) {
            console.warn('La clé de reprise du devoir ne peut pas être effacée.', error);
        }
    }

    function syncHomeworkFormState(form) {
        const uploadKey = homeworkUploadKey(form.dataset.sdUpload, form.dataset.sdTaskId);
        const selectedFile = homeworkFileSelections.get(uploadKey);
        const fileInput = form.querySelector('.sd-file-input');
        const fileName = form.querySelector('.sd-file-name');
        const submitButton = form.querySelector('button[type="submit"]');

        if (fileName) fileName.textContent = selectedFile?.name || 'Déposer ou choisir un fichier';
        const disabled = form.dataset.sdDeadlineExpired === 'true'
            || form.dataset.sdHomeworkLocked === 'true';
        if (fileInput) {
            fileInput.disabled = disabled;
            fileInput.required = !selectedFile && !disabled;
        }
        submitButton?.classList.toggle('btn-upload-ready', Boolean(selectedFile));
        if (submitButton) submitButton.disabled = homeworkUploadsInFlight.has(uploadKey) || disabled;
        return { uploadKey, fileInput, selectedFile };
    }

    function restoreSelectedHomeworkFiles() {
        panel.querySelectorAll('.sd-assignment-form').forEach((form) => {
            const { fileInput, selectedFile } = syncHomeworkFormState(form);
            if (!fileInput || !selectedFile) return;
            const currentFile = fileInput.files?.[0];
            if (currentFile
                && currentFile.name === selectedFile.name
                && currentFile.size === selectedFile.size
                && currentFile.lastModified === selectedFile.lastModified) return;

            try {
                const transfer = new DataTransfer();
                transfer.items.add(selectedFile);
                fileInput.files = transfer.files;
                if (!fileInput.files.length) throw new Error('Le navigateur n’a pas restauré le fichier sélectionné.');
            } catch (error) {
                console.warn('Le fichier sélectionné ne peut pas être restauré après actualisation du panneau.', error);
                syncHomeworkFormState(form);
            }
        });
    }

    function renderCourseDocumentActions(course, documentInfo) {
        if (!documentInfo?.available) {
            return '<p class="sd-course-document-unavailable">Document PDF indisponible pour le moment.</p>';
        }
        const fileName = documentInfo.fileName || `Document-${course.id}.pdf`;
        return `<div class="sd-course-document-actions" data-sd-document-open="${escapeHtml(course.id)}" role="group" tabindex="0" aria-label="Ouvrir le document PDF de ${escapeHtml(course.name)}">
            <span>${icon('file')}<span>${escapeHtml(fileName)}</span></span>
            <button class="sd-button sd-secondary" type="button" data-sd-document-download="${escapeHtml(course.id)}" data-sd-filename="${escapeHtml(fileName)}">${icon('download')}Télécharger</button>
        </div>`;
    }

    function renderDocuments() {
        const authorized = courseAccessIds();
        const documents = new Map((Array.isArray(dashboard.documents) ? dashboard.documents : [])
            .map((document) => [document.courseId, document]));
        const cards = courses.map((course) => {
            const document = documents.get(course.id);
            const canRead = authorized.has(course.id) && document?.available;
            const status = !authorized.has(course.id)
                ? `<span class="sd-chip">${icon('lock')}Bloqué</span>`
                : canRead
                    ? `<button class="sd-button sd-secondary" type="button" data-sd-document-download="${escapeHtml(course.id)}" data-sd-filename="${escapeHtml(document.fileName || `Document-${course.id}.pdf`)}">${icon('download')}Télécharger</button>`
                    : '<span class="sd-chip">Indisponible</span>';
            const size = document?.size ? ` · ${escapeHtml(formatFileSize(document.size))}` : '';
            return `<article class="sd-card sd-card-row sd-document-card" ${canRead ? `data-sd-document-open="${escapeHtml(course.id)}" role="group" tabindex="0" aria-label="Ouvrir le document PDF de ${escapeHtml(course.name)}"` : ''}>
                <span class="sd-card-icon">${icon('file')}</span>
                <div class="sd-card-copy">
                    <h3>${escapeHtml(document?.fileName || `Document ${course.name}`)}</h3>
                    <p>${escapeHtml(course.name)}${document?.available ? ` · PDF${size}` : ''}</p>
                </div>
                ${status}
            </article>`;
        }).join('');
        return `<section class="sd-documents-highlight">
            <h3 class="sd-section-title">Documents de vos formations</h3>
            <p class="sd-documents-intro">Sélectionnez un document pour le lire sous le lecteur vidéo ou téléchargez-le pour le consulter hors ligne.</p>
            <div class="sd-list">${cards}</div>
        </section>`;
    }

    function renderQuizzes() {
        const authorized = courseAccessIds();
        const accessibleCourses = courses.filter((course) => authorized.has(course.id));
        if (!accessibleCourses.length) {
            return '<p class="sd-empty">Les quiz par module apparaîtront ici pour les formations accessibles.</p>';
        }
        const quizError = quizDashboardError
            ? `<p class="sd-empty sd-status sd-error" role="status">${escapeHtml(sanitizeUiErrorMessage(quizDashboardError, 'Les résultats des quiz sont momentanément indisponibles.'))}</p><button class="sd-button sd-secondary" type="button" data-sd-refresh-quiz-dashboard>Actualiser</button>`
            : '';
        return quizError + accessibleCourses.map((course) => {
            const legacyResult = (quizDashboard?.quizzes || []).find((quiz) => quiz.courseId === course.id)?.result;
            const historicalResult = legacyResult
                ? `<p class="sd-module-history">Dernier résultat enregistré : ${escapeHtml(String(legacyResult.score))}/${escapeHtml(String(legacyResult.total))} (${escapeHtml(String(legacyResult.percentage))} %).</p>`
                : '';
            return `<section class="sd-module-course">
                <h3>${escapeHtml(course.name)}</h3>
                ${renderCourseModules(course)}
                ${historicalResult}
            </section>`;
        }).join('');
    }

    function render() {
        renderResume();
        renderStats();
        if (!dashboard) {
            panel.innerHTML = '<p class="sd-empty">Ouvrez votre espace pour charger vos données</p>';
            return;
        }
        renderTabs();
        const views = {
            courses: renderCourses,
            homework: renderHomework,
            documents: renderDocuments,
            quizzes: renderQuizzes,
            'issued-certificates': renderIssuedCertificates
        };
        panel.innerHTML = views[activeTab]();
        restoreSelectedHomeworkFiles();
        updateHomeworkCountdowns();
    }

    async function loadQuizDashboard(force = false) {
        if (quizDashboardPromise) return quizDashboardPromise;
        const identity = getStudentIdentity();
        if (identity.authenticated && quizDashboardToken !== identity.token) {
            quizDashboardToken = identity.token;
            quizDashboard = null;
            quizDashboardState = 'idle';
        } else if (!identity.authenticated && quizDashboardToken) {
            quizDashboardToken = '';
            quizDashboard = null;
            quizDashboardState = 'idle';
        }
        if (!force && quizDashboardState !== 'idle') return;
        quizDashboardState = 'loading';
        const request = (async () => {
            if (!identity.authenticated) {
                quizDashboard = null;
                quizDashboardError = identity.state === 'expired'
                    ? 'Votre session étudiante a expiré. Reconnectez-vous pour charger vos résultats de quiz.'
                    : 'Connectez-vous pour charger vos résultats de quiz.';
                quizDashboardState = 'error';
                if (dashboard && activeTab === 'quizzes') render();
                return;
            }
            quizDashboardError = '';
            try {
                const data = await quizApiRequest('/quiz/dashboard', {
                    headers: authHeaders(identity)
                });
                if (!Array.isArray(data.quizzes)) {
                    throw new Error('Réponse de quiz invalide.');
                }
                quizDashboard = data;
                quizDashboardState = 'ready';
            } catch (error) {
                quizDashboard = null;
                quizDashboardError = quizServiceErrorMessage(error, 'les résultats des quiz');
                quizDashboardState = 'error';
                console.warn('Legacy quiz results could not be loaded:', error);
            }
            if (dashboard && activeTab === 'quizzes') render();
        })();
        quizDashboardPromise = request;
        try {
            await request;
        } finally {
            if (quizDashboardPromise === request) quizDashboardPromise = null;
        }
    }

    async function loadQuizCertificates(force = false) {
        const identity = getStudentIdentity();
        if (identity.authenticated && quizCertificatesToken !== identity.token) {
            quizCertificatesToken = identity.token;
            quizCertificates = [];
            quizCertificatesState = 'idle';
        }
        if (!identity.authenticated) {
            quizCertificatesRequestId += 1;
            quizCertificatesPromise = null;
            quizCertificates = [];
            quizCertificatesState = 'error';
            quizCertificatesLoading = false;
            if (dashboard && activeTab === 'issued-certificates') render();
            return;
        }
        if (quizCertificatesPromise) return quizCertificatesPromise;
        if (!force && quizCertificatesState !== 'idle') return;

        const requestId = ++quizCertificatesRequestId;
        quizCertificatesLoading = true;
        quizCertificatesState = 'loading';
        if (dashboard && activeTab === 'issued-certificates') render();

        const request = (async () => {
            try {
                const certificateData = await quizApiRequest('/student/certificates', {
                    cache: 'no-store',
                    headers: authHeaders(identity)
                });
                if (requestId !== quizCertificatesRequestId
                    || getStudentIdentity().token !== identity.token) return;
                if (!Array.isArray(certificateData.certificates)) {
                    throw new Error('La réponse de certificats est invalide.');
                }
                quizCertificates = certificateData.certificates
                    .filter((certificate) => certificate?.status === 'issued'
                        && ['admin', 'automatic'].includes(certificate.issuedBy)
                        && certificate.id
                        && certificate.validationNo)
                    .map((certificate) => ({ ...certificate, source: 'quiz' }));
                quizCertificatesState = quizCertificates.length ? 'data' : 'empty';
                studentSessionState = 'authenticated';
            } catch (certificateError) {
                if (requestId !== quizCertificatesRequestId
                    || getStudentIdentity().token !== identity.token) return;
                quizCertificatesState = 'error';
                console.error('Échec du chargement des certificats depuis le service Quiz.', {
                    url: `${quizApiBase}/student/certificates`,
                    method: 'GET',
                    status: certificateError?.status || null,
                    error: certificateError
                });
            } finally {
                if (requestId === quizCertificatesRequestId) {
                    quizCertificatesLoading = false;
                    quizCertificatesPromise = null;
                    if (dashboard && activeTab === 'issued-certificates') render();
                }
            }
        })();
        quizCertificatesPromise = request;
        return request;
    }

    function quizAnswerStorageKey(quizId) {
        return `ca_module_quiz_answers:${quizId}`;
    }

    function restoreQuizAnswers(quizId, questions) {
        try {
            const stored = JSON.parse(sessionStorage.getItem(quizAnswerStorageKey(quizId)) || 'null');
            if (!Array.isArray(stored) || stored.length !== questions.length) {
                return Array(questions.length).fill(null);
            }
            return stored.map((answer, index) => (
                answer === null || (Number.isInteger(answer) && answer >= 0 && answer < questions[index].options.length)
                    ? answer
                    : null
            ));
        } catch (error) {
            console.warn('Les réponses locales du quiz ne peuvent pas être reprises.', error);
            return Array(questions.length).fill(null);
        }
    }

    function saveQuizAnswers(attempt) {
        try {
            sessionStorage.setItem(quizAnswerStorageKey(attempt.quizId), JSON.stringify(attempt.answers));
        } catch (error) {
            console.warn('Les réponses locales du quiz ne peuvent pas être mémorisées.', error);
        }
    }

    async function loadStudentModuleProgress(forceCourseId = '') {
        if (!dashboard) return;
        const authorized = courseAccessIds();
        const accessibleCourses = courses.filter((course) => authorized.has(course.id));
        const identity = getStudentIdentity();
        if (!identity.authenticated) {
            studentModuleProgress = new Map(accessibleCourses.map((course) => [
                course.id,
                {
                    status: 'error',
                    modules: [],
                    message: identity.state === 'expired'
                        ? 'Votre session étudiante a expiré. Reconnectez-vous pour charger les modules Quiz.'
                        : 'Connectez-vous pour charger les modules Quiz.'
                }
            ]));
            render();
            return;
        }
        const coursesToLoad = accessibleCourses.filter((course) => {
            if (forceCourseId) return course.id === forceCourseId;
            const state = studentModuleProgress.get(course.id);
            return !state || state.status === 'idle';
        });
        if (!coursesToLoad.length) return;
        const requestIds = new Map();
        for (const course of coursesToLoad) {
            const requestId = ++moduleProgressRequestId;
            requestIds.set(course.id, requestId);
            moduleProgressRequests.set(course.id, requestId);
            studentModuleProgress.set(course.id, { status: 'loading', modules: [] });
        }
        render();

        await Promise.all(coursesToLoad.map(async (course) => {
            try {
                const data = await quizApiRequest(`/quiz/modules?formation=${encodeURIComponent(course.quiz)}`);
                if (moduleProgressRequests.get(course.id) !== requestIds.get(course.id)) return;
                if (!Array.isArray(data.modules)) {
                    throw new Error('La progression reçue du serveur est invalide.');
                }
                studentModuleProgress.set(course.id, {
                    status: 'ready',
                    modules: data.modules
                });
            } catch (error) {
                if (moduleProgressRequests.get(course.id) !== requestIds.get(course.id)) return;
                studentModuleProgress.set(course.id, {
                    status: 'error',
                    modules: [],
                    message: quizServiceErrorMessage(error, `la progression du cours ${course.name}`)
                });
            }
        }));
        render();

        const resumableModules = coursesToLoad.flatMap((course) => {
            const state = studentModuleProgress.get(course.id);
            return (state?.modules || [])
                .filter((module) => module.hasActiveAttempt && module.quizRequired && module.status === 'quiz_a_passer')
                .map((module) => ({ course, module }));
        });
        for (const { course, module } of resumableModules) {
            await startModuleQuiz(course.id, module.id, true);
        }
    }

    async function startModuleQuiz(courseId, moduleId, resumeAutomatically = false) {
        const course = courses.find((item) => item.id === courseId);
        const state = studentModuleProgress.get(courseId);
        const module = state?.modules.find((item) => String(item.id) === String(moduleId));
        if (!course || !module) return;
        const stateKey = moduleQuizStateKey(moduleId);
        if (moduleQuizStartRequests.has(stateKey)) return;
        moduleQuizStartRequests.add(stateKey);
        const startButton = Array.from(panel.querySelectorAll('[data-sd-quiz-start]'))
            .find((button) => button.dataset.sdQuizStart === String(moduleId));
        if (startButton) {
            startButton.disabled = true;
            startButton.textContent = resumeAutomatically ? 'Reprise en cours…' : 'Chargement du quiz…';
        }
        try {
            const data = await quizApiRequest(`/quiz/modules/${encodeURIComponent(moduleId)}/start`, {
                method: 'POST',
                body: JSON.stringify({ resumeOnly: resumeAutomatically })
            });
            if (data.quizAvailable === false) {
                setStatus('Veuillez actualiser la page pour réessayer.', true);
                await loadStudentModuleProgress(courseId);
                return;
            }
            if (typeof data.quizId !== 'string'
                || !Array.isArray(data.questions)
                || data.questions.length !== module.questionCount
                || data.questions.some((question) => typeof question.question !== 'string'
                    || !Array.isArray(question.options)
                    || question.options.length !== 4
                    || question.options.some((option) => typeof option !== 'string')
                    || Object.prototype.hasOwnProperty.call(question, 'correctAnswer'))) {
                throw new Error('Le serveur n’a pas retourné une tentative de quiz valide.');
            }
            const answers = restoreQuizAnswers(data.quizId, data.questions);
            moduleQuizAttempts.set(stateKey, {
                quizId: data.quizId,
                questions: data.questions,
                answers,
                result: null,
                review: []
            });
            if (resumeAutomatically) setActiveTab('quizzes');
            setStatus(data.resumed
                ? `Votre tentative du module « ${module.title} » a été reprise.`
                : `Quiz du module « ${module.title} » commencé.`);
            render();
        } catch (error) {
            setStatus(userFacingError(error, 'Le quiz ne peut pas être chargé pour le moment.'), true);
            if (resumeAutomatically && error.status === 410) {
                await loadStudentModuleProgress(courseId);
                return;
            }
            if (dashboard) render();
        } finally {
            moduleQuizStartRequests.delete(stateKey);
        }
    }

    async function submitModuleQuiz(form) {
        const moduleId = form.dataset.sdQuizSubmit;
        const courseId = form.dataset.sdQuizCourse;
        const stateKey = moduleQuizStateKey(moduleId);
        const attempt = moduleQuizAttempts.get(stateKey);
        if (!attempt) {
            setStatus('La tentative de quiz n’est plus disponible. Rechargez la progression du module.', true);
            return;
        }
        if (attempt.answers.some((answer) => answer === null)) {
            setStatus('Répondez à toutes les questions avant de soumettre le quiz.', true);
            return;
        }
        const submitButton = form.querySelector('button[type="submit"]');
        if (submitButton) submitButton.disabled = true;
        setStatus('Correction de vos réponses par le serveur…');
        try {
            const data = await quizApiRequest(`/quiz/modules/${encodeURIComponent(moduleId)}/submit`, {
                method: 'POST',
                body: JSON.stringify({ quizId: attempt.quizId, answers: attempt.answers })
            });
            if (!data.result || typeof data.result.passed !== 'boolean'
                || !Number.isFinite(data.result.percentage)
                || !Number.isFinite(data.result.score)
                || !Number.isFinite(data.result.total)) {
                throw new Error('Le serveur n’a pas retourné un résultat de quiz valide.');
            }
            attempt.result = data.result;
            attempt.review = Array.isArray(data.review) ? data.review : [];
            try {
                sessionStorage.removeItem(quizAnswerStorageKey(attempt.quizId));
            } catch (error) {
                console.warn('Les réponses temporaires du quiz ne peuvent pas être effacées.', error);
            }
            window.dispatchEvent(new CustomEvent('course-module-progress-updated', {
                detail: { courseId, moduleId }
            }));
            await loadDashboard();
            setStatus(data.result.passed
                ? 'Bravo ! Le module est réussi et le suivant est débloqué.'
                : `Vous avez obtenu ${data.result.percentage} %. Vous pouvez consulter les corrections et retenter le quiz.`);
        } catch (error) {
            if (error.status === 410) {
                moduleQuizAttempts.delete(stateKey);
                try {
                    sessionStorage.removeItem(quizAnswerStorageKey(attempt.quizId));
                } catch (storageError) {
                    console.warn('La tentative expirée ne peut pas être retirée du stockage temporaire.', storageError);
                }
                setStatus('Cette tentative a expiré. Rechargez la progression pour commencer une nouvelle tentative.', true);
                await loadStudentModuleProgress(courseId);
                return;
            }
            setStatus(userFacingError(error, 'Vos réponses n’ont pas pu être envoyées. Réessayez sans quitter cette tentative.'), true);
            if (submitButton) submitButton.disabled = false;
        }
    }

    async function loadUpcomingLiveSession() {
        const requestId = ++liveSessionRequestId;
        liveSessionLoadState = 'loading';
        try {
            const data = await apiRequest('/student/live-sessions/next');
            if (requestId !== liveSessionRequestId) return;
            upcomingLiveSession = data.liveSession || null;
            liveSessionLoadState = 'ready';
        } catch (error) {
            if (requestId !== liveSessionRequestId) return;
            upcomingLiveSession = null;
            liveSessionLoadState = 'error';
        }
        if (dashboard) render();
    }

    async function loadDashboard(force = false) {
        const identityToken = getStudentIdentity().token;
        if (dashboardLoadError?.status === 404 && dashboardLoadErrorToken === identityToken && !force) return;
        if (dashboardLoading) return;
        dashboardLoading = true;
        setStatus(dashboard ? 'Mise à jour de vos données…' : 'Chargement de votre espace…');
        liveSessionRequestId += 1;
        upcomingLiveSession = null;
        liveSessionLoadState = 'loading';
        try {
            const courseSessionPromise = window.__CA_CONFIG__?.courseSessionPromise;
            if (courseSessionPromise && typeof courseSessionPromise.then === 'function') {
                await courseSessionPromise;
            }
            const verifiedStudent = window.__CA_CONFIG__?.verifiedStudent;
            sessionUser = verifiedStudent && typeof verifiedStudent === 'object'
                ? verifiedStudent
                : null;
            renderSessionIdentity();
            let requestError;
            for (let attempt = 0; attempt < 2; attempt += 1) {
                try {
                    dashboard = await apiRequest('/student/dashboard');
                    syncHomeworkServerClock(dashboard);
                    requestError = null;
                    break;
                } catch (error) {
                    requestError = error;
                    const retryable = error?.status >= 500 || !Number.isInteger(error?.status);
                    if (attempt > 0 || !retryable || window.location.protocol === 'file:') throw error;
                    await new Promise((resolve) => window.setTimeout(resolve, 800));
                }
            }
            if (requestError) throw requestError;
            dashboardLoadError = null;
            dashboardLoadErrorToken = '';
            studentSessionState = 'authenticated';
            render();
            setStatus('');
            loadUpcomingLiveSession();
            loadStudentModuleProgress();
        } catch (error) {
            dashboardLoadError = error;
            dashboardLoadErrorToken = getStudentIdentity().token;
            redirectExpiredStudentSession(error);
            if (error?.status === 401) studentSessionState = 'expired';
            setStatus('');
            const keepCachedDashboard = dashboard && error?.status !== 401;
            if (keepCachedDashboard) {
                render();
                panel.insertAdjacentHTML('afterbegin', `<div class="sd-sync-notice" role="status">
                    <span>${escapeHtml(sanitizeUiErrorMessage(dashboardErrorMessage(error)))} Vos données récentes restent affichées.</span>
                    <button class="sd-button sd-secondary" type="button" data-sd-refresh-dashboard>Actualiser</button>
                </div>`);
            } else {
                dashboard = null;
                if (error?.status === 401) sessionUser = null;
                renderSessionIdentity();
                moduleProgressRequestId += 1;
                moduleProgressRequests.clear();
                studentModuleProgress = new Map();
                quizDashboard = null;
                quizDashboardState = 'idle';
                quizDashboardToken = '';
                quizCertificates = [];
                quizCertificatesState = 'idle';
                quizCertificatesRequestId += 1;
                quizCertificatesPromise = null;
                quizCertificatesLoading = false;
                quizCertificatesToken = '';
                render();
                panel.innerHTML = `<div class="sd-load-state" role="status">
                    <p>${escapeHtml(sanitizeUiErrorMessage(dashboardErrorMessage(error)))}</p>
                    <button class="sd-button sd-secondary" type="button" data-sd-refresh-dashboard>Actualiser</button>
                </div>`;
            }
        } finally {
            dashboardLoading = false;
        }
    }

    function openDrawer(event) {
        event?.stopPropagation();
        if (document.body.classList.contains('sd-open')) {
            void loadDashboard();
            return;
        }
        previousFocus = document.activeElement;
        document.body.classList.add('sd-open');
        drawer.setAttribute('aria-hidden', 'false');
        openButton.setAttribute('aria-expanded', 'true');
        closeButton.focus({ preventScroll: true });
        void loadDashboard();
    }

    window.addEventListener('focus', () => {
        if (document.body.classList.contains('sd-open') && dashboard) void loadDashboard();
    });

    window.addEventListener('course-progress-updated', () => {
        if (document.body.classList.contains('sd-open') && dashboard) void loadDashboard();
    });

    function closeDrawer() {
        document.body.classList.remove('sd-open');
        drawer.setAttribute('aria-hidden', 'true');
        openButton.setAttribute('aria-expanded', 'false');
        if (previousFocus && typeof previousFocus.focus === 'function') previousFocus.focus({ preventScroll: true });
    }

    function setTheme(theme) {
        const normalizedTheme = theme === 'dark' ? 'dark' : 'light';
        document.body.dataset.courseTheme = normalizedTheme;
        drawer.dataset.theme = normalizedTheme;
        const isDark = normalizedTheme === 'dark';
        themeButton.innerHTML = icon(isDark ? 'sun' : 'moon');
        themeButton.setAttribute('aria-label', isDark ? 'Activer le mode clair' : 'Activer le mode sombre');
        document.querySelector('meta[name="theme-color"]')?.setAttribute('content', '#00033f');
        try {
            localStorage.setItem('ca_student_dashboard_theme', normalizedTheme);
        } catch (error) {
            console.warn('Le thème du panneau étudiant ne peut pas être mémorisé.', error);
        }
    }

    function setBusy(element, busy) {
        const button = element.querySelector('button[type="submit"]');
        if (button) button.disabled = busy;
    }

    async function submitUnlock(form) {
        const courseId = form.querySelector('select[name="courseId"]')?.value || form.dataset.sdUnlock;
        const course = courses.find((item) => item.id === courseId);
        if (!course) return;
        setBusy(form, true);
        setStatus('Vérification du code auprès du serveur…');
        try {
            await apiRequest('/course-progress/unlock-paid', {
                method: 'POST',
                body: JSON.stringify({
                    courseId: course.id,
                    videoIds: course.videoIds,
                    accessCode: new FormData(form).get('accessCode')
                })
            });
            await loadDashboard(true);
            setStatus('Accès confirmé par le serveur.');
        } catch (error) {
            setStatus(userFacingError(error), true);
        } finally {
            setBusy(form, false);
        }
    }

    function validateFile(file) {
        if (!file) return 'Choisissez un fichier.';
        const extension = file.name.slice(file.name.lastIndexOf('.')).toLowerCase();
        const allowedMimeTypes = allowedMimeTypesByExtension.get(extension);
        if (!allowedExtensions.has(extension)) return 'Type de fichier non autorisé.';
        const mimeType = String(file.type || '').toLowerCase().split(';')[0].trim();
        if (mimeType
            && mimeType !== 'application/octet-stream'
            && allowedMimeTypes
            && !allowedMimeTypes.has(mimeType)) {
            console.warn('Le type MIME ne correspond pas à l’extension du fichier; validation conservée sur l’extension.', {
                fileName: file.name,
                extension,
                mimeType
            });
        }
        if (file.size > maxFileSize) return 'Le fichier dépasse la limite de 20 Mo.';
        if (file.size < 1) return 'Le fichier est vide.';
        return '';
    }

    function homeworkUploadErrorMessage(error) {
        if (error?.status === 401) return 'Votre session a expiré. Reconnectez-vous puis renvoyez le devoir.';
        if (error?.code === 'DEADLINE_EXPIRED') return 'Refusé : délai dépassé, -15 %';
        if (error?.status === 403) return 'Vous n’avez pas accès à ce devoir.';
        if (error?.status === 413) return 'Fichier trop volumineux (20 Mo maximum).';
        if (error?.status === 415) return 'Format de fichier non accepté.';
        if (error?.status >= 500) return 'Erreur du serveur. Réessayez dans un instant.';
        if (error?.status === 408 || error?.name === 'AbortError' || !Number.isInteger(error?.status)) {
            return 'Envoi interrompu.';
        }
        return sanitizeUiErrorMessage(
            error?.message,
            'Une erreur est survenue pendant l’envoi. Vérifiez le fichier puis réessayez.'
        );
    }

    async function submitHomework(form) {
        const uploadKey = homeworkUploadKey(form.dataset.sdUpload, form.dataset.sdTaskId);
        if (homeworkUploadsInFlight.has(uploadKey)) return;
        updateHomeworkCountdowns();
        if (form.dataset.sdDeadlineExpired === 'true' || form.dataset.sdHomeworkLocked === 'true') {
            setStatus(form.querySelector('[data-sd-homework-countdown]')?.textContent
                || 'Refusé : délai dépassé, -15 %', true);
            return;
        }
        const file = form.querySelector('input[type="file"]').files[0] || homeworkFileSelections.get(uploadKey);
        const validationError = validateFile(file);
        if (validationError) {
            setStatus(validationError, true);
            return;
        }
        homeworkFileSelections.set(uploadKey, file);
        let idempotencyKey = homeworkUploadIdempotencyKeys.get(uploadKey);
        if (!idempotencyKey) {
            idempotencyKey = crypto.randomUUID();
            homeworkUploadIdempotencyKeys.set(uploadKey, idempotencyKey);
        }
        persistHomeworkUpload(
            uploadKey,
            file,
            idempotencyKey,
            homeworkUploadsNeedingStatusCheck.has(uploadKey)
        );
        homeworkUploadsInFlight.add(uploadKey);
        setBusy(form, true);
        syncHomeworkFormState(form);
        setStatus(homeworkUploadsNeedingStatusCheck.has(uploadKey)
            ? 'Vérification de la réception du fichier…'
            : 'Envoi du devoir au serveur…');
        let submitted = false;
        try {
            if (homeworkUploadsNeedingStatusCheck.has(uploadKey)) {
                const contentSha256 = await hashHomeworkFile(file);
                const query = new URLSearchParams({
                    courseId: form.dataset.sdUpload,
                    taskId: form.dataset.sdTaskId || '',
                    key: idempotencyKey,
                    sha256: contentSha256
                });
                const uploadStatus = await apiRequest(`/student/assignments/upload-status?${query}`);
                if (uploadStatus.received) {
                    homeworkFileSelections.delete(uploadKey);
                    homeworkUploadIdempotencyKeys.delete(uploadKey);
                    homeworkUploadsNeedingStatusCheck.delete(uploadKey);
                    clearPersistedHomeworkUpload(uploadKey);
                    form.querySelector('.sd-file-input').value = '';
                    submitted = true;
                } else if (uploadStatus.conflict) {
                    idempotencyKey = crypto.randomUUID();
                    homeworkUploadIdempotencyKeys.set(uploadKey, idempotencyKey);
                    homeworkUploadsNeedingStatusCheck.delete(uploadKey);
                    persistHomeworkUpload(uploadKey, file, idempotencyKey);
                } else if (uploadStatus.processing) {
                    throw Object.assign(new Error('Cet envoi est toujours en cours côté serveur.'), { status: 409 });
                } else {
                    homeworkUploadsNeedingStatusCheck.delete(uploadKey);
                }
            }
            if (!submitted) {
                const body = new FormData();
                body.append('courseId', form.dataset.sdUpload);
                const taskId = form.dataset.sdTaskId;
                if (taskId) body.append('taskId', taskId);
                body.append('file', file, file.name);
                const result = await apiRequest('/student/assignments', {
                    method: 'POST',
                    body,
                    timeoutMs: 120000,
                    headers: { 'Idempotency-Key': idempotencyKey }
                });
                if (!result.assignment) {
                    throw new Error('Le serveur n’a pas confirmé la réception du devoir.');
                }
                homeworkFileSelections.delete(uploadKey);
                homeworkUploadIdempotencyKeys.delete(uploadKey);
                homeworkUploadsNeedingStatusCheck.delete(uploadKey);
                clearPersistedHomeworkUpload(uploadKey);
                form.querySelector('.sd-file-input').value = '';
                submitted = true;
            }
            if (submitted) {
                setStatus('Le devoir a été enregistré.');
                try {
                    await loadDashboard();
                    setActiveTab('homework');
                    render();
                    setStatus('Le devoir a été enregistré.');
                } catch (refreshError) {
                    console.warn('Le devoir est enregistré, mais la liste des devoirs ne s’est pas actualisée.', refreshError);
                    setStatus('Le devoir a été enregistré. La liste sera actualisée prochainement.');
                }
            }
        } catch (error) {
            console.warn('Le dépôt du devoir a échoué.', error);
            if (error?.code === 'DEADLINE_EXPIRED') {
                homeworkFileSelections.delete(uploadKey);
                homeworkUploadIdempotencyKeys.delete(uploadKey);
                homeworkUploadsNeedingStatusCheck.delete(uploadKey);
                clearPersistedHomeworkUpload(uploadKey);
                form.querySelector('.sd-file-input').value = '';
                form.dataset.sdDeadlineExpired = 'true';
                await loadDashboard();
                setStatus(homeworkUploadErrorMessage(error), true);
                return;
            }
            if (error?.status !== 401 && error?.status !== 403 && error?.status !== 413 && error?.status !== 415) {
                homeworkUploadsNeedingStatusCheck.add(uploadKey);
            }
            persistHomeworkUpload(
                uploadKey,
                file,
                idempotencyKey,
                homeworkUploadsNeedingStatusCheck.has(uploadKey)
            );
            setStatus(homeworkUploadErrorMessage(error), true);
        } finally {
            homeworkUploadsInFlight.delete(uploadKey);
            setBusy(form, false);
            restoreSelectedHomeworkFiles();
        }
    }

    openButton.addEventListener('click', openDrawer);
    closeButton.addEventListener('click', closeDrawer);
    scrim.addEventListener('click', (event) => {
        if (event.target === scrim) closeDrawer();
    });
    themeButton.addEventListener('click', () => setTheme(drawer.dataset.theme === 'dark' ? 'light' : 'dark'));
    logoutButton.addEventListener('click', () => {
        if (typeof window.deconnecterEtudiant !== 'function') {
            setStatus('La déconnexion n’est pas disponible. Rechargez la page et réessayez.', true);
            return;
        }
        logoutButton.disabled = true;
        window.deconnecterEtudiant();
    });

    resumeButton.addEventListener('click', () => {
        const course = courses.find((item) => item.id === resumeButton.dataset.sdResume);
        const pageButton = course && document.querySelector(`.course-video-item[data-video-id="${course.videoIds[0]}"]`);
        if (!pageButton || typeof window.selectionnerVideo !== 'function') {
            setStatus('La leçon n’est pas disponible pour le moment.', true);
            return;
        }
        closeDrawer();
        pageButton.scrollIntoView({ behavior: 'smooth', block: 'center' });
        window.selectionnerVideo(course.videoIds[0]);
    });

    tabsElement.addEventListener('click', (event) => {
        const tab = event.target.closest('[data-sd-tab]');
        if (!tab) return;
        if (!setActiveTab(tab.dataset.sdTab)) return;
        render();
        setStatus('');
        if (activeTab === 'issued-certificates') {
            void loadQuizCertificates();
        } else if (activeTab === 'quizzes') {
            void loadQuizDashboard();
            void loadStudentModuleProgress();
        } else if (activeTab === 'courses') {
            void loadStudentModuleProgress();
        }
    });
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden && dashboard && activeTab === 'issued-certificates') {
            void loadQuizCertificates();
        }
    });
    panel.addEventListener('click', async (event) => {
        const refreshDashboardButton = event.target.closest('[data-sd-refresh-dashboard]');
        if (refreshDashboardButton) {
            refreshDashboardButton.disabled = true;
            refreshDashboardButton.textContent = 'Actualisation…';
            await loadDashboard(true);
            return;
        }
        const refreshCertificatesButton = event.target.closest('[data-sd-refresh-certificates]');
        if (refreshCertificatesButton) {
            await loadQuizCertificates(true);
            return;
        }
        const refreshQuizDashboardButton = event.target.closest('[data-sd-refresh-quiz-dashboard]');
        if (refreshQuizDashboardButton) {
            refreshQuizDashboardButton.disabled = true;
            refreshQuizDashboardButton.textContent = 'Actualisation…';
            await loadQuizDashboard(true);
            return;
        }
        const documentDownloadButton = event.target.closest('[data-sd-document-download]');
        if (documentDownloadButton) {
            event.preventDefault();
            event.stopPropagation();
            if (documentDownloadButton.disabled) return;
            documentDownloadButton.disabled = true;
            setStatus('Téléchargement du document PDF…');
            try {
                const courseId = documentDownloadButton.dataset.sdDocumentDownload;
                await downloadCourseDocument(courseId, documentDownloadButton.dataset.sdFilename || `Document-${courseId}.pdf`);
                const successMessage = 'Téléchargement lancé.';
                setStatus(successMessage);
                window.setTimeout(() => {
                    if (status.textContent === successMessage) setStatus('');
                }, 3000);
            } catch (error) {
                setStatus(userFacingError(error, 'Ce document PDF n’est pas disponible pour le moment.'), true);
            } finally {
                documentDownloadButton.disabled = false;
            }
            return;
        }
        const documentCard = event.target.closest('[data-sd-document-open]');
        if (documentCard) {
            setStatus('Ouverture du document sous le lecteur vidéo…');
            try {
                await openCourseDocumentInPage(documentCard.dataset.sdDocumentOpen);
                setStatus('');
            } catch (error) {
                setStatus(userFacingError(error, 'Ce document PDF ne peut pas être ouvert pour le moment.'), true);
            }
            return;
        }
        const quizStartButton = event.target.closest('[data-sd-quiz-start]');
        if (quizStartButton) {
            await startModuleQuiz(
                quizStartButton.dataset.sdQuizCourse,
                quizStartButton.dataset.sdQuizStart
            );
            return;
        }
        const quizRefreshButton = event.target.closest('[data-sd-quiz-refresh]');
        if (quizRefreshButton) {
            await loadStudentModuleProgress(quizRefreshButton.dataset.sdQuizRefresh);
            return;
        }
        const liveButton = event.target.closest('[data-sd-join-live]');
        if (liveButton) {
            const session = upcomingLiveSession;
            const liveUrl = session && String(session.id) === liveButton.dataset.sdJoinLive
                ? parseLiveHttpUrl(session.url)
                : null;
            if (!liveUrl) {
                setStatus('Le lien de cette session en direct n’est pas valide ou disponible.', true);
                return;
            }
            window.open(liveUrl.href, '_blank', 'noopener,noreferrer');
            setStatus('');
            return;
        }
        const tabSwitch = event.target.closest('[data-sd-tab-switch]');
        if (tabSwitch) {
            if (!setActiveTab(tabSwitch.dataset.sdTabSwitch)) return;
            render();
            setStatus('');
            tabsElement.querySelector(`[data-sd-tab="${activeTab}"]`)?.focus();
            if (activeTab === 'issued-certificates') {
                void loadQuizCertificates();
            } else if (activeTab === 'quizzes') {
                void loadQuizDashboard();
                void loadStudentModuleProgress();
            } else if (activeTab === 'courses') {
                void loadStudentModuleProgress();
            }
            return;
        }
        const continueButton = event.target.closest('[data-sd-continue]');
        if (continueButton) {
            const course = courses.find((item) => item.id === continueButton.dataset.sdContinue);
            const pageButton = course && document.querySelector(`.course-video-item[data-video-id="${course.videoIds[0]}"]`);
            if (pageButton) {
                closeDrawer();
                pageButton.scrollIntoView({ behavior: 'smooth', block: 'center' });
                window.selectionnerVideo(course.videoIds[0]);
            }
            return;
        }
        const assignmentButton = event.target.closest('[data-sd-assignment]');
        if (assignmentButton) {
            assignmentButton.disabled = true;
            try {
                await downloadFile(`/student/assignments/${encodeURIComponent(assignmentButton.dataset.sdAssignment)}/download`, assignmentButton.dataset.sdFilename);
                setStatus('');
            } catch (error) {
                setStatus(userFacingError(error), true);
            } finally {
                assignmentButton.disabled = false;
            }
            return;
        }
        const quizCertificateButton = event.target.closest('[data-sd-quiz-certificate]');
        if (quizCertificateButton) {
            quizCertificateButton.disabled = true;
            try {
                await downloadQuizCertificate(quizCertificateButton.dataset.sdQuizCertificate);
                setStatus('');
            } catch (error) {
                setStatus(userFacingError(error, 'Ce certificat n’est pas disponible pour le moment.', {
                    suppressSessionRedirect: true
                }), true);
            } finally {
                quizCertificateButton.disabled = false;
            }
            return;
        }
        const certificateButton = event.target.closest('[data-sd-certificate]');
        if (certificateButton) {
            certificateButton.disabled = true;
            try {
                await downloadFile(
                    `/student/certificates/${encodeURIComponent(certificateButton.dataset.sdCertificate)}/download`,
                    'certificat.pdf'
                );
                setStatus('');
            } catch (error) {
                setStatus(userFacingError(error, 'Ce certificat n’est pas disponible pour le moment.', {
                    suppressSessionRedirect: true
                }), true);
            } finally {
                certificateButton.disabled = false;
            }
        }
    });
    panel.addEventListener('keydown', (event) => {
        const documentCard = event.target.closest('[data-sd-document-open]');
        if (!documentCard || event.target !== documentCard || !['Enter', ' '].includes(event.key)) return;
        event.preventDefault();
        documentCard.click();
    });
    panel.addEventListener('change', (event) => {
        const quizAnswer = event.target.closest('.sd-module-quiz-answer');
        if (quizAnswer) {
            const attempt = moduleQuizAttempts.get(moduleQuizStateKey(quizAnswer.dataset.sdQuizModule));
            const answerIndex = Number(quizAnswer.dataset.sdQuizIndex);
            if (attempt && Number.isInteger(answerIndex) && answerIndex >= 0 && answerIndex < attempt.answers.length) {
                attempt.answers[answerIndex] = Number(quizAnswer.value);
                saveQuizAnswers(attempt);
            }
        }
        const input = event.target.closest('.sd-file-input');
        if (!input) return;
        const form = input.closest('.sd-assignment-form');
        if (!form) return;
        const file = input.files[0];
        const uploadKey = homeworkUploadKey(form.dataset.sdUpload, form.dataset.sdTaskId);
        const validationError = file ? validateFile(file) : 'Choisissez un fichier.';
        if (validationError) {
            input.value = '';
            syncHomeworkFormState(form);
            if (!file) return;
            setStatus(validationError, true);
        } else {
            const previousFile = homeworkFileSelections.get(uploadKey);
            const sameSelection = previousFile
                && previousFile.name === file.name
                && previousFile.size === file.size
                && previousFile.lastModified === file.lastModified;
            if (!sameSelection) {
                const persisted = readPersistedHomeworkUpload(uploadKey, file);
                if (persisted) {
                    homeworkUploadIdempotencyKeys.set(uploadKey, persisted.idempotencyKey);
                    homeworkUploadsNeedingStatusCheck.add(uploadKey);
                } else {
                    homeworkUploadIdempotencyKeys.set(uploadKey, crypto.randomUUID());
                    homeworkUploadsNeedingStatusCheck.delete(uploadKey);
                }
            }
            homeworkFileSelections.set(uploadKey, file);
            persistHomeworkUpload(
                uploadKey,
                file,
                homeworkUploadIdempotencyKeys.get(uploadKey),
                homeworkUploadsNeedingStatusCheck.has(uploadKey)
            );
            syncHomeworkFormState(form);
            setStatus('');
        }
    });
    panel.addEventListener('submit', (event) => {
        const quizForm = event.target.closest('[data-sd-quiz-submit]');
        const unlockForm = event.target.closest('[data-sd-unlock]');
        const homeworkForm = event.target.closest('[data-sd-upload]');
        if (!unlockForm && !homeworkForm && !quizForm) return;
        event.preventDefault();
        if (quizForm) submitModuleQuiz(quizForm);
        else if (unlockForm) submitUnlock(unlockForm);
        else submitHomework(homeworkForm);
    });
    document.addEventListener('keydown', (event) => {
        if (!document.body.classList.contains('sd-open')) return;
        if (event.key === 'Escape') {
            closeDrawer();
            return;
        }
        if (event.key === 'Tab') {
            const focusable = Array.from(drawer.querySelectorAll('button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled)'))
                .filter((element) => element.offsetParent !== null);
            if (!focusable.length) return;
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first.focus();
            }
        }
    });

    window.setInterval(updateHomeworkCountdowns, 1000);

    let theme = 'light';
    try {
        theme = localStorage.getItem('ca_student_dashboard_theme')
            || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    } catch (error) {
        console.warn('Le thème du panneau étudiant ne peut pas être lu.', error);
    }
    setTheme(theme);
    renderTabs();
    if (document.body.classList.contains('sd-open')) openDrawer();
})();
