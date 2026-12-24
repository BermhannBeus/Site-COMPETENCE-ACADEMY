(() => {
    'use strict';

    const openButton = document.getElementById('sdOpenButton');
    const drawer = document.getElementById('sdDrawer');
    const closeButton = document.getElementById('sdCloseButton');
    let dashboardAssetsPromise = null;

    function loadDashboardAssets() {
        if (dashboardAssetsPromise) return dashboardAssetsPromise;

        const stylesheet = document.createElement('link');
        stylesheet.rel = 'stylesheet';
        stylesheet.href = '/student-dashboard.css?v=20261224-cssfix1';
        const script = document.createElement('script');
        script.src = '/student-dashboard.js?v=20261224-dashboard-open1';
        script.async = false;

        dashboardAssetsPromise = new Promise((resolve, reject) => {
            stylesheet.onload = resolve;
            stylesheet.onerror = () => reject(new Error('Le style de l’espace étudiant n’a pas pu être chargé.'));
            document.head.appendChild(stylesheet);
        }).then(() => new Promise((resolve, reject) => {
            script.onload = resolve;
            script.onerror = () => reject(new Error('L’espace étudiant n’a pas pu être chargé.'));
            document.head.appendChild(script);
        })).catch((error) => {
            stylesheet.remove();
            script.remove();
            dashboardAssetsPromise = null;
            throw error;
        });

        return dashboardAssetsPromise;
    }

    function ensureDashboardAssets() {
        if (window.caStudentDashboardReady) return Promise.resolve();
        return loadDashboardAssets().then(() => {
            window.caStudentDashboardReady = true;
        }).catch((error) => {
            console.error('Échec du chargement différé de l’espace étudiant.', error);
            const status = document.getElementById('sdStatus');
            if (status) {
                status.textContent = 'Votre espace étudiant est momentanément indisponible. Réessayez.';
                status.setAttribute('role', 'alert');
            }
        });
    }

    if (!openButton) return;
    void ensureDashboardAssets();
    openButton.addEventListener('click', (event) => {
        if (window.caStudentDashboardReady) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        document.body.classList.add('sd-open');
        drawer?.setAttribute('aria-hidden', 'false');
        openButton.setAttribute('aria-expanded', 'true');
        closeButton?.focus({ preventScroll: true });
        void ensureDashboardAssets();
    }, true);
})();
