(() => {
    'use strict';

    const STORAGE_KEY = 'ca_anonymous_visitor_id';
    const visitorIdPattern = /^(?:[a-f\d]{32}|[a-f\d-]{36})$/i;
    const localHosts = new Set(['localhost', '127.0.0.1']);
    const productionHosts = new Set([
        'competenceacademyht.com',
        'www.competenceacademyht.com',
        'app.competenceacademyht.com',
        'competenceacademy.netlify.app'
    ]);
    if (window.location.protocol === 'file:') return;
    if (!window.COURSE_API_BASE_URL
        && !localHosts.has(window.location.hostname)
        && !productionHosts.has(window.location.hostname)) return;
    const apiBaseUrl = window.COURSE_API_BASE_URL
        || (localHosts.has(window.location.hostname)
            ? 'http://127.0.0.1:5000/api'
            : 'https://api.competenceacademyht.com/api');

    function createVisitorId() {
        if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
        const bytes = new Uint8Array(16);
        crypto.getRandomValues(bytes);
        return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    }

    function getVisitorId() {
        try {
            const existing = localStorage.getItem(STORAGE_KEY);
            if (existing && visitorIdPattern.test(existing)) return existing;
            const visitorId = createVisitorId();
            localStorage.setItem(STORAGE_KEY, visitorId);
            return visitorId;
        } catch (error) {
            console.error('Impossible de conserver l’identifiant anonyme du visiteur.', error);
            return '';
        }
    }

    const visitorId = getVisitorId();
    if (!visitorId) return;

    fetch(`${apiBaseUrl.replace(/\/+$/, '')}/visitors/track`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'omit',
        keepalive: true,
        body: JSON.stringify({ visitorId })
    }).then((response) => {
        if (!response.ok) {
            console.error('Le compteur de visiteurs a refusé cette visite.', response.status);
        }
    }).catch((error) => {
        console.error('Impossible d’enregistrer la visite anonyme.', error);
    });
})();
