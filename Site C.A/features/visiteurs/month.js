'use strict';

function getPortAuPrinceMonthKey(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Port-au-Prince',
        year: 'numeric',
        month: '2-digit'
    }).formatToParts(date);
    const year = parts.find((part) => part.type === 'year')?.value;
    const month = parts.find((part) => part.type === 'month')?.value;
    if (!year || !month) throw new Error('Impossible de déterminer le mois local des visiteurs.');
    return `${year}-${month}`;
}

function isObviousBot(userAgent) {
    return /(bot|crawler|spider|slurp|headless|preview|monitor|uptime|facebookexternalhit|whatsapp)/i
        .test(String(userAgent || ''));
}

module.exports = {
    getPortAuPrinceMonthKey,
    isObviousBot
};
