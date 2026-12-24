const HOMEWORK_LATE_GRACE_MINUTES = 15;
const HOMEWORK_LATE_PENALTY = 15;
const HOMEWORK_MAX_FILE_BYTES = 20 * 1024 * 1024;
const HOMEWORK_GRACE_MS = HOMEWORK_LATE_GRACE_MINUTES * 60 * 1000;

const isHomeworkWithinGrace = (deadlineAt, receivedAt) => {
    const deadlineTime = new Date(deadlineAt).getTime();
    const receivedTime = new Date(receivedAt).getTime();
    return Number.isFinite(deadlineTime)
        && Number.isFinite(receivedTime)
        && receivedTime <= deadlineTime + HOMEWORK_GRACE_MS;
};
const isHomeworkExpired = (deadlineAt, now) => {
    const deadlineTime = new Date(deadlineAt).getTime();
    const nowTime = new Date(now).getTime();
    return Number.isFinite(deadlineTime)
        && Number.isFinite(nowTime)
        && nowTime > deadlineTime + HOMEWORK_GRACE_MS;
};
const isHomeworkFileSizeValid = (size) => Number.isSafeInteger(size)
    && size > 0
    && size <= HOMEWORK_MAX_FILE_BYTES;
const applyHomeworkPenalty = (baseProgress, penaltyCount) => Math.max(
    0,
    Number(baseProgress || 0) - Math.max(0, Number(penaltyCount || 0)) * HOMEWORK_LATE_PENALTY
);
const buildHomeworkUploadClaimFilter = (userId, taskId, receivedAt) => ({
    userId,
    taskId,
    status: { $in: ['open', 'refused'] },
    deadlineAt: { $gte: new Date(new Date(receivedAt).getTime() - HOMEWORK_GRACE_MS) }
});
const hasHomeworkCourseAccess = async (accessModel, userId, courseId) => Boolean(
    await accessModel.exists({ userId, courseId })
);
const isHomeworkFileSignatureValid = (extension, header, fileTypes) => {
    const allowed = fileTypes[extension];
    if (!allowed || !Buffer.isBuffer(header)) return false;
    const offset = extension === '.mp4' ? 4 : 0;
    return allowed.signatures.some((signature) => (
        header.length >= offset + signature.length
        && header.subarray(offset, offset + signature.length).equals(signature)
    ));
};

if (process.env.NODE_ENV !== 'production') {
    require('dotenv').config();
}

const express = require('express');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const { pipeline } = require('stream/promises');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');
const mongoose = require('mongoose');
const multer = require('multer');
const { Server } = require('socket.io');
const cors = require('cors');
const helmet = require('helmet');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { OAuth2Client } = require('google-auth-library');
const nodemailer = require('nodemailer');
const PDFDocument = require('pdfkit');
const path = require('path');
const { validateRegistrationPhone } = require('./registration-phone-validation');
const {
    getPortAuPrinceMonthKey,
    isObviousBot
} = require('./features/visiteurs/month');
const {
    canResubmitHomework,
    hasModuleAssignmentsApproved,
    isAssignmentApplicableToStudent
} = require('./features/devoirs/workflow');

const getTranzakApiBaseUrl = () => {
    const configuredUrl = String(process.env.TRANZAK_API_URL || 'https://api.tranzak.co').trim();
    const parsedUrl = new URL(configuredUrl);
    if (parsedUrl.protocol !== 'https:' || parsedUrl.search || parsedUrl.hash
        || parsedUrl.username || parsedUrl.password) {
        throw new Error('TRANZAK_API_URL must be an HTTPS base URL without credentials, query, or fragment.');
    }
    return parsedUrl.toString().replace(/\/+$/, '');
};
const getTranzakPaymentsUrl = () => `${getTranzakApiBaseUrl()}/api/gateway/v1/payments`;
const getTranzakHeaders = (apiKey) => ({
    'X-Api-Key': apiKey,
    Accept: 'application/json',
    'Content-Type': 'application/json'
});

const app = express();
const server = http.createServer(app);
app.set('trust proxy', 1);
const io = new Server(server, {
    cors: {
        origin: (origin, callback) => callback(null, isAllowedOrigin(origin)),
        methods: ["GET", "POST"],
        credentials: true
    }
});

const PORT = process.env.PORT || 5000;
const JWT_SECRET = process.env.JWT_SECRET;
const ADMIN_JWT_SECRET = process.env.ADMIN_JWT_SECRET;
const JWT_EXPIRES_IN = '1h';
const ADMIN_JWT_EXPIRES_IN = '1h';
const ADMIN_REFRESH_JWT_EXPIRES_IN = '15d';
const ADMIN_OTP_TTL_MS = 2 * 60 * 1000;
const ADMIN_OTP_RESEND_INTERVAL_MS = ADMIN_OTP_TTL_MS;
const ADMIN_OTP_MAX_ATTEMPTS = 5;
const ACCESS_CONFIRMATION_TTL_MS = 10 * 60 * 1000;
const ACCESS_CONFIRMATION_RESEND_INTERVAL_MS = 5 * 60 * 1000;
const ACCESS_CONFIRMATION_MAX_ATTEMPTS = 3;
const ACCESS_CONFIRMATION_LOCKOUT_MS = 10 * 60 * 1000;
const ACCESS_CONFIRMATION_MAX_REQUESTS = 5;
const ACCESS_CONFIRMATION_REQUEST_LOCKOUT_MS = 15 * 60 * 1000;
const SIGNUP_MAX_FAILED_ATTEMPTS = 3;
const LOGIN_MAX_FAILED_ATTEMPTS = 3;
const LOGIN_LOCKOUT_MS = 10 * 60 * 1000;
const ACCOUNT_LOGIN_LOCKOUT_MS = 15 * 60 * 1000;
const LOGIN_FAILURES_BY_STAGE = [3, 3, 2];
const PASSWORD_RESET_MAX_ATTEMPTS = 3;
const PASSWORD_RESET_LOCKOUT_MS = 10 * 60 * 1000;
const PASSWORD_RESET_CODE_TTL_MS = 15 * 60 * 1000;
const ADMIN_BLOCKED_ACCOUNT_MESSAGE = "Votre compte est bloqué, demandez de l'assistance à l'accueil.";
const SESSION_TOKEN_LIFETIME_MS = 60 * 60 * 1000;
const STUDENT_REFRESH_LIFETIME_MS = 15 * 24 * 60 * 60 * 1000;
const ACTIVE_SESSION_IDLE_MS = 5 * 60 * 1000;
const ACTIVE_SESSION_IDLE_MARGIN_MS = 30 * 1000;
const STUDENT_PRESENCE_RETENTION_DAYS = 180;

const getCaptchaConfig = () => {
    const providers = {
        turnstile: {
            siteKey: String(process.env.TURNSTILE_SITE_KEY || '').trim(),
            secretKey: String(process.env.TURNSTILE_SECRET_KEY || '').trim(),
            verifyUrl: 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
        },
        recaptcha: {
            siteKey: String(process.env.RECAPTCHA_SITE_KEY || '').trim(),
            secretKey: String(process.env.RECAPTCHA_SECRET_KEY || '').trim(),
            verifyUrl: 'https://www.google.com/recaptcha/api/siteverify'
        }
    };
    const configuredProvider = String(process.env.CAPTCHA_PROVIDER || '').trim().toLowerCase();
    const provider = configuredProvider === 'recaptcha-v2' ? 'recaptcha' : configuredProvider;
    if (provider && !Object.prototype.hasOwnProperty.call(providers, provider)) {
        throw new Error('CAPTCHA_PROVIDER must be turnstile or recaptcha.');
    }

    const configuredProviders = Object.keys(providers).filter((key) => (
        providers[key].siteKey || providers[key].secretKey
    ));
    const selectedProvider = provider || (configuredProviders.length === 1 ? configuredProviders[0] : '');
    if (!selectedProvider) {
        if (configuredProviders.length > 1) {
            throw new Error('Set CAPTCHA_PROVIDER when both CAPTCHA providers are configured.');
        }
        return null;
    }

    const selectedConfig = providers[selectedProvider];
    if (!selectedConfig.siteKey || !selectedConfig.secretKey) {
        throw new Error(`Both ${selectedProvider} CAPTCHA keys must be configured.`);
    }
    return { provider: selectedProvider, ...selectedConfig };
};

const verifyCaptchaToken = async (token, remoteIp) => {
    if (!token) return { valid: false };
    const config = getCaptchaConfig();
    if (!config) return { valid: false, unavailable: true };

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
        const body = new URLSearchParams({
            secret: config.secretKey,
            response: token
        });
        if (remoteIp) body.set('remoteip', remoteIp);
        const response = await fetch(config.verifyUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body,
            signal: controller.signal
        });
        if (!response.ok) throw new Error(`CAPTCHA provider returned HTTP ${response.status}.`);
        const result = await response.json();
        return { valid: result.success === true };
    } finally {
        clearTimeout(timeout);
    }
};
const MONGODB_URI = process.env.MONGODB_URI;
const QUIZ_BACKEND_URL = String(process.env.QUIZ_BACKEND_URL
    || (process.env.NODE_ENV === 'production'
        ? 'https://quiz.competenceacademyht.com'
        : 'http://localhost:5100')).replace(/\/+$/, '');
const FRONTEND_URLS = String(process.env.FRONTEND_URLS || process.env.FRONTEND_URL || '')
    .split(',')
    .map((url) => url.trim().replace(/\/$/, ''))
    .filter(Boolean);

const isDevelopmentHostname = (hostname) => /^(localhost|127(?:\.\d{1,3}){3}|\[?::1\]?)$/i.test(hostname);
const developmentOrigins = process.env.NODE_ENV === 'production'
    ? []
    : String(process.env.DEV_CORS_ORIGINS || '')
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean)
        .map((origin) => {
            let parsedOrigin;
            try {
                parsedOrigin = new URL(origin);
            } catch (error) {
                throw new Error('DEV_CORS_ORIGINS must contain exact local development origins.');
            }
            if (!['http:', 'https:'].includes(parsedOrigin.protocol)
                || !isDevelopmentHostname(parsedOrigin.hostname)
                || parsedOrigin.origin !== origin) {
                throw new Error('DEV_CORS_ORIGINS must contain exact local development origins.');
            }
            return parsedOrigin.origin;
        });
const canonicalFrontendOrigins = [
    'https://app.competenceacademyht.com',
    'https://competenceacademyht.com',
    'https://www.competenceacademyht.com',
    'https://competenceacademy.netlify.app'
];
const configuredFrontendOrigins = FRONTEND_URLS
    .map((url) => {
        try {
            const parsed = new URL(url);
            return parsed.protocol === 'https:' ? parsed.origin : null;
        } catch (error) {
            return null;
        }
    })
    .filter(Boolean);
const productionOrigins = [...new Set([...canonicalFrontendOrigins, ...configuredFrontendOrigins])];
const allowedOrigins = process.env.NODE_ENV === 'production'
    ? productionOrigins
    : [...new Set([...productionOrigins, ...developmentOrigins])];
const isAllowedOrigin = (origin) => {
    return !origin || allowedOrigins.includes(origin);
};

io.use(async (socket, next) => {
    const cookieHeader = socket.handshake.headers.cookie || '';
    const authCookie = cookieHeader.split(';').map((cookie) => cookie.trim())
        .find((cookie) => cookie.startsWith('ca_token='));
    const token = authCookie ? authCookie.slice('ca_token='.length) : '';

    try {
        const decoded = jwt.verify(token, JWT_SECRET);
        if (!decoded.id || decoded.accessConfirmed !== true) {
            return next(new Error('Authentication required'));
        }
        const user = await User.findById(decoded.id)
            .select('tokenVersion activeSessionId activeSessionExpiresAt');
        if (!user || decoded.tokenVersion !== user.tokenVersion
            || decoded.sessionId !== user.activeSessionId
            || !user.activeSessionExpiresAt
            || user.activeSessionExpiresAt <= new Date()) {
            return next(new Error('Authentication required'));
        }
        socket.data.userId = String(decoded.id);
        socket.data.sessionId = decoded.sessionId;
        socket.data.tokenVersion = decoded.tokenVersion;
        socket.data.sessionExpiresAt = user.activeSessionExpiresAt.getTime();
        await socket.join(socket.data.userId);
        next();
    } catch (error) {
        next(new Error('Authentication required'));
    }
});

// Client ID Google
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const client = new OAuth2Client(GOOGLE_CLIENT_ID);

const sanitizeEmail = (value = '') => String(value).trim().toLowerCase();
const getAllowedAdminEmails = () => String(process.env.ALLOWED_ADMIN_EMAILS || '')
    .split(',')
    .map(sanitizeEmail)
    .filter(Boolean);
const isAllowedAdminEmail = (email) => getAllowedAdminEmails().includes(sanitizeEmail(email));
const adminOtpChallenges = new Map();
const adminOtpLastSentAt = new Map();
const accessConfirmationRequestCooldowns = new Map();
const accessConfirmationRequestLimiter = new Map();
const adminOtpRequestLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Trop de demandes de code. Réessayez plus tard.' }
});
const adminOtpVerifyLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Trop de tentatives. Réessayez plus tard.' }
});
const getAdminNotificationEmails = () => {
    const recipients = [...new Set([
        process.env.ACCESS_APPROVAL_EMAIL,
        process.env.EMAIL_USER
    ].map(sanitizeEmail).filter(Boolean))];
    if (!recipients.length || recipients.some((email) => !/^\S+@\S+\.\S+$/.test(email))) {
        const error = new Error('Configure a valid ACCESS_APPROVAL_EMAIL or EMAIL_USER for admin code notifications.');
        error.code = 'EMAIL_DELIVERY_FAILED';
        throw error;
    }
    return recipients;
};
const isStrongPassword = (password = '') => {
    if (typeof password !== 'string') return false;
    return password.length >= 8 && /[A-Za-z]/.test(password) && /\d/.test(password);
};
const createResetCode = () => crypto.randomInt(100000, 1000000).toString();
const hashResetCode = (code) => crypto.createHash('sha256').update(code).digest('hex');
const setAuthCookie = (res, token) => {
    const isProduction = process.env.NODE_ENV === 'production';
    res.cookie('ca_token', token, {
        httpOnly: true,
        secure: isProduction,
        sameSite: 'Lax',
        maxAge: 60 * 60 * 1000,
        path: '/'
    });
};
const setStudentRefreshCookie = (res, token) => {
    const isProduction = process.env.NODE_ENV === 'production';
    res.cookie('ca_refresh_token', token, {
        httpOnly: true,
        secure: isProduction,
        sameSite: 'Lax',
        maxAge: STUDENT_REFRESH_LIFETIME_MS,
        path: '/'
    });
};
const clearAuthCookie = (res) => {
    res.clearCookie('ca_token', { path: '/' });
};
const clearStudentRefreshCookie = (res) => {
    res.clearCookie('ca_refresh_token', { path: '/' });
};
const clearAuthCookies = (res) => {
    clearAuthCookie(res);
    clearStudentRefreshCookie(res);
};
const ACTIVE_SESSION_CONFLICT_MESSAGE = 'Vous êtes déjà connecté sur un autre appareil. Nouvelle connexion refusée.';
const hasActiveSession = (userId) => {
    const now = new Date();
    return User.exists({
        _id: userId,
        activeSessionId: { $nin: [null, ''] },
        activeSessionExpiresAt: { $gt: now },
        isLoggedIn: { $ne: false }
    });
};
const respondWithBlockedAccount = (res) => res.status(403).json({
    success: false,
    message: ADMIN_BLOCKED_ACCOUNT_MESSAGE
});

const respondWithLoginLock = (res, lockUntil, suggestPasswordReset = false) => {
    const retryAfterSeconds = Math.max(1, Math.ceil((lockUntil.getTime() - Date.now()) / 1000));
    res.set('Retry-After', String(retryAfterSeconds));
    return res.status(423).json({
        success: false,
        message: 'Trop de tentatives de connexion. Réessayez après la fin du délai.',
        retryAfterSeconds,
        suggestPasswordReset
    });
};

const rejectBlockedOrLockedLogin = async (req, res, next) => {
    const email = sanitizeEmail(req.body?.email);
    if (!email) return next();
    try {
        const user = await User.findOne({ email }).select('isBlockedByAdmin lockUntil lockStage');
        if (user?.isBlockedByAdmin) return respondWithBlockedAccount(res);
        if (user?.lockUntil && user.lockUntil > new Date()) {
            return respondWithLoginLock(res, user.lockUntil, Number(user.lockStage) >= 2);
        }
        return next();
    } catch (error) {
        console.error('Login security check failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible de vérifier l’état du compte.' });
    }
};

const recordFailedLoginAttempt = async (user, res) => {
    const stage = Math.max(0, Math.min(2, Number(user.lockStage) || 0));
    const failureLimit = LOGIN_FAILURES_BY_STAGE[stage];
    const now = new Date();
    const stageCondition = stage === 0
        ? { $or: [{ lockStage: 0 }, { lockStage: null }, { lockStage: { $exists: false } }] }
        : { lockStage: stage };
    const openLockCondition = {
        $or: [
            { lockUntil: null },
            { lockUntil: { $exists: false } },
            { lockUntil: { $lte: now } }
        ]
    };
    const belowLimitCondition = {
        $or: [
            { failedLoginAttempts: { $lt: failureLimit } },
            { failedLoginAttempts: { $exists: false } }
        ]
    };
    const attemptFilter = {
        _id: user._id,
        isBlockedByAdmin: { $ne: true },
        $and: [stageCondition, openLockCondition, belowLimitCondition]
    };
    const attempt = await User.findOneAndUpdate(
        attemptFilter,
        { $inc: { failedLoginAttempts: 1 }, $set: { lockUntil: null } },
        { new: true }
    ).select('failedLoginAttempts lockStage lockUntil isBlockedByAdmin');

    let currentUser = attempt;
    if (!currentUser) {
        currentUser = await User.findById(user._id)
            .select('failedLoginAttempts lockStage lockUntil isBlockedByAdmin');
    }
    if (!currentUser) return res.status(401).json({ success: false, message: 'Session invalide.' });
    if (currentUser.isBlockedByAdmin) return respondWithBlockedAccount(res);
    if (currentUser.lockUntil && currentUser.lockUntil > new Date()) {
        return respondWithLoginLock(res, currentUser.lockUntil, stage === 1);
    }
    if (currentUser.lockStage !== stage || currentUser.failedLoginAttempts < failureLimit) {
        return res.status(400).json({ success: false, message: 'Adresse e-mail ou mot de passe incorrect.' });
    }

    const blockedUntil = new Date(Date.now() + ACCOUNT_LOGIN_LOCKOUT_MS);
    const transitionFilter = {
        _id: user._id,
        isBlockedByAdmin: { $ne: true },
        failedLoginAttempts: { $gte: failureLimit },
        $and: [stageCondition, openLockCondition]
    };
    if (stage < 2) {
        const lockedUser = await User.findOneAndUpdate(
            transitionFilter,
            {
                $set: {
                    lockStage: stage + 1,
                    lockUntil: blockedUntil,
                    failedLoginAttempts: 0
                }
            },
            { new: true }
        ).select('lockUntil');
        if (lockedUser) return respondWithLoginLock(res, lockedUser.lockUntil, stage === 1);
    } else {
        const blockedUser = await User.findOneAndUpdate(
            transitionFilter,
            {
                $set: {
                    isBlockedByAdmin: true,
                    blockedReason: 'Trop de tentatives échouées',
                    blockedAt: now,
                    lockUntil: null,
                    failedLoginAttempts: 0,
                    isLoggedIn: false,
                    activeSessionId: null,
                    activeSessionExpiresAt: null,
                    activeSessionTokenExpiresAt: null
                },
                $inc: { tokenVersion: 1 }
            },
            { new: true }
        ).select('_id');
        if (blockedUser) {
            await StudentRefreshToken.deleteMany({ userId: blockedUser._id });
            io.in(String(blockedUser._id)).disconnectSockets(true);
            return respondWithBlockedAccount(res);
        }
    }

    const latestUser = await User.findById(user._id)
        .select('failedLoginAttempts lockStage lockUntil isBlockedByAdmin');
    if (latestUser?.isBlockedByAdmin) return respondWithBlockedAccount(res);
    if (latestUser?.lockUntil && latestUser.lockUntil > new Date()) {
        return respondWithLoginLock(res, latestUser.lockUntil, stage === 1);
    }
    return res.status(400).json({ success: false, message: 'Adresse e-mail ou mot de passe incorrect.' });
};

const sendAuthenticatedSession = async (res, user) => {
    const now = new Date();
    const sessionId = crypto.randomUUID();
    const tokenExpiresAt = new Date(
        Math.floor(now.getTime() / 1000) * 1000 + SESSION_TOKEN_LIFETIME_MS
    );
    const activeUser = await User.findOneAndUpdate({
        _id: user._id,
        isBlockedByAdmin: { $ne: true },
        $or: [
            { isLoggedIn: false },
            { activeSessionId: { $in: [null, ''] } },
            { activeSessionExpiresAt: { $lte: now } },
            { activeSessionExpiresAt: null },
            { activeSessionExpiresAt: { $exists: false } },
            { activeSessionTokenExpiresAt: { $lte: now } }
        ],
        $and: [{
            $or: [
                { lockUntil: null },
                { lockUntil: { $exists: false } },
                { lockUntil: { $lte: now } }
            ]
        }]
    }, {
        $inc: { tokenVersion: 1 },
        $set: {
            isLoggedIn: true,
            activeSessionId: sessionId,
            activeSessionExpiresAt: new Date(now.getTime() + ACTIVE_SESSION_IDLE_MS + ACTIVE_SESSION_IDLE_MARGIN_MS),
            activeSessionTokenExpiresAt: tokenExpiresAt,
            last_seen: now,
            failedLoginAttempts: 0,
            lockStage: 0,
            lockUntil: null,
            resetRequestCount: 0,
            loginFailedAttempts: 0,
            loginBlockedUntil: null
        }
    }, { new: true }).select('_id name email avatarUrl nameOnCertificate phone location registeredCourse tokenVersion');
    if (!activeUser) {
        const latestUser = await User.findById(user._id).select('isBlockedByAdmin lockUntil lockStage');
        if (latestUser?.isBlockedByAdmin) return respondWithBlockedAccount(res);
        if (latestUser?.lockUntil && latestUser.lockUntil > new Date()) {
            return respondWithLoginLock(res, latestUser.lockUntil, Number(latestUser.lockStage) >= 2);
        }
        return res.status(401).json({
            success: false,
            message: ACTIVE_SESSION_CONFLICT_MESSAGE
        });
    }
    try {
        await recordStudentPresence(activeUser._id, now);
    } catch (error) {
        console.error('Student login presence recording failed:', error);
    }
    io.in(String(activeUser._id)).disconnectSockets(true);
    const token = jwt.sign(
        {
            id: activeUser.id,
            email: activeUser.email,
            accessConfirmed: true,
            tokenVersion: activeUser.tokenVersion,
            sessionId
        },
        JWT_SECRET,
        { expiresIn: JWT_EXPIRES_IN }
    );
    setAuthCookie(res, token);
    await StudentRefreshToken.deleteMany({ userId: activeUser._id });
    const refreshToken = await createStudentRefreshToken({
        userId: activeUser._id,
        sessionId,
        tokenVersion: activeUser.tokenVersion
    });
    setStudentRefreshCookie(res, refreshToken);
    const serializedUser = {
        id: activeUser.id,
        name: activeUser.name,
        email: activeUser.email,
        avatarUrl: activeUser.avatarUrl,
        nameOnCertificate: activeUser.nameOnCertificate,
        phone: activeUser.phone,
        location: activeUser.location,
        registeredCourse: activeUser.registeredCourse
    };
    return res.json({
        success: true,
        authenticated: true,
        user: serializedUser,
        profileComplete: Boolean(
            activeUser.nameOnCertificate && activeUser.phone && activeUser.location && activeUser.registeredCourse
        )
    });
};

// Configuration Nodemailer
const transporter = nodemailer.createTransport({
    service: 'gmail',
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
    auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASS
    }
});

const sendEmail = async (mailOptions) => {
    if (process.env.BREVO_API_KEY) {
        const senderEmail = process.env.BREVO_SENDER_EMAIL;
        if (!senderEmail) {
            const error = new Error('BREVO_SENDER_EMAIL must be configured when using Brevo.');
            error.code = 'EMAIL_DELIVERY_FAILED';
            throw error;
        }

        let response;
        try {
            response = await fetch('https://api.brevo.com/v3/smtp/email', {
                method: 'POST',
                headers: {
                    'api-key': process.env.BREVO_API_KEY,
                    'Content-Type': 'application/json',
                    accept: 'application/json'
                },
                body: JSON.stringify({
                    sender: {
                        email: senderEmail,
                        name: process.env.BREVO_SENDER_NAME || 'Competence Academy'
                    },
                    to: (Array.isArray(mailOptions.to) ? mailOptions.to : [mailOptions.to])
                        .map((recipient) => typeof recipient === 'string'
                            ? { email: recipient }
                            : recipient),
                    ...(mailOptions.bcc ? {
                        bcc: (Array.isArray(mailOptions.bcc) ? mailOptions.bcc : [mailOptions.bcc])
                            .map((recipient) => typeof recipient === 'string'
                                ? { email: recipient }
                                : recipient)
                    } : {}),
                    subject: mailOptions.subject,
                    ...(mailOptions.text ? { textContent: mailOptions.text } : {}),
                    ...(mailOptions.html ? { htmlContent: mailOptions.html } : {}),
                    ...(mailOptions.attachments ? {
                        attachment: mailOptions.attachments.map((attachment) => ({
                            name: attachment.filename,
                            content: Buffer.from(attachment.content).toString('base64')
                        }))
                    } : {})
                }),
                signal: AbortSignal.timeout(15000)
            });
        } catch (cause) {
            const error = new Error('Brevo could not be reached to send the email.');
            error.code = 'EMAIL_DELIVERY_FAILED';
            error.cause = cause;
            throw error;
        }

        if (!response.ok) {
            const details = await response.text();
            const error = new Error(`Brevo rejected the email (${response.status}): ${details}`);
            error.code = 'EMAIL_DELIVERY_FAILED';
            throw error;
        }
        return response.json();
    }

    if (process.env.RESEND_API_KEY) {
        const from = process.env.EMAIL_FROM;
        if (!from) {
            const error = new Error('EMAIL_FROM must be configured when using Resend.');
            error.code = 'EMAIL_DELIVERY_FAILED';
            throw error;
        }

        let response;
        try {
            response = await fetch('https://api.resend.com/emails', {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    from,
                    to: Array.isArray(mailOptions.to) ? mailOptions.to : [mailOptions.to],
                    ...(mailOptions.bcc ? { bcc: mailOptions.bcc } : {}),
                    subject: mailOptions.subject,
                    ...(mailOptions.text ? { text: mailOptions.text } : {}),
                    ...(mailOptions.html ? { html: mailOptions.html } : {}),
                    ...(mailOptions.attachments ? {
                        attachments: mailOptions.attachments.map((attachment) => ({
                            filename: attachment.filename,
                            content: Buffer.from(attachment.content).toString('base64')
                        }))
                    } : {})
                }),
                signal: AbortSignal.timeout(15000)
            });
        } catch (cause) {
            const error = new Error('The email provider could not be reached.');
            error.code = 'EMAIL_DELIVERY_FAILED';
            error.cause = cause;
            throw error;
        }

        if (!response.ok) {
            const details = await response.text();
            const error = new Error(`Email provider rejected the message (${response.status}): ${details}`);
            error.code = 'EMAIL_DELIVERY_FAILED';
            throw error;
        }
        return response.json();
    }

    try {
        return await transporter.sendMail({
            ...mailOptions,
            from: process.env.EMAIL_FROM || mailOptions.from || process.env.EMAIL_USER
        });
    } catch (cause) {
        const error = new Error('SMTP email delivery failed.');
        error.code = 'EMAIL_DELIVERY_FAILED';
        error.cause = cause;
        throw error;
    }
};

const getFrontendUrl = (path, fragmentValues = {}) => {
    const configuredOrigin = FRONTEND_URLS
        .map((candidate) => {
            try {
                return new URL(candidate);
            } catch (error) {
                return null;
            }
        })
        .find((candidate) => candidate
            && candidate.protocol === 'https:'
            && /\.[a-z]{2,}$/i.test(candidate.hostname)
            && !candidate.hostname.endsWith('.local')
            && !/^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i.test(candidate.hostname))
        ?.origin || 'https://app.competenceacademyht.com';
    const url = new URL(path, `${configuredOrigin.replace(/\/+$/, '')}/`);
    const fragment = new URLSearchParams(fragmentValues).toString();
    if (fragment) url.hash = fragment;
    return url.toString();
};

const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
})[character]);

const createCodeEmail = ({ greeting, message, code, buttonLabel, buttonUrl, note }) => ({
    text: `${greeting}\n\n${message}\n\n${code}\n\n${note}\n\nOuvrir la page : ${buttonUrl}\n\nCompetence Academy`,
    html: `
        <div style="margin:0;background:#f3f6fb;padding:28px 12px;font-family:Arial,sans-serif;color:#000641;">
            <div style="max-width:520px;margin:0 auto;border:1px solid #dbe3ee;border-radius:14px;background:#ffffff;overflow:hidden;">
                <div style="padding:22px 24px;background:#000641;color:#ffffff;text-align:center;">
                    <div style="font-size:20px;font-weight:800;letter-spacing:1px;">COMPETENCE ACADEMY</div>
                </div>
                <div style="padding:24px;">
                    <p style="margin:0 0 14px;">${escapeHtml(greeting)}</p>
                    <p style="margin:0 0 20px;line-height:1.6;">${escapeHtml(message)}</p>
                    <div style="margin:0 0 22px;padding:16px;border:1px solid #dbeafe;border-radius:10px;background:#eff6ff;text-align:center;">
                        <div style="margin-bottom:7px;color:#64748b;font-size:12px;text-transform:uppercase;letter-spacing:1px;">Votre code</div>
                        <div style="color:#000641;font-size:24px;font-weight:800;letter-spacing:2px;overflow-wrap:anywhere;">${escapeHtml(code)}</div>
                    </div>
                    <table role="presentation" border="0" cellpadding="0" cellspacing="0" style="margin:0 auto 20px;">
                        <tr><td align="center" bgcolor="#f76b00" style="border-radius:8px;">
                            <a href="${escapeHtml(buttonUrl)}" style="display:inline-block;padding:13px 22px;border:1px solid #f76b00;border-radius:8px;color:#ffffff;font-weight:700;text-decoration:none;">${escapeHtml(buttonLabel)}</a>
                        </td></tr>
                    </table>
                    <p style="margin:0;color:#64748b;font-size:13px;line-height:1.6;">${escapeHtml(note)}</p>
                </div>
                <div style="padding:14px 20px;border-top:1px solid #e2e8f0;color:#64748b;font-size:12px;text-align:center;">Competence Academy — Formation pratique et professionnelle</div>
            </div>
        </div>
    `
});

// Middleware
app.use(helmet());
app.post('/api/tranzak-webhook', express.raw({ type: 'application/json', limit: '1mb' }), async (req, res) => {
    const signature = req.get('x-tranzak-signature') || '';
    const webhookSecret = process.env.TRANZAK_WEBHOOK_SECRET;
    if (!webhookSecret) {
        return res.status(503).json({ status: 'ERROR', message: 'La configuration du webhook Tranzak est incomplète.' });
    }
    if (!Buffer.isBuffer(req.body) || !/^[a-f\d]{64}$/i.test(signature)) {
        return res.status(401).json({ status: 'ERROR', message: 'Signature Tranzak manquante ou invalide.' });
    }

    const expectedSignature = crypto
        .createHmac('sha256', webhookSecret)
        .update(req.body)
        .digest();
    const receivedSignature = Buffer.from(signature, 'hex');
    if (receivedSignature.length !== expectedSignature.length
        || !crypto.timingSafeEqual(receivedSignature, expectedSignature)) {
        return res.status(401).json({ status: 'ERROR', message: 'Signature Tranzak invalide.' });
    }

    let event;
    try {
        event = JSON.parse(req.body.toString('utf8'));
    } catch (error) {
        return res.status(400).json({ status: 'ERROR', message: 'Le contenu du webhook Tranzak est invalide.' });
    }
    const eventName = String(event.event || '').toLowerCase();
    const paymentStatus = String(event.data?.status || '').toLowerCase();
    if (!['payment.success', 'payment.failed'].includes(eventName)) {
        return res.status(200).json({ status: 'SUCCESS', ignored: true });
    }

    try {
        const transactionId = String(event.data?.transaction_id || '').trim();
        const reference = String(event.data?.reference || '').trim();
        if (!transactionId || transactionId.length > 128 || !reference || reference.length > 128) {
            return res.status(400).json({ status: 'ERROR', message: 'Les références du paiement Tranzak sont invalides.' });
        }

        if (reference.startsWith('CARE')) {
            const registration = await Registration.findOne({
                $or: [
                    { paymentReference: reference },
                    { paymentAttemptReference: reference }
                ]
            });
            if (!registration) {
                return res.status(404).json({ status: 'ERROR', message: 'Inscription Tranzak introuvable.' });
            }
            const isKnownAttempt = registration.paymentAttempts?.some((attempt) =>
                attempt.reference === reference && attempt.transactionId === transactionId
            ) || (
                registration.paymentAttemptReference === reference
                && registration.requestId === transactionId
            );
            if (!isKnownAttempt) {
                return res.status(400).json({ status: 'ERROR', message: 'Les informations de l’inscription ne correspondent pas.' });
            }
            if (eventName === 'payment.failed' || paymentStatus === 'failed') {
                if (registration.requestId === transactionId && registration.status === 'PENDING') {
                    await Registration.updateOne(
                        { _id: registration._id, status: 'PENDING' },
                        { $set: { status: 'REJECTED' } }
                    );
                }
                return res.status(200).json({ status: 'SUCCESS' });
            }
            if (eventName !== 'payment.success' || paymentStatus !== 'completed') {
                return res.status(200).json({ status: 'SUCCESS', ignored: true });
            }
            const eventAmount = Number(event.data?.amount);
            if (!Number.isFinite(eventAmount) || eventAmount !== registration.amount
                || String(event.data?.currency || '').toUpperCase() !== registration.currencyCode) {
                return res.status(400).json({ status: 'ERROR', message: 'Le montant ou la devise de l’inscription ne correspond pas.' });
            }
            if (registration.status === 'SUCCESSFUL') {
                return res.status(200).json({ status: 'SUCCESS', duplicate: true });
            }
            registration.status = 'SUCCESSFUL';
            registration.requestId = transactionId;
            registration.paymentAttemptReference = reference;
            registration.paymentMethod = registration.paymentAttempts?.find((attempt) =>
                attempt.reference === reference && attempt.transactionId === transactionId
            )?.paymentMethod || registration.paymentMethod;
            registration.paidAt = registration.paidAt || new Date();
            await registration.save();
            await sendRegistrationReceipt(registration);
            return res.status(200).json({ status: 'SUCCESS' });
        }

        const payment = await CoursePayment.findOne({
            provider: 'tranzak',
            mchTransactionRef: reference
        });
        if (!payment) {
            return res.status(404).json({ status: 'ERROR', message: 'Paiement Tranzak introuvable.' });
        }
        if (payment.requestId && payment.requestId !== transactionId) {
            console.error('Rejected Tranzak webhook with mismatched transaction ID:', reference);
            return res.status(400).json({ status: 'ERROR', message: 'Les informations du paiement Tranzak ne correspondent pas.' });
        }

        if (eventName === 'payment.failed' || paymentStatus === 'failed') {
            await CoursePayment.updateOne(
                { _id: payment._id, status: 'PENDING' },
                { $set: { requestId: transactionId, status: 'REJECTED' } }
            );
            return res.status(200).json({ status: 'SUCCESS' });
        }
        if (eventName !== 'payment.success' || paymentStatus !== 'completed') {
            return res.status(200).json({ status: 'SUCCESS', ignored: true });
        }
        const eventAmount = Number(event.data?.amount);
        if (!Number.isFinite(eventAmount)
            || eventAmount !== payment.amount
            || String(event.data?.currency || '').toUpperCase() !== payment.currencyCode) {
            console.error('Rejected Tranzak webhook with mismatched amount or currency:', reference);
            return res.status(400).json({ status: 'ERROR', message: 'Le montant ou la devise du paiement ne correspond pas.' });
        }
        if (payment.status === 'SUCCESSFUL' && payment.accessGrantedAt) {
            return res.status(200).json({ status: 'SUCCESS', duplicate: true });
        }

        const user = await User.findById(payment.userId).select('_id name email');
        if (!user) throw new Error('Successful Tranzak payment references a missing student account.');

        payment.status = 'SUCCESSFUL';
        payment.requestId = transactionId;
        payment.paidAt = payment.paidAt || new Date();
        await payment.save();

        let access = await CourseEnrollmentAccess.findOne({
            userId: user._id,
            courseId: payment.courseId
        }).select('+encryptedCode');
        if (!access?.encryptedCode) {
            await issueCourseAccessCode(user, payment.courseId, { paymentConfirmed: true });
            access = await CourseEnrollmentAccess.findOne({
                userId: user._id,
                courseId: payment.courseId
            }).select('+encryptedCode');
        }
        if (!access?.encryptedCode) throw new Error('Course access code was not stored after successful Tranzak payment.');

        payment.accessGrantedAt = payment.accessGrantedAt || new Date();
        await payment.save();
        await sendCoursePaymentReceipt(payment);
        return res.status(200).json({ status: 'SUCCESS' });
    } catch (error) {
        console.error('Process Tranzak webhook error:', error);
        return res.status(500).json({ status: 'ERROR', message: 'Le paiement Tranzak n’a pas encore pu être traité.' });
    }
});
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());
const corsOptions = {
    origin: (origin, callback) => callback(null, isAllowedOrigin(origin)),
    allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key', 'Range'],
    exposedHeaders: ['Accept-Ranges', 'Content-Range', 'Content-Length', 'Content-Disposition'],
    credentials: true
};
app.options('*', cors(corsOptions));
app.use(cors(corsOptions));
const COOKIE_MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
app.use((req, res, next) => {
    const hasSessionCookie = Boolean(req.cookies?.ca_token || req.cookies?.ca_refresh_token);
    if (!COOKIE_MUTATION_METHODS.has(req.method) || !hasSessionCookie) return next();
    const origin = req.get('Origin');
    if (!origin || !isAllowedOrigin(origin)) {
        return res.status(403).json({ success: false, message: 'Origine non autorisée.' });
    }
    return next();
});
app.use((req, res, next) => {
    const origin = req.get('Origin');
    const hasBearerToken = /^Bearer\s+\S+$/i.test(req.get('Authorization') || '');
    const isHealthCheck = req.method === 'GET' && req.path === '/api/ping';
    if (!origin && (hasBearerToken || isHealthCheck)) return next();
    if (!isAllowedOrigin(origin)) {
        return res.status(403).json({ success: false, message: 'Origine non autorisée.' });
    }
    return next();
});
app.get('/api/ping', (req, res) => {
    res.json({ status: 'ok', uptime: process.uptime() });
});
app.use('/api/', rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 100,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => req.path === '/forgot-password' || req.path === '/reset-password-code',
    message: { success: false, message: 'Trop de requêtes, veuillez réessayer plus tard.' }
}));
app.post('/api/visitors/track', async (req, res) => {
    if (isObviousBot(req.get('user-agent'))) return res.status(204).end();
    const visitorId = String(req.body?.visitorId || '');
    if (!/^(?:[a-f\d]{32}|[a-f\d-]{36})$/i.test(visitorId)) {
        return res.status(400).json({ success: false, message: 'Identifiant anonyme invalide.' });
    }
    try {
        const monthKey = getPortAuPrinceMonthKey(new Date());
        const visitorHash = crypto.createHash('sha256').update(visitorId).digest('hex');
        try {
            await MonthlyVisitor.updateOne(
                { monthKey, visitorHash },
                { $setOnInsert: { firstSeenAt: new Date() } },
                { upsert: true }
            );
        } catch (error) {
            if (error.code !== 11000) throw error;
        }
        return res.status(204).end();
    } catch (error) {
        console.error('Anonymous visitor tracking failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible d’enregistrer cette visite.' });
    }
});
const authLimiter = rateLimit({
    windowMs: LOGIN_LOCKOUT_MS,
    max: LOGIN_MAX_FAILED_ATTEMPTS,
    skipSuccessfulRequests: true,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Trop de tentatives. Réessayez dans 10 minutes.' }
});
const signupLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    max: SIGNUP_MAX_FAILED_ATTEMPTS,
    skipSuccessfulRequests: true,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Trop de tentatives d’inscription. Réessayez dans 10 minutes.' }
});
const loginLimiter = rateLimit({
    windowMs: LOGIN_LOCKOUT_MS,
    max: LOGIN_MAX_FAILED_ATTEMPTS,
    skipSuccessfulRequests: true,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Trop de tentatives de connexion. Réessayez dans 10 minutes. Si vous avez oublié votre mot de passe, utilisez « Mot de passe oublié ».' }
});
const resetRequestLimiter = rateLimit({
    windowMs: PASSWORD_RESET_LOCKOUT_MS,
    max: PASSWORD_RESET_MAX_ATTEMPTS,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Trop de demandes de récupération. Réessayez dans 10 minutes.' }
});
const resetVerificationLimiter = rateLimit({
    windowMs: PASSWORD_RESET_LOCKOUT_MS,
    max: PASSWORD_RESET_MAX_ATTEMPTS,
    skipSuccessfulRequests: true,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Trop de codes incorrects. Réessayez dans 10 minutes.' }
});
const accessCodeLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Trop de tentatives de confirmation. Réessayez plus tard.' }
});

const COURSE_VIDEO_SEQUENCES = {
    bureautique: ['bureautique-word'],
    photographie: ['photographie-manuel'],
    design: ['design-logo'],
    videographie: ['videographie-cadrage'],
    montage: ['montage-rythmique'],
    quickbooks: ['quickbooks-introduction'],
    surveillance: ['surveillance-installation'],
    reseaux: [],
    'depannage-ordinateur': []
};
const COURSE_TITLES = {
    bureautique: 'Informatique Bureautique',
    photographie: 'Photographie',
    design: 'Design Graphic',
    videographie: 'Vidéographie',
    montage: 'Montage Vidéo',
    quickbooks: 'QuickBooks',
    surveillance: 'Surveillance',
    reseaux: 'Réseaux informatiques',
    'depannage-ordinateur': 'Dépannage d’ordinateur'
};
const REGISTRATION_COURSE_LABELS = {
    bureautique: 'Informatique',
    photographie: 'Photographie',
    design: 'Infographie',
    videographie: 'Vidéographie',
    montage: 'Montage Vidéo',
    quickbooks: 'QuickBooks',
    surveillance: 'Caméra de surveillance',
    reseaux: 'Réseaux informatiques',
    'depannage-ordinateur': 'Dépannage d’ordinateur'
};
const COURSE_ACCESS_CATEGORIES = Object.keys(COURSE_TITLES);
const COURSE_SYLLABUS_CATEGORIES = COURSE_ACCESS_CATEGORIES;
const COURSE_DOCUMENT_CATEGORIES = COURSE_SYLLABUS_CATEGORIES;
const getCourseSyllabusTitle = (courseId) => COURSE_TITLES[courseId];
const COURSE_PRICE_DEFAULT_AMOUNT = 5000;
const COURSE_PRICE_DEFAULTED_CATEGORIES = COURSE_ACCESS_CATEGORIES.filter(
    (courseId) => !['reseaux', 'depannage-ordinateur'].includes(courseId)
);
const COURSE_PAYMENT_CURRENCY = 'HTG';
const getCourseForVideo = (videoId) => {
    const existingCourse = COURSE_ACCESS_CATEGORIES.find(
        (courseId) => COURSE_VIDEO_SEQUENCES[courseId].includes(videoId)
    );
    if (existingCourse) return existingCourse;

    return COURSE_ACCESS_CATEGORIES.find((courseId) => {
        const match = new RegExp(`^${courseId}-([2-9]|[1-9]\\d+)$`).exec(videoId);
        return Boolean(match && Number.isSafeInteger(Number(match[1])));
    });
};
const getCourseVideoIndex = (courseId, videoId) => {
    const knownIndex = COURSE_VIDEO_SEQUENCES[courseId]?.indexOf(videoId) ?? -1;
    if (knownIndex >= 0) return knownIndex;

    const match = new RegExp(`^${courseId}-([2-9]|[1-9]\\d+)$`).exec(videoId);
    if (!match) return -1;
    const stepNumber = Number(match[1]);
    return Number.isSafeInteger(stepNumber) ? stepNumber - 1 : -1;
};
const getCourseVideoId = (courseId, videoIndex) => COURSE_VIDEO_SEQUENCES[courseId]?.[videoIndex]
    || (videoIndex > 0 ? `${courseId}-${videoIndex + 1}` : null);

const userSchema = new mongoose.Schema({
    name: { type: String, required: true, trim: true, maxlength: 100 },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true, index: true },
    avatarUrl: { type: String, default: '', trim: true, maxlength: 2048 },
    password: { type: String, default: '' },
    failedLoginAttempts: { type: Number, default: 0 },
    lockStage: { type: Number, default: 0 },
    lockUntil: { type: Date, default: null },
    resetRequestCount: { type: Number, default: 0 },
    isBlockedByAdmin: { type: Boolean, default: false },
    blockedReason: { type: String, default: null },
    blockedAt: { type: Date, default: null },
    loginFailedAttempts: { type: Number, default: 0 },
    loginBlockedUntil: { type: Date, default: null },
    googleId: { type: String, default: '' },
    tokenVersion: { type: Number, default: 0 },
    activeSessionId: { type: String, default: null },
    activeSessionExpiresAt: { type: Date, default: null },
    activeSessionTokenExpiresAt: { type: Date, default: null },
    isLoggedIn: { type: Boolean, default: false },
    last_seen: { type: Date, default: null },
    nameOnCertificate: { type: String, default: '', trim: true, maxlength: 100 },
    phone: { type: String, default: '', trim: true, maxlength: 30 },
    location: { type: String, default: '', trim: true, maxlength: 100 },
    registeredCourse: { type: String, default: '', enum: ['', ...COURSE_ACCESS_CATEGORIES] },
    accessApprovedAt: { type: Date, default: null }
}, { timestamps: true });
userSchema.index({ createdAt: -1 });
userSchema.index({ isLoggedIn: 1, last_seen: -1 });

const resetCodeSchema = new mongoose.Schema({
    email: { type: String, required: true, unique: true, index: true },
    codeHash: { type: String, required: true },
    attempts: { type: Number, default: 0 },
    blockedUntil: { type: Date, default: null },
    lastSentAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true, index: { expires: 0 } }
});
const studentRefreshTokenSchema = new mongoose.Schema({
    jti: { type: String, required: true, unique: true, index: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    sessionId: { type: String, required: true },
    tokenVersion: { type: Number, required: true },
    expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } },
    usedAt: { type: Date, default: null }
}, { timestamps: true });
const adminRevokedTokenSchema = new mongoose.Schema({
    jti: { type: String, required: true, unique: true, index: true },
    expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } }
}, { timestamps: true });
const courseProgressSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true, index: true },
    unlockedVideoIds: { type: [String], default: [] },
    completedVideoIds: { type: [String], default: [] }
}, { timestamps: true });
const quizModuleSchema = new mongoose.Schema({
    formation: { type: String, required: true },
    courseId: { type: String, required: true },
    key: { type: String, required: true },
    title: { type: String, required: true },
    sortOrder: { type: Number, required: true, default: 0 },
    videoIds: { type: [String], default: [] },
    questionCount: { type: Number, required: true, default: 1 },
    active: { type: Boolean, default: true },
    quizActive: { type: Boolean, default: false }
}, { collection: 'quizmodules' });
const quizModuleProgressSchema = new mongoose.Schema({
    userId: { type: String, required: true },
    formation: { type: String, required: true },
    moduleId: { type: mongoose.Schema.Types.ObjectId, required: true },
    activeSessionId: { type: mongoose.Schema.Types.ObjectId, default: null },
    status: { type: String, required: true, default: 'verrouille' },
    bestScore: { type: Number, default: null },
    attempts: { type: Number, default: 0 },
    lastAttemptAt: { type: Date, default: null },
    unlockedAt: { type: Date, default: null },
    passedAt: { type: Date, default: null },
    manuallyUnlocked: { type: Boolean, default: false }
}, { timestamps: true, collection: 'quizmoduleprogresses' });
const quizQuestionSchema = new mongoose.Schema({
    formation: { type: String, required: true },
    moduleId: { type: mongoose.Schema.Types.ObjectId, default: null },
    question: { type: String, required: true },
    active: { type: Boolean, default: true }
}, { collection: 'quizquestions' });
const courseStudyActivitySchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    dayKey: { type: String, required: true },
    watchedSeconds: { type: Number, required: true, min: 0, default: 0 },
    lastStudyAt: { type: Date, required: true }
}, { timestamps: true });
courseStudyActivitySchema.index({ userId: 1, dayKey: 1 }, { unique: true });
courseStudyActivitySchema.index({ lastStudyAt: -1 });
const studentPresenceDaySchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    dayStart: { type: Date, required: true },
    lastSeenAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true }
}, { timestamps: false });
studentPresenceDaySchema.index({ userId: 1, dayStart: 1 }, { unique: true });
studentPresenceDaySchema.index({ dayStart: 1 });
studentPresenceDaySchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
studentPresenceDaySchema.index({ lastSeenAt: -1 });
const monthlyVisitorSchema = new mongoose.Schema({
    monthKey: { type: String, required: true },
    visitorHash: { type: String, required: true },
    firstSeenAt: { type: Date, required: true }
}, { timestamps: false });
monthlyVisitorSchema.index({ monthKey: 1, visitorHash: 1 }, { unique: true });
monthlyVisitorSchema.index({ monthKey: 1 });
const videoWatchSessionSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    videoId: { type: String, required: true },
    courseId: { type: String, required: true },
    furthestPosition: { type: Number, default: 0 },
    watchedSeconds: { type: Number, default: 0 },
    duration: { type: Number, default: 0 },
    lastPosition: { type: Number, default: 0 },
    lastReportedAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true, index: { expires: 0 } }
}, { timestamps: true });
const studentAssignmentSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    courseId: { type: String, required: true, enum: COURSE_ACCESS_CATEGORIES },
    taskId: { type: mongoose.Schema.Types.ObjectId, ref: 'CourseAssignment', default: null },
    status: { type: String, enum: ['en_attente', 'approuve', 'refuse'], default: null, index: true },
    reviewComment: { type: String, default: '', trim: true, maxlength: 1000 },
    reviewedBy: { type: String, default: '', trim: true, maxlength: 150 },
    reviewedAt: { type: Date, default: null },
    fileName: { type: String, required: true, trim: true, maxlength: 120 },
    storageId: { type: mongoose.Schema.Types.ObjectId, required: true, unique: true },
    mimeType: { type: String, required: true },
    size: { type: Number, required: true, min: 1, max: 20 * 1024 * 1024 },
    receivedAt: { type: Date, default: null },
    idempotencyKey: { type: String, trim: true, maxlength: 100 },
    sha256: { type: String, default: null, match: /^[a-f0-9]{64}$/i }
}, { timestamps: true });
studentAssignmentSchema.index({ userId: 1, courseId: 1, createdAt: -1 });
studentAssignmentSchema.index({ createdAt: -1 });
studentAssignmentSchema.index(
    { userId: 1, idempotencyKey: 1 },
    {
        unique: true,
        name: 'uniq_student_assignment_upload_key',
        partialFilterExpression: { idempotencyKey: { $type: 'string' } }
    }
);
const courseAccessCodeSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    courseId: { type: String, required: true },
    codeHash: { type: String, required: true, unique: true },
    encryptedCode: { type: String, default: '', select: false },
    grantedAt: { type: Date, required: true }
}, { timestamps: true });
courseAccessCodeSchema.index({ userId: 1, courseId: 1 }, { unique: true });
courseAccessCodeSchema.index({ createdAt: -1 });
const coursePriceSchema = new mongoose.Schema({
    courseId: { type: String, required: true, unique: true, enum: COURSE_ACCESS_CATEGORIES },
    amount: { type: Number, required: true, min: 1, max: 100000000 },
    currencyCode: { type: String, required: true, enum: [COURSE_PAYMENT_CURRENCY], default: COURSE_PAYMENT_CURRENCY }
}, { timestamps: true });
const coursePaymentSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    courseId: { type: String, required: true, enum: COURSE_ACCESS_CATEGORIES, index: true },
    provider: { type: String, enum: ['tranzak', 'stripe', 'moncash', 'natcash'], default: 'tranzak', index: true },
    paymentMethod: { type: String, enum: ['moncash', 'natcash', 'card'], default: 'moncash' },
    amount: { type: Number, required: true, min: 1 },
    currencyCode: { type: String, required: true, enum: [COURSE_PAYMENT_CURRENCY] },
    mchTransactionRef: { type: String, required: true, unique: true, index: true },
    requestId: { type: String, default: '', index: true },
    status: {
        type: String,
        enum: ['PENDING', 'SUCCESSFUL', 'CANCELLED', 'REJECTED'],
        default: 'PENDING',
        index: true
    },
    accessGrantedAt: { type: Date, default: null },
    paidAt: { type: Date, default: null },
    receiptEmailSentAt: { type: Date, default: null },
    receiptEmailClaimedAt: { type: Date, default: null }
}, { timestamps: true });
coursePaymentSchema.index({ status: 1, currencyCode: 1, paidAt: 1 });
coursePaymentSchema.index({ status: 1, paidAt: -1 });
coursePaymentSchema.index({ status: 1, updatedAt: 1 });
const registrationSettingSchema = new mongoose.Schema({
    key: { type: String, required: true, unique: true },
    amount: { type: Number, required: true, min: 1, max: 100000000 }
}, { timestamps: true });
const registrationSchema = new mongoose.Schema({
    ticketCode: { type: String, required: true, unique: true, index: true },
    paymentReference: { type: String, required: true, unique: true, index: true },
    paymentAttemptReference: { type: String, default: '', index: true },
    paymentAttempts: {
        type: [{
            reference: { type: String, required: true },
            transactionId: { type: String, required: true },
            paymentMethod: { type: String, enum: ['moncash', 'natcash'], required: true }
        }],
        default: []
    },
    paymentUrl: { type: String, default: '' },
    requestId: { type: String, default: '', index: true },
    fullName: { type: String, required: true, trim: true, maxlength: 100 },
    email: { type: String, required: true, lowercase: true, trim: true, maxlength: 150 },
    civilite: { type: String, default: '', trim: true, maxlength: 30 },
    lastName: { type: String, default: '', trim: true, maxlength: 50 },
    firstName: { type: String, default: '', trim: true, maxlength: 50 },
    birthDate: { type: String, default: '', trim: true, maxlength: 20 },
    gender: { type: String, default: '', trim: true, maxlength: 30 },
    phone: { type: String, default: '', trim: true, maxlength: 30 },
    secondaryPhone: { type: String, default: '', trim: true, maxlength: 30 },
    address: { type: String, default: '', trim: true, maxlength: 200 },
    city: { type: String, default: '', trim: true, maxlength: 80 },
    department: { type: String, default: '', trim: true, maxlength: 80 },
    educationLevel: { type: String, default: '', trim: true, maxlength: 50 },
    formation: { type: String, required: true, trim: true, maxlength: 100 },
    emergencyLastName: { type: String, default: '', trim: true, maxlength: 50 },
    emergencyFirstName: { type: String, default: '', trim: true, maxlength: 50 },
    emergencyAddress: { type: String, default: '', trim: true, maxlength: 200 },
    emergencyPhone: { type: String, default: '', trim: true, maxlength: 30 },
    paymentMethod: { type: String, required: true, enum: ['moncash', 'natcash'], index: true },
    amount: { type: Number, required: true, min: 1 },
    currencyCode: { type: String, required: true, enum: ['HTG'], default: 'HTG' },
    status: { type: String, enum: ['PENDING', 'SUCCESSFUL', 'REJECTED', 'CANCELLED'], default: 'PENDING', index: true },
    paidAt: { type: Date, default: null },
    receiptEmailSentAt: { type: Date, default: null }
}, { timestamps: true });
registrationSchema.index({ status: 1, paidAt: -1 });
registrationSchema.index({ status: 1, currencyCode: 1, paidAt: 1 });
registrationSchema.index({ createdAt: -1 });
registrationSchema.index({ email: 1, updatedAt: -1 });
registrationSchema.index({ status: 1, updatedAt: 1 });
const accessConfirmationSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true, index: true },
    challengeId: { type: String, required: true, unique: true },
    codeHash: { type: String, required: true },
    attempts: { type: Number, default: 0 },
    blockedUntil: { type: Date, default: null },
    lastSentAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true, index: { expires: 0 } }
}, { timestamps: true });
const User = mongoose.model('User', userSchema);
const ResetCode = mongoose.model('ResetCode', resetCodeSchema);
const StudentRefreshToken = mongoose.model('StudentRefreshToken', studentRefreshTokenSchema);
const AdminRevokedToken = mongoose.model('AdminRevokedToken', adminRevokedTokenSchema);
const CourseProgress = mongoose.model('CourseProgress', courseProgressSchema);
const QuizModule = mongoose.model('QuizModule', quizModuleSchema);
const QuizModuleProgress = mongoose.model('QuizModuleProgress', quizModuleProgressSchema);
const QuizQuestion = mongoose.model('QuizQuestion', quizQuestionSchema);
const CourseStudyActivity = mongoose.model('CourseStudyActivity', courseStudyActivitySchema);
const VideoWatchSession = mongoose.model('VideoWatchSession', videoWatchSessionSchema);
const StudentAssignment = mongoose.model('StudentAssignment', studentAssignmentSchema);
const courseAssignmentSchema = new mongoose.Schema({
    courseId: { type: String, required: true, enum: COURSE_ACCESS_CATEGORIES, index: true },
    moduleId: { type: mongoose.Schema.Types.ObjectId, ref: 'QuizModule', default: null, index: true },
    title: { type: String, required: true, trim: true, maxlength: 120 },
    instructions: { type: String, required: true, trim: true, maxlength: 2000 },
    dueAt: { type: Date, default: null, index: true },
    durationHours: { type: Number, min: 0.0001, default: null },
    active: { type: Boolean, default: true, index: true },
    createdBy: { type: String, required: true, trim: true, maxlength: 150 }
}, { timestamps: true });
courseAssignmentSchema.index({ courseId: 1, moduleId: 1, active: 1, dueAt: 1 });
const CourseAssignment = mongoose.model('CourseAssignment', courseAssignmentSchema);
const studentHomeworkWindowSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    courseId: { type: String, required: true, enum: COURSE_ACCESS_CATEGORIES },
    taskId: { type: mongoose.Schema.Types.ObjectId, ref: 'CourseAssignment', required: true },
    status: { type: String, enum: ['open', 'uploading', 'submitted', 'refused'], required: true, default: 'open' },
    refusalReason: { type: String, enum: ['deadline', 'review_expired', null], default: null },
    unlockedAt: { type: Date, required: true },
    deadlineAt: { type: Date, required: true, index: true },
    uploadStartedAt: { type: Date, default: null },
    submissionReceivedAt: { type: Date, default: null },
    studentAssignmentId: { type: mongoose.Schema.Types.ObjectId, ref: 'StudentAssignment', default: null },
    idempotencyKey: { type: String, default: '', trim: true, maxlength: 100 },
    sha256: { type: String, default: null, match: /^[a-f0-9]{64}$/i },
    lateAttemptAt: { type: Date, default: null },
    lateFileName: { type: String, default: '', trim: true, maxlength: 120 },
    lateFileSize: { type: Number, default: null, min: 1, max: HOMEWORK_MAX_FILE_BYTES }
}, { timestamps: true, collection: 'studenthomeworkwindows' });
studentHomeworkWindowSchema.index(
    { userId: 1, taskId: 1 },
    { unique: true, name: 'uniq_student_homework_window' }
);
studentHomeworkWindowSchema.index({ status: 1, deadlineAt: 1 });
const StudentHomeworkWindow = mongoose.model('StudentHomeworkWindow', studentHomeworkWindowSchema);
const liveSessionSchema = new mongoose.Schema({
    title: { type: String, required: true, trim: true, maxlength: 120 },
    courseIds: {
        type: [{ type: String, enum: COURSE_ACCESS_CATEGORIES }],
        required: true,
        validate: {
            validator: (courseIds) => Array.isArray(courseIds) && courseIds.length > 0,
            message: 'Sélectionnez au moins une formation.'
        }
    },
    startsAt: { type: Date, required: true, index: true },
    durationMinutes: { type: Number, required: true, min: 15, max: 360 },
    endsAt: { type: Date, required: true, index: true },
    url: { type: String, required: true, trim: true, maxlength: 2048 },
    active: { type: Boolean, default: true, index: true },
    createdBy: { type: String, required: true, trim: true, maxlength: 150 }
}, { timestamps: true });
liveSessionSchema.index({ active: 1, startsAt: 1, endsAt: 1 });
const LiveSession = mongoose.model('LiveSession', liveSessionSchema);
const normalizeLiveSessionUrl = (value) => {
    const rawUrl = String(value || '').trim();
    if (!/^https?:\/\//i.test(rawUrl) || rawUrl.length > 2048) return null;
    try {
        const url = new URL(rawUrl);
        if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) {
            return null;
        }
        return url.href;
    } catch (error) {
        return null;
    }
};
const validateLiveSessionInput = (body, now = new Date(), allowPastStart = false) => {
    const title = String(body?.title || '').trim();
    const submittedCourseIds = Array.isArray(body?.courseIds)
        ? body.courseIds.map((courseId) => String(courseId))
        : [];
    const courseIds = [...new Set(submittedCourseIds)];
    const startsAt = typeof body?.startsAt === 'string' ? new Date(body.startsAt) : null;
    const durationMinutes = Number(body?.durationMinutes);
    const url = normalizeLiveSessionUrl(body?.url);
    const errors = [];
    if (!title || title.length > 120) errors.push('Le titre est obligatoire (120 caractères maximum).');
    if (!courseIds.length || submittedCourseIds.some((courseId) => !COURSE_ACCESS_CATEGORIES.includes(courseId))) {
        errors.push('Sélectionnez au moins une formation valide.');
    }
    if (!startsAt || !Number.isFinite(startsAt.getTime())
        || (!allowPastStart && startsAt.getTime() <= now.getTime())) {
        errors.push(allowPastStart
            ? 'La date et l’heure du live sont invalides.'
            : 'Choisissez une date et une heure futures.');
    }
    if (!Number.isInteger(durationMinutes) || durationMinutes < 15 || durationMinutes > 360) {
        errors.push('La durée doit être comprise entre 15 et 360 minutes.');
    }
    if (!url) errors.push('Le lien doit être une URL complète commençant par http:// ou https://, sans identifiant intégré.');
    return {
        errors,
        session: {
            title,
            courseIds,
            startsAt,
            durationMinutes,
            endsAt: startsAt && Number.isFinite(startsAt.getTime())
                ? new Date(startsAt.getTime() + durationMinutes * 60 * 1000)
                : null,
            url
        }
    };
};
const getLiveSessionStatus = (session, now = new Date()) => {
    if (new Date(session.startsAt) > now) return 'upcoming';
    return new Date(session.endsAt) > now ? 'live' : 'ended';
};
const serializeLiveSession = (session, now = new Date(), allowedCourseIds = null) => {
    const courseIds = allowedCourseIds
        ? session.courseIds.filter((courseId) => allowedCourseIds.has(courseId))
        : session.courseIds;
    const url = normalizeLiveSessionUrl(session.url);
    return {
        id: String(session._id),
        title: session.title,
        courseIds,
        courseNames: courseIds.map((courseId) => COURSE_TITLES[courseId]),
        startsAt: session.startsAt,
        durationMinutes: session.durationMinutes,
        endsAt: session.endsAt,
        status: getLiveSessionStatus(session, now),
        url,
        linkAvailable: Boolean(url)
    };
};
const courseDocumentSchema = new mongoose.Schema({
    courseId: { type: String, required: true, unique: true, enum: COURSE_DOCUMENT_CATEGORIES },
    fileName: { type: String, required: true, trim: true, maxlength: 120 },
    storageId: { type: mongoose.Schema.Types.ObjectId, required: true, unique: true },
    uploadedBy: { type: String, required: true, trim: true, maxlength: 150 }
}, { timestamps: true });
const CourseDocument = mongoose.model('CourseDocument', courseDocumentSchema);
const courseSyllabusSchema = new mongoose.Schema({
    courseId: { type: String, required: true, unique: true, enum: COURSE_SYLLABUS_CATEGORIES },
    fileName: { type: String, required: true, trim: true, maxlength: 120 },
    storageId: { type: mongoose.Schema.Types.ObjectId, required: true, unique: true },
    uploadedBy: { type: String, required: true, trim: true, maxlength: 150 }
}, { timestamps: true });
const CourseSyllabus = mongoose.model('CourseSyllabus', courseSyllabusSchema);
const CourseEnrollmentAccess = mongoose.model('CourseEnrollmentAccess', courseAccessCodeSchema);
const CoursePrice = mongoose.model('CoursePrice', coursePriceSchema);
const CoursePayment = mongoose.model('CoursePayment', coursePaymentSchema);
const Registration = mongoose.model('Registration', registrationSchema);
const RegistrationSetting = mongoose.model('RegistrationSetting', registrationSettingSchema);
const AccessConfirmation = mongoose.model('AccessConfirmation', accessConfirmationSchema);
const studentResultSchema = new mongoose.Schema({
    accessCodeHash: { type: String, required: true, unique: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 100 },
    email: { type: String, required: true, lowercase: true, trim: true, index: true },
    phone: { type: String, required: true, trim: true, maxlength: 30 },
    formation: { type: String, required: true, enum: COURSE_ACCESS_CATEGORIES, index: true },
    modules: {
        type: [{
            name: { type: String, required: true, trim: true, maxlength: 100 },
            score: { type: Number, required: true, min: 0, max: 10 }
        }],
        validate: {
            validator: (modules) => Array.isArray(modules) && modules.length > 0,
            message: 'Au moins un module noté est requis.'
        }
    },
    validated: { type: Boolean, default: false, index: true },
    active: { type: Boolean, default: true, index: true },
    createdBy: { type: String, default: 'admin' }
}, { timestamps: true });
const StudentResult = mongoose.model('StudentResult', studentResultSchema);
const studentCertificateSchema = new mongoose.Schema({
    resultId: { type: mongoose.Schema.Types.ObjectId, ref: 'StudentResult', required: true, unique: true },
    studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 100 },
    email: { type: String, required: true, lowercase: true, trim: true, maxlength: 150 },
    formation: { type: String, required: true, enum: COURSE_ACCESS_CATEGORIES },
    modules: {
        type: [{
            name: { type: String, required: true, trim: true, maxlength: 100 },
            score: { type: Number, required: true, min: 7, max: 10 }
        }],
        validate: {
            validator: (modules) => Array.isArray(modules) && modules.length > 0,
            message: 'Un certificat requiert tous les modules validés.'
        }
    },
    average: { type: Number, required: true, min: 7, max: 10 },
    certificateNumber: { type: String, required: true, unique: true, index: true },
    issuedAt: { type: Date, required: true },
    emailSentAt: { type: Date, default: null }
}, { timestamps: true });
studentCertificateSchema.index({ issuedAt: -1 });
const StudentCertificate = mongoose.model('StudentCertificate', studentCertificateSchema);
const StudentPresenceDay = mongoose.model('StudentPresenceDay', studentPresenceDaySchema);
const MonthlyVisitor = mongoose.model('MonthlyVisitor', monthlyVisitorSchema);

async function recordStudentPresence(userId, occurredAt = new Date()) {
    const timestamp = new Date(occurredAt);
    const dayStart = new Date(Date.UTC(
        timestamp.getUTCFullYear(),
        timestamp.getUTCMonth(),
        timestamp.getUTCDate()
    ));
    const expiresAt = new Date(dayStart.getTime() + STUDENT_PRESENCE_RETENTION_DAYS * 24 * 60 * 60 * 1000);

    try {
        await StudentPresenceDay.updateOne(
            { userId, dayStart },
            { $set: { lastSeenAt: timestamp }, $setOnInsert: { expiresAt } },
            { upsert: true }
        );
    } catch (error) {
        if (error.code !== 11000) throw error;
        await StudentPresenceDay.updateOne({ userId, dayStart }, { $set: { lastSeenAt: timestamp } });
    }
}

const generateCourseAccessCode = (courseId = '') => {
    const prefix = String(courseId || 'CA').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4) || 'CA';
    const randomPart = crypto.randomBytes(8).toString('hex').toUpperCase();
    return `${prefix}-${randomPart}`;
};

const getCourseAccessCodeEncryptionKey = () => crypto.createHash('sha256')
    .update(`course-access-code:${JWT_SECRET}`)
    .digest();
const encryptCourseAccessCode = (code) => {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', getCourseAccessCodeEncryptionKey(), iv);
    const encrypted = Buffer.concat([cipher.update(code, 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString('base64url')).join('.');
};
const decryptCourseAccessCode = (encryptedCode) => {
    const [ivValue, authTagValue, encryptedValue, ...extra] = String(encryptedCode || '').split('.');
    if (!ivValue || !authTagValue || !encryptedValue || extra.length) {
        throw new Error('Stored course access code has an invalid encrypted format.');
    }
    const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        getCourseAccessCodeEncryptionKey(),
        Buffer.from(ivValue, 'base64url')
    );
    decipher.setAuthTag(Buffer.from(authTagValue, 'base64url'));
    return Buffer.concat([
        decipher.update(Buffer.from(encryptedValue, 'base64url')),
        decipher.final()
    ]).toString('utf8');
};

const sendCourseAccessCodeEmail = async (user, courseId, code, paymentConfirmed = false) => {
    const adminCopyEmails = getAdminNotificationEmails().filter((email) => email !== user.email);
    const courseUrl = getFrontendUrl('/Cours%20en%20Ligne.html', {
        'access-code': code,
        course: courseId
    });
    const emailContent = createCodeEmail({
        greeting: `Bonjour ${user.name},`,
        message: paymentConfirmed
            ? `Votre paiement pour la formation « ${COURSE_TITLES[courseId]} » a été confirmé. Voici votre code personnel pour accéder au cours.`
            : `Voici votre code personnel pour accéder à la formation « ${COURSE_TITLES[courseId]} ».`,
        code,
        buttonLabel: 'Ouvrir le cours',
        buttonUrl: courseUrl,
        note: 'Le code est personnel et reste valable tant que votre accès à la formation est actif. Si vous n’êtes pas déjà connecté(e), connectez-vous : le code restera prêt dans le cours.'
    });
    await sendEmail({
        to: user.email,
        ...(adminCopyEmails.length ? { bcc: adminCopyEmails } : {}),
        subject: `${paymentConfirmed ? 'Paiement confirmé — ' : ''}code d’accès ${COURSE_TITLES[courseId]} | Competence Academy`,
        ...emailContent
    });
};

const sendCoursePaymentReceipt = async (payment) => {
    const claimTime = new Date();
    const claim = await CoursePayment.findOneAndUpdate({
        _id: payment._id,
        receiptEmailSentAt: null,
        $or: [
            { receiptEmailClaimedAt: null },
            { receiptEmailClaimedAt: { $exists: false } },
            { receiptEmailClaimedAt: { $lt: new Date(claimTime.getTime() - 5 * 60 * 1000) } }
        ]
    }, {
        $set: { receiptEmailClaimedAt: claimTime }
    }, { new: true     }).select('userId courseId provider paymentMethod amount currencyCode mchTransactionRef requestId paidAt');
    if (!claim) return;

    try {
        const user = await User.findById(claim.userId).select('name email');
        if (!user) throw new Error('Paid course payment references a missing student account.');
        const access = await CourseEnrollmentAccess.findOne({
            userId: claim.userId,
            courseId: claim.courseId
        }).select('+encryptedCode');
        if (!access?.encryptedCode) throw new Error('Paid course payment has no recoverable course access code.');

        const paidAt = claim.paidAt || new Date();
        const formattedDate = new Intl.DateTimeFormat('fr-HT', {
            dateStyle: 'long',
            timeStyle: 'short',
            timeZone: 'America/Port-au-Prince'
        }).format(paidAt);
        const formattedAmount = `${new Intl.NumberFormat('fr-HT').format(claim.amount)} ${claim.currencyCode}`;
        const studentName = escapeHtml(user.name);
        const courseName = escapeHtml(COURSE_TITLES[claim.courseId]);
        const safeDate = escapeHtml(formattedDate);
        const safeAmount = escapeHtml(formattedAmount);
        const accessCode = decryptCourseAccessCode(access.encryptedCode);
        const safeAccessCode = escapeHtml(accessCode);
        const paymentMethodLabel = claim.paymentMethod === 'natcash' ? 'NatCash'
            : claim.paymentMethod === 'card' ? 'Carte bancaire'
                : claim.paymentMethod === 'moncash' ? 'MonCash'
                    : claim.provider.toUpperCase();
        const safeProvider = escapeHtml(paymentMethodLabel);
        const transactionReference = claim.requestId || claim.mchTransactionRef;
        const safeReference = escapeHtml(transactionReference);

        await sendEmail({
            to: user.email,
            subject: `Reçu de paiement — ${COURSE_TITLES[claim.courseId]} | Competence Academy`,
            text: [
                'REÇU DE PAIEMENT — COMPETENCE ACADEMY',
                `Étudiant : ${user.name}`,
                `Date : ${formattedDate}`,
                `Montant : ${formattedAmount}`,
                `Formation : ${COURSE_TITLES[claim.courseId]}`,
                `Mode de paiement : ${paymentMethodLabel}`,
                `Référence de transaction : ${transactionReference}`,
                `Code d’accès : ${accessCode}`,
                'Statut : Paiement confirmé'
            ].join('\n'),
            html: `
                <div style="margin:0;padding:32px 16px;background:#f3f6fb;font-family:Arial,sans-serif;color:#000641">
                    <div style="max-width:560px;margin:0 auto;padding:32px;border:1px solid #dbe3ee;border-radius:16px;background:#fff">
                        <p style="margin:0 0 8px;color:#000641;font-size:13px;font-weight:bold;letter-spacing:2px">COMPETENCE ACADEMY</p>
                        <h1 style="margin:0 0 8px;color:#000641;font-size:24px">Reçu de paiement</h1>
                        <p style="margin:0 0 24px;color:#15803d;font-weight:bold">Paiement confirmé</p>
                        <p style="margin:0 0 18px">Bonjour ${studentName}, voici le récapitulatif de votre paiement.</p>
                        <table style="width:100%;border-collapse:collapse">
                            <tr><td style="padding:12px;border-bottom:1px solid #e2e8f0;color:#64748b">Étudiant</td><td style="padding:12px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:bold">${studentName}</td></tr>
                            <tr><td style="padding:12px;border-bottom:1px solid #e2e8f0;color:#64748b">Date</td><td style="padding:12px;border-bottom:1px solid #e2e8f0;text-align:right">${safeDate}</td></tr>
                            <tr><td style="padding:12px;border-bottom:1px solid #e2e8f0;color:#64748b">Formation</td><td style="padding:12px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:bold">${courseName}</td></tr>
                            <tr><td style="padding:12px;border-bottom:1px solid #e2e8f0;color:#64748b">Montant</td><td style="padding:12px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:bold">${safeAmount}</td></tr>
                            <tr><td style="padding:12px;border-bottom:1px solid #e2e8f0;color:#64748b">Paiement</td><td style="padding:12px;border-bottom:1px solid #e2e8f0;text-align:right">${safeProvider}</td></tr>
                            <tr><td style="padding:12px;border-bottom:1px solid #e2e8f0;color:#64748b">Référence de transaction</td><td style="padding:12px;border-bottom:1px solid #e2e8f0;text-align:right;overflow-wrap:anywhere">${safeReference}</td></tr>
                            <tr><td style="padding:12px;color:#64748b">Code d’accès au cours</td><td style="padding:12px;text-align:right;font-weight:bold;letter-spacing:1px;overflow-wrap:anywhere">${safeAccessCode}</td></tr>
                        </table>
                        <p style="margin:24px 0 0;color:#64748b;font-size:13px">Conservez ce reçu comme preuve de paiement. Merci d’avoir choisi Competence Academy.</p>
                    </div>
                </div>`
        });
        await CoursePayment.updateOne(
            { _id: claim._id, receiptEmailClaimedAt: claimTime },
            { $set: { receiptEmailSentAt: new Date() }, $unset: { receiptEmailClaimedAt: 1 } }
        );
    } catch (error) {
        await CoursePayment.updateOne(
            { _id: claim._id, receiptEmailClaimedAt: claimTime },
            { $unset: { receiptEmailClaimedAt: 1 } }
        );
        throw error;
    }
};

const issueCourseAccessCode = async (user, courseId, { paymentConfirmed = false } = {}) => {
    const code = generateCourseAccessCode(courseId);
    const grantedAt = new Date();
    const encryptedCode = encryptCourseAccessCode(code);
    const existingAccess = await CourseEnrollmentAccess.findOne({ userId: user._id, courseId })
        .select('+encryptedCode');
    const previousCodeHash = existingAccess?.codeHash;
    const previousEncryptedCode = existingAccess?.encryptedCode;
    const previousGrantedAt = existingAccess?.grantedAt;

    if (existingAccess) {
        existingAccess.codeHash = hashResetCode(code);
        existingAccess.encryptedCode = encryptedCode;
        existingAccess.grantedAt = grantedAt;
        await existingAccess.save();
    } else {
        await CourseEnrollmentAccess.create({
            userId: user._id,
            courseId,
            codeHash: hashResetCode(code),
            encryptedCode,
            grantedAt
        });
    }

    try {
        await sendCourseAccessCodeEmail(user, courseId, code, paymentConfirmed);
    } catch (error) {
        if (existingAccess) {
            existingAccess.codeHash = previousCodeHash;
            existingAccess.encryptedCode = previousEncryptedCode || '';
            existingAccess.grantedAt = previousGrantedAt;
            await existingAccess.save();
        } else {
            await CourseEnrollmentAccess.deleteOne({ userId: user._id, courseId });
        }
        throw error;
    }

    return code;
};

const grantCourseAccess = async (user, courseId, options) => {
    const existingAccess = await CourseEnrollmentAccess.findOne({ userId: user._id, courseId });
    if (existingAccess) return false;
    await issueCourseAccessCode(user, courseId, options);
    return true;
};

const sendAccessConfirmationCode = async (user, code) => {
    await sendEmail({
        to: user.email,
        subject: 'Votre code de confirmation - Competence Academy',
        ...createCodeEmail({
            greeting: `Bonjour ${user.name},`,
            message: 'Utilisez ce code pour confirmer votre connexion à Competence Academy.',
            code,
            buttonLabel: 'Retourner à la connexion',
            buttonUrl: getFrontendUrl('/Login.html'),
            note: 'Ce code est personnel et expire dans 10 minutes. Ne le partagez avec personne.'
        })
    });
};

const createAccessConfirmation = async (user) => {
    const existingChallenge = await AccessConfirmation.findOne({ userId: user._id })
        .select('challengeId blockedUntil expiresAt lastSentAt');
    const now = new Date();
    if (existingChallenge?.blockedUntil && existingChallenge.blockedUntil > now) {
        const error = new Error('Trop de codes incorrects. Réessayez dans 10 minutes et vérifiez votre e-mail.');
        error.code = 'AUTH_CHALLENGE_LOCKED';
        error.retryAfterSeconds = Math.ceil((existingChallenge.blockedUntil.getTime() - now.getTime()) / 1000);
        throw error;
    }
    if (existingChallenge?.challengeId
        && existingChallenge.expiresAt > now
        && existingChallenge.lastSentAt
        && now.getTime() - existingChallenge.lastSentAt.getTime() < ACCESS_CONFIRMATION_RESEND_INTERVAL_MS) {
        return {
            challengeId: existingChallenge.challengeId,
            message: 'Un code a déjà été envoyé récemment. Vérifiez votre e-mail avant de demander un autre code.'
        };
    }

    const code = createResetCode();
    const challengeId = crypto.randomBytes(24).toString('hex');
    const expiresAt = new Date(Date.now() + ACCESS_CONFIRMATION_TTL_MS);
    const lastSentAt = new Date();
    await AccessConfirmation.findOneAndUpdate(
        { userId: user._id },
        { challengeId, codeHash: hashResetCode(code), attempts: 0, blockedUntil: null, lastSentAt, expiresAt },
        { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    try {
        await sendAccessConfirmationCode(user, code);
    } catch (error) {
        await AccessConfirmation.deleteOne({ userId: user._id, challengeId });
        throw error;
    }

    return {
        challengeId,
        message: 'Un code de confirmation vient d’être envoyé à votre adresse e-mail. Saisissez-le dans les 10 minutes.'
    };
};

const sendPasswordResetCode = async (email, code) => {
    await sendEmail({
        to: email,
        subject: 'Code de réinitialisation de votre mot de passe - Competence Academy',
        ...createCodeEmail({
            greeting: 'Bonjour,',
            message: 'Voici votre nouveau code de vérification pour réinitialiser votre mot de passe. Appuyez sur le bouton pour ouvrir le formulaire avec votre adresse e-mail et le code déjà renseignés.',
            code,
            buttonLabel: 'Réinitialiser mon mot de passe',
            buttonUrl: getFrontendUrl('/Login.html', { 'reset-code': code, email }),
            note: 'Le code expire dans 15 minutes. Vous devrez encore choisir un nouveau mot de passe pour terminer la réinitialisation.'
        })
    });
};

const isValidCourseAccessCode = async (userId, courseId, code) => {
    if (!code || code.length > 128) return false;
    const entry = await CourseEnrollmentAccess.findOne({ userId, courseId });
    if (!entry) return false;

    const submittedHash = Buffer.from(hashResetCode(code), 'hex');
    const expectedHash = Buffer.from(entry.codeHash, 'hex');
    return submittedHash.length === expectedHash.length && crypto.timingSafeEqual(submittedHash, expectedHash);
};

const serializeCourseProgress = (progress) => ({
    unlockedVideoIds: progress.unlockedVideoIds,
    completedVideoIds: progress.completedVideoIds
});

const getOrCreateCourseProgress = async (userId) => {
    let progress = await CourseProgress.findOne({ userId });
    if (progress) return progress;

    try {
        progress = await CourseProgress.create({ userId });
    } catch (error) {
        if (error.code !== 11000) throw error;
        progress = await CourseProgress.findOne({ userId });
        if (!progress) throw error;
    }
    return progress;
};

const getOrCreateHomeworkWindow = async ({ userId, task, moduleProgress, now = new Date() }) => {
    const durationHours = Number(task.durationHours);
    if (!Number.isFinite(durationHours) || durationHours <= 0) return null;
    const taskCreatedAt = new Date(task.createdAt || now).getTime();
    const moduleUnlockedAt = new Date(moduleProgress?.unlockedAt || now).getTime();
    const unlockedAt = new Date(Math.max(
        Number.isFinite(taskCreatedAt) ? taskCreatedAt : now.getTime(),
        Number.isFinite(moduleUnlockedAt) ? moduleUnlockedAt : now.getTime()
    ));
    const deadlineAt = new Date(unlockedAt.getTime() + durationHours * 60 * 60 * 1000);
    if (!Number.isFinite(deadlineAt.getTime())) {
        throw new Error('La durée du devoir produit une échéance invalide.');
    }
    try {
        return await StudentHomeworkWindow.findOneAndUpdate(
            { userId, taskId: task._id },
            {
                $setOnInsert: {
                    userId,
                    courseId: task.courseId,
                    taskId: task._id,
                    status: 'open',
                    unlockedAt,
                    deadlineAt
                }
            },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );
    } catch (error) {
        if (error.code !== 11000) throw error;
        const existing = await StudentHomeworkWindow.findOne({ userId, taskId: task._id });
        if (!existing) throw error;
        return existing;
    }
};

const expireStudentHomeworkWindows = async (userId, now = new Date()) => StudentHomeworkWindow.updateMany(
    {
        userId,
        status: 'open',
        deadlineAt: { $lt: new Date(now.getTime() - HOMEWORK_GRACE_MS) }
    },
    { $set: { status: 'refused', refusalReason: 'deadline' } }
);
const expireAllHomeworkWindows = async (now = new Date()) => StudentHomeworkWindow.updateMany(
    {
        status: 'open',
        deadlineAt: { $lt: new Date(now.getTime() - HOMEWORK_GRACE_MS) }
    },
    { $set: { status: 'refused', refusalReason: 'deadline' } }
);
const markExpiredHomeworkAsSatisfied = async (userId, taskIds, statusByTaskId) => {
    if (!taskIds.length) return;
    const expired = await StudentHomeworkWindow.find({
        userId,
        taskId: { $in: taskIds },
        status: 'refused',
        refusalReason: { $in: ['deadline', 'review_expired'] }
    }).select('taskId').lean();
    expired.forEach((window) => statusByTaskId.set(String(window.taskId), 'approuve'));
};
const hasStudentCourseAccess = (userId, courseId) => hasHomeworkCourseAccess(
    CourseEnrollmentAccess,
    userId,
    courseId
);

const synchronizeQuizModuleProgress = async (userId, courseId, courseProgress) => {
    const modules = await QuizModule.find({ courseId, active: true, key: { $ne: 'unclassified' } })
        .sort({ sortOrder: 1, _id: 1 })
        .lean();
    const synchronized = [];
    const assignmentTasks = modules.length
        ? await CourseAssignment.find({
            courseId,
            moduleId: { $in: modules.map((module) => module._id) },
            active: true
        }).select('_id moduleId courseId createdAt durationHours').lean()
        : [];
    const assignmentTaskIds = assignmentTasks.map((task) => task._id);
    const latestSubmissions = assignmentTaskIds.length
        ? await StudentAssignment.aggregate([
            {
                $match: {
                    userId: new mongoose.Types.ObjectId(String(userId)),
                    taskId: { $in: assignmentTaskIds }
                }
            },
            { $sort: { createdAt: -1, _id: -1 } },
            { $group: { _id: '$taskId', status: { $first: '$status' } } }
        ])
        : [];
    const latestStatusByTaskId = new Map(latestSubmissions.map((submission) => [
        String(submission._id),
        submission.status || 'en_attente'
    ]));
    const synchronizationNow = new Date();
    await expireStudentHomeworkWindows(userId, synchronizationNow);
    await markExpiredHomeworkAsSatisfied(userId, assignmentTaskIds, latestStatusByTaskId);
    const assignmentTasksByModuleId = new Map();
    assignmentTasks.forEach((task) => {
        const key = String(task.moduleId);
        const groupedTasks = assignmentTasksByModuleId.get(key) || [];
        groupedTasks.push(task);
        assignmentTasksByModuleId.set(key, groupedTasks);
    });
    let previousModulesPassed = true;
    let previousHomeworkApproved = true;
    const completedVideoIds = new Set(courseProgress.completedVideoIds || []);

    for (const module of modules) {
        const videoIds = module.videoIds || [];
        const videosCompleted = videoIds.every((videoId) => completedVideoIds.has(videoId));
        const availableQuestions = module.quizActive
            ? await QuizQuestion.countDocuments({
                formation: module.formation,
                moduleId: module._id,
                active: true,
                question: { $not: /^Dans la formation .+ \(question \d+\)\s*\?$/i }
            })
            : 0;
        const quizRequired = Boolean(module.quizActive && availableQuestions >= module.questionCount);
        const filter = { userId: String(userId), formation: module.formation, moduleId: module._id };
        let progress = await QuizModuleProgress.findOne(filter);
        const isNewProgress = !progress;
        if (!progress) {
            try {
                progress = await QuizModuleProgress.create({
                    ...filter,
                    status: previousModulesPassed && previousHomeworkApproved ? 'en_cours' : 'verrouille'
                });
            } catch (error) {
                if (error.code !== 11000) throw error;
                progress = await QuizModuleProgress.findOne(filter);
                if (!progress) throw error;
            }
        }

        const wasPassed = progress.status === 'reussi' || progress.manuallyUnlocked;
        let nextStatus = progress.status;
        if (wasPassed
            || (isNewProgress && videoIds.length > 0 && videosCompleted && previousHomeworkApproved)
            || (videosCompleted && !quizRequired && previousModulesPassed && previousHomeworkApproved)) {
            nextStatus = 'reussi';
        } else if (previousModulesPassed && previousHomeworkApproved) {
            nextStatus = videosCompleted && quizRequired ? 'quiz_a_passer' : 'en_cours';
        } else if (!wasPassed) {
            nextStatus = 'verrouille';
        }
        if (wasPassed) nextStatus = 'reussi';
        if (nextStatus !== progress.status || (nextStatus !== 'verrouille' && !progress.unlockedAt)) {
            progress.status = nextStatus;
            if (nextStatus !== 'verrouille' && !progress.unlockedAt) progress.unlockedAt = new Date();
            if (nextStatus === 'reussi' && !progress.passedAt) progress.passedAt = new Date();
            await progress.save();
        }

        const moduleTasks = assignmentTasksByModuleId.get(String(module._id)) || [];
        if (nextStatus !== 'verrouille') {
            for (const task of moduleTasks) {
                if (!Number.isFinite(Number(task.durationHours)) || Number(task.durationHours) <= 0
                    || !isAssignmentApplicableToStudent(progress, task)) continue;
                const homeworkWindow = await getOrCreateHomeworkWindow({
                    userId,
                    task,
                    moduleProgress: progress,
                    now: synchronizationNow
                });
                if (homeworkWindow?.status === 'open'
                    && isHomeworkExpired(homeworkWindow.deadlineAt, synchronizationNow)) {
                    await StudentHomeworkWindow.updateOne(
                        { _id: homeworkWindow._id, status: 'open' },
                        { $set: { status: 'refused', refusalReason: 'deadline' } }
                    );
                    homeworkWindow.status = 'refused';
                    homeworkWindow.refusalReason = 'deadline';
                }
                if (homeworkWindow?.status === 'refused' && homeworkWindow.refusalReason === 'deadline') {
                    latestStatusByTaskId.set(String(task._id), 'approuve');
                }
            }
        }

        synchronized.push({
            module,
            progress,
            quizRequired,
            videosCompleted
        });
        const moduleAssignmentsApproved = hasModuleAssignmentsApproved(
            progress,
            moduleTasks,
            latestStatusByTaskId
        );
        previousModulesPassed = nextStatus === 'reussi';
        previousHomeworkApproved = previousHomeworkApproved && moduleAssignmentsApproved;
    }

    for (const entry of synchronized) {
        if (!entry.progress || entry.progress.status === 'verrouille' || !entry.module.videoIds?.length) continue;
        const firstVideoId = entry.module.videoIds[0];
        if (!completedVideoIds.has(firstVideoId) && !courseProgress.unlockedVideoIds.includes(firstVideoId)) {
            courseProgress.unlockedVideoIds.addToSet(firstVideoId);
        }
    }
    if (courseProgress.isModified('unlockedVideoIds')) await courseProgress.save();
    return synchronized;
};

const isCourseVideoModuleUnlocked = async (userId, courseId, videoId, courseProgress) => {
    const modules = await synchronizeQuizModuleProgress(userId, courseId, courseProgress);
    if (!modules.length) return { allowed: true, module: null };
    const videoIndex = getCourseVideoIndex(courseId, videoId);
    const targetIndex = modules.findIndex((entry) => (entry.module.videoIds || []).includes(videoId));
    const requiredBefore = modules.filter((entry, index) => {
        if (targetIndex >= 0) return index < targetIndex;
        const indexes = (entry.module.videoIds || []).map((id) => getCourseVideoIndex(courseId, id));
        return indexes.length > 0 && Math.max(...indexes) < videoIndex;
    });
    const blockedModule = requiredBefore.find((entry) => entry.progress.status !== 'reussi');
    if (blockedModule) {
        return {
            allowed: false,
            module: targetIndex >= 0 ? modules[targetIndex].module : null,
            blockedBy: blockedModule.module
        };
    }

    const requiredModuleIds = requiredBefore.map((entry) => entry.module._id);
    const requiredTasks = requiredModuleIds.length
        ? await CourseAssignment.find({
            courseId,
            moduleId: { $in: requiredModuleIds },
            active: true
        }).select('_id moduleId createdAt').lean()
        : [];
    let latestStatusByTaskId = new Map();
    if (requiredTasks.length) {
        const latestSubmissions = await StudentAssignment.aggregate([
            {
                $match: {
                    userId: new mongoose.Types.ObjectId(String(userId)),
                    taskId: { $in: requiredTasks.map((task) => task._id) }
                }
            },
            { $sort: { createdAt: -1, _id: -1 } },
            { $group: { _id: '$taskId', status: { $first: '$status' } } }
        ]);
        latestStatusByTaskId = new Map(latestSubmissions.map((submission) => [
            String(submission._id),
            submission.status || 'en_attente'
        ]));
    }
    await expireStudentHomeworkWindows(userId);
    await markExpiredHomeworkAsSatisfied(userId, requiredTasks.map((task) => task._id), latestStatusByTaskId);
    const progressByModuleId = new Map(requiredBefore.map((entry) => [
        String(entry.module._id),
        entry.progress
    ]));
    const blockedAssignmentTask = requiredTasks.find((task) => !hasModuleAssignmentsApproved(
        progressByModuleId.get(String(task.moduleId)),
        requiredTasks.filter((candidate) => String(candidate.moduleId) === String(task.moduleId)),
        latestStatusByTaskId
    ));
    const blockedAssignmentModule = blockedAssignmentTask
        ? requiredBefore.find((entry) => String(entry.module._id) === String(blockedAssignmentTask.moduleId))
        : null;
    return {
        allowed: !blockedAssignmentModule,
        module: targetIndex >= 0 ? modules[targetIndex].module : null,
        blockedBy: blockedAssignmentModule?.module || null,
        blockedByAssignment: Boolean(blockedAssignmentModule)
    };
};

const recordVideoWatchProgress = async ({ userId, videoId, watchSessionId, currentTime, duration }) => {
    if (!mongoose.isValidObjectId(watchSessionId)
        || !Number.isFinite(currentTime)
        || !Number.isFinite(duration)
        || currentTime < 0
        || duration <= 0
        || duration > 8 * 60 * 60) {
        return { error: 'Progression vidéo invalide.' };
    }

    const watchSession = await VideoWatchSession.findOne({
        _id: watchSessionId,
        userId,
        videoId,
        expiresAt: { $gt: new Date() }
    });
    if (!watchSession) return { error: 'Session vidéo expirée. Relancez la vidéo.' };

    if (currentTime > duration + 1
        || (watchSession.duration > 0
            && Math.abs(watchSession.duration - duration) > Math.max(3, duration * 0.02))) {
        return { error: 'Durée de la vidéo incohérente.' };
    }

    const now = new Date();
    const elapsedSeconds = Math.max(0, (now.getTime() - watchSession.lastReportedAt.getTime()) / 1000);
    const safePosition = Math.min(currentTime, duration);
    const forwardSeconds = safePosition - watchSession.lastPosition;
    if (forwardSeconds > elapsedSeconds * 1.75 + 2) {
        return { error: 'La vidéo a été avancée trop rapidement. Reprenez la lecture à partir de votre progression.' };
    }

    if (watchSession.duration === 0) watchSession.duration = duration;
    const watchedDelta = forwardSeconds > 0
        ? Math.min(forwardSeconds, elapsedSeconds + 1)
        : 0;
    if (forwardSeconds > 0) {
        watchSession.watchedSeconds = Math.min(
            duration,
            watchSession.watchedSeconds + watchedDelta
        );
    }
    watchSession.furthestPosition = Math.max(watchSession.furthestPosition, safePosition);
    watchSession.lastPosition = safePosition;
    watchSession.lastReportedAt = now;
    await watchSession.save();
    if (watchedDelta > 0) {
        const dayKey = now.toISOString().slice(0, 10);
        try {
            await CourseStudyActivity.findOneAndUpdate(
                { userId, dayKey },
                {
                    $inc: { watchedSeconds: watchedDelta },
                    $set: { lastStudyAt: now },
                    $setOnInsert: { userId, dayKey }
                },
                { upsert: true, new: true, runValidators: true }
            );
        } catch (error) {
            if (error.code !== 11000) throw error;
            await CourseStudyActivity.updateOne(
                { userId, dayKey },
                { $inc: { watchedSeconds: watchedDelta }, $set: { lastStudyAt: now } }
            );
        }
    }
    return { watchSession };
};

const requireStudentBearerToken = (req, res, next) => {
    if (!/^Bearer\s+\S+$/i.test(req.headers.authorization || '')) {
        return res.status(401).json({ success: false, message: 'Une session étudiant active est requise.' });
    }
    return next();
};

const authenticate = async (req, res, next) => {
    const token = req.cookies?.ca_token || req.headers.authorization?.replace(/^Bearer\s+/i, '');

    if (!token) {
        return res.status(401).json({ success: false, message: 'Non authentifié.' });
    }

    let decoded;
    try {
        decoded = jwt.verify(token, JWT_SECRET);
        if (decoded.accessConfirmed !== true) {
            return res.status(401).json({ success: false, message: 'Confirmation de connexion requise.' });
        }
    } catch (error) {
        return res.status(401).json({ success: false, message: 'Session expirée ou invalide.' });
    }

    try {
        const user = await User.findById(decoded.id)
            .select('email tokenVersion activeSessionId activeSessionExpiresAt isBlockedByAdmin');
        if (!user) {
            return res.status(401).json({ success: false, message: 'Session expirée ou invalide.' });
        }
        if (user.isBlockedByAdmin) {
            clearAuthCookies(res);
            return respondWithBlockedAccount(res);
        }
        if (decoded.tokenVersion !== user.tokenVersion) {
            return res.status(401).json({ success: false, message: 'Session expirée ou invalide.' });
        }
        const now = new Date();
        if (decoded.sessionId !== user.activeSessionId) {
            clearAuthCookies(res);
            return res.status(401).json({ success: false, message: ACTIVE_SESSION_CONFLICT_MESSAGE });
        }
        if (!user.activeSessionExpiresAt || user.activeSessionExpiresAt <= now) {
            clearAuthCookie(res);
            return res.status(401).json({ success: false, message: 'Session expirée ou invalide.' });
        }

        const refreshedSession = await User.findOne({
            _id: user._id,
            tokenVersion: decoded.tokenVersion,
            activeSessionId: decoded.sessionId,
            activeSessionExpiresAt: { $gt: now }
        }).select('_id');
        if (!refreshedSession) {
            clearAuthCookie(res);
            return res.status(401).json({ success: false, message: 'Session expirée ou invalide.' });
        }
        req.user = decoded;
        return next();
    } catch (error) {
        console.error('Authentication session validation error:', error);
        return res.status(500).json({ success: false, message: 'Impossible de vérifier la session.' });
    }
};

app.use('/api/quiz-proxy', authenticate, async (req, res) => {
    const quizPath = req.path;
    const isAllowedQuizRequest = (
        req.method === 'GET'
        && ['/quiz/dashboard', '/quiz/modules', '/student/certificates'].includes(quizPath)
    ) || (
        req.method === 'POST'
        && /^\/quiz\/modules\/[a-f\d]{24}\/(?:start|submit)$/i.test(quizPath)
    ) || (
        req.method === 'GET'
        && /^\/student\/certificates\/[a-f\d]{24}\/png$/i.test(quizPath)
    );
    if (!isAllowedQuizRequest) {
        return res.status(404).json({ success: false, message: 'Route Quiz introuvable.' });
    }

    const token = req.cookies?.ca_token
        || String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    if (!token) {
        return res.status(401).json({ success: false, message: 'Session étudiant requise.' });
    }

    const relativeUrl = req.originalUrl.slice('/api/quiz-proxy'.length);
    const upstreamUrl = new URL(`/api${relativeUrl}`, QUIZ_BACKEND_URL);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
        const headers = {
            Accept: req.get('accept') || 'application/json',
            Authorization: `Bearer ${token}`
        };
        const requestOptions = {
            method: req.method,
            headers,
            signal: controller.signal
        };
        if (req.method === 'POST') {
            headers['Content-Type'] = 'application/json';
            requestOptions.body = JSON.stringify(req.body || {});
        }

        const upstreamResponse = await fetch(upstreamUrl, requestOptions);
        const responseBody = Buffer.from(await upstreamResponse.arrayBuffer());
        res.status(upstreamResponse.status);
        res.set('Cache-Control', 'private, no-store');
        res.set('X-Content-Type-Options', 'nosniff');
        for (const headerName of ['Content-Type', 'Content-Disposition']) {
            const headerValue = upstreamResponse.headers.get(headerName);
            if (headerValue) res.set(headerName, headerValue);
        }
        return res.send(responseBody);
    } catch (error) {
        const statusCode = error.name === 'AbortError' ? 504 : 502;
        console.error('Authenticated student Quiz proxy failed:', error);
        return res.status(statusCode).json({
            success: false,
            message: statusCode === 504
                ? 'Le service Quiz a dépassé le délai de réponse.'
                : 'Le service Quiz est temporairement indisponible.'
        });
    } finally {
        clearTimeout(timeout);
    }
});

const STUDENT_ASSIGNMENT_MAX_BYTES = HOMEWORK_MAX_FILE_BYTES;
const studentAssignmentTypes = {
    '.pdf': { mime: 'application/pdf', signatures: [Buffer.from('%PDF-')] },
    '.doc': { mime: 'application/msword', signatures: [Buffer.from('d0cf11e0a1b11ae1', 'hex')] },
    '.docx': { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', signatures: [Buffer.from('504b0304', 'hex')] },
    '.xls': { mime: 'application/vnd.ms-excel', signatures: [Buffer.from('d0cf11e0a1b11ae1', 'hex')] },
    '.xlsx': { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', signatures: [Buffer.from('504b0304', 'hex')] },
    '.zip': { mime: 'application/zip', signatures: [Buffer.from('504b0304', 'hex')] },
    '.jpg': { mime: 'image/jpeg', signatures: [Buffer.from('ffd8ff', 'hex')] },
    '.jpeg': { mime: 'image/jpeg', signatures: [Buffer.from('ffd8ff', 'hex')] },
    '.png': { mime: 'image/png', signatures: [Buffer.from('89504e470d0a1a0a', 'hex')] },
    '.mp4': { mime: 'video/mp4', signatures: [Buffer.from('66747970', 'hex')] }
};
const hasExpectedCompoundDocumentStream = (contents, extension) => {
    const compoundSignature = Buffer.from('d0cf11e0a1b11ae1', 'hex');
    if (contents.length < 512 || !contents.subarray(0, 8).equals(compoundSignature)
        || contents.readUInt16LE(28) !== 0xfffe) return false;
    const sectorShift = contents.readUInt16LE(30);
    if (sectorShift !== 9 && sectorShift !== 12) return false;
    const sectorSize = 1 << sectorShift;
    const fatSectorCount = contents.readUInt32LE(44);
    const firstDirectorySector = contents.readUInt32LE(48);
    const fatSectorIds = [];
    for (let index = 0; index < 109; index += 1) {
        const sectorId = contents.readUInt32LE(76 + index * 4);
        if (sectorId !== 0xffffffff) fatSectorIds.push(sectorId);
    }
    let difatSectorId = contents.readUInt32LE(68);
    const difatSectorCount = contents.readUInt32LE(72);
    for (let index = 0; index < difatSectorCount && fatSectorIds.length < fatSectorCount; index += 1) {
        const sectorOffset = (difatSectorId + 1) * sectorSize;
        if (difatSectorId >= 0xfffffffa || sectorOffset + sectorSize > contents.length) return false;
        const entriesPerSector = sectorSize / 4;
        for (let entry = 0; entry < entriesPerSector - 1 && fatSectorIds.length < fatSectorCount; entry += 1) {
            const sectorId = contents.readUInt32LE(sectorOffset + entry * 4);
            if (sectorId !== 0xffffffff) fatSectorIds.push(sectorId);
        }
        difatSectorId = contents.readUInt32LE(sectorOffset + sectorSize - 4);
    }
    if (!fatSectorCount || fatSectorIds.length < fatSectorCount) return false;
    const fat = [];
    for (const sectorId of fatSectorIds.slice(0, fatSectorCount)) {
        const sectorOffset = (sectorId + 1) * sectorSize;
        if (sectorId >= 0xfffffffa || sectorOffset + sectorSize > contents.length) return false;
        for (let offset = 0; offset < sectorSize; offset += 4) {
            fat.push(contents.readUInt32LE(sectorOffset + offset));
        }
    }
    const streamNames = new Set();
    const visited = new Set();
    let directorySectorId = firstDirectorySector;
    while (directorySectorId !== 0xfffffffe && directorySectorId !== 0xffffffff) {
        if (directorySectorId >= fat.length || visited.has(directorySectorId)) return false;
        visited.add(directorySectorId);
        const sectorOffset = (directorySectorId + 1) * sectorSize;
        if (sectorOffset + sectorSize > contents.length) return false;
        for (let offset = 0; offset < sectorSize; offset += 128) {
            const nameLength = contents.readUInt16LE(sectorOffset + offset + 64);
            const entryType = contents.readUInt8(sectorOffset + offset + 66);
            if (entryType === 2 && nameLength >= 2 && nameLength <= 64 && nameLength % 2 === 0) {
                streamNames.add(contents.toString('utf16le', sectorOffset + offset, sectorOffset + offset + nameLength - 2));
            }
        }
        directorySectorId = fat[directorySectorId];
    }
    return extension === '.doc'
        ? streamNames.has('WordDocument')
        : streamNames.has('Workbook') || streamNames.has('Book');
};
const studentAssignmentTempDirectory = path.resolve(process.env.STUDENT_ASSIGNMENT_TEMP_DIR || os.tmpdir());
fs.mkdirSync(studentAssignmentTempDirectory, { recursive: true });
const courseDocumentsDirectory = path.resolve(
    process.env.COURSE_DOCUMENTS_DIR || path.join(__dirname, 'dokiman')
);
const courseDocumentFiles = {
    bureautique: 'word-guide.pdf',
    photographie: 'Vitesse_ISO.pdf',
    design: 'Illustrator_Logo.pdf',
    videographie: 'Cadrage_Pro.pdf',
    montage: 'Premiere_Pro.pdf',
    quickbooks: 'Guide_QuickBooks.pdf',
    surveillance: 'Guide_Camera.pdf'
};
const studentAssignmentUpload = multer({
    storage: multer.diskStorage({
        destination: studentAssignmentTempDirectory,
        filename: (req, file, callback) => callback(null, `${crypto.randomUUID()}${path.extname(file.originalname).toLowerCase()}`)
    }),
    limits: {
        fileSize: STUDENT_ASSIGNMENT_MAX_BYTES,
        files: 1,
        fields: 2,
        fieldSize: 256,
        fieldNameSize: 50,
        parts: 3
    },
    fileFilter: (req, file, callback) => {
        const extension = path.extname(file.originalname).toLowerCase();
        const allowed = studentAssignmentTypes[extension];
        if (!allowed || (file.mimetype && file.mimetype !== allowed.mime
            && !(extension === '.zip' && file.mimetype === 'application/x-zip-compressed'))) {
            callback(new Error('Type de fichier non autorisé.'));
            return;
        }
        req.studentAssignmentMimeType = allowed.mime;
        callback(null, true);
    }
});
const courseDocumentUpload = multer({
    storage: multer.diskStorage({
        destination: studentAssignmentTempDirectory,
        filename: (req, file, callback) => callback(null, `${crypto.randomUUID()}.pdf`)
    }),
    limits: {
        fileSize: STUDENT_ASSIGNMENT_MAX_BYTES,
        files: 1,
        fields: 0,
        parts: 1
    },
    fileFilter: (req, file, callback) => {
        if (path.extname(file.originalname).toLowerCase() !== '.pdf'
            || (file.mimetype && file.mimetype !== 'application/pdf')) {
            callback(new Error('Seuls les fichiers PDF sont autorisés.'));
            return;
        }
        callback(null, true);
    }
});
const parseStudentAssignment = (req, res, next) => {
    studentAssignmentUpload.single('file')(req, res, (error) => {
        if (!error) return next();
        const status = error.code === 'LIMIT_FILE_SIZE'
            ? 413
            : (error.message === 'Type de fichier non autorisé.' ? 415 : 400);
        return res.status(status).json({
            success: false,
            message: status === 413 ? 'Le fichier dépasse la limite de 20 Mo.' : error.message
        });
    });
};
const captureStudentAssignmentReceipt = (req, res, next) => {
    req.studentAssignmentReceivedAt = new Date();
    return next();
};
const parseCourseDocument = (req, res, next) => {
    courseDocumentUpload.single('file')(req, res, (error) => {
        if (!error) return next();
        const status = error.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
        return res.status(status).json({
            success: false,
            message: status === 413 ? 'Le document dépasse la limite de 20 Mo.' : error.message
        });
    });
};
const hasExpectedStudentAssignmentSignature = async (file) => {
    const extension = path.extname(file.originalname).toLowerCase();
    const handle = await fs.promises.open(file.path, 'r');
    try {
        const header = Buffer.alloc(16);
        const { bytesRead } = await handle.read(header, 0, header.length, 0);
        if (!isHomeworkFileSignatureValid(extension, header.subarray(0, bytesRead), studentAssignmentTypes)) {
            return false;
        }
        if (extension === '.mp4'
            && (bytesRead < 12 || header.readUInt32BE(0) < 12 || header.toString('ascii', 4, 8) !== 'ftyp')) {
            return false;
        }
        if (extension === '.doc' || extension === '.xls') {
            const contents = await fs.promises.readFile(file.path);
            return hasExpectedCompoundDocumentStream(contents, extension);
        }
        if (extension !== '.docx' && extension !== '.xlsx' && extension !== '.zip') return true;
        const contents = await fs.promises.readFile(file.path);
        const tailStart = Math.max(0, contents.length - 65557);
        const tail = contents.subarray(tailStart);
        const endRecordSignature = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
        const endRecordIndex = tail.lastIndexOf(endRecordSignature);
        if (endRecordIndex < 0 || endRecordIndex + 22 > tail.length) return false;
        const commentLength = tail.readUInt16LE(endRecordIndex + 20);
        if (endRecordIndex + 22 + commentLength !== tail.length) return false;
        const entryCount = tail.readUInt16LE(endRecordIndex + 10);
        const directorySize = tail.readUInt32LE(endRecordIndex + 12);
        const directoryOffset = tail.readUInt32LE(endRecordIndex + 16);
        if (directorySize === 0xffffffff || directoryOffset === 0xffffffff
            || directoryOffset + directorySize > contents.length) return false;
        const entries = [];
        let cursor = directoryOffset;
        const directoryEnd = directoryOffset + directorySize;
        for (let index = 0; index < entryCount; index += 1) {
            if (cursor + 46 > directoryEnd
                || contents.readUInt32LE(cursor) !== 0x02014b50) return false;
            const nameLength = contents.readUInt16LE(cursor + 28);
            const extraLength = contents.readUInt16LE(cursor + 30);
            const entryCommentLength = contents.readUInt16LE(cursor + 32);
            const entryEnd = cursor + 46 + nameLength + extraLength + entryCommentLength;
            if (entryEnd > directoryEnd) return false;
            entries.push(contents.toString('utf8', cursor + 46, cursor + 46 + nameLength));
            cursor = entryEnd;
        }
        if (cursor !== directoryEnd) return false;
        if (extension === '.docx') {
            return entries.includes('[Content_Types].xml') && entries.includes('word/document.xml');
        }
        if (extension === '.xlsx') {
            return entries.includes('[Content_Types].xml') && entries.includes('xl/workbook.xml');
        }
        return true;
    } finally {
        await handle.close();
    }
};
const getStudentAssignmentSha256 = async (filePath) => {
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
    return hash.digest('hex');
};
const hasExpectedCourseDocumentSignature = async (file) => {
    const handle = await fs.promises.open(file.path, 'r');
    try {
        const header = Buffer.alloc(5);
        const { bytesRead } = await handle.read(header, 0, header.length, 0);
        return bytesRead === header.length && header.equals(Buffer.from('%PDF-'));
    } finally {
        await handle.close();
    }
};
const sanitizeStudentAssignmentName = (value) => path.basename(String(value || '').replace(/\\/g, '/'))
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[^a-zA-Z0-9._ -]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 120) || 'devoir';

const createStudentRefreshToken = async ({ userId, sessionId, tokenVersion }) => {
    const jti = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + STUDENT_REFRESH_LIFETIME_MS);
    const token = jwt.sign(
        {
            id: String(userId),
            accessConfirmed: true,
            tokenVersion,
            sessionId,
            purpose: 'student-refresh',
            jti
        },
        JWT_SECRET,
        { expiresIn: '15d' }
    );
    await StudentRefreshToken.create({
        jti,
        userId,
        sessionId,
        tokenVersion,
        expiresAt
    });
    return token;
};

const isAdminTokenRevoked = async (jti) => {
    if (typeof jti !== 'string' || !jti) return true;
    return Boolean(await AdminRevokedToken.exists({ jti }));
};

const consumeAdminRefreshToken = async (decoded) => {
    if (!decoded?.jti || !Number.isFinite(decoded.exp)) {
        throw new Error('Jeton administrateur invalide.');
    }
    const result = await AdminRevokedToken.updateOne(
        { jti: decoded.jti },
        {
            $setOnInsert: {
                jti: decoded.jti,
                expiresAt: new Date(decoded.exp * 1000)
            }
        },
        { upsert: true }
    );
    if (result.upsertedCount !== 1) {
        throw new Error('Jeton de renouvellement déjà utilisé.');
    }
};

const revokeAdminTokenPair = async (accessToken, refreshToken) => {
    const verifyForRevocation = (token, audience, purpose) => {
        const decoded = jwt.verify(token, ADMIN_JWT_SECRET, {
            issuer: 'competence-academy',
            audience,
            ignoreExpiration: true
        });
        if (decoded.role !== 'admin' || decoded.purpose !== purpose
            || !isAllowedAdminEmail(decoded.email) || !decoded.jti
            || !Number.isFinite(decoded.exp)) {
            throw new Error('Jeton administrateur invalide.');
        }
        return decoded;
    };
    const accessDecoded = verifyForRevocation(accessToken, 'competence-academy-admin', 'admin-session');
    const refreshDecoded = verifyForRevocation(refreshToken, 'competence-academy-admin-refresh', 'admin-refresh');
    if (sanitizeEmail(accessDecoded.email) !== sanitizeEmail(refreshDecoded.email)) {
        throw new Error('Les jetons administrateur ne correspondent pas.');
    }
    const entries = [accessDecoded, refreshDecoded].map((decoded) => ({
        updateOne: {
            filter: { jti: decoded.jti },
            update: {
                $setOnInsert: {
                    jti: decoded.jti,
                    expiresAt: new Date(decoded.exp * 1000)
                }
            },
            upsert: true
        }
    }));
    await AdminRevokedToken.bulkWrite(entries, { ordered: false });
};

const createAdminSessionTokens = (email) => ({
    token: jwt.sign(
        { email, role: 'admin', purpose: 'admin-session' },
        ADMIN_JWT_SECRET,
        {
            expiresIn: ADMIN_JWT_EXPIRES_IN,
            issuer: 'competence-academy',
            audience: 'competence-academy-admin',
            jwtid: crypto.randomUUID()
        }
    ),
    refreshToken: jwt.sign(
        { email, role: 'admin', purpose: 'admin-refresh' },
        ADMIN_JWT_SECRET,
        {
            expiresIn: ADMIN_REFRESH_JWT_EXPIRES_IN,
            issuer: 'competence-academy',
            audience: 'competence-academy-admin-refresh',
            jwtid: crypto.randomUUID()
        }
    )
});

app.post('/api/admin/request-otp', adminOtpRequestLimiter, async (req, res) => {
    const email = sanitizeEmail(req.body?.email);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !isAllowedAdminEmail(email)) {
        return res.status(403).json({ success: false, message: 'Accès refusé.' });
    }

    const now = Date.now();
    for (const [challengeEmail, challenge] of adminOtpChallenges) {
        if (challenge.expiresAt <= now) adminOtpChallenges.delete(challengeEmail);
    }
    for (const [sentEmail, sentAt] of adminOtpLastSentAt) {
        if (now - sentAt > 15 * 60 * 1000) adminOtpLastSentAt.delete(sentEmail);
    }

    const lastSentAt = adminOtpLastSentAt.get(email) || 0;
    const retryAfterSeconds = Math.ceil((ADMIN_OTP_RESEND_INTERVAL_MS - (now - lastSentAt)) / 1000);
    if (retryAfterSeconds > 0) {
        return res.status(429).json({
            success: false,
            message: 'Un code vient d’être envoyé. Attendez son expiration avant d’en demander un autre.',
            retryAfterSeconds
        });
    }

    const code = String(crypto.randomInt(100000, 1000000));
    const linkToken = crypto.randomBytes(32).toString('hex');
    const expiresAt = now + ADMIN_OTP_TTL_MS;
    const codeHash = crypto.createHmac('sha256', ADMIN_JWT_SECRET)
        .update(`${email}:${code}`)
        .digest();
    const linkHash = crypto.createHmac('sha256', ADMIN_JWT_SECRET)
        .update(`${email}:${linkToken}`)
        .digest();
    adminOtpChallenges.set(email, { codeHash, linkHash, expiresAt, attempts: 0 });
    adminOtpLastSentAt.set(email, now);

    const adminPageUrl = getFrontendUrl('/Gestion%20Acces%20Cours.html', { adminToken: linkToken });
    try {
        await sendEmail({
            to: email,
            subject: 'Votre code temporaire d’administration - Competence Academy',
            text: `Votre code de confirmation est ${code}. Il expire dans 2 minutes.\n\nOuvrir l’administration et valider automatiquement le code : ${adminPageUrl}\n\nSi vous n’êtes pas à l’origine de cette demande, ignorez ce message.`,
            html: `
                <div style="margin:0;padding:32px 16px;background:#f3f6fb;font-family:Arial,sans-serif;color:#000641">
                    <div style="max-width:520px;margin:0 auto;padding:32px;border:1px solid #dbe3ee;border-radius:16px;background:#fff">
                        <p style="margin:0 0 8px;color:#000641;font-size:13px;font-weight:bold;letter-spacing:2px">COMPETENCE ACADEMY</p>
                        <h1 style="margin:0 0 16px;color:#000641;font-size:24px">Confirmation administrateur</h1>
                        <p style="margin:0 0 20px;line-height:1.6">Utilisez le code ci-dessous pour accéder à l’espace d’administration. Il n’est valable que pendant <strong>2 minutes</strong>.</p>
                        <div style="margin:0 0 24px;padding:20px;border:1px solid #dbe3ee;border-radius:12px;background:#f8fafc;text-align:center">
                            <span style="color:#64748b;font-size:12px;letter-spacing:2px">CODE DE CONFIRMATION</span>
                            <div style="margin-top:8px;color:#000641;font-family:monospace;font-size:36px;font-weight:bold;letter-spacing:8px;user-select:all">${code}</div>
                            <p style="margin:12px 0 0;color:#64748b;font-size:12px">Sélectionnez le code pour le copier.</p>
                        </div>
                        <p style="margin:0 0 24px;text-align:center">
                            <a href="${adminPageUrl}" style="display:inline-block;padding:13px 22px;border-radius:8px;background:#000641;color:#fff;font-weight:bold;text-decoration:none">Ouvrir l’administration et valider le code</a>
                        </p>
                        <p style="margin:0;color:#64748b;font-size:12px;line-height:1.5">Si vous n’êtes pas à l’origine de cette demande, ignorez ce message.</p>
                    </div>
                </div>`
        });
    } catch (error) {
        adminOtpChallenges.delete(email);
        console.error('Admin OTP email delivery failed:', error);
        return res.status(503).json({ success: false, message: 'Impossible d’envoyer le code de confirmation. Réessayez plus tard.' });
    }

    return res.json({ success: true, expiresAt });
});

app.post('/api/admin/verify-link', adminOtpVerifyLimiter, (req, res) => {
    const linkToken = String(req.body?.token || '').trim();
    if (!/^[a-f0-9]{64}$/i.test(linkToken)) {
        return res.status(401).json({ success: false, message: 'Lien expiré ou invalide. Demandez un nouveau code.' });
    }

    const now = Date.now();
    let matchedEmail = '';
    let matchedChallenge;
    for (const [email, challenge] of adminOtpChallenges) {
        if (challenge.expiresAt <= now) {
            adminOtpChallenges.delete(email);
            continue;
        }
        if (!challenge.linkHash || challenge.linkHash.length !== 32) continue;
        const emailHash = crypto.createHmac('sha256', ADMIN_JWT_SECRET)
            .update(`${email}:${linkToken}`)
            .digest();
        if (crypto.timingSafeEqual(emailHash, challenge.linkHash)) {
            matchedEmail = email;
            matchedChallenge = challenge;
            break;
        }
    }
    if (!matchedChallenge || !isAllowedAdminEmail(matchedEmail)) {
        return res.status(401).json({ success: false, message: 'Lien expiré ou déjà utilisé. Demandez un nouveau code.' });
    }

    adminOtpChallenges.delete(matchedEmail);
    const tokens = createAdminSessionTokens(matchedEmail);
    return res.json({
        success: true,
        ...tokens,
        expiresIn: 60 * 60,
        refreshExpiresIn: 15 * 24 * 60 * 60,
        email: matchedEmail
    });
});

app.post('/api/admin/verify-otp', adminOtpVerifyLimiter, (req, res) => {
    const email = sanitizeEmail(req.body?.email);
    const code = String(req.body?.code || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !isAllowedAdminEmail(email)) {
        return res.status(403).json({ success: false, message: 'Accès refusé.' });
    }

    const challenge = adminOtpChallenges.get(email);
    if (!challenge || challenge.expiresAt <= Date.now() || !/^\d{6}$/.test(code)) {
        adminOtpChallenges.delete(email);
        return res.status(401).json({ success: false, message: 'Code expiré ou invalide.' });
    }

    const submittedHash = crypto.createHmac('sha256', ADMIN_JWT_SECRET)
        .update(`${email}:${code}`)
        .digest();
    if (submittedHash.length !== challenge.codeHash.length
        || !crypto.timingSafeEqual(submittedHash, challenge.codeHash)) {
        challenge.attempts += 1;
        if (challenge.attempts >= ADMIN_OTP_MAX_ATTEMPTS) adminOtpChallenges.delete(email);
        return res.status(401).json({ success: false, message: 'Code expiré ou invalide.' });
    }

    adminOtpChallenges.delete(email);
    const tokens = createAdminSessionTokens(email);
    return res.json({
        success: true,
        ...tokens,
        expiresIn: 60 * 60,
        refreshExpiresIn: 15 * 24 * 60 * 60,
        email
    });
});

app.get('/api/admin/session', async (req, res) => {
    const authorization = String(req.get('authorization') || '');
    const tokenMatch = authorization.match(/^Bearer\s+(.+)$/i);
    if (!tokenMatch) {
        return res.status(401).json({ success: false, message: 'Session administrateur requise.' });
    }
    try {
        const decoded = jwt.verify(tokenMatch[1], ADMIN_JWT_SECRET, {
            issuer: 'competence-academy',
            audience: 'competence-academy-admin'
        });
        if (decoded.role !== 'admin' || decoded.purpose !== 'admin-session'
            || !isAllowedAdminEmail(decoded.email) || !decoded.jti
            || await isAdminTokenRevoked(decoded.jti)) {
            return res.status(401).json({ success: false, message: 'Session administrateur invalide.' });
        }
        return res.json({ success: true, email: sanitizeEmail(decoded.email) });
    } catch (error) {
        if (error.name !== 'JsonWebTokenError' && error.name !== 'TokenExpiredError') {
            console.error('Admin session validation error:', error);
            return res.status(500).json({ success: false, message: 'Impossible de vérifier la session administrateur.' });
        }
        return res.status(401).json({ success: false, message: 'Session administrateur expirée ou invalide.' });
    }
});

app.post('/api/admin/session/refresh', async (req, res) => {
    const refreshToken = String(req.body?.refreshToken || '');
    if (!refreshToken) {
        return res.status(401).json({ success: false, message: 'Session de renouvellement requise.' });
    }
    try {
        const decoded = jwt.verify(refreshToken, ADMIN_JWT_SECRET, {
            issuer: 'competence-academy',
            audience: 'competence-academy-admin-refresh'
        });
        if (decoded.role !== 'admin' || decoded.purpose !== 'admin-refresh'
            || !isAllowedAdminEmail(decoded.email) || !decoded.jti
            || await isAdminTokenRevoked(decoded.jti)) {
            return res.status(401).json({ success: false, message: 'Session de renouvellement invalide.' });
        }
        await consumeAdminRefreshToken(decoded);
        const tokens = createAdminSessionTokens(sanitizeEmail(decoded.email));
        res.set('Cache-Control', 'no-store');
        return res.json({
            success: true,
            token: tokens.token,
            refreshToken: tokens.refreshToken,
            expiresIn: 60 * 60,
            refreshExpiresIn: 15 * 24 * 60 * 60
        });
    } catch (error) {
        if (error.name !== 'JsonWebTokenError' && error.name !== 'TokenExpiredError'
            && error.message !== 'Jeton de renouvellement déjà utilisé.') {
            console.error('Admin session refresh failed:', error);
            return res.status(500).json({ success: false, message: 'Impossible de renouveler la session administrateur.' });
        }
        return res.status(401).json({ success: false, message: 'Session expirée. Une nouvelle authentification est requise.' });
    }
});

app.post('/api/admin/session/logout', async (req, res) => {
    const authorization = String(req.get('authorization') || '');
    const tokenMatch = authorization.match(/^Bearer\s+(.+)$/i);
    const refreshToken = String(req.body?.refreshToken || '');
    if (!tokenMatch || !refreshToken) {
        return res.status(401).json({ success: false, message: 'Session administrateur requise.' });
    }
    try {
        await revokeAdminTokenPair(tokenMatch[1], refreshToken);
        res.set('Cache-Control', 'no-store');
        return res.json({ success: true, message: 'Session administrateur révoquée.' });
    } catch (error) {
        if (error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError'
            || error.message === 'Jeton administrateur invalide.'
            || error.message === 'Les jetons administrateur ne correspondent pas.') {
            return res.status(401).json({ success: false, message: 'Session administrateur invalide.' });
        }
        console.error('Admin session logout failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible de révoquer la session administrateur.' });
    }
});

const requireCourseAdmin = async (req, res, next) => {
    const authorization = String(req.get('authorization') || '');
    const tokenMatch = authorization.match(/^Bearer\s+(.+)$/i);
    if (!tokenMatch) {
        return res.status(401).json({ success: false, message: 'Session administrateur requise.' });
    }
    try {
        const decoded = jwt.verify(tokenMatch[1], ADMIN_JWT_SECRET, {
            issuer: 'competence-academy',
            audience: 'competence-academy-admin'
        });
        if (decoded.role !== 'admin' || decoded.purpose !== 'admin-session'
            || !isAllowedAdminEmail(decoded.email) || !decoded.jti
            || await isAdminTokenRevoked(decoded.jti)) {
            return res.status(401).json({ success: false, message: 'Session administrateur invalide.' });
        }
        req.admin = { email: sanitizeEmail(decoded.email) };
        return next();
    } catch (error) {
        if (error.name !== 'JsonWebTokenError' && error.name !== 'TokenExpiredError') {
            console.error('Admin session validation error:', error);
            return res.status(500).json({ success: false, message: 'Impossible de vérifier la session administrateur.' });
        }
        return res.status(401).json({ success: false, message: 'Session administrateur expirée ou invalide.' });
    }
};

app.get('/api/admin/blocked-accounts', requireCourseAdmin, async (req, res) => {
    try {
        const accounts = await User.find({ isBlockedByAdmin: true })
            .select('name email blockedReason blockedAt')
            .sort({ blockedAt: -1, _id: -1 })
            .lean();
        res.set('Cache-Control', 'private, no-store');
        return res.json({ success: true, accounts });
    } catch (error) {
        console.error('Blocked account list failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible de charger les comptes bloqués.' });
    }
});

app.post('/api/admin/blocked-accounts/:id/unblock', requireCourseAdmin, async (req, res) => {
    const accountId = String(req.params.id || '');
    if (!mongoose.Types.ObjectId.isValid(accountId)) {
        return res.status(400).json({ success: false, message: 'Identifiant de compte invalide.' });
    }
    try {
        const account = await User.findOneAndUpdate(
            { _id: accountId, isBlockedByAdmin: true },
            {
                $set: {
                    isBlockedByAdmin: false,
                    blockedReason: null,
                    blockedAt: null,
                    lockStage: 0,
                    lockUntil: null,
                    failedLoginAttempts: 0,
                    resetRequestCount: 0,
                    loginFailedAttempts: 0,
                    loginBlockedUntil: null
                }
            },
            { new: true, runValidators: true }
        ).select('name email isBlockedByAdmin blockedReason blockedAt');
        if (!account) {
            return res.status(404).json({ success: false, message: 'Compte bloqué introuvable.' });
        }
        res.set('Cache-Control', 'private, no-store');
        return res.json({ success: true, account });
    } catch (error) {
        console.error('Blocked account unblock failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible de débloquer ce compte.' });
    }
});

app.get('/api/admin/accounts', requireCourseAdmin, async (req, res) => {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
    const search = String(req.query.search || '').trim().slice(0, 100);
    const filter = {};
    if (search) {
        const escapedSearch = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        filter.$or = [
            { name: { $regex: escapedSearch, $options: 'i' } },
            { email: { $regex: escapedSearch, $options: 'i' } }
        ];
    }

    try {
        const [accountCount, accounts] = await Promise.all([
            User.countDocuments(filter),
            User.find(filter)
                .select('name email registeredCourse isLoggedIn activeSessionExpiresAt activeSessionTokenExpiresAt createdAt')
                .sort({ createdAt: -1, _id: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean()
        ]);
        const now = Date.now();
        return res.json({
            success: true,
            accountCount,
            page,
            pages: Math.max(1, Math.ceil(accountCount / limit)),
            accounts: accounts.map((account) => ({
                id: String(account._id),
                name: account.name,
                email: account.email,
                registeredCourse: account.registeredCourse,
                createdAt: account.createdAt,
                isLoggedIn: account.isLoggedIn === true
                    && Boolean(account.activeSessionExpiresAt)
                    && account.activeSessionExpiresAt.getTime() > now
            }))
        });
    } catch (error) {
        console.error('Admin account list error:', error);
        return res.status(500).json({ success: false, message: 'Impossible de charger la liste des comptes.' });
    }
});

const dashboardOnlineExpression = (prefix = '', now = new Date()) => {
    const field = (name) => `$${prefix}${name}`;
    return {
        $and: [
            { $eq: [field('isLoggedIn'), true] },
            { $gt: [field('activeSessionExpiresAt'), now] },
            { $gt: [field('last_seen'), new Date(now.getTime() - 90 * 1000)] }
        ]
    };
};

const dashboardPresenceStatusExpression = (now = new Date()) => {
    const lastSeen = '$last_seen';
    const inactiveBefore = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    return {
        $switch: {
            branches: [
                { case: dashboardOnlineExpression('', now), then: 'online' },
                { case: { $eq: [{ $ifNull: [lastSeen, null] }, null] }, then: 'never' },
                { case: { $lt: [lastSeen, inactiveBefore] }, then: 'inactive' }
            ],
            default: 'offline'
        }
    };
};

const PENDING_PAYMENT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const PENDING_PAYMENT_CLEANUP_INTERVAL_MS = 15 * 60 * 1000;
let pendingPaymentCleanupRunning = false;

const expireStalePendingPayments = async () => {
    if (pendingPaymentCleanupRunning) return;
    pendingPaymentCleanupRunning = true;
    try {
        const cutoff = new Date(Date.now() - PENDING_PAYMENT_MAX_AGE_MS);
        const stalePendingFilter = { status: 'PENDING', updatedAt: { $lt: cutoff } };
        const [coursePayments, registrations] = await Promise.all([
            CoursePayment.updateMany(stalePendingFilter, { $set: { status: 'CANCELLED' } }),
            Registration.updateMany(stalePendingFilter, { $set: { status: 'CANCELLED' } })
        ]);
        const expiredCount = coursePayments.modifiedCount + registrations.modifiedCount;
        if (expiredCount > 0) {
            console.info(`Expired stale pending payments: ${coursePayments.modifiedCount} course payments, ${registrations.modifiedCount} registrations.`);
        }
    } catch (error) {
        console.error('Pending payment expiration task failed:', error);
    } finally {
        pendingPaymentCleanupRunning = false;
    }
};

const aggregateDashboardPayments = (model, sixMonthStart, thirtyDayStart, rangeEnd, pendingSince) => model.aggregate([
    {
        $facet: {
            monthly: [
                {
                    $match: {
                        status: 'SUCCESSFUL',
                        currencyCode: COURSE_PAYMENT_CURRENCY,
                        paidAt: { $gte: sixMonthStart, $lt: rangeEnd }
                    }
                },
                {
                    $group: {
                        _id: { $dateToString: { format: '%Y-%m', date: '$paidAt', timezone: 'UTC' } },
                        amount: { $sum: '$amount' },
                        count: { $sum: 1 }
                    }
                }
            ],
            lastThirtyDays: [
                {
                    $match: {
                        status: 'SUCCESSFUL',
                        currencyCode: COURSE_PAYMENT_CURRENCY,
                        paidAt: { $gte: thirtyDayStart, $lt: rangeEnd }
                    }
                },
                { $group: { _id: null, amount: { $sum: '$amount' }, count: { $sum: 1 } } }
            ],
            pending: [
                {
                    $match: {
                        status: 'PENDING',
                        currencyCode: COURSE_PAYMENT_CURRENCY,
                        updatedAt: { $gte: pendingSince }
                    }
                },
                { $group: { _id: null, amount: { $sum: '$amount' }, count: { $sum: 1 } } }
            ]
        }
    }
]);

app.get('/api/admin/visitors/monthly', requireCourseAdmin, async (req, res) => {
    try {
        const monthKey = getPortAuPrinceMonthKey(new Date());
        const count = await MonthlyVisitor.countDocuments({ monthKey });
        res.set('Cache-Control', 'private, no-store');
        return res.json({ success: true, monthKey, count });
    } catch (error) {
        console.error('Admin monthly visitor count failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible de charger le nombre de visiteurs du mois.' });
    }
});

app.get('/api/admin/dashboard/overview', requireCourseAdmin, async (req, res) => {
    const rangeValue = String(req.query.range || '14');
    if (!['7', '14', '30'].includes(rangeValue)) {
        return res.status(400).json({ success: false, message: 'La période doit être de 7, 14 ou 30 jours.' });
    }

    const now = new Date();
    const rangeDays = Number(rangeValue);
    const todayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const rangeStart = new Date(todayStart.getTime() - (rangeDays - 1) * 24 * 60 * 60 * 1000);
    const rangeEnd = new Date(todayStart.getTime() + 24 * 60 * 60 * 1000);
    const sevenDayStart = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const thirtyDayStart = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const sixMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5, 1));
    const pendingPaymentStart = new Date(now.getTime() - PENDING_PAYMENT_MAX_AGE_MS);

    try {
        const dashboardSourceLabels = [
            'comptes étudiants',
            'accès aux formations',
            'paiements de formation',
            'paiements d’inscription',
            'bulletins en attente',
            'confirmations d’accès',
            'certificats',
            'historique de présence',
            'activité récente'
        ];
        const dashboardSources = await Promise.allSettled([
            User.aggregate([
                { $addFields: { _dashboardOnline: dashboardOnlineExpression('', now) } },
                {
                    $facet: {
                        counts: [
                            {
                                $group: {
                                    _id: null,
                                    total: { $sum: 1 },
                                    online: { $sum: { $cond: ['$_dashboardOnline', 1, 0] } },
                                    offline: {
                                        $sum: {
                                            $cond: [{
                                                $and: [
                                                    { $ne: [{ $ifNull: ['$last_seen', null] }, null] },
                                                    { $gte: ['$last_seen', new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000)] },
                                                    { $not: ['$_dashboardOnline'] }
                                                ]
                                            }, 1, 0]
                                        }
                                    },
                                    inactive: {
                                        $sum: {
                                            $cond: [{
                                                $and: [
                                                    { $ne: [{ $ifNull: ['$last_seen', null] }, null] },
                                                    { $lt: ['$last_seen', new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000)] }
                                                ]
                                            }, 1, 0]
                                        }
                                    },
                                    never: {
                                        $sum: {
                                            $cond: [{ $eq: [{ $ifNull: ['$last_seen', null] }, null] }, 1, 0]
                                        }
                                    },
                                    newSevenDays: {
                                        $sum: { $cond: [{ $gte: ['$createdAt', sevenDayStart] }, 1, 0] }
                                    },
                                    newThirtyDays: {
                                        $sum: { $cond: [{ $gte: ['$createdAt', thirtyDayStart] }, 1, 0] }
                                    }
                                }
                            }
                        ],
                        newAccountsByDay: [
                            { $match: { createdAt: { $gte: rangeStart, $lt: rangeEnd } } },
                            {
                                $group: {
                                    _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'UTC' } },
                                    count: { $sum: 1 }
                                }
                            }
                        ]
                    }
                }
            ]),
            CourseEnrollmentAccess.aggregate([
                {
                    $facet: {
                        accessCount: [{ $count: 'count' }],
                        byCourse: [
                            {
                                $lookup: {
                                    from: User.collection.name,
                                    localField: 'userId',
                                    foreignField: '_id',
                                    as: '_student'
                                }
                            },
                            { $unwind: '$_student' },
                            {
                                $group: {
                                    _id: '$courseId',
                                    students: { $sum: 1 },
                                    online: { $sum: { $cond: [dashboardOnlineExpression('_student.', now), 1, 0] } }
                                }
                            }
                        ]
                    }
                }
            ]),
            aggregateDashboardPayments(CoursePayment, sixMonthStart, thirtyDayStart, now, pendingPaymentStart),
            aggregateDashboardPayments(Registration, sixMonthStart, thirtyDayStart, now, pendingPaymentStart),
            StudentResult.countDocuments({ active: true, validated: false }),
            AccessConfirmation.countDocuments({ expiresAt: { $gt: now } }),
            StudentCertificate.distinct('studentId', { studentId: { $ne: null } }),
            StudentPresenceDay.aggregate([
                {
                    $facet: {
                        byDay: [
                            { $match: { dayStart: { $gte: rangeStart, $lt: rangeEnd } } },
                            {
                                $group: {
                                    _id: { $dateToString: { format: '%Y-%m-%d', date: '$dayStart', timezone: 'UTC' } },
                                    count: { $sum: 1 }
                                }
                            }
                        ],
                        trackingStart: [{ $group: { _id: null, firstSeen: { $min: '$dayStart' } } }]
                    }
                }
            ]),
            loadRecentAdminDashboardActivity(now)
        ]);

        const dashboardSourceAvailable = dashboardSources.map((source) => source.status === 'fulfilled');
        dashboardSources.forEach((source, index) => {
            if (source.status === 'rejected') {
                console.error(`Admin dashboard source failed (${dashboardSourceLabels[index]}):`, source.reason);
            }
        });
        const dashboardSourceValue = (index, fallback) => dashboardSourceAvailable[index]
            ? dashboardSources[index].value
            : fallback;
        const userFacets = dashboardSourceValue(0, [{
            counts: [{
                total: null, online: null, offline: null, inactive: null, never: null,
                newSevenDays: null, newThirtyDays: null
            }],
            newAccountsByDay: []
        }]);
        const accessFacets = dashboardSourceValue(1, [{ accessCount: [{ count: null }], byCourse: [] }]);
        const coursePaymentFacets = dashboardSourceValue(2, [{ monthly: [], lastThirtyDays: [], pending: [] }]);
        const registrationPaymentFacets = dashboardSourceValue(3, [{ monthly: [], lastThirtyDays: [], pending: [] }]);
        const resultQueue = dashboardSourceValue(4, null);
        const activeConfirmations = dashboardSourceValue(5, null);
        const certificateStudentIds = dashboardSourceValue(6, null);
        const presenceFacets = dashboardSourceValue(7, [{ byDay: [], trackingStart: [] }]);
        const activitySources = dashboardSourceValue(8, null);
        const accountStats = dashboardSourceAvailable[0]
            ? userFacets[0]?.counts[0] || {
                total: 0, online: 0, offline: 0, inactive: 0, never: 0, newSevenDays: 0, newThirtyDays: 0
            }
            : userFacets[0].counts[0];
        const courseData = accessFacets[0] || { accessCount: [], byCourse: [] };
        const courseStats = new Map(courseData.byCourse.map((item) => [item._id, item]));
        const courseAccessCount = dashboardSourceAvailable[1]
            ? courseData.accessCount[0]?.count || 0
            : null;
        const coursePaymentData = coursePaymentFacets[0] || {};
        const registrationPaymentData = registrationPaymentFacets[0] || {};
        const paymentsAvailable = dashboardSourceAvailable[2] && dashboardSourceAvailable[3];
        const payment30Days = paymentsAvailable
            ? (coursePaymentData.lastThirtyDays[0]?.amount || 0)
                + (registrationPaymentData.lastThirtyDays[0]?.amount || 0)
            : null;
        const pendingCoursePaymentsCount = dashboardSourceAvailable[2]
            ? coursePaymentData.pending[0]?.count || 0
            : null;
        const pendingRegistrationsCount = dashboardSourceAvailable[3]
            ? registrationPaymentData.pending[0]?.count || 0
            : null;
        const pendingPaymentsCount = paymentsAvailable
            ? pendingCoursePaymentsCount + pendingRegistrationsCount
            : null;
        const pendingPaymentsAmount = paymentsAvailable
            ? (coursePaymentData.pending[0]?.amount || 0)
                + (registrationPaymentData.pending[0]?.amount || 0)
            : null;
        const monthlyRevenue = new Map();
        [...(coursePaymentData.monthly || []), ...(registrationPaymentData.monthly || [])]
            .forEach((item) => monthlyRevenue.set(item._id, (monthlyRevenue.get(item._id) || 0) + item.amount));

        const revenueByMonth = Array.from({ length: 6 }, (_, index) => {
            const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5 + index, 1));
            const monthKey = date.toISOString().slice(0, 7);
            return { month: monthKey, amountHTG: paymentsAvailable ? monthlyRevenue.get(monthKey) || 0 : null };
        });
        const newAccountsByDay = new Map((userFacets[0]?.newAccountsByDay || []).map((item) => [item._id, item.count]));
        const presenceData = presenceFacets[0] || { byDay: [], trackingStart: [] };
        const presenceByDay = new Map(presenceData.byDay.map((item) => [item._id, item.count]));
        const firstPresenceDay = presenceData.trackingStart[0]?.firstSeen;
        const trackingStart = firstPresenceDay ? new Date(firstPresenceDay).toISOString().slice(0, 10) : null;
        const dailyActivity = Array.from({ length: rangeDays }, (_, index) => {
            const day = new Date(rangeStart.getTime() + index * 24 * 60 * 60 * 1000);
            const dayKey = day.toISOString().slice(0, 10);
            return {
                day: dayKey,
                connectedStudents: trackingStart && dayKey >= trackingStart ? (presenceByDay.get(dayKey) || 0) : null,
                newAccounts: dashboardSourceAvailable[0] ? newAccountsByDay.get(dayKey) || 0 : null
            };
        });
        const courses = COURSE_ACCESS_CATEGORIES.map((courseId) => {
            const course = courseStats.get(courseId);
            return {
                id: courseId,
                name: COURSE_TITLES[courseId],
                students: dashboardSourceAvailable[1] ? course?.students || 0 : null,
                online: dashboardSourceAvailable[1] ? course?.online || 0 : null
            };
        });

        return res.json({
            success: true,
            generatedAt: now,
            rangeDays,
            trackingStart,
            kpis: {
                totalAccounts: accountStats.total,
                onlineAccounts: accountStats.online,
                offlineAccounts: accountStats.offline,
                newAccountsSevenDays: accountStats.newSevenDays,
                newAccountsThirtyDays: accountStats.newThirtyDays,
                revenueThirtyDaysHTG: payment30Days,
                pendingPaymentsCount,
                pendingPaymentsHTG: pendingPaymentsAmount,
                certifiedStudents: certificateStudentIds?.length ?? null,
                activeCourseAccesses: courseAccessCount
            },
            accountStatuses: {
                online: accountStats.online,
                offline: accountStats.offline,
                inactive: accountStats.inactive,
                never: accountStats.never
            },
            dailyActivity,
            courses,
            revenueByMonth,
            toProcess: {
                pendingCoursePaymentsCount,
                pendingPaymentsHTG: pendingPaymentsAmount,
                pendingRegistrationsCount,
                pendingResultsCount: dashboardSourceAvailable[4] ? resultQueue : null,
                pendingAccessConfirmationsCount: dashboardSourceAvailable[5] ? activeConfirmations : null
            },
            recentActivity: activitySources,
            warnings: dashboardSources
                .map((source, index) => source.status === 'rejected' ? dashboardSourceLabels[index] : null)
                .filter(Boolean)
        });
    } catch (error) {
        console.error('Admin dashboard overview error:', error);
        return res.status(500).json({
            success: false,
            code: 'ADMIN_DASHBOARD_OVERVIEW_FAILED',
            message: 'Impossible de préparer la réponse du tableau de bord.'
        });
    }
});

async function loadRecentAdminDashboardActivity(now = new Date()) {
    const recentPresenceStart = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const [
        newAccounts,
        presence,
        coursePayments,
        registrations,
        accessGrants,
        assignments,
        certificates,
        studyActivities
    ] = await Promise.all([
        User.find({}).select('name createdAt').sort({ createdAt: -1 }).limit(10).lean(),
        StudentPresenceDay.find({ lastSeenAt: { $gte: recentPresenceStart } })
            .select('userId lastSeenAt').sort({ lastSeenAt: -1 }).limit(10).lean(),
        CoursePayment.find({ status: 'SUCCESSFUL', paidAt: { $ne: null } })
            .select('userId courseId amount currencyCode paidAt').sort({ paidAt: -1 }).limit(10).lean(),
        Registration.find({ status: 'SUCCESSFUL', paidAt: { $ne: null } })
            .select('fullName formation amount currencyCode paidAt').sort({ paidAt: -1 }).limit(10).lean(),
        CourseEnrollmentAccess.find({}).select('userId courseId createdAt').sort({ createdAt: -1 }).limit(10).lean(),
        StudentAssignment.find({}).select('userId courseId createdAt').sort({ createdAt: -1 }).limit(10).lean(),
        StudentCertificate.find({}).select('studentId formation issuedAt').sort({ issuedAt: -1 }).limit(10).lean(),
        CourseStudyActivity.find({}).select('userId lastStudyAt').sort({ lastStudyAt: -1 }).limit(10).lean()
    ]);

    const userIds = new Set();
    [presence, coursePayments, accessGrants, assignments, studyActivities].forEach((records) => {
        records.forEach((record) => {
            if (record.userId) userIds.add(String(record.userId));
        });
    });
    certificates.forEach((record) => {
        if (record.studentId) userIds.add(String(record.studentId));
    });
    const relatedUsers = userIds.size
        ? await User.find({ _id: { $in: Array.from(userIds) } }).select('name').lean()
        : [];
    const namesById = new Map(relatedUsers.map((user) => [String(user._id), user.name]));
    const events = [];
    const addEvent = (id, type, userName, detail, occurredAt) => {
        const date = occurredAt ? new Date(occurredAt) : null;
        if (!date || !Number.isFinite(date.getTime())) return;
        events.push({
            id: String(id),
            type,
            userName: userName || 'Compte supprimé',
            detail,
            occurredAt: date
        });
    };

    newAccounts.forEach((account) => addEvent(
        `account:${account._id}`,
        'Compte créé',
        account.name,
        'Création d’un compte étudiant',
        account.createdAt
    ));
    presence.forEach((record) => addEvent(
        `presence:${record._id}`,
        'Activité de session',
        namesById.get(String(record.userId)),
        'Présence confirmée par le heartbeat authentifié',
        record.lastSeenAt
    ));
    coursePayments.forEach((payment) => addEvent(
        `payment:${payment._id}`,
        'Paiement confirmé',
        namesById.get(String(payment.userId)),
        `${COURSE_TITLES[payment.courseId] || 'Formation'} · ${payment.amount} ${payment.currencyCode}`,
        payment.paidAt
    ));
    registrations.forEach((registration) => addEvent(
        `registration:${registration._id}`,
        'Inscription payée',
        registration.fullName,
        `${registration.formation} · ${registration.amount} ${registration.currencyCode}`,
        registration.paidAt
    ));
    accessGrants.forEach((access) => addEvent(
        `access:${access._id}`,
        'Accès accordé',
        namesById.get(String(access.userId)),
        COURSE_TITLES[access.courseId] || 'Formation',
        access.createdAt
    ));
    assignments.forEach((assignment) => addEvent(
        `assignment:${assignment._id}`,
        'Devoir déposé',
        namesById.get(String(assignment.userId)),
        COURSE_TITLES[assignment.courseId] || 'Formation',
        assignment.createdAt
    ));
    certificates.forEach((certificate) => addEvent(
        `certificate:${certificate._id}`,
        'Certificat délivré',
        namesById.get(String(certificate.studentId)),
        COURSE_TITLES[certificate.formation] || 'Formation',
        certificate.issuedAt
    ));
    studyActivities.forEach((activity) => addEvent(
        `study:${activity._id}`,
        'Étude enregistrée',
        namesById.get(String(activity.userId)),
        'Temps d’étude mis à jour',
        activity.lastStudyAt
    ));
    return events.sort((left, right) => right.occurredAt - left.occurredAt).slice(0, 10);
}

app.get('/api/admin/dashboard/accounts', requireCourseAdmin, async (req, res) => {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, Number.parseInt(req.query.limit, 10) || 10));
    const search = String(req.query.search || '').trim().slice(0, 100);
    const courseId = String(req.query.courseId || '');
    const status = String(req.query.status || '');
    if (courseId && !COURSE_ACCESS_CATEGORIES.includes(courseId)) {
        return res.status(400).json({ success: false, message: 'Formation invalide.' });
    }
    if (status && !['online', 'offline', 'inactive', 'never'].includes(status)) {
        return res.status(400).json({ success: false, message: 'Filtre de présence invalide.' });
    }

    const now = new Date();
    const escapedSearch = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const courseSearchIds = search
        ? COURSE_ACCESS_CATEGORIES.filter((id) => id.toLowerCase().includes(search.toLowerCase())
            || COURSE_TITLES[id].toLowerCase().includes(search.toLowerCase()))
        : [];
    const userMatch = search && !courseSearchIds.length ? {
        $or: [
            { name: { $regex: escapedSearch, $options: 'i' } },
            { email: { $regex: escapedSearch, $options: 'i' } },
            { registeredCourse: { $regex: escapedSearch, $options: 'i' } }
        ]
    } : {};

    try {
        const results = await User.aggregate([
            { $match: userMatch },
            {
                $lookup: {
                    from: CourseEnrollmentAccess.collection.name,
                    let: { accountId: '$_id' },
                    pipeline: [
                        { $match: { $expr: { $eq: ['$userId', '$$accountId'] } } },
                        { $sort: { grantedAt: -1 } },
                        { $project: { _id: 0, courseId: 1, grantedAt: 1 } }
                    ],
                    as: '_dashboardAccesses'
                }
            },
            {
                $lookup: {
                    from: CourseProgress.collection.name,
                    let: { accountId: '$_id' },
                    pipeline: [
                        { $match: { $expr: { $eq: ['$userId', '$$accountId'] } } },
                        { $project: { _id: 0, unlockedVideoIds: 1, completedVideoIds: 1 } },
                        { $limit: 1 }
                    ],
                    as: '_dashboardProgress'
                }
            },
            {
                $lookup: {
                    from: CoursePayment.collection.name,
                    let: { accountId: '$_id' },
                    pipeline: [
                        { $match: { $expr: { $eq: ['$userId', '$$accountId'] } } },
                        { $sort: { updatedAt: -1, createdAt: -1 } },
                        { $limit: 1 },
                        { $project: { _id: 0, status: 1, amount: 1, currencyCode: 1, paidAt: 1, createdAt: 1 } }
                    ],
                    as: '_dashboardPayment'
                }
            },
            {
                $lookup: {
                    from: Registration.collection.name,
                    let: { accountEmail: '$email' },
                    pipeline: [
                        { $match: { $expr: { $eq: ['$email', '$$accountEmail'] } } },
                        { $sort: { updatedAt: -1, createdAt: -1 } },
                        { $limit: 1 },
                        { $project: { _id: 0, status: 1, amount: 1, currencyCode: 1, paidAt: 1, createdAt: 1 } }
                    ],
                    as: '_dashboardRegistrationPayment'
                }
            },
            {
                $addFields: {
                    _dashboardOnline: dashboardOnlineExpression('', now),
                    _dashboardStatus: dashboardPresenceStatusExpression(now)
                }
            },
            ...(courseId ? [{
                $match: {
                    $or: [
                        { registeredCourse: courseId },
                        { '_dashboardAccesses.courseId': courseId }
                    ]
                }
            }] : []),
            ...(status ? [{ $match: { _dashboardStatus: status } }] : []),
            ...(search && courseSearchIds.length ? [{
                $addFields: {
                    _dashboardSearchCourseMatch: {
                        $gt: [{
                            $size: {
                                $filter: {
                                    input: '$_dashboardAccesses',
                                    as: 'access',
                                    cond: { $in: ['$$access.courseId', courseSearchIds] }
                                }
                            }
                        }, 0]
                    }
                }
            }] : []),
            ...(search && courseSearchIds.length ? [{
                $match: {
                    $or: [
                        { name: { $regex: escapedSearch, $options: 'i' } },
                        { email: { $regex: escapedSearch, $options: 'i' } },
                        { registeredCourse: { $regex: escapedSearch, $options: 'i' } },
                        { _dashboardSearchCourseMatch: true }
                    ]
                }
            }] : []),
            { $sort: { _dashboardOnline: -1, last_seen: -1, createdAt: -1, _id: 1 } },
            {
                $facet: {
                    metadata: [{ $count: 'total' }],
                    accounts: [
                        { $skip: (page - 1) * limit },
                        { $limit: limit },
                        {
                            $project: {
                                _id: 1,
                                name: 1,
                                email: 1,
                                registeredCourse: 1,
                                createdAt: 1,
                                lastSeen: '$last_seen',
                                isOnline: '$_dashboardOnline',
                                presenceStatus: '$_dashboardStatus',
                                accesses: '$_dashboardAccesses',
                                progress: { $arrayElemAt: ['$_dashboardProgress', 0] },
                                coursePayment: { $arrayElemAt: ['$_dashboardPayment', 0] },
                                registrationPayment: { $arrayElemAt: ['$_dashboardRegistrationPayment', 0] }
                            }
                        }
                    ]
                }
            }
        ]);

        const result = results[0] || { metadata: [], accounts: [] };
        const total = result.metadata[0]?.total || 0;
        const accounts = result.accounts.map((account) => {
            const courseIdForProgress = COURSE_ACCESS_CATEGORIES.includes(account.registeredCourse)
                ? account.registeredCourse
                : account.accesses[0]?.courseId;
            const completedIds = Array.isArray(account.progress?.completedVideoIds)
                ? account.progress.completedVideoIds
                : [];
            const unlockedIds = Array.isArray(account.progress?.unlockedVideoIds)
                ? account.progress.unlockedVideoIds
                : [];
            const courseVideoIds = new Set([
                ...(COURSE_VIDEO_SEQUENCES[courseIdForProgress] || []),
                ...completedIds.filter((videoId) => getCourseForVideo(videoId) === courseIdForProgress),
                ...unlockedIds.filter((videoId) => getCourseForVideo(videoId) === courseIdForProgress)
            ]);
            const completedLessons = new Set(
                completedIds.filter((videoId) => getCourseForVideo(videoId) === courseIdForProgress)
            ).size;
            const totalLessons = courseVideoIds.size;
            const paymentCandidates = [account.coursePayment, account.registrationPayment]
                .filter(Boolean)
                .sort((left, right) => new Date(right.paidAt || right.createdAt || 0) - new Date(left.paidAt || left.createdAt || 0));
            return {
                id: String(account._id),
                name: account.name,
                email: account.email,
                registeredCourse: account.registeredCourse,
                registeredCourseName: COURSE_TITLES[account.registeredCourse] || '',
                createdAt: account.createdAt,
                lastSeen: account.lastSeen || null,
                presenceStatus: account.presenceStatus,
                isOnline: account.isOnline === true,
                accesses: account.accesses.map((access) => ({
                    courseId: access.courseId,
                    courseName: COURSE_TITLES[access.courseId] || access.courseId,
                    grantedAt: access.grantedAt
                })),
                progress: {
                    courseId: courseIdForProgress || '',
                    completedLessons,
                    totalLessons,
                    percent: totalLessons ? Math.min(100, Math.round(completedLessons / totalLessons * 100)) : null
                },
                latestPayment: paymentCandidates[0] || null
            };
        });
        const pages = Math.max(1, Math.ceil(total / limit));
        return res.json({ success: true, total, page, pages, limit, accounts });
    } catch (error) {
        console.error('Admin dashboard account list error:', error);
        return res.status(500).json({
            success: false,
            code: 'ADMIN_DASHBOARD_ACCOUNTS_FAILED',
            message: 'Impossible de charger la liste des comptes étudiants.'
        });
    }
});

app.post('/api/admin/accounts/:id/disconnect', requireCourseAdmin, async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) {
        return res.status(400).json({ success: false, message: 'Identifiant de compte invalide.' });
    }

    try {
        const user = await User.findByIdAndUpdate(req.params.id, {
            $inc: { tokenVersion: 1 },
            $set: {
                isLoggedIn: false,
                activeSessionId: null,
                activeSessionExpiresAt: null,
                activeSessionTokenExpiresAt: null
            }
        }).select('_id name email');
        if (!user) return res.status(404).json({ success: false, message: 'Compte utilisateur introuvable.' });

        io.in(String(user._id)).disconnectSockets(true);
        return res.json({
            success: true,
            message: 'La session a été fermée. Le compte existe toujours et peut se reconnecter immédiatement.'
        });
    } catch (error) {
        console.error('Admin account disconnect error:', error);
        return res.status(500).json({ success: false, message: 'Impossible de fermer la session de ce compte.' });
    }
});

app.delete('/api/admin/accounts/:id', requireCourseAdmin, async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) {
        return res.status(400).json({ success: false, message: 'Identifiant de compte invalide.' });
    }

    let account;
    let mongoSession;
    try {
        mongoSession = await mongoose.startSession();
        await mongoSession.withTransaction(async () => {
            account = await User.findById(req.params.id)
                .select('_id email')
                .session(mongoSession);
            if (!account) return;

            await ResetCode.deleteMany({ email: account.email }, { session: mongoSession });
            await CourseProgress.deleteMany({ userId: account._id }, { session: mongoSession });
            await VideoWatchSession.deleteMany({ userId: account._id }, { session: mongoSession });
            await CourseEnrollmentAccess.deleteMany({ userId: account._id }, { session: mongoSession });
            await AccessConfirmation.deleteMany({ userId: account._id }, { session: mongoSession });
            await User.deleteOne({ _id: account._id }, { session: mongoSession });
        });
    } catch (error) {
        console.error('Admin account deletion error:', error);
        return res.status(500).json({ success: false, message: 'Impossible de supprimer ce compte. Aucun changement n’a été confirmé.' });
    } finally {
        if (mongoSession) await mongoSession.endSession();
    }

    if (!account) return res.status(404).json({ success: false, message: 'Compte utilisateur introuvable.' });
    io.in(String(account._id)).disconnectSockets(true);
    return res.json({
        success: true,
        message: 'Compte supprimé. Les paiements et les résultats sont conservés ; cette adresse e-mail peut être réinscrite.'
    });
});

const createStudentResultCode = () => `CA-RESULT-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
const hashStudentResultCode = (code) => crypto.createHmac('sha256', JWT_SECRET)
    .update(`student-result:${String(code).trim().toUpperCase()}`)
    .digest('hex');
const getStudentResultSummary = (result) => {
    const modules = result.modules.map((module) => ({
        nom: module.name,
        note: `${module.score.toFixed(1)}/10`,
        statut: module.score >= 7 ? 'Validé' : 'À renforcer'
    }));
    const average = modules.length
        ? result.modules.reduce((sum, module) => sum + module.score, 0) / result.modules.length
        : 0;
    const progression = Math.round((Math.min(modules.length, 5) / 5) * 100);
    const validated = average >= 7 && result.modules.every((module) => module.score >= 7);
    return {
        id: String(result._id),
        nom: result.name,
        email: result.email,
        telephone: result.phone,
        filiere: COURSE_TITLES[result.formation],
        validated: Boolean(result.validated),
        statut: result.validated ? (validated ? 'Certifié • Terminé' : 'Certifié') : 'En cours',
        progression,
        moyenne: average.toFixed(2),
        mention: average >= 8 ? 'Mention : Excellent' : average >= 7.5 ? 'Mention : Très Bien' : average >= 7 ? 'Mention : Bien' : 'Mention : À renforcer',
        modules
    };
};
const createStudentCertificatePdf = (certificate) => new Promise((resolve, reject) => {
    const pdf = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 52 });
    const chunks = [];
    pdf.on('data', (chunk) => chunks.push(chunk));
    pdf.on('error', reject);
    pdf.on('end', () => resolve(Buffer.concat(chunks)));
    const left = 52;
    const top = 45;
    const width = pdf.page.width - left * 2;
    const issuedDate = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long' }).format(certificate.issuedAt);

    pdf.rect(left, top, width, pdf.page.height - top * 2).lineWidth(2).strokeColor('#000641').stroke();
    pdf.rect(left + 9, top + 9, width - 18, pdf.page.height - (top + 9) * 2)
        .lineWidth(1).strokeColor('#d95700').stroke();
    pdf.fillColor('#000641').font('Helvetica-Bold').fontSize(13)
        .text('COMPETENCE ACADEMY', left, 92, { align: 'center', characterSpacing: 2 });
    pdf.fillColor('#d95700').fontSize(30)
        .text('CERTIFICAT DE FIN D’ÉTUDES', left + 20, 132, { width: width - 40, align: 'center' });
    pdf.fillColor('#475569').font('Helvetica').fontSize(15)
        .text('est décerné à', left + 20, 190, { width: width - 40, align: 'center' });
    pdf.fillColor('#000641').font('Helvetica-Bold').fontSize(28)
        .text(certificate.name, left + 35, 222, { width: width - 70, align: 'center' });
    pdf.fillColor('#475569').font('Helvetica').fontSize(15)
        .text('pour avoir satisfait aux exigences de la formation', left + 20, 274, { width: width - 40, align: 'center' });
    pdf.fillColor('#000641').font('Helvetica-Bold').fontSize(21)
        .text(COURSE_TITLES[certificate.formation], left + 35, 307, { width: width - 70, align: 'center' });
    pdf.fillColor('#334155').font('Helvetica').fontSize(12)
        .text(`Moyenne : ${certificate.average.toFixed(2)}/10`, left + 20, 350, { width: width - 40, align: 'center' });
    pdf.fillColor('#475569').fontSize(10)
        .text(`Délivré le ${issuedDate}  •  N° ${certificate.certificateNumber}`, left + 20, 415, {
            width: width - 40,
            align: 'center'
        });
    pdf.fillColor('#000641').font('Helvetica-Bold').fontSize(10)
        .text('La Direction — Competence Academy', left + 20, 472, { width: width - 40, align: 'center' });
    pdf.end();
});

const validateStudentResultInput = (body) => {
    const name = String(body?.name || '').trim();
    const email = sanitizeEmail(body?.email);
    const phone = String(body?.phone || '').trim();
    const formation = String(body?.formation || '').trim();
    const submittedModules = body?.modules;
    const errors = [];
    if (!name || name.length > 100) errors.push('Le nom est obligatoire (100 caractères maximum).');
    if (!/^\S+@\S+\.\S+$/.test(email)) errors.push('Une adresse e-mail valide est requise.');
    const phoneDigits = phone.replace(/\D/g, '');
    if (!phone || phone.length > 30 || phoneDigits.length < 7 || phoneDigits.length > 15) {
        errors.push('Un numéro WhatsApp valide est requis (7 à 15 chiffres).');
    }
    if (!COURSE_ACCESS_CATEGORIES.includes(formation)) errors.push('La formation sélectionnée est invalide.');
    if (!Array.isArray(submittedModules) || !submittedModules.length) errors.push('Ajoutez au moins un module avec sa note.');
    const modules = Array.isArray(submittedModules) ? submittedModules.map((module, index) => {
        const moduleName = String(module?.name || '').trim();
        const score = Number(module?.score);
        if (!moduleName || moduleName.length > 100) errors.push(`Le nom du module ${index + 1} est obligatoire (100 caractères maximum).`);
        if (!Number.isFinite(score) || score < 0 || score > 10) errors.push(`La note du module ${index + 1} doit être comprise entre 0 et 10.`);
        return { name: moduleName, score };
    }) : [];
    const uniqueNames = new Set(modules.map((module) => module.name.toLocaleLowerCase()));
    if (uniqueNames.size !== modules.length) errors.push('Chaque module doit avoir un nom différent.');
    return {
        errors,
        document: { name, email, phone, formation, modules, validated: body?.validated === true }
    };
};

app.get('/api/admin/results', requireCourseAdmin, async (req, res) => {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
    try {
        const [results, total] = await Promise.all([
            StudentResult.find({ active: true })
                .select('name email phone formation modules validated createdAt')
                .sort({ createdAt: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean(),
            StudentResult.countDocuments({ active: true })
        ]);
        const certificates = await StudentCertificate.find({
            resultId: { $in: results.map((result) => result._id) }
        }).select('resultId certificateNumber issuedAt emailSentAt').lean();
        const certificatesByResult = new Map(certificates.map((certificate) => [
            String(certificate.resultId),
            certificate
        ]));
        res.json({
            success: true,
            results: results.map((result) => ({
                ...getStudentResultSummary(result),
                formation: result.formation,
                modulesRaw: result.modules.map((module) => ({ name: module.name, score: module.score })),
                certificate: certificatesByResult.has(String(result._id))
                    ? {
                        id: String(certificatesByResult.get(String(result._id))._id),
                        certificateNumber: certificatesByResult.get(String(result._id)).certificateNumber,
                        issuedAt: certificatesByResult.get(String(result._id)).issuedAt,
                        emailSentAt: certificatesByResult.get(String(result._id)).emailSentAt
                    }
                    : null
            })),
            total,
            page,
            pages: Math.ceil(total / limit)
        });
    } catch (error) {
        console.error('Admin student results list error:', error);
        res.status(500).json({ success: false, message: 'Impossible de charger les résultats des étudiants.' });
    }
});

app.post('/api/admin/results', requireCourseAdmin, async (req, res) => {
    const { errors, document } = validateStudentResultInput(req.body);
    if (errors.length) return res.status(400).json({ success: false, message: errors.join(' ') });

    const code = document.validated ? createStudentResultCode() : '';
    let result;
    try {
        result = await StudentResult.create({
            ...document,
            accessCodeHash: hashStudentResultCode(code || createStudentResultCode())
        });
    } catch (error) {
        console.error('Admin student result creation error:', error);
        res.status(500).json({ success: false, message: 'Impossible d’enregistrer le bulletin.' });
        return;
    }

    if (!document.validated) {
        return res.status(201).json({
            success: true,
            message: 'Bulletin enregistré comme en cours. Validez-le pour générer le code d’accès.',
            result: getStudentResultSummary(result)
        });
    }

    const resultUrl = getFrontendUrl('/resultats.html', { code });
    const whatsAppText = `Bonjour ${document.name}, voici votre code personnel pour consulter votre bulletin Competence Academy : ${code}. Ouvrez le lien ${resultUrl}`;
    res.status(201).json({
        success: true,
        message: 'Bulletin enregistré. Choisissez un mode d’envoi du code d’accès.',
        code,
        result: getStudentResultSummary(result),
        resultUrl,
        whatsAppUrl: `https://wa.me/${document.phone.replace(/\D/g, '')}?text=${encodeURIComponent(whatsAppText)}`
    });
});

app.put('/api/admin/results/:id', requireCourseAdmin, async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) {
        return res.status(400).json({ success: false, message: 'Identifiant de bulletin invalide.' });
    }
    const { errors, document } = validateStudentResultInput(req.body);
    if (errors.length) return res.status(400).json({ success: false, message: errors.join(' ') });
    try {
        if (await StudentCertificate.exists({ resultId: req.params.id })) {
            return res.status(409).json({ success: false, message: 'Ce bulletin est lié à un certificat déjà délivré et ne peut plus être modifié.' });
        }
        const code = document.validated ? createStudentResultCode() : '';
        const result = await StudentResult.findByIdAndUpdate(req.params.id, {
            ...document,
            accessCodeHash: hashStudentResultCode(code || createStudentResultCode())
        }, {
            new: true,
            runValidators: true
        });
        if (!result) return res.status(404).json({ success: false, message: 'Bulletin introuvable.' });
        if (!document.validated) {
            return res.json({
                success: true,
                message: 'Bulletin modifié. Il est en attente de validation et le code précédent a été désactivé.',
                result: getStudentResultSummary(result)
            });
        }
        const resultUrl = getFrontendUrl('/resultats.html', { code });
        const whatsAppText = `Bonjour ${document.name}, voici votre code personnel pour consulter votre bulletin Competence Academy : ${code}. Ouvrez le lien ${resultUrl}`;
        res.json({
            success: true,
            message: 'Bulletin modifié. Choisissez un mode d’envoi du code d’accès.',
            code,
            result: getStudentResultSummary(result),
            resultUrl,
            whatsAppUrl: `https://wa.me/${document.phone.replace(/\D/g, '')}?text=${encodeURIComponent(whatsAppText)}`
        });
    } catch (error) {
        console.error('Admin student result update error:', error);
        res.status(500).json({ success: false, message: 'Impossible de modifier le bulletin.' });
    }
});

app.post('/api/admin/results/:id/send-email', requireCourseAdmin, async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) {
        return res.status(400).json({ success: false, message: 'Identifiant de bulletin invalide.' });
    }
    const code = String(req.body?.code || '').trim().toUpperCase();
    if (!/^CA-RESULT-[A-F0-9]{12}$/.test(code)) {
        return res.status(400).json({ success: false, message: 'Code d’accès au bulletin invalide.' });
    }

    try {
        const result = await StudentResult.findOne({
            _id: req.params.id,
            active: true
        }).select('name email formation validated accessCodeHash');
        if (!result) return res.status(404).json({ success: false, message: 'Bulletin introuvable.' });
        if (!result.validated) {
            return res.status(409).json({ success: false, message: 'Le bulletin doit être validé avant son envoi.' });
        }

        const storedHash = Buffer.from(result.accessCodeHash, 'hex');
        const submittedHash = Buffer.from(hashStudentResultCode(code), 'hex');
        if (storedHash.length !== submittedHash.length || !crypto.timingSafeEqual(storedHash, submittedHash)) {
            return res.status(403).json({ success: false, message: 'Le code d’accès ne correspond plus à ce bulletin.' });
        }

        const resultUrl = getFrontendUrl('/resultats.html', { code });
        await sendEmail({
            to: result.email,
            subject: 'Votre bulletin de résultats — Competence Academy',
            ...createCodeEmail({
                greeting: `Bonjour ${result.name},`,
                message: `Votre bulletin pour la formation ${COURSE_TITLES[result.formation]} est disponible.`,
                code,
                buttonLabel: 'Consulter mon bulletin',
                buttonUrl: resultUrl,
                note: 'Conservez ce code personnel. Il donne accès à votre bulletin et ne doit pas être partagé.'
            })
        });
        return res.json({ success: true, emailSent: true, message: 'Bulletin envoyé par e-mail.' });
    } catch (error) {
        console.error('Admin student result email delivery failed:', error);
        return res.status(503).json({ success: false, message: 'Impossible d’envoyer le bulletin par e-mail. Réessayez plus tard.' });
    }
});

app.delete('/api/admin/results/:id', requireCourseAdmin, async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) {
        return res.status(400).json({ success: false, message: 'Identifiant de bulletin invalide.' });
    }
    try {
        if (await StudentCertificate.exists({ resultId: req.params.id })) {
            return res.status(409).json({ success: false, message: 'Ce bulletin est lié à un certificat déjà délivré et ne peut pas être supprimé.' });
        }
        const result = await StudentResult.findByIdAndDelete(req.params.id);
        if (!result) return res.status(404).json({ success: false, message: 'Bulletin introuvable.' });
        res.json({ success: true, message: 'Bulletin et code d’accès supprimés.' });
    } catch (error) {
        console.error('Admin student result delete error:', error);
        res.status(500).json({ success: false, message: 'Impossible de supprimer le bulletin.' });
    }
});

app.post('/api/admin/results/:id/certificate', requireCourseAdmin, async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) {
        return res.status(400).json({ success: false, message: 'Identifiant de bulletin invalide.' });
    }
    try {
        const result = await StudentResult.findOne({ _id: req.params.id, active: true });
        if (!result) return res.status(404).json({ success: false, message: 'Bulletin introuvable.' });
        let certificate = await StudentCertificate.findOne({ resultId: result._id });
        if (!certificate) {
            if (!result.validated) {
                return res.status(409).json({ success: false, message: 'Validez d’abord le bulletin avant de délivrer le certificat.' });
            }
            const average = result.modules.length
                ? result.modules.reduce((sum, module) => sum + module.score, 0) / result.modules.length
                : 0;
            if (average < 7 || !result.modules.length || result.modules.some((module) => module.score < 7)) {
                return res.status(409).json({ success: false, message: 'Le certificat exige une moyenne d’au moins 7/10 et la validation de chaque module.' });
            }
            const resultEmail = sanitizeEmail(result.email);
            const studentMatches = await User.find({ email: resultEmail })
                .collation({ locale: 'en', strength: 2 })
                .select('_id')
                .limit(2)
                .lean();
            if (!studentMatches.length) {
                return res.status(409).json({
                    success: false,
                    code: 'CERTIFICATE_STUDENT_ACCOUNT_NOT_FOUND',
                    message: `Aucun compte étudiant ne correspond à l’e-mail ${resultEmail}. Utilisez l’e-mail du compte étudiant pour vérifier le paiement avant de délivrer le certificat.`
                });
            }
            if (studentMatches.length > 1) {
                return res.status(409).json({
                    success: false,
                    code: 'CERTIFICATE_STUDENT_ACCOUNT_AMBIGUOUS',
                    message: 'Plusieurs comptes correspondent à cet e-mail sans tenir compte des majuscules. Corrigez les comptes en doublon avant de délivrer le certificat.'
                });
            }
            const student = studentMatches[0];
            const [coursePayment, registrationPayment] = await Promise.all([
                CoursePayment.exists({
                    userId: student._id,
                    courseId: result.formation,
                    status: 'SUCCESSFUL'
                }),
                Registration.exists({
                    email: resultEmail,
                    formation: REGISTRATION_COURSE_LABELS[result.formation],
                    status: 'SUCCESSFUL'
                }).collation({ locale: 'en', strength: 2 })
            ]);
            if (!coursePayment && !registrationPayment) {
                return res.status(409).json({
                    success: false,
                    code: 'CERTIFICATE_COURSE_PAYMENT_NOT_CONFIRMED',
                    message: `Aucun paiement confirmé n’a été trouvé pour la formation « ${COURSE_TITLES[result.formation]} » du compte ${resultEmail}. Vérifiez la formation et le statut du paiement.`
                });
            }
            try {
                certificate = await StudentCertificate.create({
                    resultId: result._id,
                    studentId: student._id,
                    name: result.name,
                    email: result.email,
                    formation: result.formation,
                    modules: result.modules.map((module) => ({ name: module.name, score: module.score })),
                    average,
                    certificateNumber: `CA-CERT-${new Date().getFullYear()}-${crypto.randomBytes(5).toString('hex').toUpperCase()}`,
                    issuedAt: new Date()
                });
            } catch (error) {
                if (error.code !== 11000) throw error;
                certificate = await StudentCertificate.findOne({ resultId: result._id });
                if (!certificate) throw error;
            }
        }
        return res.status(201).json({
            success: true,
            message: 'Le certificat est prêt à être téléchargé et envoyé par e-mail.',
            certificate: {
                id: String(certificate._id),
                certificateNumber: certificate.certificateNumber,
                email: certificate.email,
                issuedAt: certificate.issuedAt,
                emailSentAt: certificate.emailSentAt
            }
        });
    } catch (error) {
        console.error('Admin student certificate issuance failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible de générer le certificat.' });
    }
});

app.get('/api/admin/certificates/:id/download', requireCourseAdmin, async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) {
        return res.status(400).json({ success: false, message: 'Identifiant de certificat invalide.' });
    }
    try {
        const certificate = await StudentCertificate.findById(req.params.id).lean();
        if (!certificate) return res.status(404).json({ success: false, message: 'Certificat introuvable.' });
        const pdf = await createStudentCertificatePdf(certificate);
        res.set('Cache-Control', 'private, no-store');
        res.type('application/pdf');
        res.attachment(`Certificat-${certificate.certificateNumber}.pdf`);
        return res.send(pdf);
    } catch (error) {
        console.error('Admin certificate download failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible de télécharger le certificat.' });
    }
});

app.post('/api/admin/certificates/:id/send-email', requireCourseAdmin, async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) {
        return res.status(400).json({ success: false, message: 'Identifiant de certificat invalide.' });
    }
    try {
        const certificate = await StudentCertificate.findById(req.params.id);
        if (!certificate) return res.status(404).json({ success: false, message: 'Certificat introuvable.' });
        const pdf = await createStudentCertificatePdf(certificate);
        await sendEmail({
            to: certificate.email,
            subject: `Votre certificat de fin d’études — ${COURSE_TITLES[certificate.formation]}`,
            text: `Bonjour ${certificate.name},\n\nVotre certificat de fin d’études pour ${COURSE_TITLES[certificate.formation]} est joint à ce message.\nNuméro du certificat : ${certificate.certificateNumber}`,
            attachments: [{
                filename: `Certificat-${certificate.certificateNumber}.pdf`,
                content: pdf
            }]
        });
        certificate.emailSentAt = new Date();
        await certificate.save();
        return res.json({ success: true, message: 'Le certificat a été envoyé par e-mail.' });
    } catch (error) {
        console.error('Admin student certificate email delivery failed:', error);
        return res.status(503).json({ success: false, message: 'Le certificat existe, mais son envoi par e-mail a échoué. Réessayez.' });
    }
});

app.get('/api/student/certificates/:id/download', authenticate, async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) {
        return res.status(404).json({ success: false, message: 'Certificat introuvable.' });
    }
    try {
        const certificate = await StudentCertificate.findOne({
            _id: req.params.id,
            studentId: req.user.id
        }).lean();
        if (!certificate) return res.status(404).json({ success: false, message: 'Certificat introuvable.' });
        const pdf = await createStudentCertificatePdf(certificate);
        res.set('Cache-Control', 'private, no-store');
        res.type('application/pdf');
        res.attachment(`Certificat-${certificate.certificateNumber}.pdf`);
        return res.send(pdf);
    } catch (error) {
        console.error('Student certificate download failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible de télécharger le certificat.' });
    }
});

app.post('/api/results/verify', async (req, res) => {
    const code = String(req.body?.code || '').trim();
    if (!/^CA-RESULT-[A-F0-9]{12}$/i.test(code)) {
        return res.status(400).json({ success: false, message: 'Vérifiez le format du code de votre bulletin.' });
    }
    try {
        const result = await StudentResult.findOne({
            accessCodeHash: hashStudentResultCode(code),
            active: true
        }).select('name email phone formation modules validated createdAt');
        if (!result) return res.status(404).json({ success: false, message: 'Code invalide ou bulletin indisponible.' });
        if (!result.validated) return res.status(403).json({ success: false, message: 'Ce bulletin est en attente de validation.' });
        const summary = getStudentResultSummary(result);
        res.json({
            success: true,
            result: {
                nom: summary.nom,
                filiere: summary.filiere,
                validated: summary.validated,
                statut: summary.statut,
                progression: summary.progression,
                moyenne: summary.moyenne,
                mention: summary.mention,
                modules: summary.modules
            }
        });
    } catch (error) {
        console.error('Student result verification error:', error);
        res.status(500).json({ success: false, message: 'Impossible de charger le bulletin. Réessayez plus tard.' });
    }
});

// 1. Route d’inscription
const getRegistrationStatusPayload = () => ({
    success: true,
    open: true,
    registrationOpen: true,
    message: 'Les inscriptions sont actuellement ouvertes.'
});

app.get('/api/signup/status', async (req, res) => {
    try {
        return res.json(getRegistrationStatusPayload());
    } catch (error) {
        console.error('Signup status check error:', error);
        return res.status(200).json(getRegistrationStatusPayload());
    }
});
app.get('/api/inscription-status', async (req, res) => {
    try {
        return res.json(getRegistrationStatusPayload());
    } catch (error) {
        console.error('Inscription status check error:', error);
        return res.status(200).json(getRegistrationStatusPayload());
    }
});

const REGISTRATION_FORMATIONS = [
    'Informatique',
    'Infographie',
    'Photographie',
    'Vidéographie',
    'Montage Vidéo',
    'QuickBooks',
    'Caméra de surveillance',
    'Réseaux informatiques',
    'Dépannage d’ordinateur'
];

const registrationPdfCache = new Map();

const createRegistrationTicket = async (fullName) => {
    const normalizedName = String(fullName || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^A-Za-z\s]/g, ' ')
        .trim();
    const words = normalizedName.split(/\s+/).filter(Boolean);
    const initials = `${words[0]?.[0] || 'X'}${words[1]?.[0] || words[0]?.[1] || 'X'}`
        .toUpperCase();
    for (let attempt = 0; attempt < 20; attempt += 1) {
        const code = `ECA-${new Date().getFullYear()}-${initials}-${crypto.randomInt(1000, 10000)}`;
        if (!await Registration.exists({ ticketCode: code })) return code;
    }
    throw new Error('Impossible de générer un code de ticket unique.');
};

const createRegistrationPdf = (registration) => {
    const cacheKey = JSON.stringify([
        registration.ticketCode,
        registration.status,
        registration.paidAt ? new Date(registration.paidAt).toISOString() : '',
        registration.fullName,
        registration.birthDate,
        registration.gender,
        registration.email,
        registration.phone,
        registration.secondaryPhone,
        registration.address,
        registration.city,
        registration.department,
        registration.educationLevel,
        registration.formation,
        registration.emergencyFirstName,
        registration.emergencyLastName,
        registration.emergencyPhone,
        registration.emergencyAddress,
        registration.paymentMethod,
        registration.amount
    ]);
    const cachedPdf = registrationPdfCache.get(cacheKey);
    if (cachedPdf) return cachedPdf;

    const pdfPromise = new Promise((resolvePdf, rejectPdf) => {
        const doc = new PDFDocument({ size: 'LETTER', margins: { top: 42, right: 42, bottom: 42, left: 42 } });
        const chunks = [];
        const pdfLogo = doc.openImage(path.join(__dirname, 'Logo-pdf.png'));
        doc.on('data', (chunk) => chunks.push(chunk));
        doc.on('error', rejectPdf);
        doc.on('end', () => resolvePdf(Buffer.concat(chunks)));

        doc.rect(0, 0, doc.page.width, 78).fill('#000641');
        doc.image(pdfLogo, 42, 12, { fit: [52, 52] });
        doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(17)
            .text('COMPETENCE ACADEMY', 100, 24, { width: 450 });
        doc.font('Helvetica').fontSize(9).fillColor('#dbeafe')
            .text('FORMULAIRE D’INSCRIPTION', 100, 48, { width: 450 });
        doc.fillColor('#f76b00').roundedRect(42, 91, 528, 52, 8).fill();
        doc.fillColor('#ffffff').font('Helvetica').fontSize(8)
            .text('CODE ETUDIANT', 55, 101);
        doc.font('Helvetica-Bold').fontSize(17)
            .text(registration.ticketCode, 55, 116, { width: 500 });
        doc.fillColor('#000641').font('Helvetica-Bold').fontSize(10)
            .text(`Statut du paiement : ${registration.status === 'SUCCESSFUL' ? 'PAYE' : 'EN ATTENTE'}`, 42, 154);

        const fields = [
            ['Nom complet', registration.fullName],
            ['Date de naissance', registration.birthDate],
            ['Genre', registration.gender],
            ['E-mail de l’etudiant', registration.email],
            ['Telephone principal', registration.phone],
            ['Telephone secondaire', registration.secondaryPhone],
            ['Adresse', registration.address],
            ['Ville / Departement', [registration.city, registration.department].filter(Boolean).join(' / ')],
            ['Niveau d’etudes', registration.educationLevel],
            ['Formation choisie', registration.formation],
            ['Personne a contacter', `${registration.emergencyFirstName || ''} ${registration.emergencyLastName || ''}`.trim()],
            ['Telephone d’urgence', registration.emergencyPhone],
            ['Adresse de la personne a contacter', registration.emergencyAddress],
            ['Methode de paiement', registration.paymentMethod === 'natcash' ? 'NatCash' : 'MonCash'],
            ['Montant', `${Number(registration.amount)} HTG`],
            ...(registration.status === 'SUCCESSFUL' && registration.paidAt
                ? [['Date du paiement', new Date(registration.paidAt).toLocaleString('fr-FR')]]
                : [])
        ];
        const labelWidth = 132;
        const cellPadding = 10;
        const valueX = 42 + cellPadding + labelWidth + 10;
        const valueWidth = 570 - valueX - cellPadding;
        let y = 177;
        fields.forEach(([label, value], index) => {
            const valueText = String(value || '—');
            const valueHeight = doc.heightOfString(valueText, {
                width: valueWidth,
                font: 'Helvetica',
                fontSize: 8.5,
                lineGap: 1
            });
            const rowHeight = Math.max(23, valueHeight + 9);
            doc.rect(42, y, 528, rowHeight).fill(index % 2 === 0 ? '#f4f7fb' : '#ffffff');
            doc.fillColor('#475467').font('Helvetica-Bold').fontSize(7.5)
                .text(label, 42 + cellPadding, y + 6, {
                    width: labelWidth,
                    lineBreak: false
                });
            doc.fillColor('#14182b').font('Helvetica').fontSize(8.5)
                .text(valueText, valueX, y + 5, {
                    width: valueWidth,
                    height: rowHeight - 8,
                    lineGap: 1
                });
            doc.strokeColor('#e5e7eb').moveTo(42, y + rowHeight).lineTo(570, y + rowHeight).stroke();
            y += rowHeight;
        });
        doc.font('Helvetica').fontSize(8).fillColor('#667085')
            .text('Conservez ce formulaire et presentez votre code etudiant a l’administration.', 42, y + 8, {
                width: 528,
                align: 'center',
                lineBreak: false
            });
        doc.end();
    });
    registrationPdfCache.set(cacheKey, pdfPromise);
    if (registrationPdfCache.size > 40) {
        registrationPdfCache.delete(registrationPdfCache.keys().next().value);
    }
    pdfPromise.catch(() => registrationPdfCache.delete(cacheKey));
    return pdfPromise;
};

const sendRegistrationReceipt = async (registration) => {
    const alreadyClaimed = await Registration.findOneAndUpdate(
        { _id: registration._id, status: 'SUCCESSFUL', receiptEmailSentAt: null },
        { $set: {} },
        { new: true }
    );
    if (!alreadyClaimed) return;
    const adminEmail = sanitizeEmail(process.env.ACCESS_APPROVAL_EMAIL || process.env.EMAIL_USER);
    const logoUrl = 'https://competenceacademy.netlify.app/Logo.png';
    const registrationPdf = await createRegistrationPdf(alreadyClaimed);
    const ticketHtml = escapeHtml(alreadyClaimed.ticketCode);
    const detailRows = [
        ['Code ticket', alreadyClaimed.ticketCode],
        ['Étudiant', alreadyClaimed.fullName],
        ['Email', alreadyClaimed.email],
        ['Formation', alreadyClaimed.formation],
        ['Montant', `${Number(alreadyClaimed.amount).toLocaleString('fr-FR')} HTG`],
        ['Paiement', alreadyClaimed.paymentMethod === 'natcash' ? 'NatCash' : 'MonCash']
    ].map(([label, value]) => `<tr><td style="padding:8px;border-bottom:1px solid #e5e7eb"><strong>${escapeHtml(label)}</strong></td><td style="padding:8px;border-bottom:1px solid #e5e7eb">${escapeHtml(value)}</td></tr>`).join('');
    const html = `<div style="max-width:680px;margin:auto;background:#f4f7fb;padding:24px;font-family:Arial,sans-serif;color:#050505">
        <div style="overflow:hidden;border-radius:18px;background:#fff;border:1px solid #dfe5ef">
        <div style="padding:28px;text-align:center;background:#000641"><img src="${logoUrl}" alt="Competence Academy" style="width:72px;height:72px;object-fit:contain;background:transparent;border:0;border-radius:0;padding:0"><h1 style="margin:12px 0 5px;color:#fff;font-size:28px">Votre e-ticket d’inscription</h1><p style="margin:0;color:#dbeafe">Paiement confirmé par Competence Academy</p></div>
        <div style="padding:28px"><div style="margin-bottom:22px;text-align:center;border:2px dashed #f76b00;border-radius:14px;padding:18px;background:#fff9f4"><span style="display:block;color:#64748b;font-size:12px;letter-spacing:.12em;text-transform:uppercase">Code ticket</span><strong style="display:block;color:#000641;font-size:28px;letter-spacing:.08em;margin-top:5px">${ticketHtml}</strong></div>
        <table style="width:100%;border-collapse:collapse">${detailRows}</table><p style="margin:22px 0 0;color:#64748b;line-height:1.6">Conservez cet e-ticket. Il doit être présenté lors de votre inscription administrative.</p></div>
        <div style="padding:16px;text-align:center;color:#fff;background:#000641;font-size:13px">Competence Academy — Formation pratique et professionnelle</div></div></div>`;
    await sendEmail({
        to: alreadyClaimed.email,
        subject: `E-ticket Competence Academy - ${alreadyClaimed.ticketCode}`,
        text: `Paiement confirmé.\nCode étudiant: ${alreadyClaimed.ticketCode}\nFormation: ${alreadyClaimed.formation}\nMontant: ${alreadyClaimed.amount} HTG.`,
        html,
        attachments: [{ filename: `Inscription-${alreadyClaimed.ticketCode}.pdf`, content: registrationPdf }]
    });
    if (adminEmail && adminEmail !== alreadyClaimed.email) {
        await sendEmail({
            to: adminEmail,
            subject: `Nouvelle inscription payée - ${alreadyClaimed.ticketCode}`,
            text: `${alreadyClaimed.fullName} (${alreadyClaimed.email}) a payé l'inscription à ${alreadyClaimed.formation}.\nCode étudiant: ${alreadyClaimed.ticketCode}.`,
            html,
            attachments: [{ filename: `Inscription-${alreadyClaimed.ticketCode}.pdf`, content: registrationPdf }]
        });
    }
    await Registration.updateOne({ _id: alreadyClaimed._id }, { $set: { receiptEmailSentAt: new Date() } });
};

const sendRegistrationApplicationEmail = async (registration) => {
    const adminEmail = sanitizeEmail(process.env.ACCESS_APPROVAL_EMAIL || process.env.EMAIL_USER);
    const registrationPdf = await createRegistrationPdf(registration);
    const resumeUrl = new URL(getFrontendUrl('/inscription.html'));
    resumeUrl.searchParams.set('reference', registration.paymentReference);
    const fields = [
        ['Nom complet', registration.fullName],
        ['Date de naissance', registration.birthDate], ['Genre', registration.gender],
        ['Adresse', registration.address], ['Ville', registration.city],
        ['Département', registration.department], ['E-mail', registration.email],
        ['Téléphone principal', registration.phone], ['Téléphone secondaire', registration.secondaryPhone],
        ['Niveau d’études', registration.educationLevel], ['Formation', registration.formation],
        ['Personne à contacter', `${registration.emergencyFirstName} ${registration.emergencyLastName}`],
        ['Téléphone urgence', registration.emergencyPhone],
        ['Adresse urgence', registration.emergencyAddress],
        ['Montant demandé', `${Number(registration.amount).toLocaleString('fr-FR')} HTG`]
    ].map(([label, value]) => `<tr><td style="padding:9px;border-bottom:1px solid #e5e7eb;width:38%"><strong>${escapeHtml(label)}</strong></td><td style="padding:9px;border-bottom:1px solid #e5e7eb">${escapeHtml(value || '—')}</td></tr>`).join('');
    const html = `<div style="max-width:680px;margin:auto;background:#f4f7fb;padding:24px;font-family:Arial,sans-serif;color:#050505"><div style="overflow:hidden;border-radius:18px;background:#fff;border:1px solid #dfe5ef"><div style="padding:26px;text-align:center;background:#000641"><img src="https://competenceacademy.netlify.app/Logo.png" alt="Competence Academy" style="width:72px;height:72px;object-fit:contain;background:transparent;border:0;border-radius:0;padding:0"><h1 style="color:#fff;font-size:25px;margin:12px 0 5px">Demande d’inscription reçue</h1><p style="color:#dbeafe;margin:0">Votre formulaire est enregistré</p></div><div style="padding:26px"><p>Bonjour ${escapeHtml(registration.fullName)},</p><p>Votre demande d’inscription à <strong>${escapeHtml(registration.formation)}</strong> a bien été enregistrée. Effectuez le paiement pour recevoir votre e-ticket officiel.</p><p>Code étudiant : <strong style="color:#000641">${escapeHtml(registration.ticketCode)}</strong></p><a href="${escapeHtml(resumeUrl.toString())}" style="display:inline-block;margin:8px 0 20px;padding:12px 20px;border-radius:8px;color:#fff;background:#000641;text-decoration:none;font-weight:bold">Reprendre le paiement</a><table style="width:100%;border-collapse:collapse">${fields}</table><p style="margin-top:20px;color:#64748b;line-height:1.6">Référence de reprise du paiement : <strong>${escapeHtml(registration.paymentReference)}</strong></p></div><div style="padding:15px;text-align:center;color:#fff;background:#000641;font-size:13px">Competence Academy</div></div></div>`;
    await sendEmail({
        to: registration.email,
        subject: `Demande d’inscription reçue - ${registration.ticketCode}`,
        text: `Bonjour ${registration.fullName}.\nVotre demande d'inscription à ${registration.formation} a été enregistrée.\nCode étudiant: ${registration.ticketCode}.\nReprendre le paiement: ${resumeUrl.toString()}`,
        html,
        attachments: [{ filename: `Inscription-${registration.ticketCode}.pdf`, content: registrationPdf }]
    });
    if (adminEmail && adminEmail !== registration.email) {
        await sendEmail({
            to: adminEmail,
            subject: `Nouvelle demande d’inscription - ${registration.fullName}`,
            text: `Nouvelle demande: ${registration.fullName}, ${registration.email}, ${registration.phone}, formation ${registration.formation}.\nCode étudiant: ${registration.ticketCode}.\nRéférence: ${registration.paymentReference}.`,
            html,
            attachments: [{ filename: `Inscription-${registration.ticketCode}.pdf`, content: registrationPdf }]
        });
    }
};

app.post('/api/registrations/payment', async (req, res) => {
    let registration;
    try {
        const apiKey = String(process.env.TRANZAK_API_KEY || '').trim();
        if (!apiKey || !process.env.TRANZAK_WEBHOOK_SECRET) {
            return res.status(503).json({ success: false, message: 'Le paiement Tranzak n’est pas encore configuré.' });
        }
        const fullName = String(req.body?.fullName || `${req.body?.firstName || ''} ${req.body?.lastName || ''}`).trim();
        const email = sanitizeEmail(req.body?.email);
        const formation = String(req.body?.formation || '').trim();
        const paymentMethod = String(req.body?.paymentMethod || '').trim().toLowerCase();
        if (req.body?.registrationConsent !== true && req.body?.registrationConsent !== 'on') {
            return res.status(400).json({ success: false, message: "L’acceptation des conditions est obligatoire pour poursuivre l’inscription." });
        }
        if (!fullName || !email || !formation || !req.body?.firstName || !req.body?.lastName
            || !req.body?.birthDate || !req.body?.gender
            || !req.body?.address || !req.body?.city || !req.body?.department || !req.body?.phone
            || !req.body?.educationLevel || !req.body?.emergencyLastName || !req.body?.emergencyFirstName
            || !req.body?.emergencyAddress || !req.body?.emergencyPhone) {
            return res.status(400).json({ success: false, message: 'Veuillez remplir tous les champs obligatoires du formulaire.' });
        }
        const primaryPhone = validateRegistrationPhone(req.body.phone, req.body.phoneCountry);
        if (!primaryPhone.valid) {
            return res.status(400).json({
                success: false,
                message: 'Le téléphone principal doit être valide pour le pays sélectionné.'
            });
        }
        const secondaryPhone = validateRegistrationPhone(
            req.body.secondaryPhone,
            req.body.secondaryPhoneCountry,
            true
        );
        if (!secondaryPhone.valid) {
            return res.status(400).json({
                success: false,
                message: 'Le téléphone secondaire doit être valide pour le pays sélectionné.'
            });
        }
        if (!/^\S+@\S+\.\S+$/.test(email)) {
            return res.status(400).json({ success: false, message: 'Adresse e-mail invalide.' });
        }
        if (!REGISTRATION_FORMATIONS.includes(formation)) {
            return res.status(400).json({ success: false, message: 'Choisissez une formation valide.' });
        }
        if (!['moncash', 'natcash'].includes(paymentMethod)) {
            return res.status(400).json({ success: false, message: 'Choisissez MonCash ou NatCash.' });
        }
        const registrationSetting = await RegistrationSetting.findOne({ key: 'registration_price_htg' }).select('amount');
        const amount = Number(registrationSetting?.amount ?? process.env.REGISTRATION_AMOUNT_HTG ?? 2500);
        if (!Number.isSafeInteger(amount) || amount < 1 || amount > 100000000) {
            return res.status(503).json({ success: false, message: 'Le montant d’inscription n’est pas configuré correctement.' });
        }
        const paymentReference = `CARE${crypto.randomBytes(18).toString('hex').toUpperCase()}`;
        registration = await Registration.create({
            ticketCode: await createRegistrationTicket(fullName),
            paymentReference,
            paymentAttemptReference: paymentReference,
            fullName,
            email,
            lastName: String(req.body?.lastName || '').trim(),
            firstName: String(req.body?.firstName || '').trim(),
            birthDate: String(req.body?.birthDate || ''),
            gender: String(req.body?.gender || '').trim(),
            phone: primaryPhone.number,
            secondaryPhone: secondaryPhone.number,
            address: String(req.body?.address || '').trim(),
            city: String(req.body?.city || '').trim(),
            department: String(req.body?.department || '').trim(),
            educationLevel: String(req.body?.educationLevel || '').trim(),
            formation,
            emergencyLastName: String(req.body?.emergencyLastName || '').trim(),
            emergencyFirstName: String(req.body?.emergencyFirstName || '').trim(),
            emergencyAddress: String(req.body?.emergencyAddress || '').trim(),
            emergencyPhone: String(req.body?.emergencyPhone || '').trim(),
            paymentMethod,
            amount,
            currencyCode: 'HTG'
        });
        const configuredFrontend = FRONTEND_URLS[0] || `${req.protocol}://${req.get('host')}`;
        const returnUrl = new URL('/inscription.html', configuredFrontend.replace(/\/$/, '')).toString();
        const returnUrlObject = new URL(returnUrl);
        returnUrlObject.searchParams.set('reference', paymentReference);
        const tranzakResponse = await fetch(getTranzakPaymentsUrl(), {
            method: 'POST',
            headers: getTranzakHeaders(apiKey),
            body: JSON.stringify({
                amount,
                currency: 'HTG',
                payment_method: paymentMethod,
                customer_name: fullName,
                customer_email: email,
                reference: paymentReference,
                description: `Inscription Competence Academy - ${formation}`,
                return_url: returnUrlObject.toString(),
                metadata: { ticket_code: registration.ticketCode, registration: true }
            }),
            signal: AbortSignal.timeout(20000)
        });
        const responseBody = await tranzakResponse.text();
        let checkout;
        try { checkout = JSON.parse(responseBody); } catch (error) {
            throw Object.assign(new Error('Tranzak returned an invalid registration payment response.'), {
                tranzakResponse: { endpoint: getTranzakPaymentsUrl(), status: tranzakResponse.status, body: responseBody }
            });
        }
        const transactionId = String(checkout.transaction_id || '').trim();
        const paymentUrl = String(checkout.payment_url || '').trim();
        if (!tranzakResponse.ok || !transactionId || !paymentUrl) {
            throw Object.assign(new Error('Tranzak did not create the registration payment session.'), {
                tranzakResponse: { endpoint: getTranzakPaymentsUrl(), status: tranzakResponse.status, body: responseBody }
            });
        }
        let securePaymentUrl;
        try { securePaymentUrl = new URL(paymentUrl); } catch (error) {
            throw new Error('Tranzak returned an invalid payment URL.');
        }
        if (securePaymentUrl.protocol !== 'https:') throw new Error('Tranzak returned a non-secure payment URL.');
        await Registration.updateOne({ _id: registration._id }, {
            $set: { requestId: transactionId, paymentUrl: securePaymentUrl.href },
            $push: {
                paymentAttempts: {
                    reference: paymentReference,
                    transactionId,
                    paymentMethod
                }
            }
        });
        registration.paymentUrl = securePaymentUrl.href;
        try {
            await sendRegistrationApplicationEmail(registration);
        } catch (emailError) {
            console.error('Registration application email could not be sent:', emailError);
        }
        return res.json({
            success: true,
            reference: paymentReference,
            transactionId,
            paymentUrl: securePaymentUrl.href,
            ticketCode: registration.ticketCode,
            amount,
            currencyCode: 'HTG'
        });
    } catch (error) {
        if (error.tranzakResponse) console.log('Tranzak registration complete error response:', error.tranzakResponse);
        console.error('Create registration payment error:', error);
        if (registration && registration.status === 'PENDING') {
            await Registration.updateOne({ _id: registration._id }, { $set: { status: 'REJECTED' } });
        }
        return res.status(502).json({ success: false, message: 'Impossible de démarrer le paiement. Réessayez dans quelques instants.' });
    }
});

app.post('/api/registrations/:reference/retry-payment', async (req, res) => {
    try {
        const reference = String(req.params.reference || '');
        const paymentMethod = String(req.body?.paymentMethod || '').trim().toLowerCase();
        if (!/^CARE[A-F0-9]{36}$/.test(reference)) {
            return res.status(400).json({ success: false, message: 'Référence invalide.' });
        }
        if (!['moncash', 'natcash'].includes(paymentMethod)) {
            return res.status(400).json({ success: false, message: 'Choisissez MonCash ou NatCash.' });
        }
        const apiKey = String(process.env.TRANZAK_API_KEY || '').trim();
        if (!apiKey || !process.env.TRANZAK_WEBHOOK_SECRET) {
            return res.status(503).json({ success: false, message: 'Le paiement Tranzak n’est pas encore configuré.' });
        }
        const registration = await Registration.findOne({ paymentReference: reference });
        if (!registration) return res.status(404).json({ success: false, message: 'Inscription introuvable.' });
        if (!['PENDING', 'REJECTED', 'CANCELLED'].includes(registration.status)) {
            return res.status(409).json({ success: false, message: 'Cette inscription ne peut plus reprendre un paiement.' });
        }

        const attemptReference = `${reference}-R${crypto.randomBytes(8).toString('hex').toUpperCase()}`;
        const returnUrl = new URL('/inscription.html', (FRONTEND_URLS[0] || `${req.protocol}://${req.get('host')}`).replace(/\/$/, ''));
        returnUrl.searchParams.set('reference', reference);
        const tranzakResponse = await fetch(getTranzakPaymentsUrl(), {
            method: 'POST',
            headers: getTranzakHeaders(apiKey),
            body: JSON.stringify({
                amount: registration.amount,
                currency: registration.currencyCode,
                payment_method: paymentMethod,
                customer_name: registration.fullName,
                customer_email: registration.email,
                reference: attemptReference,
                description: `Inscription Competence Academy - ${registration.formation}`,
                return_url: returnUrl.toString(),
                metadata: { ticket_code: registration.ticketCode, registration: true }
            }),
            signal: AbortSignal.timeout(20000)
        });
        const responseBody = await tranzakResponse.text();
        let checkout;
        try { checkout = JSON.parse(responseBody); } catch (error) {
            throw new Error('Tranzak returned an invalid registration payment response.');
        }
        const transactionId = String(checkout.transaction_id || '').trim();
        const paymentUrl = String(checkout.payment_url || '').trim();
        if (!tranzakResponse.ok || !transactionId || !paymentUrl) {
            console.error('Tranzak registration retry failed:', {
                status: tranzakResponse.status,
                body: responseBody
            });
            return res.status(502).json({ success: false, message: 'Impossible de démarrer le paiement. Réessayez dans quelques instants.' });
        }
        let securePaymentUrl;
        try { securePaymentUrl = new URL(paymentUrl); } catch (error) {
            return res.status(502).json({ success: false, message: 'Tranzak a retourné un lien de paiement invalide.' });
        }
        if (securePaymentUrl.protocol !== 'https:') {
            return res.status(502).json({ success: false, message: 'Tranzak a retourné un lien de paiement non sécurisé.' });
        }
        await Registration.updateOne({ _id: registration._id }, {
            $set: {
                requestId: transactionId,
                paymentAttemptReference: attemptReference,
                paymentUrl: securePaymentUrl.href,
                paymentMethod,
                status: 'PENDING'
            },
            $push: {
                paymentAttempts: {
                    reference: attemptReference,
                    transactionId,
                    paymentMethod
                }
            }
        });
        return res.json({
            success: true,
            reference,
            paymentUrl: securePaymentUrl.href,
            paymentMethod
        });
    } catch (error) {
        console.error('Retry registration payment error:', error);
        return res.status(502).json({ success: false, message: 'Impossible de reprendre le paiement. Réessayez dans quelques instants.' });
    }
});

app.get('/api/admin/registration-price', requireCourseAdmin, async (req, res) => {
    const setting = await RegistrationSetting.findOne({ key: 'registration_price_htg' }).select('amount updatedAt');
    const amount = Number(setting?.amount ?? process.env.REGISTRATION_AMOUNT_HTG ?? 2500);
    res.json({ success: true, amount, currencyCode: 'HTG', updatedAt: setting?.updatedAt || null });
});

app.put('/api/admin/registration-price', requireCourseAdmin, async (req, res) => {
    const amount = Number(req.body?.amount);
    if (!Number.isSafeInteger(amount) || amount < 1 || amount > 100000000) {
        return res.status(400).json({ success: false, message: 'Le prix d’inscription doit être un montant entier compris entre 1 et 100 000 000 HTG.' });
    }
    const setting = await RegistrationSetting.findOneAndUpdate(
        { key: 'registration_price_htg' },
        { $set: { amount } },
        { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true }
    ).select('amount updatedAt');
    res.json({ success: true, amount: setting.amount, currencyCode: 'HTG', updatedAt: setting.updatedAt });
});

app.get('/api/registrations/status/:reference', async (req, res) => {
    const reference = String(req.params.reference || '');
    if (!reference || reference.length > 128) {
        return res.status(400).json({ success: false, message: 'Référence invalide.' });
    }
    const registration = await Registration.findOne({ paymentReference: reference });
    if (!registration) return res.status(404).json({ success: false, message: 'Inscription introuvable.' });
    if (registration.status === 'SUCCESSFUL') await sendRegistrationReceipt(registration);
    return res.json({
        success: true,
        status: registration.status,
        paymentUrl: registration.status === 'PENDING' ? registration.paymentUrl : undefined,
        canRetryPayment: ['PENDING', 'REJECTED', 'CANCELLED'].includes(registration.status),
        paymentMethod: registration.paymentMethod,
        registration: registration.status === 'SUCCESSFUL' ? {
            ticketCode: registration.ticketCode,
            fullName: registration.fullName,
            email: registration.email,
            formation: registration.formation,
            paymentMethod: registration.paymentMethod,
            amount: registration.amount,
            paidAt: registration.paidAt
        } : undefined
    });
});

app.get('/api/registrations/:reference/pdf', async (req, res) => {
    const reference = String(req.params.reference || '');
    if (!/^CARE[A-F0-9]{36}$/.test(reference)) {
        return res.status(400).json({ success: false, message: 'Référence invalide.' });
    }
    const registration = await Registration.findOne({ paymentReference: reference });
    if (!registration) return res.status(404).json({ success: false, message: 'Inscription introuvable.' });
    let pdf;
    try {
        pdf = await createRegistrationPdf(registration);
    } catch (error) {
        console.error('Registration PDF generation failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible de générer le document PDF.' });
    }
    res.set({
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="Inscription-${registration.ticketCode}.pdf"`,
        'Cache-Control': 'private, no-store'
    });
    return res.send(pdf);
});

app.get('/api/captcha-config', (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const config = getCaptchaConfig();
        if (!config) {
            return res.status(503).json({
                success: false,
                message: 'La vérification anti-robot n’est pas encore configurée.'
            });
        }
        return res.json({
            success: true,
            provider: config.provider,
            siteKey: config.siteKey
        });
    } catch (error) {
        console.error('CAPTCHA configuration is invalid:', error.message);
        return res.status(503).json({
            success: false,
            message: 'La vérification anti-robot est momentanément indisponible.'
        });
    }
});

app.post('/api/signup', signupLimiter, async (req, res) => {
    try {
        const name = String(req.body?.name || '').trim();
        const email = sanitizeEmail(req.body?.email);
        const password = String(req.body?.password || '');
        const captchaToken = String(req.body?.captchaToken || '').trim();
        const phone = String(req.body?.phone || '').trim();
        const location = String(req.body?.location || '').trim();
        const registeredCourse = String(req.body?.registeredCourse || '');

        if (!name || !email || !password || !phone || !location || !registeredCourse) {
            return res.status(400).json({ success: false, message: 'Veuillez remplir tous les champs.' });
        }

        if (!/^\S+@\S+\.\S+$/.test(email)) {
            return res.status(400).json({ success: false, message: 'Adresse e-mail invalide.' });
        }

        if (name.length > 100 || phone.length > 30 || !/^[+0-9().\-\s]{7,30}$/.test(phone) || location.length > 100 || location.length < 2) {
            return res.status(400).json({ success: false, message: 'Vérifiez le nom, le téléphone et la ville/pays saisis.' });
        }
        if (!COURSE_ACCESS_CATEGORIES.includes(registeredCourse)) {
            return res.status(400).json({ success: false, message: 'Veuillez choisir une formation valide.' });
        }

        if (!isStrongPassword(password)) {
            return res.status(400).json({ success: false, message: 'Le mot de passe doit contenir au moins 8 caractères avec lettres et chiffres.' });
        }

        if (!captchaToken) {
            return res.status(400).json({ success: false, message: 'Veuillez valider la vérification anti-robot.' });
        }
        let captchaResult;
        try {
            captchaResult = await verifyCaptchaToken(captchaToken, req.ip);
        } catch (error) {
            console.error('Signup CAPTCHA verification failed:', error);
            return res.status(503).json({
                success: false,
                message: 'La vérification anti-robot est temporairement indisponible. Réessayez.'
            });
        }
        if (captchaResult.unavailable) {
            return res.status(503).json({
                success: false,
                message: 'La vérification anti-robot est temporairement indisponible. Réessayez.'
            });
        }
        if (!captchaResult.valid) {
            return res.status(400).json({ success: false, message: 'La vérification anti-robot a échoué. Réessayez.' });
        }

        const existingUser = await User.findOne({ email });
        if (existingUser) {
            return res.status(400).json({ success: false, message: 'Cette adresse e-mail est déjà utilisée.' });
        }

        const hashedPassword = await bcrypt.hash(password, 10);

        const newUser = await User.create({
            name,
            nameOnCertificate: name,
            email,
            password: hashedPassword,
            phone,
            location,
            registeredCourse
        });
        const confirmation = await createAccessConfirmation(newUser);

        res.status(201).json({
            success: true,
            ...confirmation
        });
    } catch (error) {
        console.error('Signup error:', error);
        if (error.code === 'AUTH_CHALLENGE_LOCKED') {
            res.set('Retry-After', String(error.retryAfterSeconds));
            return res.status(429).json({
                success: false,
                message: 'Trop de codes incorrects. Réessayez dans 10 minutes et vérifiez votre e-mail.',
                retryAfterSeconds: error.retryAfterSeconds
            });
        }
        if (error.code === 'EMAIL_DELIVERY_FAILED') {
            return res.status(503).json({
                success: false,
                message: 'Votre compte est enregistré, mais l’e-mail de confirmation ne peut pas être envoyé pour le moment. Veuillez réessayer plus tard.'
            });
        }
        res.status(500).json({ success: false, message: 'Une erreur est survenue sur le serveur.' });
    }
});

// 2. Route de connexion
app.post('/api/login', rejectBlockedOrLockedLogin, loginLimiter, async (req, res) => {
    try {
        const email = sanitizeEmail(req.body?.email);
        const password = String(req.body?.password || '');

        if (!email || !password) {
            return res.status(400).json({ success: false, message: 'Veuillez fournir un email et un mot de passe.' });
        }

        const user = await User.findOne({ email });
        if (!user) {
            return res.status(400).json({ success: false, message: 'Adresse e-mail ou mot de passe incorrect.' });
        }

        if (user.isBlockedByAdmin) return respondWithBlockedAccount(res);
        if (user.lockUntil && user.lockUntil > new Date()) {
            return respondWithLoginLock(res, user.lockUntil, Number(user.lockStage) >= 2);
        }

        if (!user.password) {
            return res.status(400).json({
                success: false,
                message: "Ce compte a été créé avec Google. Veuillez cliquer sur « Se connecter avec Google »."
            });
        }

        const isMatch = await bcrypt.compare(password, user.password);
        if (!isMatch) {
            return recordFailedLoginAttempt(user, res);
        }

        if (await hasActiveSession(user._id)) {
            return res.status(401).json({ success: false, message: ACTIVE_SESSION_CONFLICT_MESSAGE });
        }

        if (user.accessApprovedAt) {
            return await sendAuthenticatedSession(res, user);
        }

        const confirmation = await createAccessConfirmation(user);

        res.json({
            success: true,
            ...confirmation
        });
    } catch (error) {
        console.error('Login error:', error);
        if (error.code === 'AUTH_CHALLENGE_LOCKED') {
            res.set('Retry-After', String(error.retryAfterSeconds));
            return res.status(429).json({
                success: false,
                message: 'Trop de codes incorrects. Réessayez dans 10 minutes et vérifiez votre e-mail.',
                retryAfterSeconds: error.retryAfterSeconds
            });
        }
        if (error.code === 'EMAIL_DELIVERY_FAILED') {
            return res.status(503).json({
                success: false,
                message: 'Impossible d’envoyer le code de confirmation pour le moment. Veuillez réessayer plus tard.'
            });
        }
        res.status(500).json({ success: false, message: 'Une erreur est survenue sur le serveur.' });
    }
});

// 3. Route de connexion et d’inscription via Google
app.post('/api/google-login', authLimiter, async (req, res) => {
    try {
        const { token } = req.body;

        if (!token) {
            return res.status(400).json({ success: false, message: 'Jeton Google manquant.' });
        }

        const ticket = await client.verifyIdToken({
            idToken: token,
            audience: GOOGLE_CLIENT_ID
        });

        const payload = ticket.getPayload();
        const email = sanitizeEmail(payload?.email);
        const name = String(payload?.name || 'Utilisateur').trim();
        const googleId = payload?.sub;

        if (!email || !googleId) {
            return res.status(400).json({ success: false, message: 'Le jeton Google est invalide.' });
        }

        let user = await User.findOne({ email });
        if (user?.isBlockedByAdmin) return respondWithBlockedAccount(res);
        if (user?.lockUntil && user.lockUntil > new Date()) {
            return respondWithLoginLock(res, user.lockUntil, Number(user.lockStage) >= 2);
        }

        const googleAvatarUrl = /^https:\/\//i.test(String(payload?.picture || ''))
            ? String(payload.picture).slice(0, 2048)
            : '';
        if (!user) {
            let captchaResult;
            try {
                captchaResult = await verifyCaptchaToken(req.body?.captchaToken, req.ip);
            } catch (captchaError) {
                console.error('Google signup CAPTCHA verification unavailable:', captchaError);
                return res.status(503).json({
                    success: false,
                    message: 'La vérification anti-robot est momentanément indisponible. Réessayez.'
                });
            }
            if (captchaResult.unavailable) {
                return res.status(503).json({
                    success: false,
                    message: 'La vérification anti-robot est momentanément indisponible. Réessayez.'
                });
            }
            if (!captchaResult.valid) {
                return res.status(400).json({
                    success: false,
                    message: 'Validez la vérification anti-robot dans l’onglet « Créer un compte ».'
                });
            }
            user = await User.create({ name, email, googleId, avatarUrl: googleAvatarUrl });
        } else {
            let profileChanged = false;
            if (!user.googleId) {
                user.googleId = googleId;
                profileChanged = true;
            }
            if (googleAvatarUrl && user.avatarUrl !== googleAvatarUrl) {
                user.avatarUrl = googleAvatarUrl;
                profileChanged = true;
            }
            if (profileChanged) await user.save();
        }

        if (await hasActiveSession(user._id)) {
            return res.status(401).json({ success: false, message: ACTIVE_SESSION_CONFLICT_MESSAGE });
        }

        if (user.accessApprovedAt) {
            return await sendAuthenticatedSession(res, user);
        }

        const confirmation = await createAccessConfirmation(user);

        res.json({
            success: true,
            ...confirmation
        });

    } catch (error) {
        console.error(error);
        if (error.code === 'AUTH_CHALLENGE_LOCKED') {
            res.set('Retry-After', String(error.retryAfterSeconds));
            return res.status(429).json({
                success: false,
                message: 'Trop de codes incorrects. Réessayez dans 10 minutes et vérifiez votre e-mail.',
                retryAfterSeconds: error.retryAfterSeconds
            });
        }
        if (error.code === 'EMAIL_DELIVERY_FAILED') {
            return res.status(503).json({
                success: false,
                message: 'Impossible d’envoyer le code de confirmation pour le moment. Veuillez réessayer plus tard.'
            });
        }
        res.status(400).json({ success: false, message: 'Le jeton Google est invalide.' });
    }
});

app.post('/api/auth/confirm-access', accessCodeLimiter, async (req, res) => {
    try {
        const challengeId = String(req.body?.challengeId || '');
        const code = String(req.body?.code || '').trim();
        if (!/^[a-f0-9]{48}$/.test(challengeId) || !/^\d{6}$/.test(code)) {
            return res.status(400).json({ success: false, message: 'Code de confirmation invalide ou expiré.' });
        }

        const challenge = await AccessConfirmation.findOne({ challengeId });
        if (!challenge || challenge.expiresAt <= new Date()) {
            if (challenge) await AccessConfirmation.deleteOne({ _id: challenge._id });
            return res.status(400).json({ success: false, message: 'Code de confirmation invalide ou expiré.' });
        }
        if (challenge.blockedUntil && challenge.blockedUntil > new Date()) {
            const retryAfterSeconds = Math.ceil((challenge.blockedUntil.getTime() - Date.now()) / 1000);
            res.set('Retry-After', String(retryAfterSeconds));
            return res.status(429).json({
                success: false,
                message: 'Trop de codes incorrects. Réessayez dans 10 minutes et vérifiez votre e-mail.',
                retryAfterSeconds
            });
        }

        const submittedHash = Buffer.from(hashResetCode(code), 'hex');
        const expectedHash = Buffer.from(challenge.codeHash, 'hex');
        const isCorrectCode = submittedHash.length === expectedHash.length
            && crypto.timingSafeEqual(submittedHash, expectedHash);
        if (!isCorrectCode) {
            const now = new Date();
            const failedAttempt = await AccessConfirmation.findOneAndUpdate(
                {
                    _id: challenge._id,
                    codeHash: challenge.codeHash,
                    attempts: { $lt: ACCESS_CONFIRMATION_MAX_ATTEMPTS },
                    $or: [{ blockedUntil: null }, { blockedUntil: { $lte: now } }]
                },
                { $inc: { attempts: 1 } },
                { new: true }
            ).select('attempts');
            const currentChallenge = failedAttempt || await AccessConfirmation.findById(challenge._id)
                .select('attempts blockedUntil');
            if (!currentChallenge) {
                return res.status(400).json({ success: false, message: 'Code de confirmation invalide ou expiré.' });
            }
            if (currentChallenge.blockedUntil && currentChallenge.blockedUntil > now) {
                const retryAfterSeconds = Math.ceil((currentChallenge.blockedUntil.getTime() - now.getTime()) / 1000);
                res.set('Retry-After', String(retryAfterSeconds));
                return res.status(429).json({
                    success: false,
                    message: 'Trop de codes incorrects. Réessayez dans 10 minutes et vérifiez votre e-mail.',
                    retryAfterSeconds
                });
            }
            if (currentChallenge.attempts >= ACCESS_CONFIRMATION_MAX_ATTEMPTS) {
                const user = await User.findById(challenge.userId).select('name email');
                if (!user) {
                    await challenge.deleteOne();
                    return res.status(400).json({ success: false, message: 'Code de confirmation invalide ou expiré.' });
                }

                const replacementCode = createResetCode();
                const blockedUntil = new Date(Date.now() + ACCESS_CONFIRMATION_LOCKOUT_MS);
                const replacementChallenge = await AccessConfirmation.findOneAndUpdate(
                    {
                        _id: challenge._id,
                        codeHash: challenge.codeHash,
                        attempts: { $gte: ACCESS_CONFIRMATION_MAX_ATTEMPTS },
                        $or: [{ blockedUntil: null }, { blockedUntil: { $lte: now } }]
                    },
                    {
                        $set: {
                            codeHash: hashResetCode(replacementCode),
                            attempts: 0,
                            blockedUntil,
                            expiresAt: new Date(Date.now() + ACCESS_CONFIRMATION_TTL_MS),
                            lastSentAt: new Date()
                        }
                    },
                    { new: true }
                );
                if (!replacementChallenge) {
                    const latestChallenge = await AccessConfirmation.findById(challenge._id)
                        .select('blockedUntil');
                    const retryAfterSeconds = latestChallenge?.blockedUntil
                        ? Math.max(1, Math.ceil((latestChallenge.blockedUntil.getTime() - Date.now()) / 1000))
                        : ACCESS_CONFIRMATION_LOCKOUT_MS / 1000;
                    res.set('Retry-After', String(retryAfterSeconds));
                    return res.status(429).json({
                        success: false,
                        message: 'Trop de demandes de code. Réessayez dans 10 minutes et vérifiez votre e-mail.',
                        retryAfterSeconds
                    });
                }
                try {
                    await sendAccessConfirmationCode(user, replacementCode);
                } catch (error) {
                    console.error('Replacement access confirmation email failed:', error);
                    res.set('Retry-After', String(ACCESS_CONFIRMATION_LOCKOUT_MS / 1000));
                    return res.status(503).json({
                        success: false,
                        message: 'Trop de codes incorrects. Réessayez dans 10 minutes. Le nouvel e-mail n’a pas pu être envoyé; veuillez demander un nouveau code après ce délai.'
                    });
                }

                res.set('Retry-After', String(ACCESS_CONFIRMATION_LOCKOUT_MS / 1000));
                return res.status(429).json({
                    success: false,
                    message: 'Un nouveau code a été envoyé à votre adresse e-mail. Réessayez dans 10 minutes.',
                    retryAfterSeconds: ACCESS_CONFIRMATION_LOCKOUT_MS / 1000
                });
            }
            return res.status(400).json({ success: false, message: 'Code de confirmation invalide ou expiré.' });
        }

        const user = await User.findById(challenge.userId)
            .select('_id name email nameOnCertificate phone location registeredCourse accessApprovedAt isBlockedByAdmin');
        await AccessConfirmation.deleteOne({ _id: challenge._id });
        if (!user) {
            return res.status(404).json({ success: false, message: 'Compte utilisateur introuvable.' });
        }
        if (user.isBlockedByAdmin) return respondWithBlockedAccount(res);

        if (await hasActiveSession(user._id)) {
            return res.status(401).json({ success: false, message: ACTIVE_SESSION_CONFLICT_MESSAGE });
        }

        if (!user.accessApprovedAt) {
            user.accessApprovedAt = new Date();
            await user.save();
        }
        await sendAuthenticatedSession(res, user);
    } catch (error) {
        console.error('Confirm login access error:', error);
        res.status(500).json({ success: false, message: 'Impossible de confirmer cette connexion.' });
    }
});

const accessConfirmationRateLimiters = new Map();
const getAccessConfirmationRateLimitState = (key) => {
    const current = accessConfirmationRateLimiters.get(key);
    if (!current) return null;
    if (Date.now() >= current.blockedUntil) {
        accessConfirmationRateLimiters.delete(key);
        return null;
    }
    return current;
};

const registerAccessConfirmationAttempt = (key) => {
    const now = Date.now();
    const current = accessConfirmationRateLimiters.get(key) || { attempts: 0, blockedUntil: 0, lastRequestAt: 0 };
    const windowStart = now - (15 * 60 * 1000);
    if (current.blockedUntil > now) {
        return { blocked: true, retryAfterMs: current.blockedUntil - now };
    }
    if (current.lastRequestAt < windowStart) {
        current.attempts = 0;
    }
    current.lastRequestAt = now;
    current.attempts += 1;
    if (current.attempts > ACCESS_CONFIRMATION_MAX_REQUESTS) {
        current.blockedUntil = now + ACCESS_CONFIRMATION_REQUEST_LOCKOUT_MS;
        current.attempts = ACCESS_CONFIRMATION_MAX_REQUESTS + 1;
        accessConfirmationRateLimiters.set(key, current);
        return { blocked: true, retryAfterMs: ACCESS_CONFIRMATION_REQUEST_LOCKOUT_MS };
    }
    accessConfirmationRateLimiters.set(key, current);
    return { blocked: false, retryAfterMs: 0 };
};

const getAccessConfirmationRateLimitKey = (req) => {
    const ip = String(req.ip || req.headers['x-forwarded-for'] || 'unknown').trim();
    const email = sanitizeEmail(req.body?.email || req.body?.userEmail || '');
    return email ? `email:${email}` : `ip:${ip}`;
};

app.post('/api/auth/request-access-code', async (req, res) => {
    try {
        const email = sanitizeEmail(req.body?.email);
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return res.status(400).json({ success: false, message: 'Adresse e-mail invalide.' });
        }
        const key = getAccessConfirmationRateLimitKey(req);
        const rateState = getAccessConfirmationRateLimitState(key);
        if (rateState && rateState.blockedUntil > Date.now()) {
            return res.status(429).json({
                success: false,
                message: 'Trop de tentatives. Réessayez dans 15 minutes.',
                retryAfterSeconds: Math.ceil((rateState.blockedUntil - Date.now()) / 1000)
            });
        }
        const user = await User.findOne({ email }).select('_id name email');
        if (!user) {
            return res.status(404).json({ success: false, message: 'Aucun compte trouvé pour cette adresse e-mail.' });
        }
        const activeChallenge = await AccessConfirmation.findOne({ userId: user._id })
            .select('blockedUntil lastSentAt');
        if (activeChallenge?.blockedUntil && activeChallenge.blockedUntil > new Date()) {
            const retryAfterSeconds = Math.ceil((activeChallenge.blockedUntil.getTime() - Date.now()) / 1000);
            res.set('Retry-After', String(retryAfterSeconds));
            return res.status(429).json({
                success: false,
                message: 'Un nouveau code a été envoyé à votre adresse e-mail. Réessayez dans 10 minutes.',
                retryAfterSeconds
            });
        }
        if (activeChallenge?.lastSentAt
            && Date.now() - activeChallenge.lastSentAt.getTime() < ACCESS_CONFIRMATION_RESEND_INTERVAL_MS) {
            return res.json({
                success: true,
                message: 'Un code a déjà été envoyé récemment. Vérifiez votre e-mail avant de demander un autre code.'
            });
        }
        const attempt = registerAccessConfirmationAttempt(key);
        if (attempt.blocked) {
            return res.status(429).json({
                success: false,
                message: 'Trop de demandes de code. Réessayez dans 15 minutes.',
                retryAfterSeconds: Math.ceil(attempt.retryAfterMs / 1000)
            });
        }
        const confirmation = await createAccessConfirmation(user);
        return res.json({ success: true, ...confirmation });
    } catch (error) {
        console.error('Request access confirmation error:', error);
        if (error.code === 'AUTH_CHALLENGE_LOCKED') {
            res.set('Retry-After', String(error.retryAfterSeconds));
            return res.status(429).json({
                success: false,
                message: 'Trop de codes incorrects. Réessayez dans 10 minutes et vérifiez votre e-mail.',
                retryAfterSeconds: error.retryAfterSeconds
            });
        }
        return res.status(500).json({ success: false, message: 'Impossible d’envoyer le code de confirmation.' });
    }
});

app.post('/api/contact', async (req, res) => {
    const name = String(req.body?.name || '').trim();
    const email = sanitizeEmail(req.body?.email);
    const message = String(req.body?.message || '').trim();
    if (!name || name.length > 100 || !email || email.length > 254
        || !/^\S+@\S+\.\S+$/.test(email) || !message || message.length > 5000) {
        return res.status(400).json({ success: false, message: 'Veuillez vérifier les champs du formulaire.' });
    }

    try {
        await sendEmail({
            to: getAdminNotificationEmails(),
            subject: 'Nouveau message de contact | Competence Academy',
            text: `Nouveau message depuis le formulaire de contact\n\nNom : ${name}\nEmail : ${email}\n\nMessage :\n${message}\n\nCompetence Academy — Formation pratique et professionnelle`,
            html: `
                <div style="margin:0;background:#f3f6fb;padding:28px 12px;font-family:Arial,sans-serif;color:#000641;">
                    <div style="max-width:600px;margin:0 auto;border:1px solid #dbe3ee;border-radius:14px;background:#ffffff;overflow:hidden;">
                        <div style="height:5px;background:#f76b00;"></div>
                        <div style="padding:22px 24px;background:#000641;color:#ffffff;text-align:center;">
                            <div style="font-size:20px;font-weight:800;letter-spacing:1px;">COMPETENCE ACADEMY</div>
                            <div style="margin-top:6px;color:#dbe4f0;font-size:13px;">Nouveau message depuis le formulaire de contact</div>
                        </div>
                        <div style="padding:24px;">
                            <table role="presentation" border="0" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;">
                                <tr>
                                    <td style="padding:0 0 14px;color:#64748b;font-size:12px;font-weight:700;letter-spacing:.6px;text-transform:uppercase;">Nom</td>
                                </tr>
                                <tr>
                                    <td style="padding:0 0 20px;color:#1e293b;font-size:15px;line-height:1.5;">${escapeHtml(name)}</td>
                                </tr>
                                <tr>
                                    <td style="padding:0 0 14px;color:#64748b;font-size:12px;font-weight:700;letter-spacing:.6px;text-transform:uppercase;">Adresse e-mail</td>
                                </tr>
                                <tr>
                                    <td style="padding:0 0 20px;font-size:15px;line-height:1.5;"><a href="mailto:${escapeHtml(email)}" style="color:#000641;text-decoration:underline;">${escapeHtml(email)}</a></td>
                                </tr>
                            </table>
                            <div style="padding:16px;border:1px solid #dbe3ee;border-left:4px solid #f76b00;border-radius:10px;background:#f8fafc;">
                                <div style="margin-bottom:10px;color:#64748b;font-size:12px;font-weight:700;letter-spacing:.6px;text-transform:uppercase;">Message</div>
                                <div style="color:#334155;font-size:15px;line-height:1.7;white-space:pre-wrap;overflow-wrap:anywhere;">${escapeHtml(message)}</div>
                            </div>
                        </div>
                        <div style="padding:14px 20px;border-top:1px solid #e2e8f0;color:#64748b;font-size:12px;text-align:center;">Competence Academy — Formation pratique et professionnelle</div>
                    </div>
                </div>
            `
        });
        return res.json({ success: true, message: 'Message envoyé avec succès !' });
    } catch (error) {
        console.error('Contact form email error:', error);
        const status = error.code === 'EMAIL_DELIVERY_FAILED' ? 503 : 500;
        return res.status(status).json({
            success: false,
            message: 'Impossible d’envoyer votre message pour le moment. Veuillez réessayer plus tard.'
        });
    }
});

// 4. Route de demande d’un code de récupération (envoi du code à 6 chiffres)
const rejectBlockedPasswordReset = async (req, res, next) => {
    const email = sanitizeEmail(req.body?.email);
    if (!email) return next();
    try {
        const user = await User.findOne({ email }).select('isBlockedByAdmin');
        if (user?.isBlockedByAdmin) return respondWithBlockedAccount(res);
        req.resetPasswordEmail = email;
        return next();
    } catch (error) {
        console.error('Password reset security check failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible de vérifier l’état du compte.' });
    }
};

app.post('/api/forgot-password', rejectBlockedPasswordReset, resetRequestLimiter, async (req, res) => {
    const email = req.resetPasswordEmail || sanitizeEmail(req.body?.email);
    const genericResponseMessage = 'Si le compte existe et qu’aucun délai de sécurité n’est actif, un code de vérification sera envoyé.';

    if (!email || !/^\S+@\S+\.\S+$/.test(email)) {
        return res.status(400).json({ success: false, message: 'Veuillez fournir un email valide.' });
    }

    try {
        const user = await User.findOne({ email }).select('isBlockedByAdmin');
        if (!user) {
            return res.json({ success: true, message: genericResponseMessage });
        }
        if (user.isBlockedByAdmin) return respondWithBlockedAccount(res);

        const countedUser = await User.findOneAndUpdate(
            { _id: user._id, isBlockedByAdmin: { $ne: true } },
            { $inc: { resetRequestCount: 1 } },
            { new: true }
        ).select('resetRequestCount isBlockedByAdmin');
        if (!countedUser) {
            const latestUser = await User.findById(user._id).select('isBlockedByAdmin');
            if (latestUser?.isBlockedByAdmin) return respondWithBlockedAccount(res);
            return res.json({ success: true, message: genericResponseMessage });
        }
        if (countedUser.resetRequestCount >= 3) {
            const blockedAt = new Date();
            const blockedUser = await User.findOneAndUpdate(
                {
                    _id: user._id,
                    isBlockedByAdmin: { $ne: true },
                    resetRequestCount: { $gte: 3 }
                },
                {
                    $set: {
                        isBlockedByAdmin: true,
                        blockedReason: 'Trop de demandes de réinitialisation',
                        blockedAt,
                        isLoggedIn: false,
                        activeSessionId: null,
                        activeSessionExpiresAt: null,
                        activeSessionTokenExpiresAt: null
                    },
                    $inc: { tokenVersion: 1 }
                },
                { new: true }
            ).select('_id');
            if (blockedUser) {
                await StudentRefreshToken.deleteMany({ userId: blockedUser._id });
                io.in(String(blockedUser._id)).disconnectSockets(true);
                return respondWithBlockedAccount(res);
            }
            const latestUser = await User.findById(user._id).select('isBlockedByAdmin');
            if (latestUser?.isBlockedByAdmin) return respondWithBlockedAccount(res);
        }

        const existingResetCode = await ResetCode.findOne({ email }).select('blockedUntil lastSentAt');
        const now = new Date();
        if (existingResetCode?.blockedUntil && existingResetCode.blockedUntil > now) {
            return res.json({ success: true, message: genericResponseMessage });
        }
        if (existingResetCode?.lastSentAt
            && now.getTime() - existingResetCode.lastSentAt.getTime() < ACCESS_CONFIRMATION_RESEND_INTERVAL_MS) {
            return res.json({ success: true, message: genericResponseMessage });
        }

        const resetCode = createResetCode();
        const lastSentAt = new Date();
        await ResetCode.findOneAndUpdate(
            { email },
            {
                email,
                codeHash: hashResetCode(resetCode),
                attempts: 0,
                blockedUntil: null,
                lastSentAt,
                expiresAt: new Date(Date.now() + PASSWORD_RESET_CODE_TTL_MS)
            },
            { upsert: true, new: true }
        );

        await sendPasswordResetCode(email, resetCode);
        return res.json({ success: true, message: genericResponseMessage });

    } catch (error) {
        console.error("Erreur d'envoi d'email:", error);
        const status = error.code === 'EMAIL_DELIVERY_FAILED' ? 503 : 500;
        return res.status(status).json({ success: false, message: "Erreur lors de l'envoi de l'email." });
    }
});

// 5. Route de vérification du code et de changement du mot de passe
app.post('/api/reset-password-code', rejectBlockedPasswordReset, resetVerificationLimiter, async (req, res) => {
    try {
        const email = sanitizeEmail(req.body?.email);
        const code = String(req.body?.code || '');
        const newPassword = String(req.body?.newPassword || '');

        if (!email || !code || !newPassword) {
            return res.status(400).json({ success: false, message: 'Veuillez remplir tous les champs.' });
        }
        if (!/^\d{6}$/.test(code)) {
            return res.status(400).json({ success: false, message: 'Le code doit contenir exactement 6 chiffres.' });
        }

        if (!isStrongPassword(newPassword)) {
            return res.status(400).json({ success: false, message: 'Le nouveau mot de passe doit contenir au moins 8 caractères avec lettres et chiffres.' });
        }

        const resetEntry = await ResetCode.findOne({ email });
        const now = new Date();
        if (!resetEntry || resetEntry.expiresAt <= now) {
            return res.status(400).json({ success: false, message: 'Le code est incorrect ou a expiré !' });
        }
        if (resetEntry.blockedUntil && resetEntry.blockedUntil > now) {
            const retryAfterSeconds = Math.ceil((resetEntry.blockedUntil.getTime() - now.getTime()) / 1000);
            res.set('Retry-After', String(retryAfterSeconds));
            return res.status(429).json({
                success: false,
                message: 'Vous avez fait 3 tentatives incorrectes. Réessayez dans 10 minutes.'
            });
        }
        const submittedHash = Buffer.from(hashResetCode(code), 'hex');
        const expectedHash = Buffer.from(resetEntry.codeHash, 'hex');
        const isCorrectCode = submittedHash.length === expectedHash.length
            && crypto.timingSafeEqual(submittedHash, expectedHash);
        if (!isCorrectCode) {
            const failedAttempt = await ResetCode.findOneAndUpdate(
                {
                    _id: resetEntry._id,
                    codeHash: resetEntry.codeHash,
                    attempts: { $lt: PASSWORD_RESET_MAX_ATTEMPTS },
                    $or: [{ blockedUntil: null }, { blockedUntil: { $lte: now } }]
                },
                { $inc: { attempts: 1 } },
                { new: true }
            ).select('attempts');
            const currentEntry = failedAttempt || await ResetCode.findById(resetEntry._id)
                .select('attempts blockedUntil');
            if (!currentEntry) {
                return res.status(400).json({ success: false, message: 'Le code est incorrect ou a expiré !' });
            }
            if (currentEntry.blockedUntil && currentEntry.blockedUntil > now) {
                const retryAfterSeconds = Math.ceil((currentEntry.blockedUntil.getTime() - now.getTime()) / 1000);
                res.set('Retry-After', String(retryAfterSeconds));
                return res.status(429).json({
                    success: false,
                    message: 'Trop de codes incorrects. Réessayez dans 10 minutes. Si votre demande est valide, un nouveau code a été envoyé par e-mail.',
                    retryAfterSeconds
                });
            }
            if (currentEntry.attempts >= PASSWORD_RESET_MAX_ATTEMPTS) {
                const blockedUntil = new Date(Date.now() + PASSWORD_RESET_LOCKOUT_MS);
                const replacementCode = createResetCode();
                const replacementEntry = await ResetCode.findOneAndUpdate(
                    {
                        _id: resetEntry._id,
                        codeHash: resetEntry.codeHash,
                        attempts: { $gte: PASSWORD_RESET_MAX_ATTEMPTS },
                        $or: [{ blockedUntil: null }, { blockedUntil: { $lte: now } }]
                    },
                    {
                        $set: {
                            codeHash: hashResetCode(replacementCode),
                            attempts: 0,
                            blockedUntil,
                            lastSentAt: new Date(),
                            expiresAt: new Date(Date.now() + PASSWORD_RESET_CODE_TTL_MS)
                        }
                    },
                    { new: true }
                );
                if (!replacementEntry) {
                    const latestEntry = await ResetCode.findById(resetEntry._id).select('blockedUntil');
                    const retryAfterSeconds = latestEntry?.blockedUntil
                        ? Math.max(1, Math.ceil((latestEntry.blockedUntil.getTime() - Date.now()) / 1000))
                        : PASSWORD_RESET_LOCKOUT_MS / 1000;
                    res.set('Retry-After', String(retryAfterSeconds));
                    return res.status(429).json({
                        success: false,
                        message: 'Trop de codes incorrects. Réessayez dans 10 minutes. Si votre demande est valide, un nouveau code a été envoyé par e-mail.',
                        retryAfterSeconds
                    });
                }
                try {
                    await sendPasswordResetCode(email, replacementCode);
                } catch (error) {
                    console.error('Replacement password reset email failed:', error);
                    res.set('Retry-After', String(PASSWORD_RESET_LOCKOUT_MS / 1000));
                    return res.status(503).json({
                        success: false,
                        message: 'Trop de codes incorrects. Réessayez dans 10 minutes. Le nouvel e-mail n’a pas pu être envoyé; veuillez demander un nouveau code après ce délai.'
                    });
                }
                res.set('Retry-After', String(Math.ceil(PASSWORD_RESET_LOCKOUT_MS / 1000)));
                return res.status(429).json({
                    success: false,
                    message: 'Trop de codes incorrects. Réessayez dans 10 minutes. Si votre demande est valide, un nouveau code a été envoyé par e-mail.',
                    retryAfterSeconds: PASSWORD_RESET_LOCKOUT_MS / 1000
                });
            }
            return res.status(400).json({
                success: false,
                message: `Code incorrect. Il vous reste ${PASSWORD_RESET_MAX_ATTEMPTS - currentEntry.attempts} tentative(s).`
            });
        }

        const user = await User.findOne({ email });
        if (!user) {
            return res.status(404).json({ success: false, message: 'Cet utilisateur n\'existe pas.' });
        }
        if (user.isBlockedByAdmin) return respondWithBlockedAccount(res);

        user.password = await bcrypt.hash(newPassword, 10);
        user.loginFailedAttempts = 0;
        user.loginBlockedUntil = null;
        user.tokenVersion = (Number.isFinite(user.tokenVersion) ? user.tokenVersion : 0) + 1;
        user.activeSessionId = null;
        user.activeSessionExpiresAt = null;
        user.activeSessionTokenExpiresAt = null;
        user.isLoggedIn = false;
        user.last_seen = null;
        await user.save();
        await StudentRefreshToken.deleteMany({ userId: user._id });

        await ResetCode.deleteOne({ email });
        io.in(String(user._id)).disconnectSockets(true);

        res.json({ success: true, message: 'Votre mot de passe a été modifié avec succès !' });

    } catch (error) {
        console.error('Reset password error:', error);
        res.status(500).json({ success: false, message: 'Erreur sur le serveur.' });
    }
});

app.get('/api/course-progress', authenticate, async (req, res) => {
    try {
        const progress = await getOrCreateCourseProgress(req.user.id);
        const accesses = await CourseEnrollmentAccess.find({ userId: req.user.id }).select('courseId');
        const authorizedCourseIds = new Set(accesses.map((access) => access.courseId));
        const isAuthorizedVideo = (videoId) => {
            const courseId = getCourseForVideo(videoId);
            return courseId && authorizedCourseIds.has(courseId);
        };
        res.json({
            success: true,
            progress: {
                unlockedVideoIds: progress.unlockedVideoIds.filter(isAuthorizedVideo),
                completedVideoIds: progress.completedVideoIds.filter(isAuthorizedVideo)
            }
        });
    } catch (error) {
        console.error('Get course progress error:', error);
        res.status(500).json({ success: false, message: 'Impossible de charger votre progression.' });
    }
});

app.get('/api/course-access/status', authenticate, async (req, res) => {
    try {
        const accesses = await CourseEnrollmentAccess.find({ userId: req.user.id }).select('courseId').lean();
        const courseIds = accesses.map((access) => access.courseId);
        res.set('Cache-Control', 'private, no-store');
        res.json({ success: true, courseIds });
    } catch (error) {
        console.error('Get student course access status error:', error);
        res.status(500).json({ success: false, message: 'Impossible de vérifier vos accès aux formations.' });
    }
});

app.get('/api/student/live-sessions/next', authenticate, async (req, res) => {
    try {
        const accesses = await CourseEnrollmentAccess.find({ userId: req.user.id })
            .select('courseId')
            .lean();
        const allowedCourseIds = new Set(
            accesses.map((access) => access.courseId)
                .filter((courseId) => COURSE_ACCESS_CATEGORIES.includes(courseId))
        );
        if (!allowedCourseIds.size) {
            res.set('Cache-Control', 'private, no-store');
            return res.json({ success: true, liveSession: null });
        }

        const now = new Date();
        const courseFilter = {
            active: true,
            courseIds: { $in: Array.from(allowedCourseIds) }
        };
        const [currentSessions, upcomingSessions] = await Promise.all([
            LiveSession.find({
                ...courseFilter,
                startsAt: { $lte: now },
                endsAt: { $gt: now }
            }).sort({ startsAt: -1, _id: 1 }).limit(1).lean(),
            LiveSession.find({
                ...courseFilter,
                startsAt: { $gt: now }
            }).sort({ startsAt: 1, _id: 1 }).limit(1).lean()
        ]);
        const currentSession = currentSessions[0] || null;
        const nextSession = upcomingSessions[0] || null;
        const session = currentSession || nextSession;
        res.set('Cache-Control', 'private, no-store');
        return res.json({
            success: true,
            liveSession: session ? serializeLiveSession(session, now, allowedCourseIds) : null
        });
    } catch (error) {
        console.error('Get next authorized student live session failed:', error);
        return res.status(500).json({
            success: false,
            message: 'Impossible de charger la prochaine session en direct.'
        });
    }
});

app.get('/api/student/dashboard', authenticate, async (req, res) => {
    try {
        const [user, accesses, progress, assignments, homeworkTasks, documents, certificates, results, successfulPayments, studyActivities] = await Promise.all([
            User.findById(req.user.id).select('name nameOnCertificate email').lean(),
            CourseEnrollmentAccess.find({ userId: req.user.id }).select('courseId grantedAt').lean(),
            getOrCreateCourseProgress(req.user.id),
            StudentAssignment.find({ userId: req.user.id }).sort({ createdAt: -1, _id: -1 }).limit(50).lean(),
            CourseAssignment.find({}).populate('moduleId', 'title').sort({ dueAt: 1 }).lean(),
            CourseDocument.find({}).select('courseId fileName storageId').lean(),
            StudentCertificate.find({ studentId: req.user.id }).sort({ issuedAt: -1 }).select('formation certificateNumber issuedAt').lean(),
            StudentResult.find({ email: sanitizeEmail(req.user.email), active: true })
                .select('formation modules validated createdAt')
                .sort({ createdAt: -1 })
                .lean(),
            CoursePayment.find({ userId: req.user.id, status: 'SUCCESSFUL' }).distinct('courseId'),
            CourseStudyActivity.find({ userId: req.user.id }).select('dayKey watchedSeconds').lean()
        ]);
        if (!user) return res.status(401).json({ success: false, message: 'Session étudiant invalide.' });
        const courseIds = new Set(accesses.map((access) => access.courseId));
        const moduleProgressByCourse = new Map();
        for (const courseId of courseIds) {
            moduleProgressByCourse.set(
                courseId,
                await synchronizeQuizModuleProgress(req.user.id, courseId, progress)
            );
        }
        const getTaskModuleProgress = (task) => (moduleProgressByCourse.get(task.courseId) || [])
            .find((entry) => String(entry.module._id) === String(task.moduleId?._id || task.moduleId));
        const dashboardNow = new Date();
        await expireStudentHomeworkWindows(req.user.id, dashboardNow);
        const isTaskApplicableToStudent = (task) => {
            if (!task.moduleId) return true;
            const moduleEntry = getTaskModuleProgress(task);
            return Boolean(moduleEntry && isAssignmentApplicableToStudent(moduleEntry.progress, task));
        };
        const activeTasks = homeworkTasks.filter((task) => {
            if (!task.active || !courseIds.has(task.courseId)) return false;
            if (!task.moduleId) return true;
            const moduleEntry = getTaskModuleProgress(task);
            return Boolean(moduleEntry
                && moduleEntry.progress.status !== 'verrouille'
                && isTaskApplicableToStudent(task));
        });
        const homeworkWindowsByTaskId = new Map();
        for (const task of activeTasks) {
            const moduleProgress = getTaskModuleProgress(task)?.progress;
            const window = await getOrCreateHomeworkWindow({
                userId: req.user.id,
                task,
                moduleProgress,
                now: dashboardNow
            });
            if (!window) continue;
            if (window.status === 'open' && isHomeworkExpired(window.deadlineAt, dashboardNow)) {
                await StudentHomeworkWindow.updateOne(
                    { _id: window._id, status: 'open' },
                    { $set: { status: 'refused', refusalReason: 'deadline' } }
                );
                window.status = 'refused';
                window.refusalReason = 'deadline';
            }
            homeworkWindowsByTaskId.set(String(task._id), window);
        }
        const homeworkCourseIds = [...new Set(homeworkTasks
            .filter((task) => task.active && courseIds.has(task.courseId) && isTaskApplicableToStudent(task))
            .map((task) => task.courseId))];
        const tasksById = new Map(activeTasks.map((task) => [String(task._id), task]));
        homeworkTasks.forEach((task) => tasksById.set(String(task._id), task));
        const latestAssignmentsByTaskId = new Map();
        assignments.forEach((assignment) => {
            if (assignment.taskId && !latestAssignmentsByTaskId.has(String(assignment.taskId))) {
                latestAssignmentsByTaskId.set(String(assignment.taskId), assignment);
            }
        });
        const latestTaskSubmissions = activeTasks.length
            ? await StudentAssignment.aggregate([
                {
                    $match: {
                        userId: new mongoose.Types.ObjectId(String(req.user.id)),
                        taskId: { $in: activeTasks.map((task) => task._id) }
                    }
                },
                { $sort: { createdAt: -1, _id: -1 } },
                { $group: { _id: '$taskId', status: { $first: '$status' } } }
            ])
            : [];
        const latestTaskStatusById = new Map(latestTaskSubmissions.map((submission) => [
            String(submission._id),
            submission.status || 'en_attente'
        ]));
        const homeworkTaskStates = homeworkTasks
            .filter((task) => task.active && courseIds.has(task.courseId))
            .map((task) => {
                const moduleEntry = getTaskModuleProgress(task);
                const unlocked = !task.moduleId || Boolean(moduleEntry
                    && moduleEntry.progress.status !== 'verrouille'
                    && isTaskApplicableToStudent(task));
                const window = homeworkWindowsByTaskId.get(String(task._id));
                const latestStatus = latestTaskStatusById.get(String(task._id));
                const timedStatus = window?.status === 'uploading' ? 'open' : (window?.status || '');
                const status = !unlocked
                    ? 'locked'
                    : timedStatus || (latestStatus
                        ? (latestStatus === 'refuse' ? 'refused' : 'submitted')
                        : 'open');
                const deadlineAt = window?.deadlineAt || null;
                return {
                    taskId: String(task._id),
                    courseId: task.courseId,
                    moduleId: task.moduleId ? String(task.moduleId._id || task.moduleId) : '',
                    title: task.title,
                    moduleTitle: task.moduleId?.title || '',
                    status,
                    unlockedAt: window?.unlockedAt || null,
                    deadlineAt,
                    serverNow: dashboardNow,
                    penalty: status === 'refused' && window?.refusalReason === 'deadline'
                        ? HOMEWORK_LATE_PENALTY
                        : 0,
                    message: status === 'refused' && window?.refusalReason === 'deadline'
                        ? 'Refusé : délai dépassé'
                        : ''
                };
            });
        const uploadedDocuments = new Map(documents.map((document) => [document.courseId, document]));
        const documentDetails = await Promise.all(COURSE_ACCESS_CATEGORIES.map(async (courseId) => {
            const uploadedDocument = uploadedDocuments.get(courseId);
            const fallbackFile = courseDocumentFiles[courseId];
            const fallbackPath = fallbackFile ? path.resolve(courseDocumentsDirectory, fallbackFile) : '';
            const localFileExists = Boolean(fallbackPath
                && path.dirname(fallbackPath) === courseDocumentsDirectory
                && fs.existsSync(fallbackPath));
            let size = null;
            let uploadedFileExists = Boolean(uploadedDocument);
            if (uploadedDocument) {
                try {
                    const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'courseDocuments' });
                    const storedFile = await bucket.find({ _id: uploadedDocument.storageId }).next();
                    uploadedFileExists = Boolean(storedFile);
                    if (storedFile && Number.isFinite(storedFile.length)) size = storedFile.length;
                } catch (error) {
                    uploadedFileExists = false;
                    console.error('Could not inspect stored course document:', error);
                }
            }
            if (!uploadedFileExists && localFileExists) {
                try {
                    size = (await fs.promises.stat(fallbackPath)).size;
                } catch (error) {
                    console.error('Could not read local course document size:', error);
                }
            }
            const effectiveUploadedDocument = uploadedFileExists ? uploadedDocument : null;
            return {
                courseId,
                fileName: effectiveUploadedDocument?.fileName || (fallbackFile ? path.basename(fallbackFile) : `Document-${courseId}.pdf`),
                available: Boolean(uploadedFileExists || localFileExists),
                accessible: courseIds.has(courseId),
                size
            };
        }));
        const resultByCourse = new Map();
        results.forEach((result) => {
            if (!resultByCourse.has(result.formation)) resultByCourse.set(result.formation, result);
        });
        const certificatesByCourse = new Map();
        certificates.forEach((certificate) => {
            if (!certificatesByCourse.has(certificate.formation)) certificatesByCourse.set(certificate.formation, certificate);
        });
        const successfulPaymentCourseIds = new Set(successfulPayments);
        const certificateProgress = COURSE_ACCESS_CATEGORIES.map((courseId) => {
            const result = resultByCourse.get(courseId);
            const issued = certificatesByCourse.get(courseId);
            const allModulesPassed = Boolean(result?.modules.length)
                && result.modules.every((module) => module.score >= 7);
            const requirements = {
                paymentConfirmed: successfulPaymentCourseIds.has(courseId),
                resultValidated: Boolean(result?.validated),
                modulesPassed: allModulesPassed
            };
            const completedRequirements = Object.values(requirements).filter(Boolean).length;
            return {
                courseId,
                requirements,
                progress: issued ? 100 : Math.round(completedRequirements / 3 * 100),
                certificate: issued ? {
                    certificateNumber: issued.certificateNumber,
                    issuedAt: issued.issuedAt
                } : null
            };
        });
        const penaltyCounts = await StudentHomeworkWindow.aggregate([
            {
                $match: {
                    userId: new mongoose.Types.ObjectId(String(req.user.id)),
                    status: 'refused',
                    refusalReason: 'deadline'
                }
            },
            { $group: { _id: '$courseId', count: { $sum: 1 } } }
        ]);
        const penaltyCountByCourse = new Map(penaltyCounts.map((entry) => [entry._id, entry.count]));
        const courseProgress = COURSE_ACCESS_CATEGORIES.map((courseId) => {
            const courseVideoIds = new Set([
                ...(COURSE_VIDEO_SEQUENCES[courseId] || []),
                ...progress.unlockedVideoIds.filter((videoId) => getCourseForVideo(videoId) === courseId),
                ...progress.completedVideoIds.filter((videoId) => getCourseForVideo(videoId) === courseId)
            ]);
            const completedCount = [...courseVideoIds]
                .filter((videoId) => progress.completedVideoIds.includes(videoId)).length;
            const basePercent = courseVideoIds.size ? Math.round(completedCount / courseVideoIds.size * 100) : 0;
            const penalty = (penaltyCountByCourse.get(courseId) || 0) * HOMEWORK_LATE_PENALTY;
            return {
                courseId,
                videoIds: [...courseVideoIds],
                lessonCount: courseVideoIds.size,
                completedLessons: completedCount,
                basePercent,
                penalty,
                percent: applyHomeworkPenalty(basePercent, penalty / HOMEWORK_LATE_PENALTY)
            };
        });
        const resultModules = results.flatMap((result) => result.modules);
        const average = resultModules.length
            ? Math.round(resultModules.reduce((sum, module) => sum + module.score, 0) / resultModules.length * 10)
            : null;
        const today = new Date();
        const todayKey = today.toISOString().slice(0, 10);
        const weekStart = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - 6))
            .toISOString().slice(0, 10);
        const studyDays = studyActivities.filter((activity) => activity.watchedSeconds >= 60);
        const weeklySeconds = studyActivities
            .filter((activity) => activity.dayKey >= weekStart && activity.dayKey <= todayKey)
            .reduce((sum, activity) => sum + activity.watchedSeconds, 0);
        const studyDayKeys = new Set(studyDays.map((activity) => activity.dayKey));
        const streakStart = studyDayKeys.has(todayKey)
            ? new Date(`${todayKey}T00:00:00.000Z`)
            : new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - 1));
        let studyStreakDays = 0;
        while (studyDayKeys.has(streakStart.toISOString().slice(0, 10))) {
            studyStreakDays += 1;
            streakStart.setUTCDate(streakStart.getUTCDate() - 1);
        }
        const isAuthorizedVideo = (videoId) => {
            const courseId = getCourseForVideo(videoId);
            return courseId && courseIds.has(courseId);
        };
        res.set('Cache-Control', 'private, no-store');
        res.json({
            success: true,
            student: {
                name: user.nameOnCertificate || user.name,
                email: user.email
            },
            courses: accesses.map((access) => ({
                id: access.courseId,
                name: COURSE_TITLES[access.courseId],
                grantedAt: access.grantedAt
            })),
            metrics: {
                weeklyHours: Math.round(weeklySeconds / 360) / 10,
                studyStreakDays,
                average
            },
            courseProgress: courseProgress.filter((item) => courseIds.has(item.courseId)),
            progress: {
                unlockedVideoIds: progress.unlockedVideoIds.filter(isAuthorizedVideo),
                completedVideoIds: progress.completedVideoIds.filter(isAuthorizedVideo)
            },
            documents: documentDetails,
            certificateProgress: certificateProgress.filter((item) => courseIds.has(item.courseId)),
            certificates: certificates.map((certificate) => ({
                id: String(certificate._id),
                courseId: certificate.formation,
                certificateNumber: certificate.certificateNumber,
                issuedAt: certificate.issuedAt
            })),
            assignments: assignments
                .filter((assignment) => courseIds.has(assignment.courseId))
                .map((assignment) => ({
                    id: String(assignment._id),
                    courseId: assignment.courseId,
                    taskId: assignment.taskId ? String(assignment.taskId) : '',
                    taskTitle: assignment.taskId ? tasksById.get(String(assignment.taskId))?.title || '' : '',
                    dueAt: assignment.taskId ? tasksById.get(String(assignment.taskId))?.dueAt || null : null,
                    fileName: assignment.fileName,
                    mimeType: assignment.mimeType,
                    size: assignment.size,
                    createdAt: assignment.createdAt,
                    status: assignment.taskId ? (assignment.status || 'en_attente') : '',
                    reviewComment: assignment.taskId ? (assignment.reviewComment || '') : ''
                })),
            homeworkCourseIds,
            homeworkTasks: activeTasks.map((task) => {
                const latestAssignment = latestAssignmentsByTaskId.get(String(task._id));
                const window = homeworkWindowsByTaskId.get(String(task._id));
                return {
                    id: String(task._id),
                    courseId: task.courseId,
                    moduleId: task.moduleId ? String(task.moduleId._id || task.moduleId) : '',
                    moduleTitle: task.moduleId?.title || '',
                    title: task.title,
                    instructions: task.instructions,
                    dueAt: task.dueAt,
                    status: latestAssignment ? (latestAssignment.status || 'en_attente') : '',
                    reviewComment: latestAssignment?.reviewComment || '',
                    deadlineStatus: window?.status === 'uploading' ? 'open' : (window?.status || ''),
                    deadlineAt: window?.deadlineAt || null,
                    serverNow: dashboardNow,
                    penalty: window?.status === 'refused' && window?.refusalReason === 'deadline'
                        ? HOMEWORK_LATE_PENALTY
                        : 0,
                    deadlineMessage: window?.status === 'refused' && window?.refusalReason === 'deadline'
                        ? 'Refusé : délai dépassé'
                        : ''
                };
            }),
            homeworkTaskStates
        });
    } catch (error) {
        console.error('Get student dashboard error:', error);
        res.status(500).json({ success: false, message: 'Impossible de charger votre espace étudiant.' });
    }
});

app.get('/api/student/assignments/upload-status', requireStudentBearerToken, authenticate, async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const courseId = String(req.query.courseId || '');
    const taskId = String(req.query.taskId || '').trim();
    const idempotencyKey = String(req.query.key || '').trim();
    const sha256 = String(req.query.sha256 || '').toLowerCase();
    if (!COURSE_ACCESS_CATEGORIES.includes(courseId)
        || !/^[a-zA-Z0-9_-]{1,100}$/.test(idempotencyKey)
        || !/^[a-f0-9]{64}$/.test(sha256)
        || (taskId && !mongoose.isValidObjectId(taskId))) {
        return res.status(400).json({ success: false, message: 'La vérification de l’envoi est invalide.' });
    }
    try {
        if (!await hasStudentCourseAccess(req.user.id, courseId)) {
            return res.status(403).json({ success: false, message: 'Vous n’avez pas accès à cette formation.' });
        }
        await expireStudentHomeworkWindows(req.user.id, new Date());
        const assignment = await StudentAssignment.findOne({
            userId: req.user.id,
            courseId,
            taskId: taskId || null,
            idempotencyKey
        }).select('_id sha256 receivedAt createdAt').lean();
        if (assignment) {
            if (taskId) {
                await StudentHomeworkWindow.updateOne(
                    {
                        userId: req.user.id,
                        taskId,
                        status: 'uploading',
                        idempotencyKey
                    },
                    {
                        $set: {
                            status: 'submitted',
                            refusalReason: null,
                            studentAssignmentId: assignment._id,
                            submissionReceivedAt: assignment.receivedAt || assignment.createdAt
                        }
                    }
                );
            }
            return res.json({
                success: true,
                received: assignment.sha256 === sha256,
                processing: false,
                conflict: assignment.sha256 !== sha256
            });
        }
        if (taskId) {
            const task = await CourseAssignment.findOne({ _id: taskId, courseId, active: true }).lean();
            if (!task) return res.status(404).json({ success: false, message: 'Devoir introuvable.' });
            const window = await StudentHomeworkWindow.findOne({
                userId: req.user.id,
                taskId: task._id
            }).lean();
            if (window?.idempotencyKey === idempotencyKey) {
                if (window.sha256 && window.sha256 !== sha256) {
                    return res.json({ success: true, received: false, processing: false, conflict: true });
                }
                return res.json({
                    success: true,
                    received: window.status === 'submitted',
                    processing: window.status === 'uploading',
                    conflict: window.status === 'refused'
                });
            }
        }
        return res.json({ success: true, received: false, processing: false, conflict: false });
    } catch (error) {
        console.error('Student assignment upload status failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible de vérifier la réception du devoir.' });
    }
});

app.post('/api/student/assignments', captureStudentAssignmentReceipt, requireStudentBearerToken, authenticate, parseStudentAssignment, async (req, res) => {
    if (!req.file) return res.status(400).json({ success: false, message: 'Choisissez un fichier à envoyer.' });
    if (!isHomeworkFileSizeValid(req.file.size)) {
        return res.status(413).json({ success: false, message: 'Le fichier dépasse la limite de 20 Mo.' });
    }
    const courseId = String(req.body?.courseId || '');
    const taskId = String(req.body?.taskId || '').trim();
    const uploadedPath = req.file.path;
    const receivedAt = req.studentAssignmentReceivedAt;
    const idempotencyKey = String(req.get('Idempotency-Key') || crypto.randomUUID()).trim();
    let storageId = null;
    let timedWindowId = null;
    let uploadClaimed = false;
    let assignmentCreated = false;
    let sha256 = '';
    try {
        if (!COURSE_ACCESS_CATEGORIES.includes(courseId)) {
            return res.status(400).json({ success: false, message: 'Formation invalide.' });
        }
        if (!await hasStudentCourseAccess(req.user.id, courseId)) {
            return res.status(403).json({ success: false, message: 'Vous n’avez pas accès à cette formation.' });
        }
        if (!/^[a-zA-Z0-9_-]{1,100}$/.test(idempotencyKey)) {
            return res.status(400).json({ success: false, message: 'La clé de cet envoi est invalide.' });
        }
        let homeworkTask = null;
        let moduleProgress = null;
        let homeworkWindow = null;
        if (taskId) {
            if (!mongoose.isValidObjectId(taskId)) {
                return res.status(400).json({ success: false, message: 'Le devoir sélectionné est invalide ou n’est plus disponible.' });
            }
            homeworkTask = await CourseAssignment.findOne({ _id: taskId, courseId, active: true }).lean();
            if (!homeworkTask) {
                return res.status(400).json({ success: false, message: 'Le devoir sélectionné est invalide ou n’est plus disponible.' });
            }
            if (homeworkTask.moduleId) {
                const module = await QuizModule.findOne({
                    _id: homeworkTask.moduleId,
                    courseId,
                    active: true,
                    key: { $ne: 'unclassified' }
                }).lean();
                moduleProgress = module
                    ? await QuizModuleProgress.findOne({
                        userId: String(req.user.id),
                        formation: module.formation,
                        moduleId: module._id
                    }).lean()
                    : null;
                if (!moduleProgress || moduleProgress.status === 'verrouille'
                    || !isAssignmentApplicableToStudent(moduleProgress, homeworkTask)) {
                    return res.status(403).json({ success: false, message: 'Ce devoir sera disponible lorsque vous atteindrez son module.' });
                }
            }
            if (Number.isFinite(Number(homeworkTask.durationHours)) && Number(homeworkTask.durationHours) > 0) {
                homeworkWindow = await getOrCreateHomeworkWindow({
                    userId: req.user.id,
                    task: homeworkTask,
                    moduleProgress,
                    now: receivedAt
                });
                timedWindowId = homeworkWindow?._id || null;
            }
        }
        if (!await hasExpectedStudentAssignmentSignature(req.file)) {
            return res.status(400).json({ success: false, message: 'Le contenu du fichier ne correspond pas à son type.' });
        }
        const fileName = sanitizeStudentAssignmentName(req.file.originalname);
        sha256 = await getStudentAssignmentSha256(uploadedPath);
        const sameKeyAssignment = await StudentAssignment.findOne({
            userId: req.user.id,
            idempotencyKey
        }).lean();
        if (sameKeyAssignment) {
            if (sameKeyAssignment.courseId !== courseId
                || String(sameKeyAssignment.taskId || '') !== taskId) {
                return res.status(409).json({ success: false, message: 'Cette clé d’envoi est déjà utilisée pour un autre devoir.' });
            }
            if (sameKeyAssignment.sha256 !== sha256) {
                return res.status(409).json({ success: false, message: 'Cette clé d’envoi est déjà utilisée pour un autre fichier.' });
            }
            if (homeworkWindow?.status === 'uploading'
                && homeworkWindow.idempotencyKey === idempotencyKey) {
                await StudentHomeworkWindow.updateOne(
                    { _id: homeworkWindow._id, status: 'uploading', idempotencyKey },
                    {
                        $set: {
                            status: 'submitted',
                            refusalReason: null,
                            studentAssignmentId: sameKeyAssignment._id,
                            submissionReceivedAt: sameKeyAssignment.receivedAt || sameKeyAssignment.createdAt
                        }
                    }
                );
            }
            return res.status(200).json({
                success: true,
                assignment: {
                    id: String(sameKeyAssignment._id),
                    courseId: sameKeyAssignment.courseId,
                    taskId: sameKeyAssignment.taskId ? String(sameKeyAssignment.taskId) : '',
                    fileName: sameKeyAssignment.fileName,
                    mimeType: sameKeyAssignment.mimeType,
                    size: sameKeyAssignment.size,
                    status: sameKeyAssignment.taskId ? (sameKeyAssignment.status || 'en_attente') : '',
                    createdAt: sameKeyAssignment.createdAt
                }
            });
        }
        let previousSubmission = null;
        if (homeworkTask) {
            previousSubmission = await StudentAssignment.findOne({
                userId: req.user.id,
                taskId: homeworkTask._id
            }).sort({ createdAt: -1, _id: -1 }).select('status').lean();
            const previousStatus = previousSubmission?.status || 'en_attente';
            if (previousSubmission && !canResubmitHomework(previousStatus)) {
                return res.status(409).json({
                    success: false,
                    message: previousStatus === 'approuve'
                        ? 'Ce devoir a déjà été approuvé.'
                        : 'Ce devoir est déjà en attente de vérification.'
                });
            }
        }
        if (homeworkWindow) {
            if (homeworkWindow.status === 'submitted') {
                if (previousSubmission?.status === 'refuse'
                    && isHomeworkWithinGrace(homeworkWindow.deadlineAt, receivedAt)) {
                    homeworkWindow = await StudentHomeworkWindow.findOneAndUpdate(
                        {
                            _id: homeworkWindow._id,
                            status: 'submitted',
                            studentAssignmentId: { $exists: true }
                        },
                        {
                            $set: { status: 'open', studentAssignmentId: null },
                            $unset: { idempotencyKey: '', sha256: '', submissionReceivedAt: '' }
                        },
                        { new: true }
                    );
                } else {
                    return res.status(409).json({ success: false, message: 'Ce devoir a déjà été envoyé.' });
                }
            }
            if (!isHomeworkWithinGrace(homeworkWindow.deadlineAt, receivedAt)) {
                const refusal = await StudentHomeworkWindow.findOneAndUpdate(
                    {
                        _id: homeworkWindow._id,
                        status: { $in: ['open', 'refused'] }
                    },
                    {
                        $set: {
                            status: 'refused',
                            refusalReason: 'deadline',
                            lateAttemptAt: receivedAt,
                            lateFileName: fileName,
                            lateFileSize: req.file.size
                        }
                    },
                    { new: true }
                );
                if (!refusal) {
                    const currentWindow = await StudentHomeworkWindow.findById(homeworkWindow._id).lean();
                    return res.status(409).json({
                        success: false,
                        message: currentWindow?.status === 'uploading'
                            ? 'Un envoi de ce devoir est déjà en cours.'
                            : 'Ce devoir a déjà été envoyé.'
                    });
                }
                return res.status(403).json({
                    success: false,
                    code: 'DEADLINE_EXPIRED',
                    status: 'refused',
                    message: 'Refusé : délai dépassé',
                    attempt: { receivedAt, fileName, size: req.file.size }
                });
            }
            const claimedWindow = await StudentHomeworkWindow.findOneAndUpdate(
                buildHomeworkUploadClaimFilter(req.user.id, homeworkTask._id, receivedAt),
                {
                    $set: {
                        status: 'uploading',
                        uploadStartedAt: receivedAt,
                        idempotencyKey,
                        sha256
                    }
                },
                { new: true }
            );
            if (!claimedWindow) {
                const currentWindow = await StudentHomeworkWindow.findOne({
                    userId: req.user.id,
                    taskId: homeworkTask._id
                }).lean();
                return res.status(409).json({
                    success: false,
                    message: currentWindow?.status === 'uploading'
                        ? 'Un envoi de ce devoir est déjà en cours.'
                        : 'Ce devoir a déjà été envoyé.'
                });
            }
            uploadClaimed = true;
        }
        const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'studentAssignments' });
        const uploadStream = bucket.openUploadStream(`${crypto.randomUUID()}${path.extname(req.file.originalname).toLowerCase()}`, {
            contentType: req.studentAssignmentMimeType,
            metadata: { userId: String(req.user.id), courseId, fileName }
        });
        storageId = uploadStream.id;
        await pipeline(fs.createReadStream(uploadedPath), uploadStream);
        const assignment = await StudentAssignment.create({
            userId: req.user.id,
            courseId,
            taskId: taskId || null,
            status: taskId ? 'en_attente' : null,
            fileName,
            storageId,
            mimeType: req.studentAssignmentMimeType,
            size: req.file.size,
            receivedAt,
            idempotencyKey,
            sha256
        });
        assignmentCreated = true;
        if (timedWindowId) {
            const submittedWindow = await StudentHomeworkWindow.findOneAndUpdate(
                { _id: timedWindowId, status: 'uploading', idempotencyKey },
                {
                    $set: {
                        status: 'submitted',
                        refusalReason: null,
                        studentAssignmentId: assignment._id,
                        submissionReceivedAt: receivedAt
                    }
                },
                { new: true }
            );
            if (!submittedWindow) {
                throw new Error('Le statut du devoir chronométré n’a pas pu être confirmé.');
            }
        }
        return res.status(201).json({
            success: true,
            assignment: {
                id: String(assignment._id),
                courseId: assignment.courseId,
                taskId: assignment.taskId ? String(assignment.taskId) : '',
                fileName: assignment.fileName,
                mimeType: assignment.mimeType,
                size: assignment.size,
                status: assignment.taskId ? (assignment.status || 'en_attente') : '',
                createdAt: assignment.createdAt
            }
        });
    } catch (error) {
        if (uploadClaimed && timedWindowId && !assignmentCreated) {
            await StudentHomeworkWindow.updateOne(
                { _id: timedWindowId, status: 'uploading', idempotencyKey },
                {
                    $set: { status: 'open' },
                    $unset: { uploadStartedAt: '', idempotencyKey: '', sha256: '' }
                }
            ).catch((cleanupError) => {
                console.error('Could not release failed timed homework upload:', cleanupError);
            });
        }
        if (storageId && !assignmentCreated) {
            const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'studentAssignments' });
            await bucket.delete(storageId).catch((cleanupError) => {
                console.error('Could not remove rejected GridFS assignment:', cleanupError);
            });
        }
        console.error('Student assignment upload failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible d’enregistrer le devoir.' });
    } finally {
        await fs.promises.unlink(uploadedPath).catch((cleanupError) => {
            if (cleanupError.code !== 'ENOENT') {
                console.error('Could not remove temporary student assignment upload:', cleanupError);
            }
        });
    }
});

app.get('/api/student/assignments/:id/download', authenticate, async (req, res) => {
    try {
        await expireStudentHomeworkWindows(req.user.id, new Date());
        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(404).json({ success: false, message: 'Fichier introuvable.' });
        }
        const assignment = await StudentAssignment.findOne({
            _id: req.params.id,
            userId: req.user.id
        }).lean();
        if (!assignment
            || !await CourseEnrollmentAccess.exists({ userId: req.user.id, courseId: assignment.courseId })) {
            return res.status(404).json({ success: false, message: 'Fichier introuvable.' });
        }
        const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'studentAssignments' });
        const fileCursor = bucket.find({ _id: assignment.storageId });
        const fileExists = await fileCursor.hasNext();
        await fileCursor.close();
        if (!fileExists) {
            return res.status(404).json({ success: false, message: 'Le fichier n’est plus disponible.' });
        }
        res.set('Cache-Control', 'private, no-store');
        res.set('X-Content-Type-Options', 'nosniff');
        res.type(assignment.mimeType);
        res.attachment(assignment.fileName);
        bucket.openDownloadStream(assignment.storageId)
            .on('error', (error) => {
                console.error('Student assignment GridFS stream failed:', error);
                if (!res.headersSent) res.status(500).json({ success: false, message: 'Impossible de télécharger ce devoir.' });
                else res.destroy(error);
            })
            .pipe(res);
    } catch (error) {
        console.error('Student assignment download failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible de télécharger ce devoir.' });
    }
});

app.get('/api/student/documents/:courseId', authenticate, async (req, res) => {
    try {
        const disposition = String(req.query.disposition || 'attachment');
        if (!['inline', 'attachment'].includes(disposition)) {
            return res.status(400).json({ success: false, message: 'Mode d’affichage du document invalide.' });
        }
        const courseId = String(req.params.courseId || '');
        if (!COURSE_ACCESS_CATEGORIES.includes(courseId)
            || !await CourseEnrollmentAccess.exists({ userId: req.user.id, courseId })) {
            return res.status(404).json({ success: false, message: 'Document introuvable ou accès inactif.' });
        }
        const setDocumentHeaders = (fileName) => {
            const safeFileName = sanitizeStudentAssignmentName(fileName).replace(/["\r\n]/g, '_');
            res.set({
                'Cache-Control': 'private, no-store',
                'X-Content-Type-Options': 'nosniff',
                'Content-Type': 'application/pdf',
                'Accept-Ranges': 'bytes',
                'Content-Disposition': `${disposition}; filename="${safeFileName}"`
            });
        };
        const parseRange = (rangeHeader, size) => {
            if (!rangeHeader) return null;
            const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
            if (!match || (!match[1] && !match[2])) return false;
            let start;
            let end;
            if (!match[1]) {
                const suffixLength = Number(match[2]);
                if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return false;
                start = Math.max(0, size - suffixLength);
                end = size - 1;
            } else {
                start = Number(match[1]);
                end = match[2] ? Number(match[2]) : size - 1;
            }
            if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)
                || start < 0 || start >= size || end < start) return false;
            return { start, end: Math.min(end, size - 1) };
        };
        const respondWithStream = (fileName, size, createStream) => {
            const range = parseRange(req.get('Range'), size);
            if (range === false) {
                res.set('Content-Range', `bytes */${size}`);
                return res.status(416).json({ success: false, message: 'La plage demandée ne correspond pas au document.' });
            }
            setDocumentHeaders(fileName);
            const start = range ? range.start : 0;
            const end = range ? range.end : size - 1;
            res.status(range ? 206 : 200);
            res.set('Content-Length', String(end - start + 1));
            if (range) res.set('Content-Range', `bytes ${start}-${end}/${size}`);
            return createStream(start, end).on('error', (error) => {
                console.error('Course document stream failed:', error);
                if (!res.headersSent) res.status(500).json({ success: false, message: 'Impossible de télécharger ce document.' });
                else res.destroy(error);
            }).pipe(res);
        };
        const uploadedDocument = await CourseDocument.findOne({ courseId }).lean();
        if (uploadedDocument) {
            const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'courseDocuments' });
            const fileCursor = bucket.find({ _id: uploadedDocument.storageId });
            const gridFile = await fileCursor.next();
            await fileCursor.close();
            if (gridFile) {
                return respondWithStream(
                    uploadedDocument.fileName,
                    gridFile.length,
                    (start, end) => req.get('Range')
                        ? bucket.openDownloadStream(uploadedDocument.storageId, { start, end: end + 1 })
                        : bucket.openDownloadStream(uploadedDocument.storageId)
                );
            }
            console.error(`Course document ${courseId} references a missing GridFS file; trying the configured local PDF.`);
        }
        if (!courseDocumentFiles[courseId]) {
            return res.status(404).json({ success: false, message: 'Le document n’est pas encore disponible.' });
        }
        const filePath = path.resolve(courseDocumentsDirectory, courseDocumentFiles[courseId]);
        if (path.dirname(filePath) !== courseDocumentsDirectory || !fs.existsSync(filePath)) {
            return res.status(404).json({ success: false, message: 'Le document n’est pas encore disponible.' });
        }
        const fileSize = fs.statSync(filePath).size;
        return respondWithStream(
            courseDocumentFiles[courseId],
            fileSize,
            (start, end) => req.get('Range')
                ? fs.createReadStream(filePath, { start, end })
                : fs.createReadStream(filePath)
        );
    } catch (error) {
        console.error('Course document download failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible de télécharger ce document.' });
    }
});

app.post('/api/course-progress/start', authenticate, async (req, res) => {
    try {
        const videoId = String(req.body?.videoId || '');
        const courseId = getCourseForVideo(videoId);
        const sequence = courseId ? COURSE_VIDEO_SEQUENCES[courseId] : null;
        if (!courseId || !sequence) {
            return res.status(400).json({ success: false, message: 'Vidéo de formation invalide.' });
        }

        const hasCourseAccess = await CourseEnrollmentAccess.exists({ userId: req.user.id, courseId });
        const progress = await getOrCreateCourseProgress(req.user.id);
        const videoIndex = getCourseVideoIndex(courseId, videoId);
        if (videoIndex < 0) {
            return res.status(400).json({ success: false, message: 'Vidéo de formation invalide.' });
        }
        const previousVideoId = videoIndex > 0 ? getCourseVideoId(courseId, videoIndex - 1) : null;
        if (!hasCourseAccess || !progress.unlockedVideoIds.includes(videoId)) {
            return res.status(403).json({ success: false, message: 'Cette vidéo est verrouillée ou votre accès est inactif.' });
        }
        if (previousVideoId && !progress.completedVideoIds.includes(previousVideoId)) {
            return res.status(403).json({ success: false, message: 'Terminez d’abord la vidéo précédente de cette formation.' });
        }
        const moduleGate = await isCourseVideoModuleUnlocked(req.user.id, courseId, videoId, progress);
        if (!moduleGate.allowed) {
            return res.status(403).json({
                success: false,
                code: 'QUIZ_MODULE_LOCKED',
                message: moduleGate.blockedByAssignment
                    ? `Faites approuver le devoir du module « ${moduleGate.blockedBy.title} » pour continuer.`
                    : `Réussissez d’abord le quiz du module « ${moduleGate.blockedBy.title} » pour continuer.`
            });
        }

        const watchSession = await VideoWatchSession.create({
            userId: req.user.id,
            videoId,
            courseId,
            expiresAt: new Date(Date.now() + 6 * 60 * 60 * 1000)
        });
        res.status(201).json({ success: true, watchSessionId: watchSession.id });
    } catch (error) {
        console.error('Start course video error:', error);
        res.status(500).json({ success: false, message: 'Impossible de démarrer le suivi de cette vidéo.' });
    }
});

app.post('/api/course-progress/watch', authenticate, async (req, res) => {
    try {
        const videoId = String(req.body?.videoId || '');
        const result = await recordVideoWatchProgress({
            userId: req.user.id,
            videoId,
            watchSessionId: String(req.body?.watchSessionId || ''),
            currentTime: Number(req.body?.currentTime),
            duration: Number(req.body?.duration)
        });
        if (result.error) return res.status(400).json({ success: false, message: result.error });
        res.json({
            success: true,
            progress: {
                furthestPosition: result.watchSession.furthestPosition,
                watchedSeconds: result.watchSession.watchedSeconds,
                duration: result.watchSession.duration
            }
        });
    } catch (error) {
        console.error('Record course video watch progress error:', error);
        res.status(500).json({ success: false, message: 'Impossible d’enregistrer votre progression vidéo.' });
    }
});

app.get('/api/admin/course-documents', requireCourseAdmin, async (req, res) => {
    try {
        const documents = await CourseDocument.find({})
            .select('courseId fileName uploadedBy createdAt')
            .sort({ courseId: 1 })
            .lean();
        return res.json({
            success: true,
            documents: documents.map((document) => ({
                id: String(document._id),
                courseId: document.courseId,
                courseName: getCourseSyllabusTitle(document.courseId),
                fileName: document.fileName,
                uploadedAt: document.createdAt
            }))
        });
    } catch (error) {
        console.error('Admin course documents list failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible de charger les documents des formations.' });
    }
});

app.post('/api/admin/course-documents/:courseId', requireCourseAdmin, parseCourseDocument, async (req, res) => {
    const courseId = String(req.params.courseId || '');
    if (!COURSE_DOCUMENT_CATEGORIES.includes(courseId)) {
        if (req.file) await fs.promises.unlink(req.file.path).catch((error) => console.error('Could not clean invalid course document upload:', error));
        return res.status(400).json({ success: false, message: 'Formation invalide.' });
    }
    if (!req.file) return res.status(400).json({ success: false, message: 'Sélectionnez un document PDF.' });

    let storageId = null;
    try {
        if (!await hasExpectedCourseDocumentSignature(req.file)) {
            return res.status(400).json({ success: false, message: 'Le fichier sélectionné n’est pas un PDF valide.' });
        }
        const fileName = sanitizeStudentAssignmentName(req.file.originalname);
        if (path.extname(fileName).toLowerCase() !== '.pdf') {
            return res.status(400).json({ success: false, message: 'Le nom du document doit se terminer par .pdf.' });
        }
        const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'courseDocuments' });
        const uploadStream = bucket.openUploadStream(`${courseId}-${crypto.randomUUID()}.pdf`, {
            contentType: 'application/pdf',
            metadata: { courseId, fileName }
        });
        storageId = uploadStream.id;
        await pipeline(fs.createReadStream(req.file.path), uploadStream);
        const previous = await CourseDocument.findOneAndUpdate(
            { courseId },
            { courseId, fileName, storageId, uploadedBy: req.admin.email },
            { new: false, upsert: true, runValidators: true, setDefaultsOnInsert: true }
        );
        let cleanupPending = false;
        if (previous?.storageId && String(previous.storageId) !== String(storageId)) {
            await bucket.delete(previous.storageId).catch((error) => {
                cleanupPending = true;
                console.error('Could not remove replaced course document from GridFS:', error);
            });
        }
        const courseName = getCourseSyllabusTitle(courseId);
        console.info('Admin course document published:', { courseId, admin: req.admin.email, fileName });
        return res.status(201).json({
            success: true,
            cleanupPending,
            message: cleanupPending
                ? `Le document PDF de ${courseName} est remplacé, mais l’ancien fichier n’a pas pu être nettoyé.`
                : `Le document PDF de ${courseName} a été enregistré.`,
            document: { courseId, courseName, fileName }
        });
    } catch (error) {
        if (storageId) {
            const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'courseDocuments' });
            await bucket.delete(storageId).catch((cleanupError) => console.error('Could not remove rejected course document from GridFS:', cleanupError));
        }
        console.error('Admin course document upload failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible d’enregistrer le document PDF.' });
    } finally {
        await fs.promises.unlink(req.file.path).catch((error) => {
            console.error('Could not remove temporary course document upload:', error);
        });
    }
});

app.delete('/api/admin/course-documents/:courseId', requireCourseAdmin, async (req, res) => {
    const courseId = String(req.params.courseId || '');
    if (!COURSE_DOCUMENT_CATEGORIES.includes(courseId)) {
        return res.status(400).json({ success: false, message: 'Formation invalide.' });
    }

    try {
        const document = await CourseDocument.findOneAndDelete({ courseId });
        if (!document) {
            return res.status(404).json({
                success: false,
                message: `Document introuvable pour la formation ${getCourseSyllabusTitle(courseId)} (${courseId}).`
            });
        }

        const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'courseDocuments' });
        let cleanupPending = false;
        const fileCursor = bucket.find({ _id: document.storageId });
        const fileExists = await fileCursor.hasNext();
        await fileCursor.close();
        if (fileExists) {
            await bucket.delete(document.storageId).catch((error) => {
                cleanupPending = true;
                console.error('Could not remove deleted course document from GridFS:', {
                    courseId,
                    storageId: String(document.storageId),
                    admin: req.admin.email,
                    error
                });
            });
        } else {
            console.warn('Course document metadata referenced a missing GridFS file:', {
                courseId,
                storageId: String(document.storageId),
                admin: req.admin.email
            });
        }
        console.info('Admin course document deleted:', { courseId, admin: req.admin.email });
        return res.json({
            success: true,
            deleted: true,
            cleanupPending,
            message: cleanupPending
                ? `Le document PDF de ${getCourseSyllabusTitle(courseId)} est supprimé, mais son fichier GridFS n’a pas pu être nettoyé.`
                : `Le document PDF de ${getCourseSyllabusTitle(courseId)} a été supprimé.`
        });
    } catch (error) {
        console.error('Admin course document delete failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible de supprimer le document PDF.' });
    }
});

app.get('/api/syllabi', async (req, res) => {
    try {
        const syllabi = await CourseSyllabus.find({})
            .select('courseId fileName updatedAt')
            .sort({ courseId: 1 })
            .lean();
        res.set('Cache-Control', 'no-store');
        return res.json({
            success: true,
            syllabi: syllabi.map((syllabus) => ({
                courseId: syllabus.courseId,
                fileName: syllabus.fileName,
                updatedAt: syllabus.updatedAt,
                url: `/api/syllabi/${encodeURIComponent(syllabus.courseId)}`
            }))
        });
    } catch (error) {
        console.error('Public syllabus list failed:', error);
        return res.status(503).json({ success: false, message: 'Les syllabus ne sont pas disponibles pour le moment.' });
    }
});

app.get('/api/syllabi/:courseId', async (req, res) => {
    const courseId = String(req.params.courseId || '');
    if (!COURSE_SYLLABUS_CATEGORIES.includes(courseId)) {
        return res.status(404).json({ success: false, message: 'Syllabus introuvable.' });
    }
    try {
        const syllabus = await CourseSyllabus.findOne({ courseId }).lean();
        if (!syllabus) return res.status(404).json({ success: false, message: 'Aucun syllabus n’est publié pour cette formation.' });
        const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'courseSyllabi' });
        const fileCursor = bucket.find({ _id: syllabus.storageId });
        const fileExists = await fileCursor.hasNext();
        await fileCursor.close();
        if (!fileExists) {
            console.error(`Course syllabus ${courseId} references a missing GridFS file.`);
            return res.status(503).json({ success: false, message: 'Le syllabus est temporairement indisponible.' });
        }
        res.set('Cache-Control', 'no-store');
        res.set('X-Content-Type-Options', 'nosniff');
        res.type('application/pdf');
        res.set('Content-Disposition', `inline; filename="${sanitizeStudentAssignmentName(syllabus.fileName)}"`);
        return bucket.openDownloadStream(syllabus.storageId)
            .on('error', (error) => {
                console.error('Public syllabus GridFS stream failed:', error);
                if (!res.headersSent) res.status(500).json({ success: false, message: 'Impossible d’ouvrir ce syllabus.' });
                else res.destroy(error);
            })
            .pipe(res);
    } catch (error) {
        console.error('Public syllabus download failed:', error);
        return res.status(503).json({ success: false, message: 'Impossible d’ouvrir ce syllabus pour le moment.' });
    }
});

app.get('/api/admin/syllabi', requireCourseAdmin, async (req, res) => {
    try {
        const syllabi = await CourseSyllabus.find({})
            .select('courseId fileName uploadedBy createdAt updatedAt')
            .sort({ courseId: 1 })
            .lean();
        return res.json({
            success: true,
            syllabi: syllabi.map((syllabus) => ({
                id: String(syllabus._id),
                courseId: syllabus.courseId,
                courseName: getCourseSyllabusTitle(syllabus.courseId),
                fileName: syllabus.fileName,
                uploadedBy: syllabus.uploadedBy,
                uploadedAt: syllabus.updatedAt
            }))
        });
    } catch (error) {
        console.error('Admin syllabus list failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible de charger les syllabus.' });
    }
});

app.post('/api/admin/syllabi/:courseId', requireCourseAdmin, parseCourseDocument, async (req, res) => {
    const courseId = String(req.params.courseId || '');
    if (!COURSE_SYLLABUS_CATEGORIES.includes(courseId)) {
        if (req.file) await fs.promises.unlink(req.file.path).catch((error) => console.error('Could not clean invalid syllabus upload:', error));
        return res.status(400).json({ success: false, message: 'Formation invalide.' });
    }
    if (!req.file) return res.status(400).json({ success: false, message: 'Sélectionnez un fichier PDF.' });

    let storageId = null;
    let metadataUpdated = false;
    let replacedFileCleanupPending = false;
    try {
        if (!await hasExpectedCourseDocumentSignature(req.file)) {
            return res.status(400).json({ success: false, message: 'Le fichier sélectionné n’est pas un PDF valide.' });
        }
        const fileName = sanitizeStudentAssignmentName(req.file.originalname);
        if (path.extname(fileName).toLowerCase() !== '.pdf') {
            return res.status(400).json({ success: false, message: 'Le nom du syllabus doit se terminer par .pdf.' });
        }
        const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'courseSyllabi' });
        const uploadStream = bucket.openUploadStream(`${courseId}-${crypto.randomUUID()}.pdf`, {
            contentType: 'application/pdf',
            metadata: { courseId, fileName, uploadedBy: req.admin.email }
        });
        storageId = uploadStream.id;
        await pipeline(fs.createReadStream(req.file.path), uploadStream);

        const previous = await CourseSyllabus.findOneAndUpdate(
            { courseId },
            { courseId, fileName, storageId, uploadedBy: req.admin.email },
            { new: false, upsert: true, runValidators: true, setDefaultsOnInsert: true }
        );
        metadataUpdated = true;
        if (previous?.storageId && String(previous.storageId) !== String(storageId)) {
            await bucket.delete(previous.storageId).catch((error) => {
                replacedFileCleanupPending = true;
                console.error('Could not remove replaced syllabus from GridFS:', {
                    courseId,
                    storageId: String(previous.storageId),
                    error
                });
            });
        }
        console.info('Admin syllabus published:', { courseId, admin: req.admin.email, fileName });
        return res.status(201).json({
            success: true,
            cleanupPending: replacedFileCleanupPending,
            message: replacedFileCleanupPending
                ? `Le nouveau syllabus de ${getCourseSyllabusTitle(courseId)} est publié, mais l’ancien fichier n’a pas pu être nettoyé.`
                : `Le syllabus de ${getCourseSyllabusTitle(courseId)} a été publié.`,
            syllabus: { courseId, courseName: getCourseSyllabusTitle(courseId), fileName }
        });
    } catch (error) {
        if (storageId && !metadataUpdated) {
            const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'courseSyllabi' });
            await bucket.delete(storageId).catch((cleanupError) => {
                console.error('Could not remove rejected syllabus from GridFS:', { courseId, storageId: String(storageId), cleanupError });
            });
        }
        console.error('Admin syllabus upload failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible de publier le syllabus.' });
    } finally {
        await fs.promises.unlink(req.file.path).catch((error) => {
            console.error('Could not remove temporary syllabus upload:', error);
        });
    }
});

app.delete('/api/admin/syllabi/:courseId', requireCourseAdmin, async (req, res) => {
    const courseId = String(req.params.courseId || '');
    if (!COURSE_SYLLABUS_CATEGORIES.includes(courseId)) {
        return res.status(400).json({ success: false, message: 'Formation invalide.' });
    }
    try {
        const syllabus = await CourseSyllabus.findOneAndDelete({ courseId });
        if (!syllabus) {
            return res.json({ success: true, deleted: false, message: 'Aucun syllabus n’était publié pour cette formation.' });
        }
        const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'courseSyllabi' });
        let cleanupPending = false;
        await bucket.delete(syllabus.storageId).catch((error) => {
            cleanupPending = true;
            console.error('Could not remove deleted syllabus from GridFS:', {
                courseId,
                storageId: String(syllabus.storageId),
                admin: req.admin.email,
                error
            });
        });
        console.info('Admin syllabus deleted:', { courseId, admin: req.admin.email });
        return res.json({
            success: true,
            deleted: true,
            cleanupPending,
            message: cleanupPending
                ? `Le syllabus de ${getCourseSyllabusTitle(courseId)} est retiré de la page, mais son fichier n’a pas pu être nettoyé.`
                : `Le syllabus de ${getCourseSyllabusTitle(courseId)} a été retiré.`
        });
    } catch (error) {
        console.error('Admin syllabus delete failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible de retirer le syllabus.' });
    }
});

app.get('/api/admin/course-assignments', requireCourseAdmin, async (req, res) => {
    const filter = { active: true };
    if (req.query.courseId) {
        const courseId = String(req.query.courseId);
        if (!COURSE_ACCESS_CATEGORIES.includes(courseId)) {
            return res.status(400).json({ success: false, message: 'Formation invalide.' });
        }
        filter.courseId = courseId;
    }
    try {
        const assignments = await CourseAssignment.find(filter)
            .populate('moduleId', 'title')
            .sort({ dueAt: 1 })
            .lean();
        return res.json({
            success: true,
            assignments: assignments.map((assignment) => ({
                id: String(assignment._id),
                courseId: assignment.courseId,
                courseName: COURSE_TITLES[assignment.courseId],
                moduleId: assignment.moduleId ? String(assignment.moduleId._id || assignment.moduleId) : '',
                moduleTitle: assignment.moduleId?.title || '',
                title: assignment.title,
                instructions: assignment.instructions,
                dueAt: assignment.dueAt,
                durationHours: assignment.durationHours
            }))
        });
    } catch (error) {
        console.error('Admin course assignments list failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible de charger les devoirs planifiés.' });
    }
});

app.get('/api/admin/course-assignments/modules', requireCourseAdmin, async (req, res) => {
    const courseId = String(req.query.courseId || '');
    if (!COURSE_ACCESS_CATEGORIES.includes(courseId)) {
        return res.status(400).json({ success: false, message: 'Formation invalide.' });
    }
    try {
        const modules = await QuizModule.find({ courseId, active: true, key: { $ne: 'unclassified' } })
            .select('title key sortOrder')
            .sort({ sortOrder: 1, _id: 1 })
            .lean();
        return res.json({
            success: true,
            modules: modules.map((module) => ({
                id: String(module._id),
                title: module.title,
                key: module.key,
                sortOrder: module.sortOrder
            }))
        });
    } catch (error) {
        console.error('Admin course assignment modules list failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible de charger les modules de cette formation.' });
    }
});

app.post('/api/admin/course-assignments', requireCourseAdmin, async (req, res) => {
    const courseId = String(req.body?.courseId || '');
    const moduleId = String(req.body?.moduleId || '').trim();
    const title = String(req.body?.title || '').trim();
    const instructions = String(req.body?.instructions || '').trim();
    const hasDuration = req.body?.durationHours !== undefined
        && req.body?.durationHours !== null
        && req.body?.durationHours !== '';
    const durationHours = hasDuration ? Number(req.body.durationHours) : null;
    const hasDueAt = req.body?.dueAt !== undefined && req.body?.dueAt !== null && req.body?.dueAt !== '';
    const dueAt = hasDueAt ? new Date(req.body.dueAt) : null;
    if (!COURSE_ACCESS_CATEGORIES.includes(courseId)
        || !mongoose.isValidObjectId(moduleId)
        || !title || title.length > 120
        || !instructions || instructions.length > 2000
        || (hasDuration && (!Number.isFinite(durationHours) || durationHours < 0.0001
            || !Number.isFinite(new Date(Date.now() + durationHours * 60 * 60 * 1000).getTime())))
        || (hasDueAt && (!Number.isFinite(dueAt.getTime())
            || (!hasDuration && dueAt.getTime() <= Date.now())))
        || (!hasDuration && (!dueAt || !Number.isFinite(dueAt.getTime()) || dueAt.getTime() <= Date.now()))) {
        return res.status(400).json({ success: false, message: 'Vérifiez la formation, le titre, la consigne et la durée ou la date limite.' });
    }
    try {
        const module = await QuizModule.findOne({ _id: moduleId, courseId, active: true }).select('title').lean();
        if (!module) return res.status(400).json({ success: false, message: 'Sélectionnez un module actif de cette formation.' });
        const assignment = await CourseAssignment.create({
            courseId,
            moduleId,
            title,
            instructions,
            dueAt,
            durationHours,
            createdBy: req.admin.email
        });
        return res.status(201).json({
            success: true,
            message: 'Le devoir a été planifié.',
            assignment: {
                id: String(assignment._id),
                courseId,
                courseName: COURSE_TITLES[courseId],
                moduleId,
                moduleTitle: module.title,
                title: assignment.title,
                instructions: assignment.instructions,
                dueAt: assignment.dueAt,
                durationHours: assignment.durationHours
            }
        });
    } catch (error) {
        console.error('Admin course assignment create failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible de planifier le devoir.' });
    }
});

app.delete('/api/admin/course-assignments/:id', requireCourseAdmin, async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) {
        return res.status(400).json({ success: false, message: 'Identifiant de devoir invalide.' });
    }
    try {
        const assignment = await CourseAssignment.findOneAndUpdate(
            { _id: req.params.id, active: true },
            { $set: { active: false } },
            { new: true }
        );
        if (!assignment) return res.status(404).json({ success: false, message: 'Devoir introuvable.' });
        return res.json({ success: true, message: 'Le devoir n’est plus visible par les étudiants.' });
    } catch (error) {
        console.error('Admin course assignment archive failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible de retirer le devoir.' });
    }
});

app.get('/api/admin/student-assignments', requireCourseAdmin, async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const filter = { taskId: { $ne: null } };
    const page = Number.parseInt(String(req.query.page || '1'), 10);
    const limit = Number.parseInt(String(req.query.limit || '50'), 10);
    const timedStatus = String(req.query.status || '');
    if (!Number.isInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1 || limit > 100
        || (timedStatus && !['open', 'submitted', 'refused', 'en_attente', 'approuve', 'refuse'].includes(timedStatus))) {
        return res.status(400).json({ success: false, message: 'Les filtres ou la pagination des devoirs sont invalides.' });
    }
    if (req.query.courseId) {
        const courseId = String(req.query.courseId);
        if (!COURSE_ACCESS_CATEGORIES.includes(courseId)) {
            return res.status(400).json({ success: false, message: 'Formation invalide.' });
        }
        filter.courseId = courseId;
    }
    try {
        await expireAllHomeworkWindows(new Date());
        const skip = (page - 1) * limit;
        const timedFilter = {
            status: ['open', 'submitted', 'refused'].includes(timedStatus)
                ? timedStatus
                : (timedStatus ? { $in: [] } : { $in: ['submitted', 'refused'] })
        };
        if (filter.courseId) timedFilter.courseId = filter.courseId;
        const legacyFilter = { ...filter };
        if (['en_attente', 'approuve', 'refuse'].includes(timedStatus)) {
            legacyFilter.status = timedStatus;
        } else if (['open', 'submitted', 'refused'].includes(timedStatus)) {
            legacyFilter._id = { $exists: false };
        }
        const [assignments, total, timedAssignments, timedTotal] = await Promise.all([
            StudentAssignment.find(legacyFilter)
                .populate('userId', 'name nameOnCertificate email')
                .populate({
                    path: 'taskId',
                    select: 'title courseId moduleId',
                    populate: { path: 'moduleId', select: 'title' }
                })
                .sort({ createdAt: -1, _id: -1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            StudentAssignment.countDocuments(legacyFilter),
            StudentHomeworkWindow.find(timedFilter)
                .populate('userId', 'name nameOnCertificate email')
                .populate({
                    path: 'taskId',
                    select: 'title courseId moduleId',
                    populate: { path: 'moduleId', select: 'title' }
                })
                .populate('studentAssignmentId', 'fileName mimeType size')
                .sort({ submissionReceivedAt: -1, lateAttemptAt: -1, deadlineAt: -1, _id: -1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            StudentHomeworkWindow.countDocuments(timedFilter)
        ]);
        return res.json({
            success: true,
            assignments: assignments.map((assignment) => ({
                id: String(assignment._id),
                courseId: assignment.courseId,
                courseName: COURSE_TITLES[assignment.courseId],
                moduleTitle: assignment.taskId?.moduleId?.title || 'Module archivé',
                taskTitle: assignment.taskId?.title || 'Devoir archivé',
                studentName: assignment.userId?.nameOnCertificate || assignment.userId?.name || 'Étudiant',
                studentEmail: assignment.userId?.email || '',
                fileName: assignment.fileName,
                mimeType: assignment.mimeType,
                size: assignment.size,
                createdAt: assignment.createdAt,
                receivedAt: assignment.receivedAt || assignment.createdAt,
                status: assignment.taskId ? (assignment.status || 'en_attente') : '',
                reviewComment: assignment.taskId ? (assignment.reviewComment || '') : ''
            })),
            timedAssignments: timedAssignments.map((window) => {
                const lateByMinutes = window.lateAttemptAt
                    ? Math.max(0, Math.ceil((new Date(window.lateAttemptAt).getTime()
                        - new Date(window.deadlineAt).getTime()) / 60000))
                    : 0;
                return {
                    id: String(window._id),
                    studentAssignmentId: window.studentAssignmentId?._id
                        ? String(window.studentAssignmentId._id)
                        : '',
                    courseId: window.courseId,
                    courseName: COURSE_TITLES[window.courseId],
                    moduleTitle: window.taskId?.moduleId?.title || 'Module archivé',
                    taskTitle: window.taskId?.title || 'Devoir archivé',
                    studentName: window.userId?.nameOnCertificate || window.userId?.name || 'Étudiant',
                    studentEmail: window.userId?.email || '',
                    status: window.status,
                    refusalReason: window.refusalReason || '',
                    unlockedAt: window.unlockedAt,
                    deadlineAt: window.deadlineAt,
                    submittedAt: window.submissionReceivedAt,
                    lateAttemptAt: window.lateAttemptAt,
                    lateByMinutes,
                    penalty: window.status === 'refused' && window.refusalReason === 'deadline'
                        ? HOMEWORK_LATE_PENALTY
                        : 0,
                    fileName: window.studentAssignmentId?.fileName || window.lateFileName || '',
                    mimeType: window.studentAssignmentId?.mimeType || '',
                    size: window.studentAssignmentId?.size || window.lateFileSize || null,
                    fileUrl: window.studentAssignmentId?._id
                        ? `/api/admin/student-assignments/${window.studentAssignmentId._id}/download`
                        : ''
                };
            }),
            pagination: {
                page,
                limit,
                total,
                timedTotal,
                pages: Math.max(1, Math.ceil(timedTotal / limit)),
                legacyPages: Math.max(1, Math.ceil(total / limit))
            }
        });
    } catch (error) {
        console.error('Admin student assignments list failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible de charger les devoirs reçus.' });
    }
});

app.get('/api/admin/student-assignments/:id/download', requireCourseAdmin, async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) {
        return res.status(404).json({ success: false, message: 'Fichier introuvable.' });
    }
    try {
        const assignment = await StudentAssignment.findOne({
            _id: req.params.id,
            taskId: { $ne: null }
        }).lean();
        if (!assignment) return res.status(404).json({ success: false, message: 'Fichier introuvable.' });
        const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'studentAssignments' });
        const fileCursor = bucket.find({ _id: assignment.storageId });
        const fileExists = await fileCursor.hasNext();
        await fileCursor.close();
        if (!fileExists) return res.status(404).json({ success: false, message: 'Fichier introuvable.' });
        res.set('Cache-Control', 'private, no-store');
        res.set('X-Content-Type-Options', 'nosniff');
        res.type(assignment.mimeType);
        res.attachment(assignment.fileName);
        bucket.openDownloadStream(assignment.storageId)
            .on('error', (error) => {
                console.error('Admin student assignment GridFS stream failed:', error);
                if (!res.headersSent) res.status(500).json({ success: false, message: 'Impossible de télécharger ce devoir.' });
                else res.destroy(error);
            })
            .pipe(res);
    } catch (error) {
        console.error('Admin student assignment download failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible de télécharger ce devoir.' });
    }
});

app.post('/api/admin/student-assignments/:id/review', requireCourseAdmin, async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) {
        return res.status(400).json({ success: false, message: 'Identifiant de soumission invalide.' });
    }
    const status = String(req.body?.status || '');
    const reviewComment = String(req.body?.comment || '').trim();
    if (!['approuve', 'refuse'].includes(status)
        || reviewComment.length > 1000
        || (status === 'refuse' && !reviewComment)) {
        return res.status(400).json({
            success: false,
            message: status === 'refuse'
                ? 'Un commentaire est obligatoire pour refuser le devoir.'
                : 'La décision ou le commentaire est invalide.'
        });
    }
    try {
        const assignment = await StudentAssignment.findOne({
            _id: req.params.id,
            taskId: { $ne: null }
        });
        if (!assignment) return res.status(404).json({ success: false, message: 'Soumission introuvable.' });
        const latestSubmission = await StudentAssignment.findOne({
            userId: assignment.userId,
            taskId: assignment.taskId
        }).sort({ createdAt: -1, _id: -1 }).select('_id').lean();
        if (!latestSubmission || String(latestSubmission._id) !== String(assignment._id)) {
            return res.status(409).json({ success: false, message: 'Une soumission plus récente existe; vérifiez-la à la place.' });
        }
        if (assignment.status === 'approuve' || assignment.status === 'refuse') {
            return res.status(409).json({ success: false, message: 'Cette soumission a déjà été examinée.' });
        }
        assignment.status = status;
        assignment.reviewComment = reviewComment;
        assignment.reviewedBy = req.admin.email;
        assignment.reviewedAt = new Date();
        await assignment.save();
        if (status === 'refuse' && assignment.taskId) {
            const now = new Date();
            const reopenResult = await StudentHomeworkWindow.updateOne(
                {
                    userId: assignment.userId,
                    taskId: assignment.taskId,
                    studentAssignmentId: assignment._id,
                    status: 'submitted',
                    deadlineAt: { $gte: new Date(now.getTime() - HOMEWORK_GRACE_MS) }
                },
                {
                    $set: { status: 'open' },
                    $unset: { idempotencyKey: '', sha256: '', submissionReceivedAt: '' }
                }
            );
            if (!reopenResult.matchedCount) {
                await StudentHomeworkWindow.updateOne(
                    {
                        userId: assignment.userId,
                        taskId: assignment.taskId,
                        studentAssignmentId: assignment._id,
                        status: 'submitted',
                        deadlineAt: { $lt: new Date(now.getTime() - HOMEWORK_GRACE_MS) }
                    },
                    { $set: { status: 'refused', refusalReason: 'review_expired' } }
                );
            }
        }
        return res.json({
            success: true,
            message: status === 'approuve' ? 'Le devoir a été approuvé.' : 'Le devoir a été refusé; l’étudiant peut le renvoyer.',
            assignment: {
                id: String(assignment._id),
                status: assignment.status,
                reviewComment: assignment.reviewComment,
                reviewedAt: assignment.reviewedAt
            }
        });
    } catch (error) {
        console.error('Admin student assignment review failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible d’enregistrer la décision sur ce devoir.' });
    }
});

app.get('/api/admin/live-sessions', requireCourseAdmin, async (req, res) => {
    try {
        const sessions = await LiveSession.find({ active: true })
            .sort({ startsAt: 1, createdAt: 1 })
            .lean();
        const now = new Date();
        return res.json({
            success: true,
            liveSessions: sessions.map((session) => serializeLiveSession(session, now))
        });
    } catch (error) {
        console.error('Admin live session list failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible de charger les lives planifiés.' });
    }
});

app.post('/api/admin/live-sessions', requireCourseAdmin, async (req, res) => {
    const { errors, session } = validateLiveSessionInput(req.body);
    if (errors.length) return res.status(400).json({ success: false, message: errors.join(' ') });
    try {
        const liveSession = await LiveSession.create({
            ...session,
            createdBy: req.admin.email
        });
        return res.status(201).json({
            success: true,
            message: 'La session en direct a été planifiée.',
            liveSession: serializeLiveSession(liveSession)
        });
    } catch (error) {
        console.error('Admin live session create failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible de planifier cette session en direct.' });
    }
});

app.put('/api/admin/live-sessions/:id', requireCourseAdmin, async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) {
        return res.status(400).json({ success: false, message: 'Identifiant de live invalide.' });
    }
    const { errors, session } = validateLiveSessionInput(req.body, new Date(), true);
    if (errors.length) return res.status(400).json({ success: false, message: errors.join(' ') });
    try {
        const liveSession = await LiveSession.findOneAndUpdate(
            { _id: req.params.id, active: true },
            { $set: session },
            { new: true, runValidators: true }
        ).lean();
        if (!liveSession) return res.status(404).json({ success: false, message: 'Live planifié introuvable.' });
        return res.json({
            success: true,
            message: 'La session en direct a été modifiée.',
            liveSession: serializeLiveSession(liveSession)
        });
    } catch (error) {
        console.error('Admin live session update failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible de modifier cette session en direct.' });
    }
});

app.delete('/api/admin/live-sessions/:id', requireCourseAdmin, async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) {
        return res.status(400).json({ success: false, message: 'Identifiant de live invalide.' });
    }
    try {
        const liveSession = await LiveSession.findOneAndUpdate(
            { _id: req.params.id, active: true },
            { $set: { active: false } },
            { new: true }
        );
        if (!liveSession) return res.status(404).json({ success: false, message: 'Live planifié introuvable.' });
        return res.json({ success: true, message: 'Le live a été retiré de la programmation étudiante.' });
    } catch (error) {
        console.error('Admin live session delete failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible de retirer ce live planifié.' });
    }
});

app.get('/api/admin/course-access', requireCourseAdmin, async (req, res) => {
    try {
        const email = sanitizeEmail(req.query?.email);
        if (!/^\S+@\S+\.\S+$/.test(email)) {
            return res.status(400).json({ success: false, message: 'Veuillez fournir une adresse e-mail valide.' });
        }

        const user = await User.findOne({ email })
            .select('_id name email nameOnCertificate phone location registeredCourse');
        if (!user) {
            return res.status(404).json({ success: false, message: 'Aucun compte ne correspond à cette adresse e-mail.' });
        }
        const accesses = await CourseEnrollmentAccess.find({ userId: user._id }).select('courseId grantedAt');
        res.json({
            success: true,
            student: {
                name: user.name,
                email: user.email,
                nameOnCertificate: user.nameOnCertificate,
                phone: user.phone,
                location: user.location,
                registeredCourse: user.registeredCourse
            },
            courses: accesses.map((access) => ({
                courseId: access.courseId,
                courseName: COURSE_TITLES[access.courseId],
                grantedAt: access.grantedAt
            }))
        });
    } catch (error) {
        console.error('List course access error:', error);
        res.status(500).json({ success: false, message: 'Impossible de consulter les accès de cet étudiant.' });
    }
});

app.get('/api/admin/course-access/code', requireCourseAdmin, async (req, res) => {
    try {
        const email = sanitizeEmail(req.query?.email);
        const courseId = String(req.query?.courseId || '');
        if (!/^\S+@\S+\.\S+$/.test(email) || !COURSE_ACCESS_CATEGORIES.includes(courseId)) {
            return res.status(400).json({ success: false, message: 'Veuillez fournir un e-mail et une formation valides.' });
        }

        const user = await User.findOne({ email }).select('_id');
        if (!user) {
            return res.status(404).json({ success: false, message: 'Aucun compte ne correspond à cette adresse e-mail.' });
        }
        const access = await CourseEnrollmentAccess.findOne({ userId: user._id, courseId })
            .select('+encryptedCode');
        if (!access) {
            return res.status(404).json({ success: false, message: 'Cet étudiant n’a pas d’accès actif à cette formation.' });
        }
        if (!access.encryptedCode) {
            return res.status(409).json({
                success: false,
                message: 'Ce code a été créé avant l’activation de sa sauvegarde chiffrée et ne peut pas être récupéré. Il faut le renouveler une seule fois.'
            });
        }

        res.json({ success: true, code: decryptCourseAccessCode(access.encryptedCode) });
    } catch (error) {
        console.error('Read course access code error:', error);
        res.status(500).json({ success: false, message: 'Impossible de consulter le code de cette formation.' });
    }
});

app.post('/api/admin/course-access', requireCourseAdmin, async (req, res) => {
    try {
        const email = sanitizeEmail(req.body?.email);
        const courseId = String(req.body?.courseId || '');
        if (!/^\S+@\S+\.\S+$/.test(email) || !COURSE_ACCESS_CATEGORIES.includes(courseId)) {
            return res.status(400).json({ success: false, message: 'Veuillez fournir un e-mail et une formation valides.' });
        }

        const user = await User.findOne({ email });
        if (!user) {
            return res.status(404).json({ success: false, message: 'L’étudiant doit d’abord créer son compte avec cette adresse e-mail.' });
        }

        const granted = await grantCourseAccess(user, courseId);
        res.status(granted ? 201 : 200).json({
            success: true,
            message: granted
                ? `Accès accordé pour ${COURSE_TITLES[courseId]}; le code personnel a été envoyé par e-mail.`
                : `L’accès à ${COURSE_TITLES[courseId]} et son code existant ont été conservés sans changement.`
        });
    } catch (error) {
        console.error('Grant course access error:', error);
        res.status(500).json({ success: false, message: 'Impossible d’accorder l’accès. Vérifiez le service d’e-mail et réessayez.' });
    }
});

app.post('/api/admin/course-access/code', requireCourseAdmin, async (req, res) => {
    try {
        const email = sanitizeEmail(req.body?.email);
        const courseId = String(req.body?.courseId || '');
        if (!/^\S+@\S+\.\S+$/.test(email) || !COURSE_ACCESS_CATEGORIES.includes(courseId)) {
            return res.status(400).json({ success: false, message: 'Veuillez fournir un e-mail et une formation valides.' });
        }

        const user = await User.findOne({ email });
        if (!user) {
            return res.status(404).json({ success: false, message: 'L’étudiant doit d’abord créer son compte avec cette adresse e-mail.' });
        }

        const code = await issueCourseAccessCode(user, courseId);
        res.json({
            success: true,
            code,
            message: `Le code de ${COURSE_TITLES[courseId]} a été créé et envoyé à ${user.email}. L’ancien code, s’il existait, ne fonctionne plus.`
        });
    } catch (error) {
        console.error('Issue course access code error:', error);
        res.status(500).json({ success: false, message: 'Impossible de créer ou d’envoyer le code. Le code précédent reste actif si l’envoi a échoué.' });
    }
});

app.delete('/api/admin/course-access', requireCourseAdmin, async (req, res) => {
    try {
        const email = sanitizeEmail(req.body?.email);
        const courseId = String(req.body?.courseId || '');
        if (!/^\S+@\S+\.\S+$/.test(email) || !COURSE_ACCESS_CATEGORIES.includes(courseId)) {
            return res.status(400).json({ success: false, message: 'Veuillez fournir un e-mail et une formation valides.' });
        }

        const user = await User.findOne({ email }).select('_id');
        if (!user) {
            return res.status(404).json({ success: false, message: 'Aucun compte ne correspond à cette adresse e-mail.' });
        }
        const result = await CourseEnrollmentAccess.deleteOne({ userId: user._id, courseId });
        if (!result.deletedCount) {
            return res.status(404).json({ success: false, message: 'Cet étudiant n’a pas d’accès actif à cette formation.' });
        }

        const courseVideoIds = [
            ...(COURSE_VIDEO_SEQUENCES[courseId] || []),
            new RegExp(`^${courseId}-([2-9]|[1-9]\\d+)$`)
        ];
        await CourseProgress.updateOne(
            { userId: user._id },
            { $pull: { unlockedVideoIds: { $in: courseVideoIds }, completedVideoIds: { $in: courseVideoIds } } }
        );
        res.json({ success: true, message: `L’accès à ${COURSE_TITLES[courseId]} a été révoqué.` });
    } catch (error) {
        console.error('Revoke course access error:', error);
        res.status(500).json({ success: false, message: 'Impossible de révoquer cet accès.' });
    }
});

app.post('/api/course-access/verify', authenticate, async (req, res) => {
    try {
        const category = String(req.body?.category || '');
        const accessCode = String(req.body?.accessCode || '').trim();
        if (!COURSE_ACCESS_CATEGORIES.includes(category) || !await isValidCourseAccessCode(req.user.id, category, accessCode)) {
            return res.status(400).json({ success: false, message: 'Code d’accès incorrect ou expiré.' });
        }
        res.json({ success: true });
    } catch (error) {
        console.error('Verify course access code error:', error);
        res.status(500).json({ success: false, message: 'Impossible de vérifier le code d’accès.' });
    }
});

app.get('/api/course-prices', async (req, res) => {
    try {
        const prices = await CoursePrice.find().select('courseId amount currencyCode').lean();
        res.set('Cache-Control', 'no-store');
        res.json({
            success: true,
            prices: COURSE_ACCESS_CATEGORIES.map((courseId) => {
                const price = prices.find((item) => item.courseId === courseId);
                return {
                    courseId,
                    courseName: COURSE_TITLES[courseId],
                    amount: price?.amount ?? (COURSE_PRICE_DEFAULTED_CATEGORIES.includes(courseId)
                        ? COURSE_PRICE_DEFAULT_AMOUNT
                        : null),
                    configured: Boolean(price) || COURSE_PRICE_DEFAULTED_CATEGORIES.includes(courseId),
                    currencyCode: COURSE_PAYMENT_CURRENCY
                };
            })
        });
    } catch (error) {
        console.error('List course prices error:', error);
        res.status(500).json({ success: false, message: 'Impossible de consulter les tarifs des formations.' });
    }
});

app.get('/api/admin/course-prices', requireCourseAdmin, async (req, res) => {
    try {
        const prices = await CoursePrice.find().select('courseId amount currencyCode updatedAt').lean();
        res.json({
            success: true,
            prices: COURSE_ACCESS_CATEGORIES.map((courseId) => {
                const price = prices.find((item) => item.courseId === courseId);
                return {
                    courseId,
                    courseName: COURSE_TITLES[courseId],
                    amount: price?.amount ?? (COURSE_PRICE_DEFAULTED_CATEGORIES.includes(courseId)
                        ? COURSE_PRICE_DEFAULT_AMOUNT
                        : null),
                    configured: Boolean(price) || COURSE_PRICE_DEFAULTED_CATEGORIES.includes(courseId),
                    currencyCode: COURSE_PAYMENT_CURRENCY,
                    updatedAt: price?.updatedAt || null
                };
            })
        });
    } catch (error) {
        console.error('Admin list course prices error:', error);
        res.status(500).json({ success: false, message: 'Impossible de consulter les tarifs des formations.' });
    }
});

app.put('/api/admin/course-prices/:courseId', requireCourseAdmin, async (req, res) => {
    try {
        const courseId = String(req.params.courseId || '');
        const amount = Number(req.body?.amount);
        if (!COURSE_ACCESS_CATEGORIES.includes(courseId)
            || !Number.isSafeInteger(amount)
            || amount < 1
            || amount > 100000000) {
            return res.status(400).json({
                success: false,
                message: 'Choisissez une formation valide et un tarif entier en gourdes compris entre 1 et 100 000 000.'
            });
        }

        const price = await CoursePrice.findOneAndUpdate(
            { courseId },
            { $set: { amount, currencyCode: COURSE_PAYMENT_CURRENCY } },
            { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true }
        ).select('courseId amount currencyCode updatedAt');
        res.json({ success: true, price });
    } catch (error) {
        console.error('Update course price error:', error);
        res.status(500).json({ success: false, message: 'Impossible d’enregistrer le tarif de cette formation.' });
    }
});

app.post('/api/pay-tranzak', authenticate, async (req, res) => {
    let payment;
    try {
        const apiKey = String(process.env.TRANZAK_API_KEY || '').trim();
        if (!apiKey || !process.env.TRANZAK_WEBHOOK_SECRET) {
            return res.status(503).json({ success: false, message: 'Le paiement Tranzak n’est pas encore configuré.' });
        }

        const courseId = String(req.body?.courseId || '');
        if (!COURSE_ACCESS_CATEGORIES.includes(courseId)) {
            return res.status(400).json({ success: false, message: 'Choisissez une formation valide.' });
        }
        const paymentMethod = String(req.body?.paymentMethod || 'moncash').trim().toLowerCase();
        if (!['moncash', 'natcash', 'card'].includes(paymentMethod)) {
            return res.status(400).json({ success: false, message: 'Choisissez un moyen de paiement Tranzak valide.' });
        }
        const user = await User.findById(req.user.id).select('_id name email');
        if (!user) {
            return res.status(404).json({ success: false, message: 'Votre compte étudiant est introuvable.' });
        }
        if (await CourseEnrollmentAccess.exists({ userId: user._id, courseId })) {
            return res.status(409).json({ success: false, message: 'Vous avez déjà accès à cette formation.' });
        }
        const price = await CoursePrice.findOne({ courseId }).select('amount currencyCode');
        if (!price) {
            return res.status(503).json({ success: false, message: 'Le tarif de cette formation n’est pas disponible.' });
        }

        const mchTransactionRef = `CA${crypto.randomBytes(15).toString('hex')}`;
        payment = await CoursePayment.create({
            userId: user._id,
            courseId,
            provider: 'tranzak',
            paymentMethod,
            amount: price.amount,
            currencyCode: COURSE_PAYMENT_CURRENCY,
            mchTransactionRef
        });
        const courseReturnUrl = new URL(getFrontendUrl('/cours%20en%20ligne.html'));
        courseReturnUrl.searchParams.set('reference', mchTransactionRef);
        const courseCancelUrl = new URL(courseReturnUrl);
        courseCancelUrl.searchParams.set('payment', 'cancel');

        let tranzakResponse;
        try {
            tranzakResponse = await fetch(getTranzakPaymentsUrl(), {
                method: 'POST',
                headers: getTranzakHeaders(apiKey),
                body: JSON.stringify({
                    amount: price.amount,
                    currency: COURSE_PAYMENT_CURRENCY,
                    payment_method: paymentMethod,
                    customer_name: user.name,
                    customer_email: user.email,
                    reference: mchTransactionRef,
                    description: `Paiement du cours ${COURSE_TITLES[courseId]}`,
                    return_url: courseReturnUrl.toString(),
                    cancel_url: courseCancelUrl.toString(),
                    metadata: {
                        user_id: String(user._id),
                        course_id: courseId
                    }
                }),
                signal: AbortSignal.timeout(20000)
            });
        } catch (cause) {
            const error = new Error('Tranzak checkout could not be reached.');
            error.cause = cause;
            error.code = 'TRANZAK_UNAVAILABLE';
            throw error;
        }

        const responseBody = await tranzakResponse.text();
        let checkout;
        try {
            checkout = JSON.parse(responseBody);
        } catch (cause) {
            const error = new Error(`Tranzak returned an invalid payment response (${tranzakResponse.status}).`);
            error.tranzakResponse = {
                endpoint: getTranzakPaymentsUrl(),
                status: tranzakResponse.status,
                statusText: tranzakResponse.statusText,
                body: responseBody
            };
            throw error;
        }
        const transactionId = String(checkout.transaction_id || '').trim();
        const paymentUrl = String(checkout.payment_url || '').trim();
        const hasCardWidget = Boolean(
            checkout.client_secret
            && checkout.publishable_key
            && checkout.payment_intent_id
        );
        if (!tranzakResponse.ok || !transactionId
            || (paymentMethod === 'card' ? !hasCardWidget : !paymentUrl)) {
            const error = new Error('Tranzak did not return a valid payment session.');
            error.tranzakResponse = {
                endpoint: getTranzakPaymentsUrl(),
                status: tranzakResponse.status,
                statusText: tranzakResponse.statusText,
                body: responseBody
            };
            throw error;
        }

        let securePaymentUrl;
        if (paymentMethod !== 'card') {
            try {
                securePaymentUrl = new URL(paymentUrl);
            } catch (cause) {
                throw new Error('Tranzak returned an invalid payment URL.');
            }
            if (securePaymentUrl.protocol !== 'https:') {
                throw new Error('Tranzak returned a non-secure payment URL.');
            }
        }

        const storedCheckout = await CoursePayment.updateOne({ _id: payment._id }, {
            $set: {
                requestId: transactionId,
                ...(checkout.status === 'completed' ? { status: 'SUCCESSFUL', paidAt: new Date() } : {})
            }
        });
        if (!storedCheckout.matchedCount) {
            throw new Error('The Tranzak checkout reference could not be saved.');
        }
        const response = {
            success: true,
            reference: mchTransactionRef,
            transactionId,
            paymentMethod,
            amount: price.amount,
            currencyCode: COURSE_PAYMENT_CURRENCY
        };
        if (paymentMethod === 'card') {
            response.clientSecret = checkout.client_secret;
            response.publishableKey = checkout.publishable_key;
            response.paymentIntentId = checkout.payment_intent_id;
        } else {
            response.paymentUrl = securePaymentUrl.href;
        }
        res.json(response);
    } catch (error) {
        if (error.tranzakResponse) {
            console.log('Tranzak API complete error response:', error.tranzakResponse);
        }
        console.error('Create Tranzak course payment error:', {
            message: error.message,
            code: error.code,
            cause: error.cause?.message,
            tranzakResponse: error.tranzakResponse
        });
        if (payment) {
            try {
                await CoursePayment.updateOne(
                    { _id: payment._id, status: 'PENDING' },
                    { $set: { status: 'REJECTED' } }
                );
            } catch (updateError) {
                console.error('Could not mark failed Tranzak checkout:', updateError);
            }
        }
        if (error.code === 'TRANZAK_UNAVAILABLE') {
            return res.status(502).json({ success: false, message: 'Tranzak est temporairement indisponible. Réessayez dans quelques instants.' });
        }
        res.status(502).json({ success: false, message: 'Impossible d’ouvrir le paiement Tranzak. Réessayez dans quelques instants.' });
    }
});

app.get('/api/payments/status', authenticate, async (req, res) => {
    try {
        const reference = String(req.query?.reference || '');
        if (!reference || reference.length > 128 || /[\u0000-\u001f\u007f]/.test(reference)) {
            return res.status(400).json({ success: false, message: 'Référence de paiement invalide.' });
        }
        const payment = await CoursePayment.findOne({
            userId: req.user.id,
            $or: [
                { mchTransactionRef: reference },
                { requestId: reference }
            ]
        }).select('courseId amount currencyCode status accessGrantedAt paidAt provider paymentMethod mchTransactionRef requestId userId');
        if (!payment) {
            return res.status(404).json({ success: false, message: 'Aucun paiement ne correspond à cette référence.' });
        }
        res.set('Cache-Control', 'no-store');
        const response = {
            success: true,
            status: payment.status,
            courseId: payment.courseId,
            courseName: COURSE_TITLES[payment.courseId],
            amount: payment.amount,
            currencyCode: payment.currencyCode,
            paidAt: payment.paidAt
        };
        if (payment.accessGrantedAt) {
            const access = await CourseEnrollmentAccess.findOne({
                userId: req.user.id,
                courseId: payment.courseId
            }).select('+encryptedCode');
            if (access?.encryptedCode) response.accessCode = decryptCourseAccessCode(access.encryptedCode);
        }
        if (payment.status === 'SUCCESSFUL' && payment.accessGrantedAt) {
            const student = await User.findById(payment.userId).select('name');
            response.studentName = student?.name || '';
            response.providerName = payment.provider === 'tranzak'
                ? payment.paymentMethod === 'natcash' ? 'NatCash'
                    : payment.paymentMethod === 'card' ? 'Carte bancaire' : 'MonCash'
                : payment.provider === 'stripe' ? 'Carte bancaire (Visa / Mastercard)'
                    : payment.provider === 'moncash' ? 'MonCash' : 'Natcash';
            response.transactionReference = payment.requestId || payment.mchTransactionRef;
        }
        res.json(response);
    } catch (error) {
        console.error('Read payment status error:', error);
        res.status(500).json({ success: false, message: 'Impossible de consulter le statut de votre paiement.' });
    }
});

app.post('/api/payments/cancel', authenticate, async (req, res) => {
    try {
        const reference = String(req.body?.reference || '');
        if (!reference || reference.length > 128 || /[\u0000-\u001f\u007f]/.test(reference)) {
            return res.status(400).json({ success: false, message: 'Référence de paiement invalide.' });
        }
        const payment = await CoursePayment.findOneAndUpdate({
            userId: req.user.id,
            mchTransactionRef: reference,
            status: 'PENDING'
        }, {
            $set: { status: 'CANCELLED' }
        }, { new: true }).select('_id');
        return res.json({ success: true, cancelled: Boolean(payment) });
    } catch (error) {
        console.error('Cancel course payment error:', error);
        return res.status(500).json({ success: false, message: 'Impossible de mettre à jour le statut du paiement.' });
    }
});

app.post('/api/course-progress/unlock-paid', authenticate, async (req, res) => {
    try {
        const courseId = String(req.body?.courseId || '');
        const accessCode = String(req.body?.accessCode || '').trim();
        const videoIds = Array.isArray(req.body?.videoIds)
            ? [...new Set(req.body.videoIds.map((videoId) => String(videoId || '').trim()))]
            : [];
        if (!COURSE_ACCESS_CATEGORIES.includes(courseId)
            || !accessCode
            || accessCode.length > 128
            || videoIds.length < 1
            || videoIds.length > 100
            || videoIds.some((videoId) => videoId.length > 128 || getCourseForVideo(videoId) !== courseId)) {
            return res.status(400).json({ success: false, message: 'Formation, code ou leçons invalides.' });
        }
        if (!await isValidCourseAccessCode(req.user.id, courseId, accessCode)) {
            return res.status(400).json({ success: false, message: 'Code d’accès incorrect ou expiré.' });
        }

        const progress = await getOrCreateCourseProgress(req.user.id);
        progress.unlockedVideoIds.addToSet(...videoIds);
        await progress.save();
        return res.json({ success: true, progress: serializeCourseProgress(progress) });
    } catch (error) {
        console.error('Unlock paid course videos error:', error);
        return res.status(500).json({ success: false, message: 'Impossible de débloquer les leçons de cette formation.' });
    }
});

app.post('/api/course-progress/unlock', authenticate, async (req, res) => {
    try {
        const videoId = String(req.body?.videoId || '');
        const accessCode = String(req.body?.accessCode || '').trim();
        const courseId = getCourseForVideo(videoId);
        const sequence = courseId ? COURSE_VIDEO_SEQUENCES[courseId] : null;
        if (!courseId || !sequence || !accessCode || accessCode.length > 128) {
            return res.status(400).json({ success: false, message: 'Code d’accès incorrect.' });
        }

        if (!await isValidCourseAccessCode(req.user.id, courseId, accessCode)) {
            return res.status(400).json({ success: false, message: 'Code d’accès incorrect ou expiré.' });
        }

        const progress = await getOrCreateCourseProgress(req.user.id);
        const videoIndex = getCourseVideoIndex(courseId, videoId);
        if (videoIndex < 0) {
            return res.status(400).json({ success: false, message: 'Vidéo de formation invalide.' });
        }
        const moduleGate = await isCourseVideoModuleUnlocked(req.user.id, courseId, videoId, progress);
        if (!moduleGate.allowed) {
            return res.status(403).json({
                success: false,
                code: 'QUIZ_MODULE_LOCKED',
                message: moduleGate.blockedByAssignment
                    ? `Faites approuver le devoir du module « ${moduleGate.blockedBy.title} » pour continuer.`
                    : `Réussissez d’abord le quiz du module « ${moduleGate.blockedBy.title} » pour continuer.`
            });
        }
        const previousVideoId = videoIndex > 0 ? getCourseVideoId(courseId, videoIndex - 1) : null;
        if (videoIndex > 0 && !progress.completedVideoIds.includes(previousVideoId)) {
            return res.status(403).json({ success: false, message: 'Terminez d’abord la vidéo précédente de cette formation.' });
        }
        progress.unlockedVideoIds.addToSet(videoId);
        await progress.save();
        res.json({ success: true, progress: serializeCourseProgress(progress) });
    } catch (error) {
        console.error('Unlock course video error:', error);
        res.status(500).json({ success: false, message: 'Impossible de débloquer cette vidéo.' });
    }
});

app.post('/api/course-progress/complete', authenticate, async (req, res) => {
    try {
        const videoId = String(req.body?.videoId || '');
        const courseId = getCourseForVideo(videoId);
        const sequence = courseId ? COURSE_VIDEO_SEQUENCES[courseId] : null;
        if (!courseId || !sequence) {
            return res.status(400).json({ success: false, message: 'Vidéo de formation invalide.' });
        }

        const progress = await getOrCreateCourseProgress(req.user.id);
        const hasCourseAccess = await CourseEnrollmentAccess.exists({ userId: req.user.id, courseId });
        if (!hasCourseAccess) {
            return res.status(403).json({ success: false, message: 'Vous n’avez pas d’accès actif à cette formation.' });
        }
        if (!progress.unlockedVideoIds.includes(videoId)) {
            return res.status(403).json({ success: false, message: 'Cette vidéo est encore verrouillée.' });
        }

        const moduleGate = await isCourseVideoModuleUnlocked(req.user.id, courseId, videoId, progress);
        if (!moduleGate.allowed) {
            return res.status(403).json({
                success: false,
                code: 'QUIZ_MODULE_LOCKED',
                message: moduleGate.blockedByAssignment
                    ? `Faites approuver le devoir du module « ${moduleGate.blockedBy.title} » pour continuer.`
                    : `Réussissez d’abord le quiz du module « ${moduleGate.blockedBy.title} » pour continuer.`
            });
        }
        const videoIndex = getCourseVideoIndex(courseId, videoId);
        const previousVideoId = videoIndex > 0 ? getCourseVideoId(courseId, videoIndex - 1) : null;
        if (previousVideoId && !progress.completedVideoIds.includes(previousVideoId)) {
            return res.status(403).json({ success: false, message: 'Terminez d’abord la vidéo précédente de cette formation.' });
        }

        const watchResult = await recordVideoWatchProgress({
            userId: req.user.id,
            videoId,
            watchSessionId: String(req.body?.watchSessionId || ''),
            currentTime: Number(req.body?.currentTime),
            duration: Number(req.body?.duration)
        });
        if (watchResult.error) {
            return res.status(400).json({ success: false, message: watchResult.error });
        }
        const watchSession = watchResult.watchSession;
        if (watchSession.furthestPosition < watchSession.duration - 1.5
            || watchSession.watchedSeconds < watchSession.duration * 0.95) {
            return res.status(403).json({ success: false, message: 'Regardez cette vidéo jusqu’à la fin pour débloquer la suite.' });
        }

        progress.completedVideoIds.addToSet(videoId);
        await progress.save();
        const nextVideoId = getCourseVideoId(courseId, videoIndex + 1);
        if (nextVideoId) {
            const nextModuleGate = await isCourseVideoModuleUnlocked(req.user.id, courseId, nextVideoId, progress);
            if (nextModuleGate.allowed) {
                progress.unlockedVideoIds.addToSet(nextVideoId);
                await progress.save();
            }
        }
        await VideoWatchSession.deleteOne({ _id: watchSession._id });
        res.json({ success: true, progress: serializeCourseProgress(progress) });
    } catch (error) {
        console.error('Complete course video error:', error);
        res.status(500).json({ success: false, message: 'Impossible d’enregistrer la fin de cette vidéo.' });
    }
});

app.post('/api/me/certificate-profile', authenticate, async (req, res) => {
    try {
        const nameOnCertificate = String(req.body?.nameOnCertificate || '').trim();
        const phone = String(req.body?.phone || '').trim();
        const location = String(req.body?.location || '').trim();
        const registeredCourse = String(req.body?.registeredCourse || '');

        if (!nameOnCertificate || nameOnCertificate.length > 100
            || !/^[+0-9().\-\s]{7,30}$/.test(phone)
            || location.length < 2 || location.length > 100
            || !COURSE_ACCESS_CATEGORIES.includes(registeredCourse)) {
            return res.status(400).json({ success: false, message: 'Vérifiez les informations demandées pour le certificat.' });
        }

        const user = await User.findByIdAndUpdate(
            req.user.id,
            { nameOnCertificate, phone, location, registeredCourse },
            { new: true, runValidators: true }
        ).select('_id name email avatarUrl nameOnCertificate phone location registeredCourse');
        if (!user) {
            return res.status(404).json({ success: false, message: 'Utilisateur introuvable.' });
        }
        res.json({
            success: true,
            user: {
                id: user.id,
                name: user.name,
                email: user.email,
                avatarUrl: user.avatarUrl,
                nameOnCertificate: user.nameOnCertificate,
                phone: user.phone,
                location: user.location,
                registeredCourse: user.registeredCourse
            }
        });
    } catch (error) {
        console.error('Save certificate profile error:', error);
        res.status(500).json({ success: false, message: 'Impossible d’enregistrer les informations du certificat.' });
    }
});

app.get('/api/me', authenticate, async (req, res) => {
    try {
        const user = await User.findOne({ _id: req.user.id, email: req.user.email });
        if (!user) {
            return res.status(404).json({ success: false, message: 'Utilisateur introuvable.' });
        }

        res.json({
            success: true,
            user: {
                id: user.id,
                name: user.name,
                email: user.email,
                avatarUrl: user.avatarUrl,
                nameOnCertificate: user.nameOnCertificate,
                phone: user.phone,
                location: user.location,
                registeredCourse: user.registeredCourse
            }
        });
    } catch (error) {
        console.error('Get current user error:', error);
        res.status(500).json({ success: false, message: 'Erreur sur le serveur.' });
    }
});

const authenticateHeartbeat = (req, res, next) => {
    if (!req.cookies?.ca_token && !req.get('authorization')
        && typeof req.body?.token === 'string' && req.body.token.length <= 4096) {
        req.headers.authorization = `Bearer ${req.body.token}`;
    }
    return authenticate(req, res, next);
};

app.post('/api/auth/heartbeat', express.urlencoded({ extended: false, limit: '4kb' }), authenticateHeartbeat, async (req, res) => {
    const now = new Date();
    try {
        const user = await User.findOneAndUpdate({
            _id: req.user.id,
            tokenVersion: req.user.tokenVersion,
            activeSessionId: req.user.sessionId,
            activeSessionExpiresAt: { $gt: now }
        }, {
            $set: {
                last_seen: now,
                activeSessionExpiresAt: new Date(now.getTime() + ACTIVE_SESSION_IDLE_MS + ACTIVE_SESSION_IDLE_MARGIN_MS)
            }
        }, { new: true }).select('_id');
        if (!user) return res.status(401).json({ success: false, message: 'Session expirée ou invalide.' });
        await recordStudentPresence(user._id, now);
        return res.json({ success: true, message: 'Session active.' });
    } catch (error) {
        console.error('Student presence heartbeat failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible d’enregistrer la présence.' });
    }
});

app.post('/api/auth/refresh', async (req, res) => {
    const refreshToken = req.cookies?.ca_refresh_token || '';
    if (!refreshToken) {
        return res.status(401).json({ success: false, message: 'Session de renouvellement requise.' });
    }
    try {
        const decoded = jwt.verify(refreshToken, JWT_SECRET);
        if (decoded.purpose !== 'student-refresh' || decoded.accessConfirmed !== true
            || !decoded.id || !decoded.sessionId || !Number.isFinite(decoded.tokenVersion)
            || !decoded.jti) {
            clearAuthCookies(res);
            return res.status(401).json({ success: false, message: 'Session de renouvellement invalide.' });
        }
        const now = new Date();
        const user = await User.findById(decoded.id)
            .select('email tokenVersion activeSessionId activeSessionExpiresAt isBlockedByAdmin');
        if (!user || user.isBlockedByAdmin
            || decoded.tokenVersion !== user.tokenVersion
            || (user.activeSessionId
                && user.activeSessionId !== decoded.sessionId
                && user.activeSessionExpiresAt
                && user.activeSessionExpiresAt > now)) {
            clearAuthCookies(res);
            return res.status(401).json({ success: false, message: 'Session de renouvellement invalide.' });
        }
        const consumed = await StudentRefreshToken.findOneAndUpdate({
            jti: decoded.jti,
            userId: user._id,
            sessionId: decoded.sessionId,
            tokenVersion: decoded.tokenVersion,
            usedAt: null,
            expiresAt: { $gt: now }
        }, {
            $set: { usedAt: now }
        }, { new: true }).select('_id');
        if (!consumed) {
            clearAuthCookies(res);
            return res.status(401).json({ success: false, message: 'Session de renouvellement invalide.' });
        }
        const accessExpiresAt = new Date(now.getTime() + SESSION_TOKEN_LIFETIME_MS);
        const sessionExpiresAt = new Date(now.getTime() + ACTIVE_SESSION_IDLE_MS + ACTIVE_SESSION_IDLE_MARGIN_MS);
        const updatedUser = await User.findOneAndUpdate({
            _id: user._id,
            tokenVersion: decoded.tokenVersion,
            $or: [
                { activeSessionId: decoded.sessionId },
                { activeSessionId: { $in: [null, ''] } },
                { activeSessionExpiresAt: { $lte: now } },
                { activeSessionExpiresAt: null },
                { activeSessionExpiresAt: { $exists: false } }
            ]
        }, {
            $set: {
                isLoggedIn: true,
                activeSessionId: decoded.sessionId,
                activeSessionExpiresAt: sessionExpiresAt,
                activeSessionTokenExpiresAt: accessExpiresAt,
                last_seen: now
            }
        }, { new: true }).select('_id');
        if (!updatedUser) {
            clearAuthCookies(res);
            return res.status(401).json({ success: false, message: 'Session de renouvellement invalide.' });
        }
        const accessToken = jwt.sign(
            {
                id: String(user._id),
                email: user.email,
                accessConfirmed: true,
                tokenVersion: decoded.tokenVersion,
                sessionId: decoded.sessionId
            },
            JWT_SECRET,
            { expiresIn: JWT_EXPIRES_IN }
        );
        const nextRefreshToken = await createStudentRefreshToken({
            userId: user._id,
            sessionId: decoded.sessionId,
            tokenVersion: decoded.tokenVersion
        });
        setAuthCookie(res, accessToken);
        setStudentRefreshCookie(res, nextRefreshToken);
        res.set('Cache-Control', 'private, no-store');
        return res.json({
            success: true,
            message: 'Session renouvelée.',
            accessToken
        });
    } catch (error) {
        if (error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError') {
            clearAuthCookies(res);
            return res.status(401).json({ success: false, message: 'Session de renouvellement expirée ou invalide.' });
        }
        console.error('Student session refresh failed:', error);
        return res.status(500).json({ success: false, message: 'Impossible de renouveler la session.' });
    }
});

app.post('/api/logout', async (req, res) => {
    const token = req.cookies?.ca_token || req.headers.authorization?.replace(/^Bearer\s+/i, '');
    if (token) {
        try {
            const decoded = jwt.verify(token, JWT_SECRET, { ignoreExpiration: true });
            if (decoded.id && decoded.sessionId) {
                const releasedUser = await User.findOneAndUpdate({
                    _id: decoded.id,
                    tokenVersion: decoded.tokenVersion,
                    activeSessionId: decoded.sessionId
                }, {
                    $inc: { tokenVersion: 1 },
                    $set: {
                        isLoggedIn: false,
                        activeSessionId: null,
                        activeSessionExpiresAt: null,
                        activeSessionTokenExpiresAt: null,
                        last_seen: new Date()
                    }
                }).select('_id');
                if (releasedUser) io.in(String(releasedUser._id)).disconnectSockets(true);
                await StudentRefreshToken.deleteMany({ userId: decoded.id });
            }
        } catch (error) {
            console.error('Logout session release failed:', error);
            clearAuthCookies(res);
            return res.status(500).json({
                success: false,
                message: 'Impossible de fermer complètement la session. Réessayez.'
            });
        }
    }
    clearAuthCookies(res);
    res.json({ success: true, message: 'Déconnexion réussie' });
});

app.post('/api/auth/logout', authenticate, async (req, res) => {
    try {
        const releasedUser = await User.findOneAndUpdate({
            _id: req.user.id,
            tokenVersion: req.user.tokenVersion,
            activeSessionId: req.user.sessionId
        }, {
            $inc: { tokenVersion: 1 },
            $set: {
                isLoggedIn: false,
                activeSessionId: null,
                activeSessionExpiresAt: null,
                activeSessionTokenExpiresAt: null
            }
        }).select('_id');

        await StudentRefreshToken.deleteMany({ userId: req.user.id });
        clearAuthCookies(res);
        if (!releasedUser) {
            return res.status(401).json({ success: false, message: 'Session expirée ou invalide.' });
        }

        io.in(String(releasedUser._id)).disconnectSockets(true);
        return res.json({ success: true, message: 'Déconnexion réussie' });
    } catch (error) {
        console.error('Authenticated logout failed:', error);
        clearAuthCookies(res);
        return res.status(500).json({ success: false, message: 'Impossible de fermer complètement la session.' });
    }
});

// Count authenticated students, not browser tabs or devices.
const onlineUsers = new Map();

io.on('connection', (socket) => {
    const userId = socket.data.userId;
    let sessionExpiryTimer;
    const scheduleSessionExpiry = () => {
        clearTimeout(sessionExpiryTimer);
        sessionExpiryTimer = setTimeout(
            () => socket.disconnect(true),
            Math.max(0, socket.data.sessionExpiresAt - Date.now())
        );
    };
    scheduleSessionExpiry();
    const userSockets = onlineUsers.get(userId) || new Set();
    userSockets.add(socket.id);
    onlineUsers.set(userId, userSockets);
    io.emit('onlineCount', onlineUsers.size);

    socket.on('sessionHeartbeat', async () => {
        try {
            const now = new Date();
            const refreshedUser = await User.findOne({
                _id: userId,
                tokenVersion: socket.data.tokenVersion,
                activeSessionId: socket.data.sessionId,
                activeSessionExpiresAt: { $gt: now }
            }).select('activeSessionExpiresAt');
            if (!refreshedUser) {
                socket.disconnect(true);
                return;
            }
            socket.data.sessionExpiresAt = refreshedUser.activeSessionExpiresAt.getTime();
            scheduleSessionExpiry();
        } catch (error) {
            console.error('Socket session heartbeat failed:', error);
            socket.disconnect(true);
        }
    });

    socket.on('disconnect', () => {
        clearTimeout(sessionExpiryTimer);
        const activeSockets = onlineUsers.get(userId);
        if (activeSockets) {
            activeSockets.delete(socket.id);
            if (activeSockets.size === 0) onlineUsers.delete(userId);
        }
        io.emit('onlineCount', onlineUsers.size);
    });
});

// Démarrage du serveur après connexion à MongoDB
const startServer = async () => {
    const requiredEnvironment = {
        JWT_SECRET,
        ADMIN_JWT_SECRET,
        ALLOWED_ADMIN_EMAILS: getAllowedAdminEmails().join(','),
        MONGODB_URI,
        GOOGLE_CLIENT_ID,
        FRONTEND_URLS: FRONTEND_URLS.join(',')
    };
    const missingEnvironment = Object.keys(requiredEnvironment).filter((key) => !requiredEnvironment[key]);
    const configuredAdminEmails = getAllowedAdminEmails();
    if (configuredAdminEmails.length !== 3
        || new Set(configuredAdminEmails).size !== 3
        || configuredAdminEmails.some((email) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
        throw new Error('ALLOWED_ADMIN_EMAILS must contain exactly three distinct valid comma-separated email addresses.');
    }
    if (Buffer.byteLength(ADMIN_JWT_SECRET || '', 'utf8') < 32) {
        throw new Error('ADMIN_JWT_SECRET must contain at least 32 bytes of random data and be shared with Quiz Backend.');
    }
    const hasBrevoConfiguration = Boolean(process.env.BREVO_API_KEY && process.env.BREVO_SENDER_EMAIL);
    const hasResendConfiguration = Boolean(process.env.RESEND_API_KEY && process.env.EMAIL_FROM);
    const hasSmtpConfiguration = Boolean(process.env.EMAIL_USER && process.env.EMAIL_PASS);
    if (!hasBrevoConfiguration && !hasResendConfiguration && !hasSmtpConfiguration) {
        missingEnvironment.push('BREVO_API_KEY and BREVO_SENDER_EMAIL (or Resend or SMTP credentials)');
    }
    if (!process.env.ACCESS_APPROVAL_EMAIL && !process.env.EMAIL_USER) {
        missingEnvironment.push('ACCESS_APPROVAL_EMAIL');
    }
    if (missingEnvironment.length > 0) {
        throw new Error(`Missing environment variables: ${missingEnvironment.join(', ')}`);
    }
    if (!process.env.TRANZAK_API_KEY || !process.env.TRANZAK_WEBHOOK_SECRET) {
        console.warn('Tranzak payments require TRANZAK_API_KEY and TRANZAK_WEBHOOK_SECRET.');
    } else {
        console.log(`Tranzak API configured (${getTranzakApiBaseUrl()}).`);
    }

    await mongoose.connect(MONGODB_URI, {
        serverSelectionTimeoutMS: 10000
    });
    console.log('MongoDB connected');
    await StudentHomeworkWindow.collection.createIndex(
        { userId: 1, taskId: 1 },
        { unique: true, name: 'uniq_student_homework_window' }
    );
    await StudentAssignment.collection.createIndex(
        { userId: 1, idempotencyKey: 1 },
        {
            unique: true,
            name: 'uniq_student_assignment_upload_key',
            partialFilterExpression: { idempotencyKey: { $type: 'string' } }
        }
    );
    await CoursePrice.bulkWrite(COURSE_PRICE_DEFAULTED_CATEGORIES.map((courseId) => ({
        updateOne: {
            filter: { courseId },
            update: {
                $setOnInsert: {
                    courseId,
                    amount: COURSE_PRICE_DEFAULT_AMOUNT,
                    currencyCode: COURSE_PAYMENT_CURRENCY
                }
            },
            upsert: true
        }
    })));
    console.log('Course prices initialized');
    await expireStalePendingPayments();

    server.listen(PORT, () => {
        console.log(`Server Competence Academy Run ${PORT}`);
        const pendingPaymentCleanupTimer = setInterval(
            expireStalePendingPayments,
            PENDING_PAYMENT_CLEANUP_INTERVAL_MS
        );
        pendingPaymentCleanupTimer.unref();
        const keepAliveUrl = new URL('/api/ping', process.env.RENDER_EXTERNAL_URL || `http://127.0.0.1:${PORT}`);
        const keepAliveTimer = setInterval(async () => {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 10000);
            try {
                const response = await fetch(keepAliveUrl, { signal: controller.signal });
                if (!response.ok) {
                    console.warn(`Keep-alive ping returned HTTP ${response.status}.`);
                }
            } catch (error) {
                console.warn('Keep-alive ping failed:', error.message);
            } finally {
                clearTimeout(timeoutId);
            }
        }, 600000);
        keepAliveTimer.unref();
    });
};

startServer().catch((error) => {
    console.error('Server startup failed:', error.message);
    process.exit(1);
});

