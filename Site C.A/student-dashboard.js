(() => {
    'use strict';

    const apiBase = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
        ? 'http://localhost:5000/api'
        : 'https://site-competence-academy-backend.onrender.com/api';
    const courses = [
        { id: 'bureautique', name: 'Informatique Bureautique', videoIds: ['bureautique-word'], quiz: 'informatique', doc: 'Guide Word.pdf' },
        { id: 'photographie', name: 'Photographie', videoIds: ['photographie-manuel'], quiz: 'photographie', doc: 'Triangle_Exposition.pdf' },
        { id: 'design', name: 'Design Graphic', videoIds: ['design-logo'], quiz: 'infographie', doc: 'Guide_Vecteurs.pdf' },
        { id: 'videographie', name: 'Vidéographie', videoIds: ['videographie-cadrage'], quiz: 'videographie', doc: 'Mouvements_Camera.pdf' },
        { id: 'montage', name: 'Montage Vidéo', videoIds: ['montage-rythmique'], quiz: 'montage', doc: 'Raccourcis_Premiere.pdf' },
        { id: 'quickbooks', name: 'QuickBooks', videoIds: ['quickbooks-introduction'], quiz: 'quickbooks', doc: 'Guide QuickBooks.pdf' },
        { id: 'surveillance', name: 'Caméra de surveillance', videoIds: ['surveillance-installation'], quiz: 'surveillance', doc: 'Guide_Camera.pdf' }
    ];
    const tabs = [
        ['courses', 'book', 'Mes cours'],
        ['homework', 'task', 'Devoirs'],
        ['documents', 'file', 'Documents'],
        ['quizzes', 'quiz', 'Quiz'],
        ['certificates', 'certificate', 'Certificats']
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
    let previousFocus = null;

    const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    }[character]));

    const icon = (name) => `<svg class="sd-icon" aria-hidden="true"><use href="#sd-i-${name}"></use></svg>`;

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
            const error = new Error(data.message || `Le serveur a répondu avec l’erreur HTTP ${response.status}.`);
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
            const error = new Error(data.message || `Le téléchargement a échoué (HTTP ${response.status}).`);
            error.status = response.status;
            throw error;
        }
        const blob = await response.blob();
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = fileName;
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
    }

    function setStatus(message, isError = false) {
        status.textContent = message;
        status.classList.toggle('sd-error', isError);
    }

    function userFacingError(error) {
        if (error?.status === 401) {
            return 'Connectez-vous à votre compte pour accéder à votre espace étudiant.';
        }
        if (!Number.isInteger(error?.status)) {
            return 'Connexion momentanément indisponible. Réessayez.';
        }
        return error.message || 'Une erreur est survenue. Réessayez.';
    }

    function courseAccessIds() {
        return new Set((dashboard?.courses || []).map((course) => course.id));
    }

    function percentFor(course) {
        const completed = new Set(dashboard?.progress?.completedVideoIds || []);
        return Math.round(course.videoIds.filter((videoId) => completed.has(videoId)).length / course.videoIds.length * 100);
    }

    function formatDeadline(value) {
        const date = value ? new Date(value) : null;
        return date && Number.isFinite(date.getTime())
            ? date.toLocaleDateString('fr-FR')
            : 'non communiquée';
    }

    function resumeCourse() {
        const authorized = courseAccessIds();
        const unlocked = new Set(dashboard?.progress?.unlockedVideoIds || []);
        const completed = new Set(dashboard?.progress?.completedVideoIds || []);
        return courses.find((course) => authorized.has(course.id)
            && course.videoIds.some((videoId) => unlocked.has(videoId) && !completed.has(videoId)))
            || courses.find((course) => authorized.has(course.id)
                && course.videoIds.some((videoId) => completed.has(videoId)))
            || courses.find((course) => authorized.has(course.id))
            || null;
    }

    function renderResume() {
        const course = dashboard && resumeCourse();
        const progress = course ? percentFor(course) : 0;
        resumeTitle.textContent = course ? course.name : 'Aucune formation accessible';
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
        metricAverage.textContent = Number.isFinite(metrics.average) && metrics.average >= 0 && metrics.average <= 100
            ? `${metrics.average} %`
            : '—';
    }

    function renderTabs() {
        tabsElement.innerHTML = tabs.map(([key, symbol, label]) =>
            `<button class="sd-tab" type="button" role="tab" aria-selected="${key === activeTab}" data-sd-tab="${key}">${icon(symbol)}${label}</button>`
        ).join('');
    }

    function renderCertificates() {
        const authorized = courseAccessIds();
        const accessibleCourses = courses.filter((course) => authorized.has(course.id));
        if (!accessibleCourses.length) {
            return '<p class="sd-empty">Aucune progression de formation n’est associée à votre compte.</p>';
        }
        return `<p class="sd-credential">Progression confirmée par le serveur. La délivrance d’un certificat officiel n’est pas gérée par cet espace.</p>`
            + accessibleCourses.map((course) => {
                const progress = percentFor(course);
                return `<article class="sd-card">
                    <div class="sd-card-row">
                        <span class="sd-card-icon">${icon('certificate')}</span>
                        <div class="sd-card-copy">
                            <h3>${escapeHtml(course.name)}</h3>
                            <p>${progress === 100 ? 'Toutes les leçons suivies sont marquées terminées.' : `${progress}% des leçons suivies marquées terminées.`}</p>
                        </div>
                        <span class="sd-chip ${progress === 100 ? 'sd-active' : ''}">${progress === 100 ? 'Leçons terminées' : 'En cours'}</span>
                    </div>
                    <div class="sd-progress" role="progressbar" aria-valuenow="${progress}" aria-valuemin="0" aria-valuemax="100">
                        <span style="width:${progress}%"></span>
                    </div>
                    <p class="sd-certificate-note">Cette progression n’équivaut pas à une validation de certificat.</p>
                </article>`;
            }).join('');
    }

    function renderCourses() {
        const authorized = courseAccessIds();
        return courses.map((course) => {
            const hasAccess = authorized.has(course.id);
            const progress = percentFor(course);
            const unlockedVideos = new Set(dashboard?.progress?.unlockedVideoIds || []);
            const hasUnlockedLesson = course.videoIds.some((videoId) => unlockedVideos.has(videoId));
            const unlockForm = hasAccess && !hasUnlockedLesson
                ? `<form class="sd-unlock-form" data-sd-unlock="${course.id}">
                    <input type="password" name="accessCode" maxlength="128" autocomplete="off" placeholder="Code d’accès" aria-label="Code d’accès pour ${escapeHtml(course.name)}" required>
                    <button class="sd-button" type="submit">${icon('lock')}Vérifier</button>
                </form>`
                : '';
            const continueButton = hasAccess && hasUnlockedLesson
                ? `<button class="sd-button sd-secondary" type="button" data-sd-continue="${course.id}">${icon('play')}Continuer</button>`
                : '';
            return `<article class="sd-card">
                <div class="sd-card-row">
                    <span class="sd-card-icon">${icon('book')}</span>
                    <div class="sd-card-copy">
                        <h3>${escapeHtml(course.name)}</h3>
                        <p>${hasAccess ? 'Accès confirmé par le serveur' : 'Aucun accès actif pour ce compte'}</p>
                    </div>
                    <span class="sd-chip ${hasAccess ? 'sd-active' : ''}">${hasAccess ? 'Actif' : 'Verrouillé'}</span>
                </div>
                <div class="sd-progress" role="progressbar" aria-valuenow="${progress}" aria-valuemin="0" aria-valuemax="100">
                    <span style="width:${progress}%"></span>
                </div>
                <p class="sd-card-copy">${progress}% de progression enregistrée par le serveur</p>
                ${unlockForm}${continueButton}
            </article>`;
        }).join('');
    }

    function renderHomework() {
        const authorized = courseAccessIds();
        const accessibleCourses = courses.filter((course) => authorized.has(course.id));
        if (!accessibleCourses.length) {
            return '<p class="sd-empty">Aucune formation accessible n’est associée à votre compte.</p>';
        }
        const assignmentItems = (dashboard.assignments || []).map((assignment) =>
            `<article class="sd-card sd-card-row">
                <span class="sd-card-icon">${icon('file')}</span>
                <div class="sd-card-copy">
                    <h3>${escapeHtml(assignment.fileName)}</h3>
                    <p>${escapeHtml(courses.find((course) => course.id === assignment.courseId)?.name || assignment.courseId)} · Déposé le ${escapeHtml(new Date(assignment.createdAt).toLocaleDateString('fr-FR'))}</p>
                    <p class="sd-deadline">Date limite : ${escapeHtml(formatDeadline(assignment.dueAt || dashboard.deadlines?.[assignment.courseId]))}</p>
                </div>
                <button class="sd-button sd-secondary" type="button" data-sd-assignment="${escapeHtml(assignment.id)}" data-sd-filename="${escapeHtml(assignment.fileName)}">${icon('download')}Télécharger</button>
            </article>`
        ).join('');
        const forms = accessibleCourses.map((course) =>
            `<form class="sd-card" data-sd-upload="${course.id}">
                <div class="sd-card-row">
                    <span class="sd-card-icon">${icon('task')}</span>
                    <div class="sd-card-copy">
                        <h3>${escapeHtml(course.name)}</h3>
                        <p>Date limite : ${escapeHtml(formatDeadline(dashboard.deadlines?.[course.id]))}</p>
                        <p>PDF, Word, Excel, ZIP, image ou MP4 · 20 Mo maximum</p>
                    </div>
                </div>
                <input class="sd-file-input" type="file" name="file" accept=".pdf,.doc,.docx,.xls,.xlsx,.zip,.jpg,.jpeg,.png,.mp4" required>
                <div class="sd-actions"><button class="sd-button" type="submit">${icon('upload')}Envoyer le devoir</button></div>
            </form>`
        ).join('');
        return `${assignmentItems}${forms}`;
    }

    function renderDocuments() {
        const authorized = courseAccessIds();
        const accessibleCourses = courses.filter((course) => authorized.has(course.id));
        if (!accessibleCourses.length) {
            return '<p class="sd-empty">Aucun document : votre compte n’a pas d’accès actif aux formations.</p>';
        }
        return accessibleCourses.map((course) =>
            `<article class="sd-card sd-card-row">
                <span class="sd-card-icon">${icon('file')}</span>
                <div class="sd-card-copy"><h3>${escapeHtml(course.doc)}</h3><p>${escapeHtml(course.name)} · accès vérifié au téléchargement</p></div>
                <button class="sd-button sd-secondary" type="button" data-sd-document="${course.id}">${icon('download')}Télécharger</button>
            </article>`
        ).join('');
    }

    function renderQuizzes() {
        const authorized = courseAccessIds();
        return courses.map((course) =>
            `<article class="sd-card sd-card-row">
                <span class="sd-card-icon">${icon('quiz')}</span>
                <div class="sd-card-copy"><h3>Quiz · ${escapeHtml(course.name)}</h3><p>${authorized.has(course.id) ? 'Formation vérifiée par le serveur' : 'Accès requis'}</p></div>
                ${authorized.has(course.id)
                    ? `<a class="sd-button" href="Quiz.html?formation=${encodeURIComponent(course.quiz)}">${icon('play')}Commencer</a>`
                    : `<span class="sd-chip">${icon('lock')}Bloqué</span>`}
            </article>`
        ).join('');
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
            certificates: renderCertificates
        };
        panel.innerHTML = views[activeTab]();
    }

    async function loadDashboard() {
        setStatus('Chargement de votre espace…');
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
        } catch (error) {
            dashboard = null;
            render();
            const message = error?.status === 401
                ? 'Connectez-vous à votre compte pour accéder à votre espace étudiant.'
                : 'Connexion momentanément indisponible. Réessayez.';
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

    function closeDrawer() {
        document.body.classList.remove('sd-open');
        drawer.setAttribute('aria-hidden', 'true');
        openButton.setAttribute('aria-expanded', 'false');
        if (previousFocus && typeof previousFocus.focus === 'function') previousFocus.focus({ preventScroll: true });
    }

    function setTheme(theme) {
        const normalizedTheme = theme === 'dark' ? 'dark' : 'light';
        document.body.dataset.courseTheme = normalizedTheme;
        drawer.dataset.theme = theme;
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
        const course = courses.find((item) => item.id === form.dataset.sdUnlock);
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
                await downloadFile(`/student/documents/${encodeURIComponent(course.id)}`, course.doc);
                setStatus('');
            } catch (error) {
                setStatus(userFacingError(error), true);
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
            const focusable = Array.from(drawer.querySelectorAll('button:not(:disabled), a[href], input:not(:disabled)'))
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
