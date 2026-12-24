(() => {
  'use strict';

  const QUIZ_BACKEND_URL = window.COURSE_QUIZ_API_BASE_URL || (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
    ? 'http://localhost:5100'
    : 'https://quiz.competenceacademyht.com');
  const ACCOUNT_API_URL = window.COURSE_API_BASE_URL || (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
    ? 'http://localhost:5000/api'
    : 'https://api.competenceacademyht.com/api');
  const QUESTION_SECONDS = 25;
  const SINGLE_SESSION_MESSAGE = 'Vous êtes déjà connecté sur un autre appareil.';
  let singleSessionRedirectStarted = false;
  const state = {
    quizId: '',
    question: null,
    index: 0,
    total: 0,
    score: 0,
    answers: [],
    selected: false,
    pendingAnswer: undefined,
    timerId: null,
    remainingSeconds: QUESTION_SECONDS
  };
  let certificateNameEdited = false;
  const formationNames = {
    informatique: 'Informatique Bureautique',
    infographie: 'Infographie créative',
    photographie: 'Photographie',
    videographie: 'Vidéographie',
    montage: 'Montage Vidéo',
    quickbooks: 'QuickBooks',
    surveillance: 'Surveillance'
  };
  const $ = (id) => document.getElementById(id);
  const screens = [$('startScreen'), $('quizScreen'), $('resultScreen')];
  const requestedFormation = new URLSearchParams(window.location.search).get('formation');
  let quizExitLogoutStarted = false;

  function showScreen(active) {
    screens.forEach((screen) => { screen.hidden = screen !== active; });
  }

  function handleSingleSessionConflict(data) {
    if (data?.message !== SINGLE_SESSION_MESSAGE || singleSessionRedirectStarted) return false;
    singleSessionRedirectStarted = true;
    localStorage.removeItem('ca_token');
    localStorage.removeItem('competence_academy_user');
    sessionStorage.removeItem('ca_token');
    sessionStorage.removeItem('competence_academy_user');
    sessionStorage.removeItem('ca_access_challenge_id');
    window.alert(SINGLE_SESSION_MESSAGE);
    window.location.replace(new URL('Login.html', window.location.href).href);
    return true;
  }

  function stopQuestionTimer() {
    if (state.timerId !== null) {
      window.clearInterval(state.timerId);
      state.timerId = null;
    }
  }

  function logoutQuizSessionOnExit() {
    if (quizExitLogoutStarted || !state.quizId || $('quizScreen').hidden) return;
    quizExitLogoutStarted = true;
    let token = window.caStudentAccessToken || '';
    try {
      token = token || localStorage.getItem('ca_token') || sessionStorage.getItem('ca_token') || '';
    } catch (error) {
      console.warn('Le jeton de session du quiz ne peut pas être lu.', error);
    }
    stopQuestionTimer();
    state.quizId = '';
    state.question = null;
    try {
      localStorage.removeItem('ca_token');
      localStorage.removeItem('competence_academy_user');
      localStorage.removeItem('user');
      sessionStorage.removeItem('ca_token');
      sessionStorage.removeItem('competence_academy_user');
      sessionStorage.removeItem('user');
      sessionStorage.removeItem('ca_access_challenge_id');
    } catch (error) {
      console.warn('La session du quiz ne peut pas être effacée localement.', error);
    }
    try {
      const request = fetch(`${ACCOUNT_API_URL}/auth/logout`, {
        method: 'POST',
        credentials: 'include',
        keepalive: true,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          ...(token && token !== 'undefined' ? { Authorization: `Bearer ${token}` } : {})
        }
      });
      request.then((response) => {
        if (!response.ok) console.error('La déconnexion du quiz a échoué:', response.status);
      }).catch((error) => {
        console.error('La fermeture de session du quiz a échoué:', error);
      });
    } catch (error) {
      console.error('La fermeture de session du quiz a échoué:', error);
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      logoutQuizSessionOnExit();
    } else if (quizExitLogoutStarted) {
      window.location.replace(new URL('Login.html', window.location.href).href);
    }
  });
  window.addEventListener('pagehide', logoutQuizSessionOnExit);
  window.addEventListener('pageshow', (event) => {
    if (event.persisted && quizExitLogoutStarted) {
      window.location.replace(new URL('Login.html', window.location.href).href);
    }
  });

  function updateTimerDisplay() {
    const timer = $('questionTimer');
    $('timerValue').textContent = state.remainingSeconds;
    timer.style.setProperty('--timer-progress', `${(state.remainingSeconds / QUESTION_SECONDS) * 100}%`);
    timer.classList.toggle('is-low', state.remainingSeconds <= 5);
    timer.setAttribute('aria-label', `${state.remainingSeconds} secondes restantes`);
  }

  function startQuestionTimer(seconds = QUESTION_SECONDS) {
    stopQuestionTimer();
    state.remainingSeconds = seconds;
    updateTimerDisplay();
    state.timerId = window.setInterval(() => {
      state.remainingSeconds -= 1;
      updateTimerDisplay();
      if (state.remainingSeconds <= 0) expireQuestion();
    }, 1000);
  }

  async function quizApiRequest(path, body) {
    let response;
    try {
      const token = window.caStudentAccessToken
        || localStorage.getItem('ca_token')
        || sessionStorage.getItem('ca_token');
      response = await fetch(`${QUIZ_BACKEND_URL}${path}`, {
        method: 'POST',
        credentials: 'omit',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          ...(token && token !== 'undefined' ? { Authorization: `Bearer ${token}` } : {})
        },
        body: JSON.stringify(body)
      });
    } catch (error) {
      const requestError = new Error('Quiz momentanément indisponible. Vérifiez votre connexion et réessayez.');
      requestError.cause = error;
      throw requestError;
    }
    let data = await response.json().catch(() => ({}));
    if (response.status === 401 && window.caRefreshStudentSession) {
      try {
        await window.caRefreshStudentSession(ACCOUNT_API_URL);
        const token = window.caStudentAccessToken
          || localStorage.getItem('ca_token')
          || sessionStorage.getItem('ca_token');
        response = await fetch(`${QUIZ_BACKEND_URL}${path}`, {
          method: 'POST',
          credentials: 'omit',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            ...(token && token !== 'undefined' ? { Authorization: `Bearer ${token}` } : {})
          },
          body: JSON.stringify(body)
        });
        data = await response.json().catch(() => ({}));
      } catch (error) {
        const requestError = new Error('Quiz momentanément indisponible. Vérifiez votre connexion et réessayez.');
        requestError.cause = error;
        throw requestError;
      }
    }
    if (!response.ok) {
      const error = new Error(data.message || '');
      error.status = response.status;
      throw error;
    }
    if (!data.success) {
      const error = new Error(data.message || '');
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function userFacingQuizError(error) {
    if (error?.status === 401) return 'Connectez-vous à votre compte pour accéder au quiz.';
    if (error?.status === 403) return 'Cette formation ne dispose pas d’un accès actif pour votre compte.';
    if (error?.status === 404) return 'Le quiz n’est pas disponible pour le moment.';
    if (error?.status === 410) return 'Cette session de quiz a expiré. Recommencez le quiz.';
    if (error?.status >= 500 || !Number.isInteger(error?.status)) {
      return 'Quiz momentanément indisponible. Vérifiez votre connexion et réessayez.';
    }
    const message = String(error?.message || '');
    if (!message || /failed to fetch|https?:\/\/|http\s*\d{3}|stack|trace|route|endpoint|mongodb|render/i.test(message)) {
      return 'La demande n’a pas pu être traitée. Réessayez.';
    }
    return message;
  }
  function renderQuestion(question) {
    stopQuestionTimer();
    state.question = question;
    state.index = question.index;
    state.total = question.total;
    state.selected = false;
    state.pendingAnswer = undefined;
    $('questionCounter').textContent = `Question ${String(state.index + 1).padStart(2, '0')} / ${String(state.total).padStart(2, '0')}`;
    $('scoreLabel').textContent = `Score : ${state.score}`;
    $('categoryLabel').textContent = question.category || 'Compétences numériques';
    $('questionText').textContent = question.question;
    $('progressBar').style.width = `${((state.index + 1) / state.total) * 100}%`;
    $('nextButton').disabled = true;
    $('nextButton').textContent = state.index === state.total - 1 ? 'Voir les résultats' : 'Question suivante';
    $('feedback').textContent = '';
    $('feedback').style.color = '';

    const list = $('optionsList');
    list.replaceChildren();
    question.options.forEach((option, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'option-button';
      button.textContent = option;
      button.addEventListener('click', () => selectOption(index));
      list.appendChild(button);
    });
    startQuestionTimer();
  }

  function selectOption(index) {
    if (state.selected) return;
    submitAnswer(index);
  }

  async function submitAnswer(selectedOption) {
    if (state.selected && state.pendingAnswer === undefined) return;
    state.selected = true;
    state.pendingAnswer = selectedOption;
    stopQuestionTimer();
    const buttons = [...$('optionsList').children];
    buttons.forEach((button) => { button.disabled = true; });
    $('nextButton').disabled = true;
    $('feedback').textContent = 'Enregistrement de votre réponse…';

    try {
      const result = await quizApiRequest('/api/quiz/answer', {
        quizId: state.quizId,
        questionIndex: state.index,
        selectedOption
      });
      const correct = result.correct;
      state.answers.push({
        question: state.question.question,
        category: result.category || state.question.category || '',
        chosen: result.chosen,
        correct,
        timedOut: result.timedOut
      });
      state.score = result.score;
      buttons.forEach((button, buttonIndex) => {
        if (buttonIndex === selectedOption) button.classList.add(correct ? 'correct' : 'incorrect', 'selected');
        if (buttonIndex === state.question.options.indexOf(result.correctOption)) button.classList.add('correct');
      });
      $('feedback').textContent = result.timedOut
        ? `Temps écoulé. La bonne réponse est : ${result.correctOption}. ${result.explanation || ''}`
        : correct
          ? `Bonne réponse ! ${result.explanation || ''}`
          : `Réponse incorrecte. La bonne réponse est : ${result.correctOption}. ${result.explanation || ''}`;
      $('feedback').style.color = correct ? 'var(--academy-blue)' : 'var(--academy-orange)';
      $('scoreLabel').textContent = `Score : ${state.score}`;
      state.pendingAnswer = undefined;
      $('nextButton').disabled = false;
    } catch (error) {
      console.error('Quiz answer could not be saved:', error);
      $('feedback').textContent = userFacingQuizError(error);
      $('feedback').style.color = 'var(--academy-orange)';
      $('nextButton').textContent = 'Réessayer';
      $('nextButton').disabled = false;
    }
  }

  async function continueQuiz() {
    if (state.pendingAnswer !== undefined) {
      await submitAnswer(state.pendingAnswer);
      return;
    }
    if (state.index === state.total - 1) {
      finish();
      return;
    }
    $('nextButton').disabled = true;
    try {
      const result = await quizApiRequest('/api/quiz/next', { quizId: state.quizId });
      state.score = result.score;
      renderQuestion(result.question);
    } catch (error) {
      console.error('Next quiz question could not be loaded:', error);
      $('errorMessage').textContent = userFacingQuizError(error);
      $('errorMessage').hidden = false;
      $('nextButton').disabled = false;
    }
  }

  async function expireQuestion() {
    if (state.selected) return;
    await submitAnswer(null);
  }

  async function finish() {
    stopQuestionTimer();
    $('nextButton').disabled = true;
    $('feedback').textContent = 'Enregistrement de votre résultat…';
    let result;
    try {
      const response = await quizApiRequest('/api/quiz/finish', { quizId: state.quizId });
      result = response.result;
    } catch (error) {
      console.error('Quiz result could not be saved:', error);
      $('feedback').textContent = userFacingQuizError(error);
      $('nextButton').textContent = 'Réessayer';
      $('nextButton').disabled = false;
      return;
    }
    state.score = result.score;
    const percent = result.percentage;
    const average = (result.score / result.total) * 10;
    const passed = result.passed;
    $('certificateStudentName').textContent = $('certificateNameInput').value.trim() || 'Étudiant';
    $('certificateFormation').textContent = formationNames[$('formationSelect').value] || $('formationSelect').value;
    $('certificateStatus').textContent = `STATUT : ${passed ? 'VALIDÉ' : 'NON VALIDÉ'}`;
    $('certificateStatus').classList.toggle('is-validated', passed);
    $('certificateProgressBar').style.width = '100%';
    $('certificateProgressText').textContent = '100% Complété';
    $('certificateAverage').textContent = average.toFixed(2);
    $('certificateMention').textContent = `Mention : ${average >= 8 ? 'Excellent' : average >= 7.5 ? 'Très bien' : average >= 7 ? 'Bien' : 'À renforcer'}`;
    const moduleRows = $('certificateModules');
    moduleRows.replaceChildren();
    (result.modules || []).slice().sort((first, second) => first.name.localeCompare(second.name, 'fr')).forEach((module) => {
      const grade = module.score;
      const row = document.createElement('tr');
      const title = document.createElement('td');
      title.textContent = module.name;
      const scoreCell = document.createElement('td');
      scoreCell.textContent = `${grade.toFixed(1)}/10`;
      scoreCell.className = 'certificate-module-score';
      const status = document.createElement('td');
      status.textContent = grade >= 7 ? 'Validé' : 'À renforcer';
      status.className = grade >= 7 ? 'certificate-module-passed' : 'certificate-module-needs-work';
      row.append(title, scoreCell, status);
      moduleRows.appendChild(row);
    });
    $('certificateNameError').hidden = true;
    showScreen($('resultScreen'));
  }

  function applyStudentProfile(user) {
    if (!user || typeof user !== 'object') return;
    const displayName = (user.nameOnCertificate || user.name || '').trim();
    if (displayName && !certificateNameEdited) {
      $('certificateNameInput').value = displayName;
      $('certificateStudentName').textContent = displayName;
      $('certificateNameHint').textContent = 'Nom de votre compte — modifiable avant le téléchargement.';
    }
    const registeredCourse = user.registeredCourse === 'bureautique' ? 'informatique'
      : user.registeredCourse === 'design' ? 'infographie'
        : user.registeredCourse;
    if (!requestedFormation && formationNames[registeredCourse]) {
      $('formationSelect').value = registeredCourse;
    }
  }

  async function loadStudentProfile() {
    try {
      const cachedProfile = localStorage.getItem('competence_academy_user');
      if (cachedProfile) applyStudentProfile(JSON.parse(cachedProfile));
    } catch (error) {
      console.error('Could not load the saved student profile:', error);
    }
    try {
      const token = window.caStudentAccessToken
        || localStorage.getItem('ca_token')
        || sessionStorage.getItem('ca_token');
      let response = await fetch(`${ACCOUNT_API_URL}/me`, {
        credentials: 'include',
        headers: token && token !== 'undefined' ? { Authorization: `Bearer ${token}` } : {}
      });
      if (response.status === 401 && window.caRefreshStudentSession) {
        try {
          await window.caRefreshStudentSession(ACCOUNT_API_URL);
          response = await fetch(`${ACCOUNT_API_URL}/me`, {
            credentials: 'include',
            headers: window.caStudentAccessToken
              ? { Authorization: `Bearer ${window.caStudentAccessToken}` }
              : token && token !== 'undefined'
                ? { Authorization: `Bearer ${token}` }
                : {}
          });
        } catch (error) {
          return;
        }
      }
      if (!response.ok) {
        if (response.status === 401) {
          const data = await response.json().catch(() => ({}));
          if (handleSingleSessionConflict(data)) return;
        }
        if (response.status !== 401) throw new Error(`Le profil étudiant a répondu avec l’erreur HTTP ${response.status}.`);
        return;
      }
      const data = await response.json();
      if (!data.success || !data.user) throw new Error('Le serveur n’a pas retourné le profil étudiant.');
      applyStudentProfile(data.user);
      try {
        localStorage.setItem('competence_academy_user', JSON.stringify(data.user));
      } catch (error) {
        console.error('Could not save the refreshed student profile:', error);
      }
    } catch (error) {
      console.error('Could not refresh the student profile for the quiz bulletin:', error);
    }
  }

  function setTheme(theme) {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('competence_academy_quiz_theme', theme);
    const dark = theme === 'dark';
    const icon = $('themeToggle').querySelector('i');
    icon.className = dark ? 'fa fa-sun-o' : 'fa fa-moon-o';
    $('themeToggle').setAttribute('aria-label', dark ? 'Activer le mode clair' : 'Activer le mode sombre');
  }

  $('startButton').addEventListener('click', async () => {
    $('errorMessage').hidden = true;
    $('startButton').disabled = true;
    try {
      const result = await quizApiRequest('/api/quiz/start', { formation: $('formationSelect').value });
      state.quizId = result.quizId;
      state.score = 0;
      state.answers = [];
      showScreen($('quizScreen'));
      $('errorMessage').hidden = true;
      renderQuestion(result.question);
    } catch (error) {
      console.error('Quiz could not start:', error);
      $('errorMessage').textContent = userFacingQuizError(error);
      $('errorMessage').hidden = false;
    } finally {
      $('startButton').disabled = false;
    }
  });

  $('nextButton').addEventListener('click', continueQuiz);
  $('restartButton').addEventListener('click', () => {
    stopQuestionTimer();
    state.quizId = '';
    state.question = null;
    showScreen($('startScreen'));
  });
  $('themeToggle').addEventListener('click', () => {
    setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  });
  $('downloadButton').addEventListener('click', () => {
    const studentName = $('certificateNameInput').value.trim();
    if (!studentName) {
      $('certificateNameError').hidden = false;
      $('certificateNameInput').focus();
      return;
    }
    if (typeof window.html2pdf !== 'function') {
      $('errorMessage').textContent = 'Le générateur du bulletin PDF est indisponible. Vérifiez votre connexion et réessayez.';
      $('errorMessage').hidden = false;
      return;
    }
    $('certificateStudentName').textContent = studentName;
    $('certificateNameError').hidden = true;
    $('downloadButton').disabled = true;
    try {
      const pdfGeneration = window.html2pdf()
        .set({
          margin: [8, 8, 8, 8],
          filename: `Bulletin_${studentName.replace(/[^\p{L}\p{N}]+/gu, '_')}.pdf`,
          image: { type: 'jpeg', quality: 0.98 },
          html2canvas: { scale: 2, useCORS: true, logging: false, scrollY: 0, scrollX: 0 },
          jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' },
          pagebreak: { mode: ['avoid-all', 'css'] }
        })
        .from($('certificateReport'))
        .save();
      Promise.resolve(pdfGeneration)
        .catch((error) => {
          console.error('Quiz bulletin PDF generation failed:', error);
          $('errorMessage').textContent = 'Le bulletin PDF n’a pas pu être généré. Réessayez ou utilisez la fonction Imprimer du navigateur.';
          $('errorMessage').hidden = false;
        })
        .finally(() => { $('downloadButton').disabled = false; });
    } catch (error) {
      console.error('Quiz bulletin PDF generation failed:', error);
      $('errorMessage').textContent = 'Le bulletin PDF n’a pas pu être généré. Réessayez ou utilisez la fonction Imprimer du navigateur.';
      $('errorMessage').hidden = false;
      $('downloadButton').disabled = false;
    }
  });

  $('certificateNameInput').addEventListener('input', () => {
    certificateNameEdited = true;
    $('certificateStudentName').textContent = $('certificateNameInput').value.trim() || 'Étudiant';
    $('certificateNameError').hidden = true;
  });
  loadStudentProfile();
  setTheme(localStorage.getItem('competence_academy_quiz_theme') || 'dark');
  if (['informatique', 'infographie', 'photographie', 'videographie', 'montage', 'quickbooks', 'surveillance'].includes(requestedFormation)) {
    $('formationSelect').value = requestedFormation;
  }
})();
