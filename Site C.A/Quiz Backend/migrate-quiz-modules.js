if (process.env.NODE_ENV !== 'production') {
  const path = require('path');
  require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });
  require('dotenv').config({ path: path.resolve(__dirname, '.env') });
}

const mongoose = require('mongoose');

const FORMATION_ACCESS_IDS = {
  informatique: 'bureautique',
  infographie: 'design',
  photographie: 'photographie',
  videographie: 'videographie',
  montage: 'montage',
  quickbooks: 'quickbooks',
  surveillance: 'surveillance'
};
const FORMATIONS = Object.keys(FORMATION_ACCESS_IDS);
const applyChanges = process.argv.includes('--apply');
const confirmation = process.env.QUIZ_MODULE_MIGRATION_APPROVED;

mongoose.set('autoIndex', false);
const migrationModuleSchema = new mongoose.Schema({}, { strict: false });
const migrationQuestionSchema = new mongoose.Schema({}, { strict: false });
const QuizModule = mongoose.model('QuizModule', migrationModuleSchema);
const QuizQuestion = mongoose.model('QuizQuestion', migrationQuestionSchema);

async function ensureUnclassifiedModule(moduleCollection, formation) {
  const existing = await moduleCollection.findOne({ formation, key: 'unclassified' });
  if (existing) return existing;

  const now = new Date();
  const module = {
    _id: new mongoose.Types.ObjectId(),
    formation,
    courseId: FORMATION_ACCESS_IDS[formation],
    key: 'unclassified',
    title: 'Non classé',
    description: 'Questions historiques à reclasser dans un module pédagogique.',
    sortOrder: 0,
    videoIds: [],
    documentIds: [],
    questionCount: 1,
    passingPercentage: 70,
    maxAttempts: null,
    active: true,
    quizActive: false,
    createdAt: now,
    updatedAt: now
  };

  try {
    await moduleCollection.insertOne(module);
    return module;
  } catch (error) {
    if (error.code !== 11000) throw error;
    const concurrentlyCreated = await moduleCollection.findOne({ formation, key: 'unclassified' });
    if (!concurrentlyCreated) throw error;
    return concurrentlyCreated;
  }
}

async function runMigration() {
  if (applyChanges && confirmation !== 'YES') {
    throw new Error('Application refusée : définissez QUIZ_MODULE_MIGRATION_APPROVED=YES après sauvegarde et validation.');
  }
  if (!process.env.MONGODB_URI) {
    throw new Error('MONGODB_URI est obligatoire pour inspecter ou migrer la base.');
  }

  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
  const moduleCollection = QuizModule.collection;
  const questionCollection = QuizQuestion.collection;
  const unsupportedCount = await questionCollection.countDocuments({
    formation: { $nin: FORMATIONS },
    moduleId: null
  });
  if (unsupportedCount > 0) {
    throw new Error(`${unsupportedCount} question(s) sans module ont une formation inconnue; migration arrêtée sans modifier ces questions.`);
  }

  const pendingByFormation = [];
  for (const formation of FORMATIONS) {
    const count = await questionCollection.countDocuments({ formation, moduleId: null });
    if (count > 0) pendingByFormation.push({ formation, count });
  }

  console.log('Questions historiques sans module :');
  if (!pendingByFormation.length) {
    console.log('Aucune. La migration est déjà à jour.');
  } else {
    pendingByFormation.forEach(({ formation, count }) => {
      console.log(`- ${formation}: ${count} -> Non classé`);
    });
  }

  if (!applyChanges) {
    console.log('Mode aperçu : aucune donnée ni aucun index n’a été modifié. Sauvegardez MongoDB, puis utilisez --apply avec QUIZ_MODULE_MIGRATION_APPROVED=YES pour appliquer.');
    return;
  }

  await moduleCollection.createIndex(
    { formation: 1, key: 1 },
    { unique: true, name: 'uniq_quiz_module_formation_key' }
  );
  await questionCollection.createIndex(
    { formation: 1, moduleId: 1, active: 1, createdAt: -1 },
    { name: 'idx_quizquestion_formation_module_active' }
  );

  for (const { formation } of pendingByFormation) {
    const module = await ensureUnclassifiedModule(moduleCollection, formation);
    await questionCollection.updateMany(
      { formation, moduleId: null },
      { $set: { moduleId: module._id } }
    );
  }

  const remainingCount = await questionCollection.countDocuments({
    formation: { $in: FORMATIONS },
    moduleId: null
  });
  if (remainingCount > 0) {
    throw new Error(`Migration incomplète : ${remainingCount} question(s) restent sans module. Relancez le script après vérification.`);
  }
  console.log(`Migration terminée : ${pendingByFormation.reduce((sum, item) => sum + item.count, 0)} question(s) classée(s), sans suppression de données.`);
}

runMigration()
  .catch((error) => {
    console.error('Migration des modules quiz échouée :', error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  });
