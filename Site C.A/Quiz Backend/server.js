if (process.env.NODE_ENV !== 'production') require('dotenv').config();

const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const mongoose = require('mongoose');
const { createHmac, timingSafeEqual } = require('crypto');
const { renderCertificateInMemory } = require('./certificate-renderer');
const { hasModuleAssignmentsApproved } = require('../features/devoirs/workflow');

const app = express();
const PORT = Number(process.env.PORT || 5100);
const ACCOUNT_API_URL = String(process.env.ACCOUNT_API_URL
  || (process.env.NODE_ENV === 'production'
    ? 'https://api.competenceacademyht.com/api'
    : 'http://localhost:5000/api')).replace(/\/+$/, '');
app.set('trust proxy', 1);
app.use(express.json({ limit: '512kb' }));
app.use(cors({
  origin: (origin, callback) => {
    const localDevelopmentOrigin = process.env.NODE_ENV !== 'production'
      && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(String(origin || ''));
    if (!origin || [
      'https://app.competenceacademyht.com',
      'https://competenceacademyht.com',
      'https://www.competenceacademyht.com',
      'https://competenceacademy.netlify.app'
    ].includes(origin) || localDevelopmentOrigin) {
      return callback(null, true);
    }
    return callback(new Error('Origin non autorisée.'));
  }
}));
app.use('/api/', rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false
}));

const FORMATIONS = [
  'informatique', 'infographie', 'photographie', 'videographie', 'montage',
  'quickbooks', 'surveillance', 'reseaux', 'depannage-ordinateur'
];
const FORMATION_ACCESS_IDS = {
  informatique: 'bureautique',
  infographie: 'design',
  photographie: 'photographie',
  videographie: 'videographie',
  montage: 'montage',
  quickbooks: 'quickbooks',
  surveillance: 'surveillance',
  reseaux: 'reseaux',
  'depannage-ordinateur': 'depannage-ordinateur'
};
const CERTIFICATE_COURSES = Object.entries(FORMATION_ACCESS_IDS).map(([formation, courseId]) => ({
  formation,
  courseId,
  title: {
    informatique: 'Computer Literacy',
    infographie: 'Graphic Design',
    photographie: 'Photography',
    videographie: 'Videography',
    montage: 'Video Editing',
    quickbooks: 'QuickBooks',
    surveillance: 'Surveillance',
    reseaux: 'Networking',
    'depannage-ordinateur': 'Computer Troubleshooting'
  }[formation]
}));
const MODULE_PROGRESS_STATUSES = ['verrouille', 'en_cours', 'quiz_a_passer', 'reussi'];

const quizModuleSchema = new mongoose.Schema({
  formation: { type: String, enum: FORMATIONS, required: true },
  courseId: { type: String, enum: Object.values(FORMATION_ACCESS_IDS), required: true },
  key: { type: String, required: true, trim: true, lowercase: true, maxlength: 80 },
  title: { type: String, required: true, trim: true, maxlength: 120 },
  description: { type: String, default: '', trim: true, maxlength: 1000 },
  sortOrder: {
    type: Number,
    default: 0,
    min: 0,
    validate: { validator: Number.isSafeInteger, message: 'L’ordre du module doit être un entier valide.' }
  },
  videoIds: { type: [{ type: String, trim: true, maxlength: 160 }], default: [] },
  documentIds: { type: [{ type: String, trim: true, maxlength: 160 }], default: [] },
  questionCount: {
    type: Number,
    default: 1,
    min: 1,
    validate: { validator: Number.isSafeInteger, message: 'Le nombre de questions doit être un entier positif.' }
  },
  passingPercentage: { type: Number, default: 70, min: 0, max: 100 },
  maxAttempts: {
    type: Number,
    default: null,
    min: 1,
    validate: {
      validator: (value) => value === null || Number.isSafeInteger(value),
      message: 'Le nombre maximal de tentatives doit être un entier positif.'
    }
  },
  active: { type: Boolean, default: true },
  quizActive: { type: Boolean, default: false }
}, { timestamps: true, collection: 'quizmodules' });
quizModuleSchema.index(
  { formation: 1, key: 1 },
  { unique: true, name: 'uniq_quiz_module_formation_key' }
);
quizModuleSchema.index({ courseId: 1, active: 1, sortOrder: 1 });
const QuizModule = mongoose.model('QuizModule', quizModuleSchema);

const questionSchema = new mongoose.Schema({
  formation: {
    type: String,
    enum: FORMATIONS,
    required: true,
    index: true
  },
  moduleId: { type: mongoose.Schema.Types.ObjectId, ref: 'QuizModule', default: null },
  question: { type: String, required: true, trim: true, maxlength: 500 },
  category: { type: String, default: '', trim: true, maxlength: 100 },
  options: {
    type: [String],
    required: true,
    validate: {
      validator: (options) => options.length >= 2 && options.length <= 6
    }
  },
  correctAnswer: {
    type: Number,
    required: true,
    min: 0,
    validate: {
      validator: function (value) {
        return Array.isArray(this.options) && value < this.options.length;
      }
    }
  },
  explanation: { type: String, default: '', trim: true, maxlength: 500 },
  active: { type: Boolean, default: true, index: true }
}, { timestamps: true, collection: 'quizquestions' });
questionSchema.index(
  { formation: 1, moduleId: 1, active: 1, createdAt: -1 },
  { name: 'idx_quizquestion_formation_module_active' }
);

const Question = mongoose.model('QuizQuestion', questionSchema);
const quizSessionQuestionSchema = new mongoose.Schema({
  questionId: { type: mongoose.Schema.Types.ObjectId, ref: 'QuizQuestion', default: null },
  question: { type: String, required: true },
  category: { type: String, default: '' },
  options: { type: [String], required: true },
  correctAnswer: { type: Number, required: true },
  explanation: { type: String, default: '' }
}, { _id: false });
const quizAttemptAnswerSchema = new mongoose.Schema({
  question: { type: String, required: true },
  category: { type: String, default: '' },
  chosen: { type: String, default: '' },
  correct: { type: Boolean, required: true },
  timedOut: { type: Boolean, default: false }
}, { _id: false });
const quizSessionSchema = new mongoose.Schema({
  userId: { type: String, required: true, index: true },
  formation: { type: String, required: true, enum: FORMATIONS },
  moduleId: { type: mongoose.Schema.Types.ObjectId, ref: 'QuizModule', default: null },
  attemptNumber: { type: Number, default: 1, min: 1 },
  passingPercentage: { type: Number, default: 70, min: 0, max: 100 },
  questions: { type: [quizSessionQuestionSchema], required: true },
  questionIndex: { type: Number, default: 0 },
  questionStartedAt: { type: Date, default: Date.now },
  advancedToQuestionIndex: { type: Number, default: -1 },
  answers: { type: [quizAttemptAnswerSchema], default: [] },
  expiresAt: { type: Date, required: true, index: { expires: 0 } }
}, { timestamps: true });
const QuizSession = mongoose.model('QuizSession', quizSessionSchema);
const quizResultSchema = new mongoose.Schema({
  quizId: { type: mongoose.Schema.Types.ObjectId, ref: 'QuizSession', required: true, unique: true },
  userId: { type: String, required: true, index: true },
  formation: { type: String, required: true, enum: FORMATIONS, index: true },
  moduleId: { type: mongoose.Schema.Types.ObjectId, ref: 'QuizModule', default: null },
  attemptNumber: { type: Number, default: 1, min: 1 },
  passingPercentage: { type: Number, default: 70, min: 0, max: 100 },
  questions: { type: [quizSessionQuestionSchema], default: [] },
  answers: { type: [quizAttemptAnswerSchema], default: [] },
  score: { type: Number, required: true, min: 0 },
  total: { type: Number, required: true, min: 1 },
  percentage: { type: Number, required: true, min: 0, max: 100 },
  modules: {
    type: [{
      name: { type: String, required: true, trim: true, maxlength: 100 },
      score: { type: Number, required: true, min: 0, max: 10 }
    }],
    default: []
  },
  passed: { type: Boolean, required: true },
  completedAt: { type: Date, required: true }
}, { timestamps: true });
quizResultSchema.index({ userId: 1, formation: 1, completedAt: -1 });
const QuizResult = mongoose.model('QuizResult', quizResultSchema);
const certificateSchema = new mongoose.Schema({
  studentId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
  userId: { type: mongoose.Schema.Types.Mixed, default: null },
  studentEmail: { type: String, default: '', trim: true, lowercase: true, maxlength: 150 },
  courseId: { type: String, enum: CERTIFICATE_COURSES.map(({ courseId }) => courseId), required: true },
  formation: { type: String, enum: FORMATIONS, required: true },
  courseName: { type: String, required: true, trim: true, maxlength: 120 },
  studentName: { type: String, required: true, trim: true, maxlength: 120 },
  validationNo: { type: String, required: true, unique: true },
  authenticationCodeHash: { type: String, required: true, unique: true, index: true },
  pdfFileId: { type: mongoose.Schema.Types.ObjectId, required: true },
  pngFileId: { type: mongoose.Schema.Types.ObjectId, required: true },
  status: { type: String, enum: ['issued', 'revoked'], default: 'issued', index: true },
  issuedBy: { type: String, enum: ['admin', 'automatic'], required: true },
  paymentBypassed: { type: Boolean, default: false },
  quizBypassed: { type: Boolean, default: false },
  issuedAt: { type: Date, required: true },
  issuedByEmail: { type: String, default: '', trim: true, maxlength: 150 },
  revokedAt: { type: Date, default: null },
  revokedByEmail: { type: String, default: '', trim: true, maxlength: 150 }
}, { timestamps: true, collection: 'certificates' });
certificateSchema.index({ studentId: 1, courseId: 1 }, { unique: true, name: 'uniq_certificate_student_course' });
const Certificate = mongoose.model('QuizCertificate', certificateSchema);
const certificateCounterSchema = new mongoose.Schema({
  _id: { type: Number, required: true },
  sequence: { type: Number, required: true, min: 0 }
}, { collection: 'certificatecounters', versionKey: false });
const CertificateCounter = mongoose.model('CertificateCounter', certificateCounterSchema);
const moduleProgressSchema = new mongoose.Schema({
  userId: { type: String, required: true },
  formation: { type: String, enum: FORMATIONS, required: true },
  moduleId: { type: mongoose.Schema.Types.ObjectId, ref: 'QuizModule', required: true },
  activeSessionId: { type: mongoose.Schema.Types.ObjectId, ref: 'QuizSession', default: null },
  status: { type: String, enum: MODULE_PROGRESS_STATUSES, default: 'verrouille', required: true },
  bestScore: { type: Number, default: null, min: 0, max: 100 },
  attempts: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
  lastAttemptAt: { type: Date, default: null },
  unlockedAt: { type: Date, default: null },
  passedAt: { type: Date, default: null },
  manuallyUnlocked: { type: Boolean, default: false }
}, { timestamps: true, collection: 'quizmoduleprogresses' });
moduleProgressSchema.index({ userId: 1, formation: 1, moduleId: 1 }, { unique: true });
moduleProgressSchema.index({ formation: 1, moduleId: 1, status: 1 });
const QuizModuleProgress = mongoose.model('QuizModuleProgress', moduleProgressSchema);
const courseProgressSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, required: true },
  unlockedVideoIds: { type: [String], default: [] },
  completedVideoIds: { type: [String], default: [] }
}, { collection: 'courseprogresses' });
const CourseProgress = mongoose.model('CourseProgress', courseProgressSchema);
const QUESTIONS_PER_QUIZ = 12;
const GENERATED_DEMO_QUESTION = /^Dans la formation .+ \(question \d+\)\s*\?$/i;
const QUESTION_SECONDS = 25;
const LEGACY_PASSING_PERCENTAGE = 75;
const MODULE_ATTEMPT_TTL_MS = 24 * 60 * 60 * 1000;

app.get('/health', (req, res) => res.json({ success: true, service: 'quiz-backend' }));
app.get('/', (req, res) => res.json({ success: true, service: 'quiz-backend' }));

const serializeSessionQuestion = (session) => {
  const question = session.questions[session.questionIndex];
  return {
    index: session.questionIndex,
    total: session.questions.length,
    question: question.question,
    category: question.category,
    options: question.options
  };
};
const serializeModuleSessionQuestions = (session) => session.questions.map((question, index) => ({
  index,
  total: session.questions.length,
  question: question.question,
  category: question.category,
  options: question.options
}));

app.get('/api/formations', async (req, res) => {
  try {
    const formations = await Question.distinct('formation', {
      active: true,
      question: { $not: GENERATED_DEMO_QUESTION }
    });
    res.json({ success: true, formations });
  } catch (error) {
    console.error('Quiz formations error:', error);
    res.status(500).json({ success: false, message: 'Impossible de charger les formations.' });
  }
});

function requireQuizAdmin(req, res, next) {
  const secret = String(process.env.ADMIN_JWT_SECRET || '');
  if (!secret) {
    return res.status(503).json({ success: false, message: 'L’authentification administrateur n’est pas configurée.' });
  }

  const tokenMatch = String(req.get('authorization') || '').match(/^Bearer\s+([A-Za-z0-9_.-]+)$/i);
  if (!tokenMatch) {
    return res.status(401).json({ success: false, message: 'Session administrateur requise.' });
  }

  try {
    const [encodedHeader, encodedPayload, encodedSignature, ...extraParts] = tokenMatch[1].split('.');
    if (!encodedHeader || !encodedPayload || !encodedSignature || extraParts.length) throw new Error('Malformed JWT.');
    const header = JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf8'));
    const payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
    if (header.alg !== 'HS256') throw new Error('Unsupported JWT algorithm.');
    const expectedSignature = createHmac('sha256', secret)
      .update(`${encodedHeader}.${encodedPayload}`)
      .digest();
    const actualSignature = Buffer.from(encodedSignature, 'base64url');
    if (actualSignature.length !== expectedSignature.length
      || !timingSafeEqual(actualSignature, expectedSignature)) {
      throw new Error('Invalid JWT signature.');
    }

    const now = Math.floor(Date.now() / 1000);
    const allowedEmails = String(process.env.ALLOWED_ADMIN_EMAILS || '')
      .split(',')
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean);
    const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
    if (payload.iss !== 'competence-academy'
      || payload.aud !== 'competence-academy-admin'
      || payload.role !== 'admin'
      || payload.purpose !== 'admin-session'
      || !Number.isFinite(payload.exp)
      || payload.exp <= now
      || (payload.nbf && payload.nbf > now)
      || !email
      || !allowedEmails.includes(email)) {
      throw new Error('Expired or unauthorized admin JWT.');
    }
    req.admin = { email };
    return next();
  } catch (error) {
    return res.status(401).json({ success: false, message: 'Session administrateur expirée ou invalide.' });
  }
}

const COURSE_VIDEO_IDS = {
  bureautique: ['bureautique-word'],
  photographie: ['photographie-manuel'],
  design: ['design-logo'],
  videographie: ['videographie-cadrage'],
  montage: ['montage-rythmique'],
  quickbooks: ['quickbooks-introduction'],
  surveillance: ['surveillance-installation']
};
const formationForCourseId = (courseId) => Object.keys(FORMATION_ACCESS_IDS)
  .find((formation) => FORMATION_ACCESS_IDS[formation] === courseId);
const getModuleVideoIndex = (courseId, videoId) => {
  const knownIndex = COURSE_VIDEO_IDS[courseId]?.indexOf(videoId) ?? -1;
  if (knownIndex >= 0) return knownIndex;
  const match = new RegExp(`^${courseId}-([2-9]|[1-9]\\d+)$`).exec(videoId);
  return match && Number.isSafeInteger(Number(match[1])) ? Number(match[1]) - 1 : -1;
};
const moduleQuestionFilter = (formation, moduleId) => ({
  formation,
  moduleId,
  active: true,
  question: { $not: GENERATED_DEMO_QUESTION }
});
const getModuleQuestionCount = (module) => Question.countDocuments(
  moduleQuestionFilter(module.formation, module._id)
);
const getModuleProgressFilter = (userId, module) => ({
  userId: String(userId),
  formation: module.formation,
  moduleId: module._id
});

function validateModulePayload(body, existing) {
  const formation = String(body?.formation ?? existing?.formation ?? '').trim().toLowerCase();
  const courseId = FORMATION_ACCESS_IDS[formation];
  const key = String(body?.key ?? existing?.key ?? '').trim().toLowerCase();
  const title = String(body?.title ?? existing?.title ?? '').trim();
  const description = String(body?.description ?? existing?.description ?? '').trim();
  const sortOrder = body?.sortOrder === undefined ? existing?.sortOrder ?? 0 : Number(body.sortOrder);
  const videoIds = body?.videoIds === undefined
    ? existing?.videoIds || []
    : Array.isArray(body.videoIds)
      ? body.videoIds.map((id) => String(id || '').trim()).sort((first, second) =>
        getModuleVideoIndex(courseId, first) - getModuleVideoIndex(courseId, second))
      : null;
  const documentIds = body?.documentIds === undefined
    ? existing?.documentIds || []
    : Array.isArray(body.documentIds) ? body.documentIds.map((id) => String(id || '').trim()) : null;
  const questionCount = body?.questionCount === undefined
    ? existing?.questionCount ?? 1
    : Number(body.questionCount);
  const passingPercentage = body?.passingPercentage === undefined
    ? existing?.passingPercentage ?? 70
    : Number(body.passingPercentage);
  const maxAttempts = body?.maxAttempts === undefined
    ? existing?.maxAttempts ?? null
    : body.maxAttempts === null || body.maxAttempts === '' ? null : Number(body.maxAttempts);
  const active = body?.active === undefined ? existing?.active ?? true : body.active;
  const quizActive = body?.quizActive === undefined ? existing?.quizActive ?? false : body.quizActive;
  const errors = [];

  if (!FORMATIONS.includes(formation)) errors.push('Formation invalide.');
  if (!key || key.length > 80 || !/^[a-z0-9][a-z0-9_-]*$/.test(key)) errors.push('Identifiant de module invalide.');
  if (!title || title.length > 120) errors.push('Le titre est obligatoire (120 caractères maximum).');
  if (description.length > 1000) errors.push('La description dépasse 1000 caractères.');
  if (!Number.isSafeInteger(sortOrder) || sortOrder < 0) errors.push('L’ordre doit être un entier positif.');
  if (!Array.isArray(videoIds) || videoIds.length > 100
    || videoIds.some((id) => !id || id.length > 160 || getModuleVideoIndex(courseId, id) < 0)
    || new Set(videoIds).size !== videoIds.length) {
    errors.push('Les leçons du module doivent être des identifiants vidéo valides et sans doublon pour cette formation.');
  }
  if (!Array.isArray(documentIds) || documentIds.length > 100
    || documentIds.some((id) => !id || id.length > 160)
    || new Set(documentIds).size !== documentIds.length) {
    errors.push('Les documents doivent être des identifiants non vides et sans doublon.');
  }
  if (Array.isArray(videoIds) && videoIds.length > 1) {
    const indexes = videoIds.map((id) => getModuleVideoIndex(courseId, id)).sort((first, second) => first - second);
    if (indexes.some((index, position) => position > 0 && index !== indexes[position - 1] + 1)) {
      errors.push('Les vidéos d’un module doivent former un bloc contigu dans l’ordre de la formation.');
    }
  }
  if (!Number.isSafeInteger(questionCount) || questionCount < 1) errors.push('Le nombre de questions doit être un entier positif.');
  if (!Number.isInteger(passingPercentage) || passingPercentage < 1 || passingPercentage > 100) {
    errors.push('La note minimale doit être un pourcentage entier entre 1 et 100.');
  }
  if (maxAttempts !== null && (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1)) {
    errors.push('La limite de tentatives doit être un entier positif ou illimitée.');
  }
  if (typeof active !== 'boolean' || typeof quizActive !== 'boolean') errors.push('Les indicateurs actif/quiz actif doivent être booléens.');

  return {
    errors,
    document: {
      formation,
      courseId,
      key,
      title,
      description,
      sortOrder,
      videoIds,
      documentIds,
      questionCount,
      passingPercentage,
      maxAttempts,
      active,
      quizActive
    }
  };
}

async function validateModuleVideoAssignments(document, excludedId) {
  if (!document.videoIds.length) return null;
  const otherModules = await QuizModule.find({
    courseId: document.courseId,
    key: { $ne: 'unclassified' },
    ...(excludedId ? { _id: { $ne: excludedId } } : {})
  }).select('videoIds sortOrder').lean();
  const incomingIndexes = document.videoIds.map((videoId) => getModuleVideoIndex(document.courseId, videoId));
  const incomingStart = Math.min(...incomingIndexes);
  const incomingEnd = Math.max(...incomingIndexes);
  for (const other of otherModules) {
    if (other.sortOrder === document.sortOrder) {
      return 'Chaque module de la formation doit avoir un ordre distinct.';
    }
    const otherIndexes = (other.videoIds || []).map((videoId) => getModuleVideoIndex(document.courseId, videoId));
    if (!otherIndexes.length) continue;
    const otherStart = Math.min(...otherIndexes);
    const otherEnd = Math.max(...otherIndexes);
    if (incomingStart <= otherEnd && otherStart <= incomingEnd) {
      return 'Une ou plusieurs vidéos sont déjà rattachées à un autre module de cette formation.';
    }
    if ((document.sortOrder < other.sortOrder && incomingStart > otherStart)
      || (document.sortOrder > other.sortOrder && incomingStart < otherStart)) {
      return 'L’ordre des modules doit suivre l’ordre des vidéos de la formation.';
    }
  }
  return null;
}

function serializeQuizModule(module, activeQuestionCount) {
  return {
    id: String(module._id),
    formation: module.formation,
    courseId: module.courseId,
    key: module.key,
    title: module.title,
    description: module.description,
    sortOrder: module.sortOrder,
    videoIds: module.videoIds || [],
    documentIds: module.documentIds || [],
    questionCount: module.questionCount,
    passingPercentage: module.passingPercentage,
    maxAttempts: module.maxAttempts,
    active: module.active,
    quizActive: module.quizActive,
    activeQuestionCount
  };
}

app.get('/api/admin/modules', requireQuizAdmin, async (req, res) => {
  const formation = String(req.query.formation || '').trim().toLowerCase();
  if (!FORMATIONS.includes(formation)) return res.status(400).json({ success: false, message: 'Formation invalide.' });
  try {
    const modules = await QuizModule.find({ formation }).sort({ sortOrder: 1, _id: 1 }).lean();
    const serialized = await Promise.all(modules.map(async (module) => {
      const activeQuestionCount = module.key === 'unclassified'
        ? await Question.countDocuments({
          formation: module.formation,
          active: true,
          question: { $not: GENERATED_DEMO_QUESTION },
          $or: [{ moduleId: module._id }, { moduleId: null }]
        })
        : await getModuleQuestionCount(module);
      return serializeQuizModule(module, activeQuestionCount);
    }));
    return res.json({ success: true, formation, modules: serialized });
  } catch (error) {
    console.error('Quiz module list failed:', error);
    return res.status(500).json({ success: false, message: 'Impossible de charger les modules.' });
  }
});

app.get('/api/admin/students/lookup', requireQuizAdmin, async (req, res) => {
  const email = String(req.query.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 150) {
    return res.status(400).json({ success: false, message: 'Adresse e-mail invalide.' });
  }
  try {
    const matches = await mongoose.connection.collection('users')
      .find({ email }, { projection: { _id: 1, email: 1 } })
      .collation({ locale: 'en', strength: 2 })
      .limit(2)
      .toArray();
    if (!matches.length) return res.status(404).json({ success: false, message: 'Aucun compte étudiant ne correspond à cette adresse.' });
    if (matches.length > 1) return res.status(409).json({ success: false, message: 'Plusieurs comptes correspondent à cette adresse; corrigez le doublon avant de continuer.' });
    res.set('Cache-Control', 'private, no-store');
    return res.json({
      success: true,
      student: { id: String(matches[0]._id), email: matches[0].email }
    });
  } catch (error) {
    console.error('Quiz admin student lookup failed:', error);
    return res.status(500).json({ success: false, message: 'Impossible de rechercher ce compte étudiant.' });
  }
});

app.post('/api/admin/modules', requireQuizAdmin, async (req, res) => {
  const { errors, document } = validateModulePayload(req.body);
  if (errors.length) return res.status(400).json({ success: false, message: errors.join(' ') });
  try {
    if (document.key === 'unclassified') {
      return res.status(400).json({ success: false, message: 'Le module « Non classé » est réservé aux questions historiques.' });
    }
    const assignmentError = await validateModuleVideoAssignments(document);
    if (assignmentError) return res.status(409).json({ success: false, message: assignmentError });
    const duplicateKey = await QuizModule.exists({ formation: document.formation, key: document.key });
    if (duplicateKey) return res.status(409).json({ success: false, message: 'Cet identifiant de module existe déjà dans cette formation.' });
    const [module] = await QuizModule.create([document]);
    return res.status(201).json({
      success: true,
      module: serializeQuizModule(module.toObject(), 0)
    });
  } catch (error) {
    console.error('Quiz module create failed:', error);
    return res.status(500).json({ success: false, message: 'Impossible de créer le module.' });
  }
});

app.put('/api/admin/modules/:id', requireQuizAdmin, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Identifiant de module invalide.' });
  try {
    const existing = await QuizModule.findById(req.params.id).lean();
    if (!existing) return res.status(404).json({ success: false, message: 'Module introuvable.' });
    const { errors, document } = validateModulePayload({ ...req.body, key: existing.key }, existing);
    if (errors.length) return res.status(400).json({ success: false, message: errors.join(' ') });
    if (existing.key === 'unclassified') {
      return res.status(409).json({ success: false, message: 'Le module « Non classé » ne peut pas être modifié.' });
    }
    if (document.formation !== existing.formation) {
      return res.status(400).json({ success: false, message: 'Un module ne peut pas changer de formation.' });
    }
    const assignmentError = await validateModuleVideoAssignments(document, existing._id);
    if (assignmentError) return res.status(409).json({ success: false, message: assignmentError });
    const activeQuestionCount = await getModuleQuestionCount(existing);
    if (activeQuestionCount > 0 && document.questionCount > activeQuestionCount) {
      return res.status(400).json({
        success: false,
        message: `Le module contient ${activeQuestionCount} question(s) active(s); le nombre demandé ne peut pas les dépasser.`
      });
    }
    const updated = await QuizModule.findByIdAndUpdate(existing._id, document, { returnDocument: 'after', runValidators: true }).lean();
    return res.json({
      success: true,
      module: serializeQuizModule(updated, activeQuestionCount)
    });
  } catch (error) {
    console.error('Quiz module update failed:', error);
    return res.status(500).json({ success: false, message: 'Impossible de modifier le module.' });
  }
});

app.post('/api/admin/modules/:id/students/:studentId/reset-attempts', requireQuizAdmin, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id) || !mongoose.isValidObjectId(req.params.studentId)) {
    return res.status(400).json({ success: false, message: 'Identifiant de module ou d’élève invalide.' });
  }
  try {
    const module = await QuizModule.findById(req.params.id).lean();
    if (!module || module.key === 'unclassified') return res.status(404).json({ success: false, message: 'Module introuvable.' });
    const progressFilter = getModuleProgressFilter(req.params.studentId, module);
    const progress = await QuizModuleProgress.findOne(progressFilter);
    if (!progress) return res.status(404).json({ success: false, message: 'Aucune progression n’existe pour cet élève et ce module.' });
    if (progress.activeSessionId) {
      await QuizSession.updateOne(
        { _id: progress.activeSessionId, userId: String(req.params.studentId) },
        { $set: { expiresAt: new Date() } }
      );
    }
    progress.attempts = 0;
    progress.activeSessionId = null;
    progress.status = progress.status === 'reussi' || progress.manuallyUnlocked ? 'reussi' : 'quiz_a_passer';
    await progress.save();
    return res.json({ success: true, attempts: progress.attempts, status: progress.status });
  } catch (error) {
    console.error('Quiz module attempts reset failed:', error);
    return res.status(500).json({ success: false, message: 'Impossible de réinitialiser les tentatives.' });
  }
});

app.post('/api/admin/modules/:id/students/:studentId/unlock', requireQuizAdmin, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id) || !mongoose.isValidObjectId(req.params.studentId)) {
    return res.status(400).json({ success: false, message: 'Identifiant de module ou d’élève invalide.' });
  }
  try {
    const module = await QuizModule.findById(req.params.id).lean();
    if (!module || module.key === 'unclassified') return res.status(404).json({ success: false, message: 'Module introuvable.' });
    const progressFilter = getModuleProgressFilter(req.params.studentId, module);
    const previousProgress = await QuizModuleProgress.findOne(progressFilter).select('activeSessionId').lean();
    if (previousProgress?.activeSessionId) {
      await QuizSession.updateOne(
        { _id: previousProgress.activeSessionId, userId: String(req.params.studentId) },
        { $set: { expiresAt: new Date() } }
      );
    }
    const progress = await QuizModuleProgress.findOneAndUpdate(progressFilter, {
      $set: {
        status: 'reussi',
        manuallyUnlocked: true,
        passedAt: new Date(),
        activeSessionId: null
      },
      $setOnInsert: { attempts: 0, bestScore: null }
    }, { upsert: true, returnDocument: 'after', runValidators: true });
    return res.json({ success: true, status: progress.status, manuallyUnlocked: true });
  } catch (error) {
    console.error('Quiz module manual unlock failed:', error);
    return res.status(500).json({ success: false, message: 'Impossible de débloquer ce module.' });
  }
});

app.get('/api/admin/questions', requireQuizAdmin, async (req, res) => {
  const formation = String(req.query.formation || '').trim().toLowerCase();
  if (!FORMATIONS.includes(formation)) {
    return res.status(400).json({ success: false, message: 'Formation invalide.' });
  }
  const moduleId = req.query.moduleId ? String(req.query.moduleId) : null;
  if (moduleId && moduleId !== 'unclassified' && !mongoose.isValidObjectId(moduleId)) {
    return res.status(400).json({ success: false, message: 'Identifiant de module invalide.' });
  }
  const keyword = String(req.query.q || '').trim();
  if (keyword.length > 200) return res.status(400).json({ success: false, message: 'Le filtre de recherche est trop long.' });
  const paginated = req.query.page !== undefined || req.query.limit !== undefined;
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = paginated ? Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 50)) : 0;
  const filter = { formation };
  if (keyword) filter.question = { $regex: keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  try {
    if (moduleId === 'unclassified') {
      const unclassifiedModule = await QuizModule.findOne({ formation, key: 'unclassified' }).select('_id').lean();
      filter.$or = [{ moduleId: null }];
      if (unclassifiedModule) filter.$or.push({ moduleId: unclassifiedModule._id });
    } else if (moduleId) {
      filter.moduleId = moduleId;
    }
    const availableFilter = { ...filter, active: true };
    delete availableFilter.question;
    availableFilter.question = { $not: GENERATED_DEMO_QUESTION };
    const [count, availableCount, questions] = await Promise.all([
      Question.countDocuments(filter),
      Question.countDocuments(availableFilter),
      Question.find(filter)
        .select('question moduleId category options correctAnswer explanation active createdAt updatedAt')
        .sort({ createdAt: 1, _id: 1 })
        .skip(paginated ? (page - 1) * limit : 0)
        .limit(paginated ? limit : 0)
        .lean()
    ]);
    res.json({
      success: true,
      formation,
      moduleId,
      count,
      availableCount,
      page,
      limit: paginated ? limit : count,
      pages: paginated ? Math.ceil(count / limit) : 1,
      questions
    });
  } catch (error) {
    console.error('Quiz question bank status error:', error);
    res.status(500).json({ success: false, message: 'Impossible de consulter la banque de questions.' });
  }
});

function validateQuestionInput(body, formation) {
  const question = typeof body?.question === 'string' ? body.question.trim() : '';
  const correctAnswer = typeof body?.correctAnswer === 'string' ? body.correctAnswer.trim() : '';
  const incorrectAnswers = Array.isArray(body?.incorrectAnswers)
    ? body.incorrectAnswers.map((answer) => typeof answer === 'string' ? answer.trim() : '')
    : [];
  const category = typeof body?.category === 'string' ? body.category.trim() : '';
  const explanation = typeof body?.explanation === 'string' ? body.explanation.trim() : '';
  const moduleId = body?.moduleId === undefined || body.moduleId === null || body.moduleId === ''
    ? null
    : String(body.moduleId);
  const validationErrors = [];
  if (!FORMATIONS.includes(formation)) validationErrors.push('Formation invalide.');
  if (!question || question.length > 500) validationErrors.push('La question est obligatoire (500 caractères maximum).');
  if (!correctAnswer || correctAnswer.length > 300) validationErrors.push('La bonne réponse est obligatoire (300 caractères maximum).');
  if (incorrectAnswers.length !== 3 || incorrectAnswers.some((answer) => !answer || answer.length > 300)) {
    validationErrors.push('Saisissez exactement 3 mauvaises réponses, chacune de 300 caractères maximum.');
  }
  const allAnswers = [correctAnswer, ...incorrectAnswers].map((answer) => answer.toLocaleLowerCase());
  if (allAnswers.length === 4 && new Set(allAnswers).size !== 4) {
    validationErrors.push('La bonne réponse et les trois mauvaises réponses doivent être différentes.');
  }
  if (category.length > 100) validationErrors.push('Le nom du module est limité à 100 caractères.');
  if (explanation.length > 500) validationErrors.push('L’explication est limitée à 500 caractères.');
  if (moduleId && !mongoose.isValidObjectId(moduleId)) validationErrors.push('Identifiant de module invalide.');
  return {
    validationErrors,
    document: {
      formation,
      question,
      category,
      options: [correctAnswer, ...incorrectAnswers],
      moduleId,
      correctAnswer: 0,
      explanation,
      active: true
    }
  };
}

function questionDuplicateFilter(formation, question, excludedId) {
  const filter = {
    formation,
    question: { $regex: `^${question.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' }
  };
  if (excludedId) filter._id = { $ne: excludedId };
  return filter;
}

app.post('/api/admin/questions', requireQuizAdmin, async (req, res) => {
  const formation = String(req.body?.formation || '').trim().toLowerCase();
  const { validationErrors, document } = validateQuestionInput(req.body, formation);
  if (validationErrors.length) {
    return res.status(400).json({ success: false, message: validationErrors.join(' ') });
  }

  try {
    if (document.moduleId) {
      const module = await QuizModule.findOne({ _id: document.moduleId, formation }).select('_id').lean();
      if (!module) return res.status(400).json({ success: false, message: 'Le module ne correspond pas à cette formation.' });
    }
    const duplicate = await Question.exists(questionDuplicateFilter(formation, document.question));
    if (duplicate) return res.status(409).json({ success: false, message: 'Une question identique existe déjà dans cette formation.' });
    const [created] = await Question.create([document]);
    res.status(201).json({
      success: true,
      message: 'Question ajoutée à la banque.',
      question: {
        _id: created.id,
        question: created.question,
        category: created.category,
        options: created.options,
        correctAnswer: created.correctAnswer,
        explanation: created.explanation,
        active: created.active
      }
    });
  } catch (error) {
    console.error('Quiz question create error:', error);
    res.status(500).json({ success: false, message: 'Impossible d’ajouter la question.' });
  }
});

app.put('/api/admin/questions/:id', requireQuizAdmin, async (req, res) => {
  const formation = String(req.body?.formation || '').trim().toLowerCase();
  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({ success: false, message: 'Identifiant de question invalide.' });
  }
  const { validationErrors, document } = validateQuestionInput(req.body, formation);
  if (validationErrors.length) {
    return res.status(400).json({ success: false, message: validationErrors.join(' ') });
  }

  try {
    const existing = await Question.findOne({ _id: req.params.id, formation }).select('_id moduleId');
    if (!existing) return res.status(404).json({ success: false, message: 'Question introuvable dans cette formation.' });
    if (req.body?.moduleId === undefined) document.moduleId = existing.moduleId || null;
    if (document.moduleId) {
      const module = await QuizModule.findOne({ _id: document.moduleId, formation }).select('_id').lean();
      if (!module) return res.status(400).json({ success: false, message: 'Le module ne correspond pas à cette formation.' });
    }
    const duplicate = await Question.exists(questionDuplicateFilter(formation, document.question, existing._id));
    if (duplicate) return res.status(409).json({ success: false, message: 'Une autre question identique existe déjà dans cette formation.' });
    const updated = await Question.findByIdAndUpdate(existing._id, document, { returnDocument: 'after', runValidators: true })
      .select('question category options correctAnswer explanation active');
    res.json({ success: true, message: 'Question modifiée.', question: updated });
  } catch (error) {
    console.error('Quiz question update error:', error);
    res.status(500).json({ success: false, message: 'Impossible de modifier la question.' });
  }
});

app.delete('/api/admin/questions/:id', requireQuizAdmin, async (req, res) => {
  const formation = String(req.query.formation || '').trim().toLowerCase();
  if (!mongoose.isValidObjectId(req.params.id) || !FORMATIONS.includes(formation)) {
    return res.status(400).json({ success: false, message: 'Formation ou identifiant de question invalide.' });
  }
  try {
    const deleted = await Question.findOneAndDelete({ _id: req.params.id, formation });
    if (!deleted) return res.status(404).json({ success: false, message: 'Question introuvable dans cette formation.' });
    res.json({ success: true, message: 'Question supprimée de la banque.' });
  } catch (error) {
    console.error('Quiz question delete error:', error);
    res.status(500).json({ success: false, message: 'Impossible de supprimer la question.' });
  }
});

app.patch('/api/admin/modules/:id/questions', requireQuizAdmin, async (req, res) => {
  const moduleId = String(req.params.id || '');
  const questionIds = Array.isArray(req.body?.questionIds) ? req.body.questionIds.map(String) : [];
  if (!mongoose.isValidObjectId(moduleId) || !questionIds.length
    || questionIds.some((id) => !mongoose.isValidObjectId(id))
    || new Set(questionIds).size !== questionIds.length) {
    return res.status(400).json({ success: false, message: 'Sélection de module ou de questions invalide.' });
  }
  try {
    const module = await QuizModule.findById(moduleId).select('formation').lean();
    if (!module) return res.status(404).json({ success: false, message: 'Module introuvable.' });
    const matches = await Question.countDocuments({ _id: { $in: questionIds }, formation: module.formation });
    if (matches !== questionIds.length) {
      return res.status(400).json({ success: false, message: 'Toutes les questions doivent appartenir à la formation du module.' });
    }
    const result = await Question.updateMany(
      { _id: { $in: questionIds }, formation: module.formation },
      { $set: { moduleId: module._id } }
    );
    return res.json({ success: true, moved: result.modifiedCount ?? result.nModified ?? 0 });
  } catch (error) {
    console.error('Quiz question module assignment failed:', error);
    return res.status(500).json({ success: false, message: 'Impossible de déplacer les questions vers ce module.' });
  }
});

app.put('/api/admin/questions/bulk', requireQuizAdmin, async (req, res) => {
  const formation = String(req.body?.formation || '').trim().toLowerCase();
  const moduleId = req.body?.moduleId ? String(req.body.moduleId) : null;
  const submittedQuestions = req.body?.questions;
  if (!FORMATIONS.includes(formation)) {
    return res.status(400).json({ success: false, message: 'Formation invalide.' });
  }
  if (moduleId && !mongoose.isValidObjectId(moduleId)) {
    return res.status(400).json({ success: false, message: 'Identifiant de module invalide.' });
  }
  if (!Array.isArray(submittedQuestions) || !submittedQuestions.length) {
    return res.status(400).json({
      success: false,
      message: 'Le fichier doit contenir au moins une question.'
    });
  }

  const normalizedQuestions = [];
  const validationErrors = [];
  const uniqueQuestions = new Set();
  submittedQuestions.forEach((item, index) => {
    const row = index + 1;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      validationErrors.push(`Question ${row} : objet invalide.`);
      return;
    }
    const itemFormation = String(item.formation || formation).trim().toLowerCase();
    const question = typeof item.question === 'string' ? item.question.trim() : '';
    const category = typeof item.category === 'string' ? item.category.trim() : '';
    const explanation = typeof item.explanation === 'string' ? item.explanation.trim() : '';
    const options = Array.isArray(item.options) ? item.options.map((option) => typeof option === 'string' ? option.trim() : '') : [];
    const correctAnswer = item.correct;
    if (itemFormation !== formation) validationErrors.push(`Question ${row} : la formation ne correspond pas au menu choisi.`);
    if (!question || question.length > 500) validationErrors.push(`Question ${row} : texte obligatoire (500 caractères maximum).`);
    if (category.length > 100) validationErrors.push(`Question ${row} : module limité à 100 caractères.`);
    if (explanation.length > 500) validationErrors.push(`Question ${row} : explication limitée à 500 caractères.`);
    if (options.length !== 4 || options.some((option) => !option || option.length > 300)
      || new Set(options.map((option) => option.toLocaleLowerCase())).size !== 4) {
      validationErrors.push(`Question ${row} : fournissez 4 choix non vides, différents, de 300 caractères maximum.`);
    }
    if (!Number.isInteger(correctAnswer) || correctAnswer < 0 || correctAnswer > 3) {
      validationErrors.push(`Question ${row} : « correct » doit être un nombre entier entre 0 et 3.`);
    }
    const duplicateKey = question.toLocaleLowerCase();
    if (duplicateKey && uniqueQuestions.has(duplicateKey)) validationErrors.push(`Question ${row} : ce texte de question est en double.`);
    uniqueQuestions.add(duplicateKey);
    normalizedQuestions.push({
      formation,
      moduleId: item.moduleId ? String(item.moduleId) : moduleId,
      question,
      category,
      options,
      correctAnswer,
      explanation,
      active: true
    });
  });

  if (validationErrors.length) {
    return res.status(400).json({
      success: false,
      message: `Corrigez les erreurs avant l’enregistrement (${validationErrors.length}).`,
      errors: validationErrors.slice(0, 40)
    });
  }

  try {
    if (moduleId) {
      const module = await QuizModule.findOne({ _id: moduleId, formation }).select('_id').lean();
      if (!module) return res.status(400).json({ success: false, message: 'Le module ne correspond pas à cette formation.' });
    }
    const invalidModuleIds = [...new Set(normalizedQuestions.map((question) => question.moduleId).filter(Boolean))]
      .filter((id) => !mongoose.isValidObjectId(id));
    if (invalidModuleIds.length) return res.status(400).json({ success: false, message: 'Une ou plusieurs questions contiennent un identifiant de module invalide.' });
    const distinctModuleIds = [...new Set(normalizedQuestions.map((question) => question.moduleId).filter(Boolean))];
    if (distinctModuleIds.length) {
      const validModules = await QuizModule.countDocuments({ _id: { $in: distinctModuleIds }, formation });
      if (validModules !== distinctModuleIds.length) {
        return res.status(400).json({ success: false, message: 'Une ou plusieurs questions désignent un module d’une autre formation.' });
      }
    }
    const mongoSession = await mongoose.startSession();
    try {
      await mongoSession.withTransaction(async () => {
        const existingQuestions = await Question.find({
          formation,
          question: { $in: normalizedQuestions.map(({ question }) => question) }
        }).collation({ locale: 'en', strength: 2 }).select('question').session(mongoSession).lean();
        if (existingQuestions.length) {
          const duplicateError = new Error('La banque contient déjà une ou plusieurs questions du fichier; aucune question n’a été modifiée.');
          duplicateError.statusCode = 409;
          throw duplicateError;
        }
        await Question.insertMany(normalizedQuestions, { session: mongoSession, ordered: true });
      });
    } finally {
      await mongoSession.endSession();
    }
    res.json({
      success: true,
      formation,
      count: normalizedQuestions.length,
      message: `${normalizedQuestions.length} question(s) ajoutée(s) sans remplacer les questions existantes.`
    });
  } catch (error) {
    console.error('Quiz bulk question import error:', error);
    res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode === 409
        ? error.message
        : 'Échec de l’ajout. Les questions déjà présentes n’ont pas été supprimées.'
    });
  }
});

async function authenticateStudent(req, res, next) {
  const authorization = req.headers.authorization || '';
  if (!/^Bearer\s+\S+$/i.test(authorization)) {
    return res.status(401).json({ success: false, message: 'Connectez-vous pour accéder au quiz.' });
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(`${ACCOUNT_API_URL}/me`, {
      headers: { Accept: 'application/json', Authorization: authorization },
      signal: controller.signal
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.success || !data.user?.id) {
      return res.status(response.status === 401 ? 401 : 503).json({
        success: false,
        message: data.message || 'Impossible de vérifier la session étudiant.'
      });
    }
    req.studentId = String(data.user.id);
    req.studentEmail = typeof data.user.email === 'string'
      ? data.user.email.trim().toLowerCase()
      : '';
    req.studentAuthorization = authorization;
    return next();
  } catch (error) {
    console.error('Quiz student authentication service failed:', error);
    return res.status(503).json({ success: false, message: 'Le service de session est temporairement indisponible.' });
  } finally {
    clearTimeout(timeout);
  }
}

function getStudentCertificateIdentityFilter(req) {
  const identities = [
    { studentId: String(req.studentId) },
    { userId: String(req.studentId) }
  ];
  if (mongoose.isValidObjectId(req.studentId)) {
    const objectId = new mongoose.Types.ObjectId(req.studentId);
    identities.push({ studentId: objectId }, { userId: objectId });
  }
  const normalizedEmail = String(req.studentEmail || '').trim().toLowerCase();
  if (normalizedEmail) {
    const escapedEmail = normalizedEmail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    identities.push({ studentEmail: { $regex: `^${escapedEmail}$`, $options: 'i' } });
  }
  return { status: 'issued', $or: identities };
}

const CERTIFICATE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const certificateSecret = () => {
  const secret = String(process.env.CERT_SECRET || '');
  if (Buffer.byteLength(secret, 'utf8') < 32) {
    const error = new Error('Le moteur de certificats n’est pas configuré : CERT_SECRET doit contenir au moins 32 caractères.');
    error.statusCode = 503;
    throw error;
  }
  return secret;
};
const makeAuthenticationCode = (certificateId) => {
  let value = BigInt(`0x${createHmac('sha256', certificateSecret()).update(String(certificateId)).digest('hex').slice(0, 16)}`);
  let encoded = '';
  for (let index = 0; index < 12; index += 1) {
    encoded += CERTIFICATE_ALPHABET[Number(value % 32n)];
    value /= 32n;
  }
  return `CA-${encoded.slice(0, 4)}-${encoded.slice(4, 8)}-${encoded.slice(8)}`;
};
const hashAuthenticationCode = (code) => createHmac('sha256', certificateSecret()).update(code).digest('hex');
async function nextCertificateValidationNumber(year) {
  try {
    const counter = await CertificateCounter.findOneAndUpdate(
      { _id: year },
      { $inc: { sequence: 1 } },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
    ).lean();
    return `CA-${year}-${String(counter.sequence).padStart(6, '0')}`;
  } catch (error) {
    if (error.code !== 11000) throw error;
    const counter = await CertificateCounter.findOneAndUpdate(
      { _id: year },
      { $inc: { sequence: 1 } },
      { returnDocument: 'after' }
    ).lean();
    if (!counter) throw error;
    return `CA-${year}-${String(counter.sequence).padStart(6, '0')}`;
  }
}
function uploadCertificateBuffer(bucket, filename, contentType, buffer) {
  return new Promise((resolve, reject) => {
    const stream = bucket.openUploadStream(filename, { contentType, metadata: { private: true, kind: 'certificate' } });
    stream.once('error', (error) => {
      bucket.delete(stream.id).catch((cleanupError) => {
        console.error('Partial GridFS certificate cleanup failed:', cleanupError);
      });
      reject(error);
    });
    stream.once('finish', () => resolve(stream.id));
    stream.end(buffer);
  });
}
async function deleteCertificateFile(bucket, fileId) {
  if (!fileId) return;
  try {
    await bucket.delete(fileId);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'FileNotFound') {
      console.error('Private certificate file cleanup failed:', error);
    }
  }
}
async function issueCertificate({ student, course, issuedBy, issuedByEmail, paymentConfirmed, quizzesPassed, regenerate = false, endDate }) {
  const certificateIdentity = [
    { studentId: student._id },
    { userId: student._id },
    { userId: String(student._id) }
  ];
  const studentEmail = String(student.email || '').trim().toLowerCase();
  if (studentEmail) certificateIdentity.push({ studentEmail });
  const existing = await Certificate.findOne({
    courseId: course.courseId,
    $or: certificateIdentity
  }).collation({ locale: 'en', strength: 2 });
  if (!regenerate && existing?.status === 'issued') return { certificate: existing, code: null, created: false };
  if (issuedBy === 'automatic' && existing) return { certificate: existing, code: null, created: false };

  const secret = certificateSecret();
  const certificateId = existing?._id || new mongoose.Types.ObjectId();
  const issuedAt = new Date();
  const validationNo = await nextCertificateValidationNumber(issuedAt.getUTCFullYear());
  const code = makeAuthenticationCode(certificateId);
  const codeHash = createHmac('sha256', secret).update(code).digest('hex');
  const started = new Date(student.createdAt || issuedAt);
  const completed = endDate && Number.isFinite(new Date(endDate).getTime()) ? new Date(endDate) : issuedAt;
  const durationDays = Math.max(1, Math.ceil((completed.getTime() - started.getTime()) / 86400000));
  const rendered = await renderCertificateInMemory({
    name: student.name,
    formation: course.title,
    startDate: started.toISOString().slice(0, 10),
    endDate: completed.toISOString().slice(0, 10),
    duration: `${durationDays} day${durationDays === 1 ? '' : 's'}`,
    authenticationCode: code,
    validationNo
  });
  const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'certificates' });
  const safeCourse = course.courseId.replace(/[^a-z0-9-]/gi, '-');
  const safeStudent = String(student._id);
  let pdfFileId;
  let pngFileId;
  try {
    pdfFileId = await uploadCertificateBuffer(
      bucket,
      `${safeStudent}-${safeCourse}.pdf`,
      'application/pdf',
      rendered.pdf
    );
    pngFileId = await uploadCertificateBuffer(
      bucket,
      `${safeStudent}-${safeCourse}.png`,
      'image/png',
      rendered.png
    );
    const document = {
      studentId: student._id,
      userId: student._id,
      studentEmail,
      courseId: course.courseId,
      formation: course.formation,
      courseName: course.title,
      studentName: student.name,
      validationNo,
      authenticationCodeHash: codeHash,
      pdfFileId,
      pngFileId,
      status: 'issued',
      issuedBy,
      paymentBypassed: !paymentConfirmed,
      quizBypassed: !quizzesPassed,
      issuedAt,
      issuedByEmail: issuedByEmail || '',
      revokedAt: null,
      revokedByEmail: ''
    };
    const certificate = existing
      ? await Certificate.findOneAndUpdate(
        { _id: existing._id, pdfFileId: existing.pdfFileId, pngFileId: existing.pngFileId },
        { $set: document },
        { returnDocument: 'after', runValidators: true }
      )
      : await Certificate.create({ _id: certificateId, ...document });
    if (!certificate) {
      const error = new Error('Le certificat a changé pendant son renouvellement. Rechargez la liste puis réessayez.');
      error.statusCode = 409;
      throw error;
    }
    if (existing) {
      await Promise.all([
        deleteCertificateFile(bucket, existing.pdfFileId),
        deleteCertificateFile(bucket, existing.pngFileId)
      ]);
    }
    return { certificate, code, created: !existing };
  } catch (error) {
    await Promise.all([
      deleteCertificateFile(bucket, pdfFileId),
      deleteCertificateFile(bucket, pngFileId)
    ]);
    throw error;
  }
}
async function getCertificateEligibility(studentId, course) {
  const modules = await QuizModule.find({
    formation: course.formation,
    active: true,
    quizActive: true
  }).select('_id').lean();
  const passedResults = modules.length
    ? await QuizResult.find({
      userId: String(studentId),
      formation: course.formation,
      moduleId: { $in: modules.map((module) => module._id) },
      passed: true
    }).sort({ completedAt: -1 }).select('moduleId completedAt').lean()
    : [];
  const completionByModule = new Map();
  passedResults.forEach((result) => {
    const moduleId = String(result.moduleId);
    if (!completionByModule.has(moduleId)) completionByModule.set(moduleId, result.completedAt);
  });
  const quizzesPassed = modules.length > 0 && modules.every((module) => completionByModule.has(String(module._id)));
  const completedAt = quizzesPassed
    ? new Date(Math.max(...Array.from(completionByModule.values(), (date) => new Date(date).getTime())))
    : null;
  const hasPaymentCollection = mongoose.connection.db.collection('coursepayments');
  const paymentConfirmed = await hasPaymentCollection.findOne({
    userId: new mongoose.Types.ObjectId(studentId),
    courseId: course.courseId,
    status: 'SUCCESSFUL'
  }, { projection: { _id: 1 } });
  return { quizzesPassed, completedAt, paymentConfirmed: Boolean(paymentConfirmed) };
}
async function maybeAutomaticallyIssueCertificate(studentId, formation) {
  const course = CERTIFICATE_COURSES.find((entry) => entry.formation === formation);
  if (!course) return;
  const student = await mongoose.connection.collection('users').findOne(
    { _id: new mongoose.Types.ObjectId(studentId) },
    { projection: { _id: 1, email: 1, name: 1, createdAt: 1 } }
  );
  if (!student?.name) return;
  const eligibility = await getCertificateEligibility(studentId, course);
  if (!eligibility.quizzesPassed || !eligibility.paymentConfirmed) return;
  await issueCertificate({
    student,
    course,
    issuedBy: 'automatic',
    paymentConfirmed: true,
    quizzesPassed: true,
    endDate: eligibility.completedAt
  });
}
async function sweepForNewlyEligibleCertificates() {
  const recentPayments = await mongoose.connection.collection('coursepayments')
    .find({ status: 'SUCCESSFUL' }, { projection: { userId: 1, courseId: 1 } })
    .sort({ paidAt: -1 })
    .limit(500)
    .toArray();
  for (const payment of recentPayments) {
    const course = CERTIFICATE_COURSES.find((entry) => entry.courseId === payment.courseId);
    if (!course || !payment.userId) continue;
    if (await Certificate.exists({ studentId: payment.userId, courseId: payment.courseId })) continue;
    try {
      await maybeAutomaticallyIssueCertificate(String(payment.userId), course.formation);
    } catch (error) {
      console.error('Automatic certificate eligibility sweep failed:', error);
    }
  }
}
function certificateSummary(certificate) {
  return {
    id: String(certificate._id),
    courseId: certificate.courseId,
    courseName: certificate.courseName,
    studentName: certificate.studentName,
    validationNo: certificate.validationNo,
    issuedAt: certificate.issuedAt,
    status: certificate.status,
    issuedBy: certificate.issuedBy,
    paymentBypassed: certificate.paymentBypassed,
    quizBypassed: certificate.quizBypassed
  };
}
function streamCertificateFile(res, fileId, format, disposition) {
  const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'certificates' });
  res.set({
    'Content-Type': format === 'pdf' ? 'application/pdf' : 'image/png',
    'Content-Disposition': `${disposition}; filename="certificate.${format}"`,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  const stream = bucket.openDownloadStream(fileId);
  stream.on('error', (error) => {
    if (res.headersSent) return res.destroy(error);
    if (error.code === 'ENOENT' || error.code === 'FileNotFound') {
      return res.status(404).json({ success: false, message: 'Fichier du certificat introuvable.' });
    }
    console.error('Certificate file streaming failed:', error);
    return res.status(500).json({ success: false, message: 'Impossible de lire le fichier du certificat.' });
  });
  stream.pipe(res);
}

app.get('/api/student/certificates', authenticateStudent, async (req, res) => {
  try {
    const certificates = await Certificate.find(getStudentCertificateIdentityFilter(req))
      .collation({ locale: 'en', strength: 2 })
      .sort({ issuedAt: -1 })
      .lean();
    res.set('Cache-Control', 'private, no-store');
    return res.json({ success: true, certificates: certificates.map(certificateSummary) });
  } catch (error) {
    console.error('Student certificate list failed:', error);
    return res.status(500).json({ success: false, message: 'Impossible de charger les certificats.' });
  }
});
app.get('/api/student/certificates/:id/:format', authenticateStudent, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id) || req.params.format !== 'png') {
    return res.status(400).json({ success: false, message: 'Certificat ou format invalide.' });
  }
  try {
    const certificate = await Certificate.findOne({
      _id: req.params.id,
      ...getStudentCertificateIdentityFilter(req)
    }).collation({ locale: 'en', strength: 2 }).select('pngFileId');
    if (!certificate) return res.status(404).json({ success: false, message: 'Certificat introuvable ou révoqué.' });
    return streamCertificateFile(
      res,
      certificate.pngFileId,
      'png',
      'attachment'
    );
  } catch (error) {
    console.error('Student certificate download failed:', error);
    return res.status(500).json({ success: false, message: 'Impossible de télécharger le certificat.' });
  }
});
app.get('/api/admin/certificates', requireQuizAdmin, async (req, res) => {
  try {
    const filter = {};
    if (req.query.status === 'issued' || req.query.status === 'revoked') filter.status = req.query.status;
    const certificates = await Certificate.find(filter).sort({ issuedAt: -1 }).limit(100).lean();
    res.set('Cache-Control', 'private, no-store');
    return res.json({ success: true, certificates: certificates.map(certificateSummary) });
  } catch (error) {
    console.error('Admin certificate list failed:', error);
    return res.status(500).json({ success: false, message: 'Impossible de charger les certificats.' });
  }
});
app.post('/api/admin/certificates/issue', requireQuizAdmin, async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const course = CERTIFICATE_COURSES.find((entry) => entry.courseId === String(req.body?.courseId || ''));
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 150 || !course) {
    return res.status(400).json({ success: false, message: 'Adresse e-mail ou formation invalide.' });
  }
  try {
    const matches = await mongoose.connection.collection('users').find(
      { email },
      { projection: { _id: 1, email: 1, name: 1, createdAt: 1 } }
    ).collation({ locale: 'en', strength: 2 }).limit(2).toArray();
    if (!matches.length) return res.status(404).json({ success: false, message: 'Aucun compte étudiant ne correspond à cette adresse.' });
    if (matches.length > 1) return res.status(409).json({ success: false, message: 'Plusieurs comptes correspondent à cette adresse.' });
    if (!matches[0].name) return res.status(400).json({ success: false, message: 'Le compte étudiant ne contient pas de nom valide.' });
    const eligibility = await getCertificateEligibility(String(matches[0]._id), course);
    const result = await issueCertificate({
      student: matches[0],
      course,
      issuedBy: 'admin',
      issuedByEmail: req.admin.email,
      paymentConfirmed: eligibility.paymentConfirmed,
      quizzesPassed: eligibility.quizzesPassed,
      regenerate: req.body?.regenerate === true,
      endDate: eligibility.completedAt
    });
    res.set('Cache-Control', 'private, no-store');
    return res.status(result.created ? 201 : 200).json({
      success: true,
      certificate: certificateSummary(result.certificate),
      authenticationCode: result.code,
      message: result.code
        ? 'Certificat délivré et publié dans le dashboard étudiant.'
        : 'Un certificat existe déjà pour cette formation.'
    });
  } catch (error) {
    console.error('Admin certificate issue failed:', error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || 'Impossible de générer le certificat.'
    });
  }
});
app.post('/api/admin/certificates/:id/regenerate', requireQuizAdmin, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Identifiant de certificat invalide.' });
  try {
    const existing = await Certificate.findById(req.params.id).lean();
    if (!existing) return res.status(404).json({ success: false, message: 'Certificat introuvable.' });
    const course = CERTIFICATE_COURSES.find((entry) => entry.courseId === existing.courseId);
    const student = await mongoose.connection.collection('users').findOne(
      { _id: existing.studentId },
      { projection: { _id: 1, email: 1, name: 1, createdAt: 1 } }
    );
    if (!course || !student?.name) return res.status(404).json({ success: false, message: 'Compte étudiant ou formation introuvable.' });
    const eligibility = await getCertificateEligibility(String(student._id), course);
    const result = await issueCertificate({
      student,
      course,
      issuedBy: 'admin',
      issuedByEmail: req.admin.email,
      paymentConfirmed: eligibility.paymentConfirmed,
      quizzesPassed: eligibility.quizzesPassed,
      regenerate: true
    });
    return res.json({
      success: true,
      certificate: certificateSummary(result.certificate),
      authenticationCode: result.code,
      message: 'Certificat régénéré et republié dans le dashboard étudiant.'
    });
  } catch (error) {
    console.error('Admin certificate regeneration failed:', error);
    return res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Impossible de régénérer le certificat.' });
  }
});
app.post('/api/admin/certificates/:id/revoke', requireQuizAdmin, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Identifiant de certificat invalide.' });
  try {
    const certificate = await Certificate.findOneAndUpdate(
      { _id: req.params.id, status: 'issued' },
      { $set: { status: 'revoked', revokedAt: new Date(), revokedByEmail: req.admin.email } },
      { returnDocument: 'after' }
    );
    if (!certificate) return res.status(404).json({ success: false, message: 'Certificat introuvable ou déjà révoqué.' });
    return res.json({ success: true, certificate: certificateSummary(certificate), message: 'Certificat révoqué.' });
  } catch (error) {
    console.error('Admin certificate revocation failed:', error);
    return res.status(500).json({ success: false, message: 'Impossible de révoquer le certificat.' });
  }
});
app.get('/api/admin/certificates/:id/:format', requireQuizAdmin, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id) || !['pdf', 'png'].includes(req.params.format)) {
    return res.status(400).json({ success: false, message: 'Certificat ou format invalide.' });
  }
  try {
    const certificate = await Certificate.findById(req.params.id).select('pdfFileId pngFileId');
    if (!certificate) return res.status(404).json({ success: false, message: 'Certificat introuvable.' });
    return streamCertificateFile(
      res,
      req.params.format === 'pdf' ? certificate.pdfFileId : certificate.pngFileId,
      req.params.format,
      'attachment'
    );
  } catch (error) {
    console.error('Admin certificate download failed:', error);
    return res.status(500).json({ success: false, message: 'Impossible de télécharger le certificat.' });
  }
});
const verifyCertificateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false
});
async function verifyPublicCertificate(req, res) {
  res.set('Cache-Control', 'no-store');
  const code = String(req.params.code || '').trim().toUpperCase();
  if (!/^CA-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/.test(code)) {
    return res.json({ success: true, status: 'unknown' });
  }
  try {
    const codeHash = hashAuthenticationCode(code);
    const certificate = await Certificate.findOne({ authenticationCodeHash: codeHash })
      .select('authenticationCodeHash status courseName studentName validationNo issuedAt revokedAt').lean();
    const expected = Buffer.from(codeHash, 'hex');
    const actual = certificate
      ? Buffer.from(certificate.authenticationCodeHash, 'hex')
      : Buffer.alloc(expected.length);
    const matches = actual.length === expected.length && timingSafeEqual(actual, expected);
    if (!certificate || !matches) return res.json({ success: true, status: 'unknown' });
    return res.json({
      success: true,
      status: certificate.status === 'issued' ? 'valid' : 'revoked',
      certificate: {
        courseName: certificate.courseName,
        studentName: certificate.studentName,
        validationNo: certificate.validationNo,
        issuedAt: certificate.issuedAt,
        revokedAt: certificate.revokedAt
      }
    });
  } catch (error) {
    console.error('Public certificate verification failed:', error);
    return res.status(500).json({ success: false, message: 'Impossible de vérifier ce certificat.' });
  }
}
app.get('/verify/:code', verifyCertificateLimiter, verifyPublicCertificate);
app.get('/api/verify/:code', verifyCertificateLimiter, verifyPublicCertificate);

async function verifyQuizSessionAccess(req, res, next) {
  const isQuizProgressRequest = req.path === '/answer' || req.path === '/next' || req.path === '/finish';
  if (!isQuizProgressRequest) return next();

  const quizId = String(req.body?.quizId || '');
  if (!mongoose.isValidObjectId(quizId)) {
    return res.status(400).json({ success: false, message: 'Session de quiz invalide.' });
  }
  try {
    const session = await QuizSession.findOne({
      _id: quizId,
      userId: req.studentId,
      expiresAt: { $gt: new Date() }
    }).select('formation');
    if (!session) {
      return res.status(410).json({ success: false, message: 'Cette session de quiz a expiré. Recommencez le quiz.' });
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    let response;
    try {
      response = await fetch(`${ACCOUNT_API_URL}/course-access/status`, {
        headers: { Accept: 'application/json', Authorization: req.studentAuthorization },
        signal: controller.signal
      });
    } finally {
      clearTimeout(timeout);
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.success || !Array.isArray(data.courseIds)) {
      return res.status(response.status === 401 ? 401 : 503).json({
        success: false,
        message: data.message || 'Impossible de vérifier les accès aux formations.'
      });
    }
    if (!data.courseIds.includes(FORMATION_ACCESS_IDS[session.formation])) {
      return res.status(403).json({ success: false, message: 'L’accès à cette formation n’est plus actif.' });
    }
    req.quizSession = session;
    return next();
  } catch (error) {
    console.error('Quiz session access check failed:', error);
    return res.status(503).json({ success: false, message: 'Le service de vérification des accès est temporairement indisponible.' });
  }
}

app.use('/api/quiz', authenticateStudent, verifyQuizSessionAccess);

async function getStudentCourseIds(authorization) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(`${ACCOUNT_API_URL}/course-access/status`, {
      headers: { Accept: 'application/json', Authorization: authorization },
      signal: controller.signal
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.success || !Array.isArray(data.courseIds)) {
      const error = new Error(data.message || 'Impossible de vérifier les accès aux formations.');
      error.statusCode = response.status === 401 ? 401 : 503;
      throw error;
    }
    return data.courseIds;
  } catch (error) {
    if (!error.statusCode) {
      error.statusCode = 503;
      error.message = 'Le service de vérification des accès est temporairement indisponible.';
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function getOrCreateQuizCourseProgress(userId) {
  if (!mongoose.isValidObjectId(userId)) throw new Error('Identifiant étudiant invalide.');
  const userObjectId = new mongoose.Types.ObjectId(userId);
  let progress = await CourseProgress.findOne({ userId: userObjectId });
  if (progress) return progress;
  try {
    return await CourseProgress.create({ userId: userObjectId });
  } catch (error) {
    if (error.code !== 11000) throw error;
    progress = await CourseProgress.findOne({ userId: userObjectId });
    if (!progress) throw error;
    return progress;
  }
}

const HOMEWORK_LATE_GRACE_MS = 15 * 60 * 1000;

function isHomeworkWindowExpired(homeworkWindow, now = new Date()) {
  if (homeworkWindow?.status === 'refused' && homeworkWindow.refusalReason === 'deadline') return true;
  if (homeworkWindow?.status !== 'open') return false;
  const deadlineTime = new Date(homeworkWindow.deadlineAt).getTime();
  const currentTime = new Date(now).getTime();
  return Number.isFinite(deadlineTime)
    && Number.isFinite(currentTime)
    && currentTime > deadlineTime + HOMEWORK_LATE_GRACE_MS;
}

function getUnexpiredHomeworkTasks(tasks, homeworkWindowsByTaskId, now) {
  return tasks.filter((task) => !isHomeworkWindowExpired(
    homeworkWindowsByTaskId.get(String(task._id)),
    now
  ));
}

async function synchronizeStudentModuleProgress(userId, formation) {
  const [modules, courseProgress] = await Promise.all([
    QuizModule.find({ formation, active: true, key: { $ne: 'unclassified' } }).sort({ sortOrder: 1, _id: 1 }).lean(),
    getOrCreateQuizCourseProgress(userId)
  ]);
  const completedVideoIds = new Set(courseProgress.completedVideoIds || []);
  const synchronized = [];
  let previousModulesPassed = true;
  let previousHomeworkApproved = true;
  let blockedByHomework = '';
  const assignmentTasks = modules.length
    ? await mongoose.connection.collection('courseassignments').find({
      courseId: modules[0].courseId,
      moduleId: { $in: modules.map((module) => module._id) },
      active: true
    }, {
      projection: { _id: 1, moduleId: 1, createdAt: 1 }
    }).toArray()
    : [];
  const [assignmentSubmissions, homeworkWindows] = assignmentTasks.length
    ? await Promise.all([
      mongoose.connection.collection('studentassignments').find({
        userId: new mongoose.Types.ObjectId(userId),
        taskId: { $in: assignmentTasks.map((task) => task._id) }
      }, {
        projection: { taskId: 1, status: 1, createdAt: 1 }
      }).sort({ createdAt: -1, _id: -1 }).toArray(),
      mongoose.connection.collection('studenthomeworkwindows').find({
        userId: new mongoose.Types.ObjectId(userId),
        taskId: { $in: assignmentTasks.map((task) => task._id) }
      }, {
        projection: { taskId: 1, status: 1, refusalReason: 1, deadlineAt: 1 }
      }).toArray()
    ])
    : [[], []];
  const latestStatusByTaskId = new Map();
  assignmentSubmissions.forEach((submission) => {
    const key = String(submission.taskId);
    if (!latestStatusByTaskId.has(key)) {
      latestStatusByTaskId.set(key, submission.status || 'en_attente');
    }
  });
  const homeworkWindowsByTaskId = new Map(homeworkWindows.map((homeworkWindow) => [
    String(homeworkWindow.taskId),
    homeworkWindow
  ]));
  const assignmentTasksByModuleId = new Map();
  assignmentTasks.forEach((task) => {
    const key = String(task.moduleId);
    const groupedTasks = assignmentTasksByModuleId.get(key) || [];
    groupedTasks.push(task);
    assignmentTasksByModuleId.set(key, groupedTasks);
  });

  for (const module of modules) {
    const blockedByHomeworkForModule = blockedByHomework;
    const videosCompleted = (module.videoIds || []).every((videoId) => completedVideoIds.has(videoId));
    const activeQuestionCount = module.quizActive
      ? await getModuleQuestionCount(module)
      : 0;
    const quizRequired = Boolean(module.quizActive && activeQuestionCount >= module.questionCount);
    const filter = getModuleProgressFilter(userId, module);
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
    let nextStatus = 'verrouille';
    if (wasPassed
        || (isNewProgress && module.videoIds?.length > 0 && videosCompleted && previousHomeworkApproved)
        || (videosCompleted && !quizRequired && previousModulesPassed && previousHomeworkApproved)) {
      nextStatus = 'reussi';
    } else if (previousModulesPassed && previousHomeworkApproved) {
      nextStatus = videosCompleted && quizRequired ? 'quiz_a_passer' : 'en_cours';
    }
    if (nextStatus !== progress.status) {
      progress.status = nextStatus;
      if (nextStatus !== 'verrouille' && !progress.unlockedAt) progress.unlockedAt = new Date();
      if (nextStatus === 'reussi' && !progress.passedAt) progress.passedAt = new Date();
      await progress.save();
    }
    synchronized.push({
      module,
      progress,
      quizRequired,
      videosCompleted,
      activeQuestionCount,
      blockedByHomework: blockedByHomeworkForModule
    });
    const moduleHomeworkTasks = getUnexpiredHomeworkTasks(
      assignmentTasksByModuleId.get(String(module._id)) || [],
      homeworkWindowsByTaskId,
      new Date()
    );
    const moduleAssignmentsApproved = hasModuleAssignmentsApproved(
      progress,
      moduleHomeworkTasks,
      latestStatusByTaskId
    );
    previousModulesPassed = nextStatus === 'reussi';
    previousHomeworkApproved = previousHomeworkApproved && moduleAssignmentsApproved;
    if (!moduleAssignmentsApproved && !blockedByHomework) blockedByHomework = module.title;
  }

  for (const entry of synchronized) {
    if (entry.progress.status === 'verrouille' || !entry.module.videoIds?.length) continue;
    const firstVideoId = entry.module.videoIds[0];
    if (!completedVideoIds.has(firstVideoId) && !courseProgress.unlockedVideoIds.includes(firstVideoId)) {
      courseProgress.unlockedVideoIds.addToSet(firstVideoId);
    }
  }
  if (courseProgress.isModified('unlockedVideoIds')) await courseProgress.save();
  return synchronized;
}

function serializeStudentModule(entry, hasActiveAttempt = false) {
  const status = entry.blockedByHomework ? 'verrouille' : entry.progress.status;
  return {
    id: String(entry.module._id),
    key: entry.module.key,
    title: entry.module.title,
    description: entry.module.description,
    sortOrder: entry.module.sortOrder,
    videoIds: entry.module.videoIds || [],
    documentIds: entry.module.documentIds || [],
    quizRequired: entry.quizRequired,
    activeQuestionCount: entry.activeQuestionCount,
    questionCount: entry.module.questionCount,
    passingPercentage: entry.module.passingPercentage,
    maxAttempts: entry.module.maxAttempts,
    status,
    bestScore: entry.progress.bestScore,
    attempts: entry.progress.attempts,
    hasActiveAttempt,
    canStart: status === 'quiz_a_passer' && entry.quizRequired,
    attemptsRemaining: entry.module.maxAttempts === null
      ? null
      : Math.max(0, entry.module.maxAttempts - entry.progress.attempts)
  };
}

async function loadStudentModuleContext(req, res, moduleId) {
  if (!mongoose.isValidObjectId(moduleId)) {
    res.status(400).json({ success: false, message: 'Identifiant de module invalide.' });
    return null;
  }
  const module = await QuizModule.findOne({ _id: moduleId, active: true, key: { $ne: 'unclassified' } }).lean();
  if (!module) {
    res.status(404).json({ success: false, message: 'Module introuvable ou inactif.' });
    return null;
  }
  const courseIds = await getStudentCourseIds(req.studentAuthorization);
  if (!courseIds.includes(module.courseId)) {
    res.status(403).json({ success: false, message: 'L’accès à cette formation n’est pas actif.' });
    return null;
  }
  const modules = await synchronizeStudentModuleProgress(req.studentId, module.formation);
  const entry = modules.find((item) => String(item.module._id) === String(module._id));
  if (!entry) {
    res.status(404).json({ success: false, message: 'Module introuvable dans cette formation.' });
    return null;
  }
  if (entry.blockedByHomework) {
    res.status(403).json({
      success: false,
      code: 'HOMEWORK_APPROVAL_REQUIRED',
      message: `Faites approuver le devoir du module « ${entry.blockedByHomework} » pour continuer.`
    });
    return null;
  }
  return { module, entry, modules };
}

app.get('/api/quiz/modules', async (req, res) => {
  const formation = String(req.query.formation || '').trim().toLowerCase();
  if (!FORMATIONS.includes(formation)) return res.status(400).json({ success: false, message: 'Formation invalide.' });
  try {
    const courseIds = await getStudentCourseIds(req.studentAuthorization);
    if (!courseIds.includes(FORMATION_ACCESS_IDS[formation])) {
      return res.status(403).json({ success: false, message: 'L’accès à cette formation n’est pas actif.' });
    }
    const modules = await synchronizeStudentModuleProgress(req.studentId, formation);
    const now = new Date();
    const serializedModules = await Promise.all(modules.map(async (entry) => {
      const hasActiveAttempt = entry.progress.activeSessionId
        ? Boolean(await QuizSession.exists({
          _id: entry.progress.activeSessionId,
          userId: req.studentId,
          moduleId: entry.module._id,
          expiresAt: { $gt: now }
        }))
        : false;
      return serializeStudentModule(entry, hasActiveAttempt);
    }));
    res.set('Cache-Control', 'private, no-store');
    return res.json({ success: true, formation, modules: serializedModules });
  } catch (error) {
    console.error('Student module progress request failed:', error);
    return res.status(error.statusCode || 503).json({
      success: false,
      message: error.message || 'Impossible de charger la progression des modules.'
    });
  }
});

app.post('/api/quiz/modules/:moduleId/start', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  try {
    const context = await loadStudentModuleContext(req, res, req.params.moduleId);
    if (!context) return;
    const { module, entry } = context;
    const resumeOnly = req.body?.resumeOnly === true;
    if (!entry.quizRequired) {
      return res.json({
        success: true,
        quizAvailable: false,
        status: entry.progress.status,
        message: 'Aucun quiz actif ou suffisamment configuré pour ce module; la progression du cours n’est pas bloquée.'
      });
    }
    if (entry.progress.status !== 'quiz_a_passer') {
      return res.status(403).json({ success: false, message: 'Terminez les leçons du module et les modules précédents avant de commencer ce quiz.' });
    }

    if (entry.progress.activeSessionId) {
      const activeSession = await QuizSession.findOne({
        _id: entry.progress.activeSessionId,
        userId: req.studentId,
        moduleId: module._id,
        expiresAt: { $gt: new Date() }
      });
      if (activeSession) {
        return res.json({
          success: true,
          quizAvailable: true,
          resumed: true,
          quizId: String(activeSession._id),
          questionSeconds: QUESTION_SECONDS,
          question: serializeSessionQuestion(activeSession),
          questions: serializeModuleSessionQuestions(activeSession)
        });
      }
      entry.progress.activeSessionId = null;
      await entry.progress.save();
    }

    if (resumeOnly) {
      return res.status(410).json({
        success: false,
        code: 'QUIZ_ATTEMPT_EXPIRED',
        message: 'La tentative en cours a expiré. Vous pouvez commencer une nouvelle tentative.'
      });
    }

    if (module.maxAttempts !== null && entry.progress.attempts >= module.maxAttempts) {
      return res.status(429).json({
        success: false,
        code: 'QUIZ_ATTEMPTS_EXHAUSTED',
        message: 'Vous avez atteint le nombre maximal de tentatives. Demandez à l’administration de réinitialiser vos tentatives ou de débloquer le module.'
      });
    }

    const questions = await Question.aggregate([
      { $match: { formation: module.formation, moduleId: module._id, active: true, question: { $not: GENERATED_DEMO_QUESTION } } },
      { $sample: { size: module.questionCount } },
      { $project: { question: 1, category: 1, options: 1, correctAnswer: 1, explanation: 1 } }
    ]);
    if (questions.length < module.questionCount) {
      return res.json({
        success: true,
        quizAvailable: false,
        status: entry.progress.status,
        message: 'Le nombre de questions disponibles est insuffisant; ce module ne bloque pas la progression.'
      });
    }
    const questionBank = questions.map((question) => {
      const indexedOptions = question.options.map((text, index) => ({ text, correct: index === question.correctAnswer }));
      for (let index = indexedOptions.length - 1; index > 0; index -= 1) {
        const randomIndex = Math.floor(Math.random() * (index + 1));
        [indexedOptions[index], indexedOptions[randomIndex]] = [indexedOptions[randomIndex], indexedOptions[index]];
      }
      return {
        questionId: question._id,
        question: question.question,
        category: module.title,
        options: indexedOptions.map((option) => option.text),
        correctAnswer: indexedOptions.findIndex((option) => option.correct),
        explanation: question.explanation || ''
      };
    });
    const startedAt = new Date();
    const session = await QuizSession.create({
      userId: req.studentId,
      formation: module.formation,
      moduleId: module._id,
      attemptNumber: entry.progress.attempts + 1,
      passingPercentage: module.passingPercentage,
      questions: questionBank,
      questionIndex: 0,
      questionStartedAt: startedAt,
      expiresAt: new Date(startedAt.getTime() + MODULE_ATTEMPT_TTL_MS)
    });
    const attemptFilter = {
      _id: entry.progress._id,
      activeSessionId: null,
      attempts: entry.progress.attempts,
      status: 'quiz_a_passer'
    };
    if (module.maxAttempts !== null) attemptFilter.attempts = { $eq: entry.progress.attempts, $lt: module.maxAttempts };
    let claimedProgress;
    try {
      claimedProgress = await QuizModuleProgress.findOneAndUpdate(attemptFilter, {
        $inc: { attempts: 1 },
        $set: { activeSessionId: session._id, lastAttemptAt: startedAt }
      }, { returnDocument: 'after' });
    } catch (error) {
      await QuizSession.deleteOne({ _id: session._id, userId: req.studentId });
      throw error;
    }
    if (!claimedProgress) {
      await QuizSession.deleteOne({ _id: session._id, userId: req.studentId });
      const current = await QuizModuleProgress.findById(entry.progress._id).lean();
      if (current?.activeSessionId) {
        const activeSession = await QuizSession.findOne({
          _id: current.activeSessionId,
          userId: req.studentId,
          expiresAt: { $gt: new Date() }
        });
        if (activeSession) {
          return res.json({
            success: true,
            quizAvailable: true,
            resumed: true,
            quizId: String(activeSession._id),
            questionSeconds: QUESTION_SECONDS,
            question: serializeSessionQuestion(activeSession),
            questions: serializeModuleSessionQuestions(activeSession)
          });
        }
      }
      return res.status(409).json({ success: false, message: 'Une tentative de quiz est déjà en cours ou la progression a changé. Rechargez la progression du module.' });
    }

    return res.status(201).json({
      success: true,
      quizAvailable: true,
      resumed: false,
      quizId: String(session._id),
      questionSeconds: QUESTION_SECONDS,
      question: serializeSessionQuestion(session),
      questions: serializeModuleSessionQuestions(session)
    });
  } catch (error) {
    console.error('Module quiz start failed:', error);
    return res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Impossible de démarrer le quiz du module.' });
  }
});

app.post('/api/quiz/modules/:moduleId/submit', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const quizId = String(req.body?.quizId || '');
  const answers = req.body?.answers;
  if (!mongoose.isValidObjectId(quizId) || !Array.isArray(answers)) {
    return res.status(400).json({ success: false, message: 'Identifiant de tentative ou réponses invalides.' });
  }
  try {
    const context = await loadStudentModuleContext(req, res, req.params.moduleId);
    if (!context) return;
    const { module } = context;
    const existingResult = await QuizResult.findOne({ quizId, userId: req.studentId, moduleId: module._id }).lean();
    if (existingResult) {
      await QuizModuleProgress.updateOne({
        userId: req.studentId,
        formation: module.formation,
        moduleId: module._id,
        activeSessionId: quizId
      }, {
        $set: {
          status: existingResult.passed ? 'reussi' : 'quiz_a_passer',
          activeSessionId: null,
          lastAttemptAt: existingResult.completedAt,
          ...(existingResult.passed ? { passedAt: existingResult.completedAt } : {})
        },
        $max: { bestScore: existingResult.percentage }
      });
      await synchronizeStudentModuleProgress(req.studentId, module.formation);
      return res.json({
        success: true,
        result: {
          score: existingResult.score,
          total: existingResult.total,
          percentage: existingResult.percentage,
          passingPercentage: existingResult.passingPercentage,
          passed: existingResult.passed,
          completedAt: existingResult.completedAt
        }
      });
    }
    const session = await QuizSession.findOne({
      _id: quizId,
      userId: req.studentId,
      formation: module.formation,
      moduleId: module._id,
      expiresAt: { $gt: new Date() }
    });
    if (!session) return res.status(410).json({ success: false, message: 'Cette tentative a expiré. Recommencez le quiz.' });
    if (answers.length !== session.questions.length
      || answers.some((answer, index) => answer !== null && (!Number.isInteger(answer)
        || answer < 0 || answer >= session.questions[index].options.length))) {
      return res.status(400).json({ success: false, message: 'Fournissez une réponse valide pour chaque question.' });
    }

    const gradedAnswers = session.questions.map((question, index) => ({
      question: question.question,
      category: module.title,
      chosen: answers[index] === null ? '' : question.options[answers[index]],
      correct: answers[index] !== null && answers[index] === question.correctAnswer,
      timedOut: answers[index] === null
    }));
    const score = gradedAnswers.filter((answer) => answer.correct).length;
    const total = session.questions.length;
    const percentage = Math.round(score / total * 100);
    const passed = percentage >= session.passingPercentage;
    const completedAt = new Date();
    session.answers = gradedAnswers;
    session.questionIndex = total - 1;
    await session.save();
    let result;
    try {
      [result] = await QuizResult.create([{
        quizId: session._id,
        userId: req.studentId,
        formation: module.formation,
        moduleId: module._id,
        attemptNumber: session.attemptNumber,
        passingPercentage: session.passingPercentage,
        questions: session.questions,
        answers: gradedAnswers,
        score,
        total,
        percentage,
        modules: [{ name: module.title, score: Number((score / total * 10).toFixed(1)) }],
        passed,
        completedAt
      }]);
    } catch (error) {
      if (error.code !== 11000) throw error;
      result = await QuizResult.findOne({ quizId: session._id, userId: req.studentId }).lean();
      if (!result) throw error;
    }
    await QuizModuleProgress.updateOne({
      userId: req.studentId,
      formation: module.formation,
      moduleId: module._id,
      activeSessionId: session._id
    }, {
      $set: {
        status: passed ? 'reussi' : 'quiz_a_passer',
        activeSessionId: null,
        lastAttemptAt: completedAt,
        ...(passed ? { passedAt: completedAt } : {})
      },
      $max: { bestScore: percentage }
    });
    const updatedModules = await synchronizeStudentModuleProgress(req.studentId, module.formation);
    if (passed) {
      maybeAutomaticallyIssueCertificate(req.studentId, module.formation)
        .catch((error) => console.error('Automatic certificate issuance failed:', error));
    }
    const nextModule = updatedModules.find((entry) => entry.module.sortOrder > module.sortOrder && entry.progress.status !== 'reussi');
    res.set('Cache-Control', 'private, no-store');
    return res.json({
      success: true,
      result: {
        score: result.score,
        total: result.total,
        percentage: result.percentage,
        passingPercentage: result.passingPercentage,
        passed: result.passed,
        completedAt: result.completedAt
      },
      progress: {
        moduleId: String(module._id),
        status: passed ? 'reussi' : 'quiz_a_passer',
        attempts: context.entry.progress.attempts,
        attemptsRemaining: module.maxAttempts === null
          ? null
          : Math.max(0, module.maxAttempts - context.entry.progress.attempts),
        nextModuleId: passed && nextModule ? String(nextModule.module._id) : null
      },
      review: gradedAnswers.map((answer, index) => ({
        question: answer.question,
        chosen: answer.chosen,
        correct: answer.correct,
        correctAnswer: session.questions[index].options[session.questions[index].correctAnswer],
        explanation: session.questions[index].explanation
      }))
    });
  } catch (error) {
    console.error('Module quiz submission failed:', error);
    return res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Impossible d’enregistrer le résultat du quiz.' });
  }
});

app.get('/api/quiz/dashboard', async (req, res) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    let response;
    try {
      response = await fetch(`${ACCOUNT_API_URL}/course-access/status`, {
        headers: { Accept: 'application/json', Authorization: req.studentAuthorization },
        signal: controller.signal
      });
    } finally {
      clearTimeout(timeout);
    }
    const accessData = await response.json().catch(() => ({}));
    if (!response.ok || !accessData.success || !Array.isArray(accessData.courseIds)) {
      return res.status(response.status === 401 ? 401 : 503).json({
        success: false,
        message: 'Impossible de vérifier les accès aux formations.'
      });
    }
    const [counts, latestResults] = await Promise.all([
      Promise.all(FORMATIONS.map((formation) => Question.countDocuments({
        formation,
        active: true,
        question: { $not: GENERATED_DEMO_QUESTION }
      }))),
      QuizResult.find({ userId: req.studentId }).sort({ completedAt: -1 }).lean()
    ]);
    const authorizedResults = latestResults.filter((result) =>
      accessData.courseIds.includes(FORMATION_ACCESS_IDS[result.formation])
    );
    const resultByFormation = new Map();
    authorizedResults.forEach((result) => {
      if (!resultByFormation.has(result.formation)) resultByFormation.set(result.formation, result);
    });
    const quizzes = FORMATIONS.map((formation, index) => {
      const courseId = FORMATION_ACCESS_IDS[formation];
      const authorized = accessData.courseIds.includes(courseId);
      const available = counts[index] >= QUESTIONS_PER_QUIZ;
      const result = resultByFormation.get(formation);
      return {
        formation,
        courseId,
        authorized,
        available,
        canStart: authorized && available,
        result: result ? {
          score: result.score,
          total: result.total,
          percentage: result.percentage,
          modules: result.modules,
          passed: result.passed,
          completedAt: result.completedAt
        } : null
      };
    });
    res.set('Cache-Control', 'private, no-store');
    const average = authorizedResults.length
      ? Math.round(authorizedResults.reduce((sum, result) => sum + result.percentage, 0) / authorizedResults.length)
      : null;
    return res.json({ success: true, quizzes, metrics: { average } });
  } catch (error) {
    console.error('Student quiz dashboard failed:', error);
    return res.status(503).json({ success: false, message: 'Les résultats des quiz sont momentanément indisponibles.' });
  } finally {
    clearTimeout(timeout);
  }
});

app.post('/api/quiz/start', async (req, res) => {
  const formation = String(req.query.formation || '').trim().toLowerCase();
  const selectedFormation = String(req.body?.formation || formation).trim().toLowerCase();
  if (!FORMATIONS.includes(selectedFormation)) {
    return res.status(400).json({ success: false, message: 'Formation invalide.' });
  }
  try {
    const accessController = new AbortController();
    const accessTimeout = setTimeout(() => accessController.abort(), 8000);
    let accessResponse;
    try {
      accessResponse = await fetch(`${ACCOUNT_API_URL}/course-access/status`, {
        headers: { Accept: 'application/json', Authorization: req.studentAuthorization },
        signal: accessController.signal
      });
    } catch (error) {
      console.error('Quiz course access service failed:', error);
      return res.status(503).json({ success: false, message: 'Le service de vérification des accès est temporairement indisponible.' });
    } finally {
      clearTimeout(accessTimeout);
    }
    const accessData = await accessResponse.json().catch(() => ({}));
    if (!accessResponse.ok || !accessData.success) {
      return res.status(accessResponse.status === 401 ? 401 : 503).json({
        success: false,
        message: accessData.message || 'Impossible de vérifier les accès aux formations.'
      });
    }
    if (!accessData.courseIds.includes(FORMATION_ACCESS_IDS[selectedFormation])) {
      return res.status(403).json({ success: false, message: 'Cette formation ne dispose pas d’un accès actif.' });
    }
    const questions = await Question.aggregate([
      { $match: { formation: selectedFormation, active: true, question: { $not: GENERATED_DEMO_QUESTION } } },
      { $sample: { size: QUESTIONS_PER_QUIZ } },
      { $project: { question: 1, category: 1, options: 1, correctAnswer: 1, explanation: 1, _id: 0 } }
    ]);
    if (questions.length < QUESTIONS_PER_QUIZ) {
      return res.status(503).json({
        success: false,
        message: `La banque de questions pour cette formation contient ${questions.length} question(s) active(s). Il en faut au moins ${QUESTIONS_PER_QUIZ} pour commencer le quiz.`
      });
    }
    const questionBank = questions.map((question) => {
      const indexedOptions = question.options.map((text, index) => ({ text, correct: index === question.correctAnswer }));
      for (let index = indexedOptions.length - 1; index > 0; index -= 1) {
        const randomIndex = Math.floor(Math.random() * (index + 1));
        [indexedOptions[index], indexedOptions[randomIndex]] = [indexedOptions[randomIndex], indexedOptions[index]];
      }
      return {
        question: question.question,
        category: question.category || '',
        options: indexedOptions.map((option) => option.text),
        correctAnswer: indexedOptions.findIndex((option) => option.correct),
        explanation: question.explanation || ''
      };
    });
    const startedAt = new Date();
    const session = await QuizSession.create({
      userId: req.studentId,
      formation: selectedFormation,
      questions: questionBank,
      questionIndex: 0,
      questionStartedAt: startedAt,
      expiresAt: new Date(startedAt.getTime() + 60 * 60 * 1000)
    });
    res.status(201).json({
      success: true,
      quizId: session.id,
      questionSeconds: QUESTION_SECONDS,
      question: serializeSessionQuestion(session)
    });
  } catch (error) {
    console.error('Quiz questions error:', error);
    res.status(500).json({ success: false, message: 'Impossible de charger le quiz.' });
  }
});

app.post('/api/quiz/answer', async (req, res) => {
  const quizId = String(req.body?.quizId || '');
  const questionIndex = Number(req.body?.questionIndex);
  const selectedOption = req.body?.selectedOption === null ? null : Number(req.body?.selectedOption);
  if (!mongoose.isValidObjectId(quizId) || !Number.isInteger(questionIndex)
    || (selectedOption !== null && !Number.isInteger(selectedOption))) {
    return res.status(400).json({ success: false, message: 'Réponse invalide.' });
  }

  try {
    const session = req.quizSession
      ? await QuizSession.findById(req.quizSession._id)
      : await QuizSession.findOne({ _id: quizId, userId: req.studentId, expiresAt: { $gt: new Date() } });
    if (!session) return res.status(410).json({ success: false, message: 'Cette session de quiz a expiré. Recommencez le quiz.' });
    if (questionIndex !== session.questionIndex) {
      return res.status(409).json({ success: false, message: 'Cette question n’est plus active. Passez à la question actuelle.' });
    }

    const question = session.questions[session.questionIndex];
    if (selectedOption !== null && (selectedOption < 0 || selectedOption >= question.options.length)) {
      return res.status(400).json({ success: false, message: 'Choix de réponse invalide.' });
    }

    const existingAnswer = session.answers[session.questionIndex];
    if (!existingAnswer) {
      const timedOut = Date.now() - session.questionStartedAt.getTime() >= QUESTION_SECONDS * 1000;
      const chosenIndex = timedOut ? null : selectedOption;
      const correct = chosenIndex !== null && chosenIndex === question.correctAnswer;
      session.answers[session.questionIndex] = {
        question: question.question,
        category: question.category || '',
        chosen: chosenIndex === null ? '' : question.options[chosenIndex],
        correct,
        timedOut
      };
      await session.save();
    }

    const answer = session.answers[session.questionIndex];
    res.json({
      success: true,
      correct: answer.correct,
      timedOut: answer.timedOut,
      category: answer.category || question.category || '',
      chosen: answer.chosen,
      correctOption: question.options[question.correctAnswer],
      explanation: question.explanation,
      score: session.answers.filter((entry) => entry.correct).length,
      isComplete: session.questionIndex === session.questions.length - 1
    });
  } catch (error) {
    console.error('Quiz answer error:', error);
    res.status(500).json({ success: false, message: 'Impossible d’enregistrer cette réponse.' });
  }
});

app.post('/api/quiz/next', async (req, res) => {
  const quizId = String(req.body?.quizId || '');
  if (!mongoose.isValidObjectId(quizId)) {
    return res.status(400).json({ success: false, message: 'Session de quiz invalide.' });
  }

  try {
    const session = req.quizSession
      ? await QuizSession.findById(req.quizSession._id)
      : await QuizSession.findOne({ _id: quizId, userId: req.studentId, expiresAt: { $gt: new Date() } });
    if (!session) return res.status(410).json({ success: false, message: 'Cette session de quiz a expiré. Recommencez le quiz.' });
    if (session.advancedToQuestionIndex === session.questionIndex && !session.answers[session.questionIndex]) {
      return res.json({
        success: true,
        questionSeconds: QUESTION_SECONDS,
        score: session.answers.filter((answer) => answer.correct).length,
        question: serializeSessionQuestion(session)
      });
    }
    if (!session.answers[session.questionIndex]) {
      return res.status(409).json({ success: false, message: 'Répondez à la question actuelle avant de continuer.' });
    }
    if (session.questionIndex === session.questions.length - 1) {
      return res.status(409).json({ success: false, message: 'Le quiz est terminé.' });
    }

    session.questionIndex += 1;
    session.advancedToQuestionIndex = session.questionIndex;
    session.questionStartedAt = new Date();
    await session.save();
    res.json({
      success: true,
      questionSeconds: QUESTION_SECONDS,
      score: session.answers.filter((answer) => answer.correct).length,
      question: serializeSessionQuestion(session)
    });
  } catch (error) {
    console.error('Next quiz question error:', error);
    res.status(500).json({ success: false, message: 'Impossible de charger la question suivante.' });
  }
});

app.post('/api/quiz/finish', async (req, res) => {
  const quizId = String(req.body?.quizId || '');
  if (!mongoose.isValidObjectId(quizId)) {
    return res.status(400).json({ success: false, message: 'Session de quiz invalide.' });
  }
  try {
    const existingResult = await QuizResult.findOne({ quizId, userId: req.studentId }).lean();
    if (existingResult) {
      return res.json({
        success: true,
        result: {
          score: existingResult.score,
          total: existingResult.total,
          percentage: existingResult.percentage,
          modules: existingResult.modules,
          passed: existingResult.passed,
          completedAt: existingResult.completedAt
        }
      });
    }

    const session = await QuizSession.findOne({
      _id: quizId,
      userId: req.studentId,
      expiresAt: { $gt: new Date() }
    });
    if (!session) {
      return res.status(410).json({ success: false, message: 'Cette session de quiz a expiré. Recommencez le quiz.' });
    }
    if (session.answers.length !== session.questions.length
      || session.questionIndex !== session.questions.length - 1) {
      return res.status(409).json({ success: false, message: 'Terminez toutes les questions avant de consulter le résultat.' });
    }

    const score = session.answers.filter((answer) => answer.correct).length;
    const total = session.questions.length;
    const percentage = Math.round(score / total * 100);
    const moduleResults = new Map();
    session.answers.forEach((answer) => {
      const name = answer.category.trim() || 'Compétences numériques';
      const module = moduleResults.get(name) || { name, correct: 0, total: 0 };
      module.total += 1;
      if (answer.correct) module.correct += 1;
      moduleResults.set(name, module);
    });
    const modules = [...moduleResults.values()].map((module) => ({
      name: module.name.slice(0, 100),
      score: Number((module.correct / module.total * 10).toFixed(1))
    }));
    let result;
    try {
      result = await QuizResult.create({
        quizId: session._id,
        userId: req.studentId,
        formation: session.formation,
        score,
        total,
        percentage,
        modules,
        passed: percentage >= LEGACY_PASSING_PERCENTAGE,
        completedAt: new Date()
      });
      if (result.passed) {
        maybeAutomaticallyIssueCertificate(req.studentId, result.formation)
          .catch((error) => console.error('Automatic certificate issuance failed:', error));
      }
    } catch (error) {
      if (error.code !== 11000) throw error;
      result = await QuizResult.findOne({ quizId, userId: req.studentId });
      if (!result) throw error;
    }
    res.set('Cache-Control', 'private, no-store');
    return res.json({
      success: true,
      result: {
        score: result.score,
        total: result.total,
        percentage: result.percentage,
        modules: result.modules,
        passed: result.passed,
        completedAt: result.completedAt
      }
    });
  } catch (error) {
    console.error('Quiz result could not be saved:', error);
    return res.status(500).json({ success: false, message: 'Impossible d’enregistrer le résultat du quiz.' });
  }
});

async function start() {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI est obligatoire.');
  if (Buffer.byteLength(String(process.env.ADMIN_JWT_SECRET || ''), 'utf8') < 32) {
    throw new Error('ADMIN_JWT_SECRET doit contenir au moins 32 octets aleatoires et correspondre a celui du backend principal.');
  }
  const allowedAdminEmails = String(process.env.ALLOWED_ADMIN_EMAILS || '')
    .split(',')
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
  if (allowedAdminEmails.length !== 3
    || new Set(allowedAdminEmails).size !== 3
    || allowedAdminEmails.some((email) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    throw new Error('ALLOWED_ADMIN_EMAILS doit contenir exactement trois adresses e-mail distinctes et valides.');
  }
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
  console.log('Quiz MongoDB connected');
  console.log('Quiz backend uses the Quiz Backend folder; add the real question bank to the QuizQuestion collection.');
  app.listen(PORT, () => console.log(`Quiz backend running on port ${PORT}`));
  sweepForNewlyEligibleCertificates()
    .catch((error) => console.error('Initial certificate eligibility sweep failed:', error));
  const certificateSweepTimer = setInterval(() => {
    sweepForNewlyEligibleCertificates()
      .catch((error) => console.error('Certificate eligibility sweep failed:', error));
  }, 5 * 60 * 1000);
  certificateSweepTimer.unref();
}

start().catch((error) => {
  console.error('Quiz backend startup failed:', error.message);
  process.exit(1);
});

