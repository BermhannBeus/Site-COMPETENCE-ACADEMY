(() => {
    'use strict';

    const openButton = document.getElementById('sdOpenButton');
    let dashboardAssetsPromise = null;

    function loadDashboardAssets() {
        if (dashboardAssetsPromise) return dashboardAssetsPromise;

        const stylesheet = document.createElement('link');
        stylesheet.rel = 'stylesheet';
        stylesheet.href = '/student-dashboard.css?v=20261224-cssfix1';
        const script = document.createElement('script');
        script.src = '/student-dashboard.js?v=20261223-perf1';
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

    if (!openButton) return;
    openButton.addEventListener('click', (event) => {
        if (window.caStudentDashboardReady) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (openButton.disabled) return;

        openButton.disabled = true;
        openButton.setAttribute('aria-busy', 'true');
        loadDashboardAssets().then(() => {
            window.caStudentDashboardReady = true;
            openButton.disabled = false;
            openButton.removeAttribute('aria-busy');
            openButton.click();
        }).catch((error) => {
            console.error('Échec du chargement différé de l’espace étudiant.', error);
            const status = document.getElementById('sdStatus');
            if (status) {
                status.textContent = 'Votre espace étudiant est momentanément indisponible. Réessayez.';
                status.setAttribute('role', 'alert');
            }
            openButton.disabled = false;
            openButton.removeAttribute('aria-busy');
        });
    }, true);
})();
