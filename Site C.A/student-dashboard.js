(() => {
    'use strict';

    const apiBase = window.COURSE_API_BASE_URL || (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
        ? 'http://localhost:5000/api'
        : 'https://site-competence-academy-backend.onrender.com/api');
    const quizApiBase = window.COURSE_QUIZ_API_BASE_URL || (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
        ? 'http://localhost:5100'
        : 'https://competence-academy-quiz.onrender.com');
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
        ['homework', 'task', 'Devoirs'],
        ['documents', 'file', 'Documents'],
        ['quizzes', 'quiz', 'Quiz'],
        ['certificates', 'certificate', 'Critères'],
        ['diplomas', 'certificate', 'Diplômes']
    ];
    const allowedExtensions = new Set(['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.zip', '.jpg', '.jpeg', '.png', '.mp4']);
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
    const avatar = document.getElementById('sdAvatar');
    let activeTab = 'courses';
    let dashboard = null;
    let quizDashboard = null;
    let quizDashboardUnavailable = false;
    let upcomingLiveSession = null;
    let liveSessionLoadState = 'idle';
    let liveSessionRequestId = 0;
    let previousFocus = null;

    const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    }[character]));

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

    function authHeaders() {
        const token = localStorage.getItem('ca_token') || sessionStorage.getItem('ca_token');
        return token && token !== 'undefined' ? { Authorization: `Bearer ${token}` } : {};
    }

    async function apiRequest(path, options = {}) {
        const headers = { Accept: 'application/json', ...authHeaders(), ...options.headers };
        if (options.body && !(options.body instanceof FormData)) headers['Content-Type'] = 'application/json';
        const response = await fetch(`${apiBase}${path}`, {
            ...options,
            credentials: 'include',
            headers
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || data.success === false) {
            const error = new Error(data.message || '');
            error.status = response.status;
            throw error;
        }
        return data;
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

    function setStatus(message, isError = false) {
        status.textContent = message;
        status.classList.toggle('sd-error', isError);
    }

    function userFacingError(error, notFoundMessage = 'Ce contenu n’est pas disponible pour le moment.') {
        if (error?.status === 401) {
            return 'Connectez-vous à votre compte pour accéder à votre espace étudiant.';
        }
        if (error?.status === 404) {
            return notFoundMessage;
        }
        if (error?.status === 413) {
            return 'Le fichier dépasse la limite autorisée de 20 Mo.';
        }
        if (error?.status >= 500 || !Number.isInteger(error?.status)) {
            return 'Connexion momentanément indisponible. Réessayez.';
        }
        const message = String(error.message || '');
        if (!message || /failed to fetch|https?:\/\/|http\s*\d{3}|stack|trace|route|endpoint|mongodb|render/i.test(message)) {
            return 'Une erreur est survenue. Vérifiez les informations et réessayez.';
        }
        return message;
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

    function renderCertificates() {
        const authorized = courseAccessIds();
        const statuses = new Map((Array.isArray(dashboard?.certificateProgress) ? dashboard.certificateProgress : [])
            .map((item) => [item.courseId, item]));
        const accessibleCourses = courses.filter((course) => authorized.has(course.id));
        if (!accessibleCourses.length) {
            return '<p class="sd-empty">Les critères de certification apparaîtront ici pour les formations accessibles.</p>';
        }
        return accessibleCourses.map((course) => {
            const state = statuses.get(course.id);
            const requirementLabels = [
                ['paymentConfirmed', 'Paiement confirmé'],
                ['resultValidated', 'Bulletin validé'],
                ['modulesPassed', 'Notes de 7/10 ou plus']
            ];
            const progress = Number.isFinite(state?.progress) ? state.progress : 0;
            const requirements = requirementLabels.map(([key, label]) =>
                `<li class="${state?.requirements?.[key] ? 'is-complete' : ''}">${icon(state?.requirements?.[key] ? 'check' : 'lock')}${label}</li>`
            ).join('');
            return `<article class="sd-card sd-certificate-card">
                <div class="sd-card-row">
                    <span class="sd-card-icon">${icon('certificate')}</span>
                    <div class="sd-card-copy">
                        <h3>${escapeHtml(course.name)}</h3>
                        <p>${progress}% des critères de délivrance sont remplis</p>
                    </div>
                </div>
                <div class="sd-progress" role="progressbar" aria-label="Critères du certificat pour ${escapeHtml(course.name)}" aria-valuenow="${progress}" aria-valuemin="0" aria-valuemax="100">
                    <span style="width:${progress}%"></span>
                </div>
                <ul class="sd-certificate-requirements">${requirements}</ul>
            </article>`;
        }).join('');
    }

    function renderDiplomas() {
        const certificates = Array.isArray(dashboard?.certificates) ? dashboard.certificates : [];
        if (!certificates.length) {
            return '<p class="sd-empty">Aucun diplôme n’a encore été délivré à votre compte.</p>';
        }
        const courseNames = new Map(courses.map((course) => [course.id, course.name]));
        return certificates.map((certificate) => {
            const date = certificate.issuedAt && Number.isFinite(new Date(certificate.issuedAt).getTime())
                ? new Intl.DateTimeFormat('fr-FR', { dateStyle: 'medium' }).format(new Date(certificate.issuedAt))
                : '';
            return `<article class="sd-card sd-card-row sd-diploma-card">
                <span class="sd-card-icon">${icon('certificate')}</span>
                <div class="sd-card-copy">
                    <h3>${escapeHtml(courseNames.get(certificate.courseId) || 'Diplôme')}</h3>
                    <p>${date ? `Délivré le ${escapeHtml(date)}` : 'Diplôme délivré'}</p>
                    <p>Numéro : ${escapeHtml(certificate.certificateNumber || '—')}</p>
                </div>
                ${certificate.id ? `<button class="sd-button sd-secondary" type="button" data-sd-certificate="${escapeHtml(certificate.id)}">${icon('download')}Télécharger</button>` : ''}
            </article>`;
        }).join('');
    }

    function renderCourses() {
        const authorized = courseAccessIds();
        const unlockedVideos = new Set(dashboard?.progress?.unlockedVideoIds || []);
        const completedVideos = new Set(dashboard?.progress?.completedVideoIds || []);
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
            const quiz = (quizDashboard?.quizzes || []).find((item) => item.courseId === course.id);
            const quizAction = quiz?.canStart
                ? `<a class="sd-button sd-secondary" href="Quiz.html?formation=${encodeURIComponent(course.quiz)}">${icon('quiz')}Quiz</a>`
                : `<span class="sd-chip">${icon('lock')}${quizDashboardUnavailable ? 'Quiz indisponible' : quiz?.authorized === false ? 'Quiz bloqué' : quiz?.available === false ? 'Bientôt' : 'Vérification…'}</span>`;
            return `<article class="sd-card sd-course-card">
                <div class="sd-card-row">
                    <span class="sd-card-icon">${icon('book')}</span>
                    <div class="sd-card-copy">
                        <h3>${escapeHtml(course.name)}</h3>
                        <p>${escapeHtml(course.description)} · ${completedCount}/${lessonCount} leçon${lessonCount === 1 ? '' : 's'} terminée${lessonCount === 1 ? '' : 's'}</p>
                    </div>
                    <span class="sd-chip sd-active">${hasUnlockedLesson ? 'En cours' : 'Accès actif'}</span>
                </div>
                <div class="sd-progress" role="progressbar" aria-label="Progression de ${escapeHtml(course.name)}" aria-valuenow="${progress}" aria-valuemin="0" aria-valuemax="100">
                    <span style="width:${progress}%"></span>
                </div>
                <div class="sd-actions">
                    ${hasUnlockedLesson ? `<button class="sd-button" type="button" data-sd-continue="${escapeHtml(course.id)}">${icon('play')}Continuer</button>` : '<span class="sd-chip">Code à vérifier</span>'}
                    <button class="sd-button sd-secondary" type="button" data-sd-tab-switch="documents">${icon('file')}Documents</button>
                    <button class="sd-button sd-secondary" type="button" data-sd-tab-switch="homework">${icon('task')}Devoir</button>
                    ${quizAction}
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
        const submittedTaskIds = new Set((dashboard.assignments || []).map((assignment) => assignment.taskId).filter(Boolean));
        const taskCards = tasks.map((task) => {
            const course = courses.find((item) => item.id === task.courseId);
            if (!course || !authorized.has(course.id)) return '';
            const submitted = submittedTaskIds.has(task.id);
            return `<article class="sd-card sd-homework-card">
                <div class="sd-card-row">
                    <span class="sd-card-icon">${icon('task')}</span>
                    <div class="sd-card-copy">
                        <h3>${escapeHtml(task.title)}</h3>
                        <p>${escapeHtml(course.name)} · À rendre avant le ${escapeHtml(formatDeadline(task.dueAt))}</p>
                        <p>${escapeHtml(task.instructions || '')}</p>
                    </div>
                    <span class="sd-chip ${submitted ? 'sd-active' : 'sd-due-badge'}">${submitted ? 'Remis' : 'À rendre'}</span>
                </div>
                ${renderAssignmentForm(course, task)}
            </article>`;
        }).join('');
        const assignmentItems = (dashboard.assignments || []).map((assignment) =>
            `<article class="sd-card sd-card-row">
                <span class="sd-card-icon">${icon('file')}</span>
                <div class="sd-card-copy">
                    <h3>${escapeHtml(assignment.fileName)}</h3>
                    <p>${escapeHtml(assignment.taskTitle || courses.find((course) => course.id === assignment.courseId)?.name || assignment.courseId)} · Déposé le ${escapeHtml(formatDeadline(assignment.createdAt))}</p>
                    <p class="sd-deadline">Échéance : ${escapeHtml(formatDeadline(assignment.dueAt))}</p>
                </div>
                <button class="sd-button sd-secondary" type="button" data-sd-assignment="${escapeHtml(assignment.id)}" data-sd-filename="${escapeHtml(assignment.fileName)}">${icon('download')}Télécharger</button>
            </article>`
        ).join('');
        const coursesWithoutTasks = accessibleCourses
            .filter((course) => !tasks.some((task) => task.courseId === course.id))
            .map((course) => `<article class="sd-card sd-homework-card">
                <div class="sd-card-row"><span class="sd-card-icon">${icon('task')}</span><div class="sd-card-copy"><h3>${escapeHtml(course.name)}</h3><p>Aucun devoir planifié pour le moment.</p></div></div>
                ${renderAssignmentForm(course)}
            </article>`).join('');
        const emptyTasks = !tasks.length ? '<p class="sd-empty">Aucun devoir planifié pour le moment.</p>' : '';
        return `${emptyTasks}${taskCards}${coursesWithoutTasks}${assignmentItems}${renderLiveCard()}`;
    }

    function renderAssignmentForm(course, task = null) {
        return `<form class="sd-assignment-form" data-sd-upload="${escapeHtml(course.id)}" ${task ? `data-sd-task-id="${escapeHtml(task.id)}"` : ''}>
            <label class="sd-file-drop">
                ${icon('upload')}
                <span class="sd-file-name">Déposer ou choisir un fichier</span>
                <input class="sd-file-input" type="file" name="file" accept=".pdf,.doc,.docx,.xls,.xlsx,.zip,.jpg,.jpeg,.png,.mp4" required>
            </label>
            <div class="sd-assignment-footer">
                <span>PDF, Word, Excel, ZIP, image ou MP4 · 20 Mo maximum</span>
                <button class="sd-button" type="submit">${icon('upload')}Envoyer</button>
            </div>
        </form>`;
    }

    function renderDocuments() {
        const authorized = courseAccessIds();
        const documents = new Map((Array.isArray(dashboard.documents) ? dashboard.documents : [])
            .map((document) => [document.courseId, document]));
        return courses.map((course) => {
            const document = documents.get(course.id);
            const canDownload = authorized.has(course.id) && document?.available;
            const status = !authorized.has(course.id)
                ? `<span class="sd-chip">${icon('lock')}Bloqué</span>`
                : canDownload
                    ? `<button class="sd-button sd-secondary" type="button" data-sd-document="${escapeHtml(course.id)}">${icon('download')}Télécharger</button>`
                    : '<span class="sd-chip">Indisponible</span>';
            const size = document?.size ? ` · ${escapeHtml(formatFileSize(document.size))}` : '';
            return `<article class="sd-card sd-card-row sd-document-card">
                <span class="sd-card-icon">${icon('file')}</span>
                <div class="sd-card-copy">
                    <h3>${escapeHtml(document?.fileName || `Document ${course.name}`)}</h3>
                    <p>${escapeHtml(course.name)}${document?.available ? ` · PDF${size}` : ''}</p>
                </div>
                ${status}
            </article>`;
        }).join('');
    }

    function renderQuizzes() {
        const quizStates = new Map((Array.isArray(quizDashboard?.quizzes) ? quizDashboard.quizzes : [])
            .map((quiz) => [quiz.courseId, quiz]));
        return courses.map((course) => {
            const quiz = quizStates.get(course.id);
            const allowed = Boolean(quiz?.authorized && quiz?.canStart);
            let state;
            let action;
            if (quizDashboardUnavailable) {
                state = 'État du quiz momentanément indisponible.';
                action = '<span class="sd-chip">Indisponible</span>';
            } else if (quiz?.result) {
                state = `${quiz.result.passed ? 'Terminé · réussi' : 'Terminé · à améliorer'} · ${quiz.result.score}/${quiz.result.total} (${quiz.result.percentage} %)`;
                action = allowed
                    ? `<a class="sd-button" href="Quiz.html?formation=${encodeURIComponent(course.quiz)}">${icon('play')}Repasser le quiz</a>`
                    : `<span class="sd-chip">${icon('lock')}Bloqué</span>`;
            } else if (quiz?.authorized && quiz.available) {
                state = 'À passer';
                action = `<a class="sd-button" href="Quiz.html?formation=${encodeURIComponent(course.quiz)}">${icon('play')}Passer le quiz</a>`;
            } else if (quiz?.authorized) {
                state = 'Quiz bientôt disponible';
                action = '<span class="sd-chip">En préparation</span>';
            } else if (quizDashboard) {
                state = 'Formation verrouillée';
                action = `<span class="sd-chip">${icon('lock')}Bloqué</span>`;
            } else {
                state = 'Vérification de l’accès…';
                action = '<span class="sd-chip">Vérification…</span>';
            }
            return `<article class="sd-card sd-card-row sd-quiz-card">
                <span class="sd-card-icon">${icon('quiz')}</span>
                <div class="sd-card-copy"><h3>Quiz ${escapeHtml(course.name)}</h3><p>${escapeHtml(state)}</p></div>
                ${action}
            </article>`;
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
            certificates: renderCertificates,
            diplomas: renderDiplomas
        };
        panel.innerHTML = views[activeTab]();
    }

    async function loadQuizDashboard() {
        const tokenHeaders = authHeaders();
        if (!tokenHeaders.Authorization) {
            quizDashboard = null;
            quizDashboardUnavailable = true;
            if (dashboard) render();
            return;
        }
        try {
            const response = await fetch(`${quizApiBase}/api/quiz/dashboard`, {
                credentials: 'include',
                headers: { Accept: 'application/json', ...tokenHeaders }
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok || !data.success || !Array.isArray(data.quizzes)) {
                const error = new Error(data.message || '');
                error.status = response.status;
                throw error;
            }
            quizDashboard = data;
            quizDashboardUnavailable = false;
        } catch (error) {
            quizDashboard = null;
            quizDashboardUnavailable = true;
        }
        if (dashboard) render();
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
            console.error('Student live session request failed:', error);
            if (requestId !== liveSessionRequestId) return;
            upcomingLiveSession = null;
            liveSessionLoadState = 'error';
        }
        if (dashboard) render();
    }

    async function loadDashboard() {
        setStatus('Chargement de votre espace…');
        liveSessionRequestId += 1;
        upcomingLiveSession = null;
        liveSessionLoadState = 'loading';
        try {
            dashboard = await apiRequest('/student/dashboard');
            const serverName = dashboard.student?.name;
            const displayName = typeof serverName === 'string' && serverName.trim()
                ? serverName.trim()
                : 'Compte étudiant';
            title.textContent = displayName;
            avatar.textContent = displayName === 'Compte étudiant'
                ? 'É'
                : Array.from(displayName)[0].toLocaleUpperCase();
            render();
            setStatus('');
            loadUpcomingLiveSession();
            loadQuizDashboard();
        } catch (error) {
            dashboard = null;
            title.textContent = 'Compte étudiant';
            avatar.textContent = 'É';
            quizDashboard = null;
            quizDashboardUnavailable = true;
            render();
            const message = userFacingError(error);
            const emptyMessage = panel.querySelector('.sd-empty');
            if (emptyMessage) emptyMessage.textContent = message;
            setStatus('');
        }
    }

    function openDrawer() {
        previousFocus = document.activeElement;
        document.body.classList.add('sd-open');
        drawer.setAttribute('aria-hidden', 'false');
        openButton.setAttribute('aria-expanded', 'true');
        closeButton.focus({ preventScroll: true });
        loadDashboard();
    }

    window.addEventListener('focus', () => {
        if (document.body.classList.contains('sd-open')) loadDashboard();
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
        document.querySelector('meta[name="theme-color"]')?.setAttribute('content', isDark ? '#000641' : '#f5f5f5');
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
            await loadDashboard();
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
        if (!allowedExtensions.has(extension)) return 'Type de fichier non autorisé.';
        if (file.size > maxFileSize) return 'Le fichier dépasse la limite de 20 Mo.';
        if (file.size < 1) return 'Le fichier est vide.';
        return '';
    }

    async function submitHomework(form) {
        const file = form.querySelector('input[type="file"]').files[0];
        const validationError = validateFile(file);
        if (validationError) {
            setStatus(validationError, true);
            return;
        }
        const body = new FormData();
        body.append('courseId', form.dataset.sdUpload);
        const taskId = form.dataset.sdTaskId;
        if (taskId) body.append('taskId', taskId);
        body.append('file', file, file.name);
        setBusy(form, true);
        setStatus('Envoi du devoir au serveur…');
        try {
            await apiRequest('/student/assignments', { method: 'POST', body });
            await loadDashboard();
            activeTab = 'homework';
            render();
            setStatus('Le devoir a été enregistré.');
        } catch (error) {
            setStatus(userFacingError(error), true);
        } finally {
            setBusy(form, false);
        }
    }

    openButton.addEventListener('click', openDrawer);
    closeButton.addEventListener('click', closeDrawer);
    scrim.addEventListener('click', closeDrawer);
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
        activeTab = tab.dataset.sdTab;
        render();
        setStatus('');
    });
    panel.addEventListener('click', async (event) => {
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
            activeTab = tabSwitch.dataset.sdTabSwitch;
            render();
            setStatus('');
            tabsElement.querySelector(`[data-sd-tab="${activeTab}"]`)?.focus();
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
        const documentButton = event.target.closest('[data-sd-document]');
        if (documentButton) {
            const course = courses.find((item) => item.id === documentButton.dataset.sdDocument);
            if (!course) return;
            documentButton.disabled = true;
            setStatus('Téléchargement du document…');
            try {
                const documentInfo = (dashboard?.documents || []).find((item) => item.courseId === course.id);
                await downloadFile(`/student/documents/${encodeURIComponent(course.id)}`, documentInfo?.fileName || `Document-${course.id}.pdf`);
                setStatus('');
            } catch (error) {
                setStatus(userFacingError(error, 'Ce document n’est pas disponible pour le moment.'), true);
            } finally {
                documentButton.disabled = false;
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
                setStatus(userFacingError(error), true);
            } finally {
                certificateButton.disabled = false;
            }
        }
    });
    panel.addEventListener('change', (event) => {
        const input = event.target.closest('.sd-file-input');
        if (!input || !input.files[0]) return;
        const validationError = validateFile(input.files[0]);
        if (validationError) {
            input.value = '';
            setStatus(validationError, true);
        } else {
            const fileName = input.closest('.sd-file-drop')?.querySelector('.sd-file-name');
            if (fileName) fileName.textContent = input.files[0].name;
            setStatus('');
        }
    });
    panel.addEventListener('submit', (event) => {
        const unlockForm = event.target.closest('[data-sd-unlock]');
        const homeworkForm = event.target.closest('[data-sd-upload]');
        if (!unlockForm && !homeworkForm) return;
        event.preventDefault();
        if (unlockForm) submitUnlock(unlockForm);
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

    let theme = 'light';
    try {
        theme = localStorage.getItem('ca_student_dashboard_theme')
            || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    } catch (error) {
        console.warn('Le thème du panneau étudiant ne peut pas être lu.', error);
    }
    setTheme(theme);
    renderTabs();
})();
