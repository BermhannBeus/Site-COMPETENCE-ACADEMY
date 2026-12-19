'use strict';

const fs = require('fs/promises');
const path = require('path');
const { createCanvas, GlobalFonts, loadImage } = require('@napi-rs/canvas');
const { PDFDocument } = require('pdf-lib');

const KIT_DIR = path.resolve(__dirname, '..', '..', 'certificate-kit');
const ASSETS_DIR = path.join(KIT_DIR, 'assets');
const WIDTH = 4191;
const HEIGHT = 3238;
const NAVY = '#000d4c';
const WHITE = '#ffffff';
const FONT_SPECS = {
  script: {
    family: 'Certificate Script',
    candidates: ['Bluestry.ttf', 'Bluestry.otf', 'GreatVibes-Regular.ttf']
  },
  title: {
    family: 'Certificate Title',
    candidates: ['Amador.ttf', 'Amador.otf', 'UnifrakturCook-Bold.ttf']
  },
  light: {
    family: 'Certificate Light',
    candidates: ['HelveticaNeue-Light.ttf', 'Inter-Light.otf']
  },
  lightItalic: {
    family: 'Certificate Light Italic',
    candidates: ['HelveticaNeue-LightCond.ttf', 'HelveticaNeue-LightItalic.ttf', 'Inter-LightItalic.otf']
  },
  medium: {
    family: 'Certificate Medium',
    candidates: ['HelveticaNeue-Medium.ttf', 'Inter-SemiBold.otf', 'Inter-Medium.otf']
  },
  impact: {
    family: 'Certificate Impact',
    candidates: ['impact.ttf', 'Impact.ttf', 'Anton-Regular.ttf']
  }
};
const TEXT = {
  tagline: 'Quality Professional Training for the Future',
  title: 'Certificate of Participation',
  subtitle: 'This certificate is proudly presented to',
  intro: 'has successfully completed, with distinction and rigor, the intensive and specialized {duration} training program in:',
  delivered: ['Delivered by the experts of ', 'COMPETENCE ACADEMY', ' from {start} to {end}.'],
  deliveredSameDay: ['Delivered by the experts of ', 'COMPETENCE ACADEMY', ' on {end}.'],
  paragraph: 'Throughout this immersive and highly demanding course, the recipient successfully completed the practical modules, demonstrating an exceptional ability to learn and immediately apply cutting-edge technical skills. This certificate attests to their professionalism, determination and operational readiness.',
  witness: 'In witness whereof, this certificate is issued to serve and to be relied upon for all lawful purposes.',
  issued: 'Issued on {date}',
  capLeft: 'General Director',
  capMid: 'CEO',
  capRight: 'President & Director General',
  authLabel: 'Authentication Code:',
  validLabel: 'Validation No.'
};

let assetsPromise;
let renderQueue = Promise.resolve();

async function registerFonts() {
  const fontDirectory = path.join(ASSETS_DIR, 'fonts');
  for (const [key, spec] of Object.entries(FONT_SPECS)) {
    let registered = false;
    for (let index = 0; index < spec.candidates.length; index += 1) {
      const filename = spec.candidates[index];
      const fontPath = path.join(fontDirectory, filename);
      try {
        await fs.access(fontPath);
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw new Error(`Impossible de vérifier la police du certificat ${filename}: ${error.message}`);
      }
      try {
        if (!GlobalFonts.registerFromPath(fontPath, spec.family)) {
          throw new Error(`Le moteur canvas a refusé la police ${fontPath}.`);
        }
        registered = true;
        if (index > 0) {
          console.warn(`Certificate font fallback: ${spec.candidates[0]} unavailable; using ${filename} for ${key}.`);
        }
        break;
      } catch (error) {
        throw new Error(`Impossible d’enregistrer la police du certificat ${filename}: ${error.message}`);
      }
    }
    if (!registered) {
      throw new Error(`Police de certificat manquante pour ${key}; candidates: ${spec.candidates.join(', ')}.`);
    }
  }
}

function loadAssets() {
  if (!assetsPromise) {
    assetsPromise = (async () => {
      await registerFonts();
      const [baseBuffer, signaturesBuffer, ceoBuffer, directorBuffer, presidentBuffer] = await Promise.all([
        fs.readFile(path.join(ASSETS_DIR, 'layer_base.png')),
        fs.readFile(path.join(ASSETS_DIR, 'layer_signatures.png')),
        fs.readFile(path.join(ASSETS_DIR, 'signatures', 'ceo.png')),
        fs.readFile(path.join(ASSETS_DIR, 'signatures', 'general_director.png')),
        fs.readFile(path.join(ASSETS_DIR, 'signatures', 'president.png'))
      ]);
      const [base, signatures, ...individualSignatures] = await Promise.all(
        [baseBuffer, signaturesBuffer, ceoBuffer, directorBuffer, presidentBuffer].map((buffer) => loadImage(buffer))
      );
      if (base.width !== WIDTH || base.height !== HEIGHT
        || signatures.width !== WIDTH || signatures.height !== HEIGHT) {
        throw new Error(`Dimensions inattendues des calques de certificat (attendu ${WIDTH}x${HEIGHT}).`);
      }
      if (individualSignatures.length !== 3) {
        throw new Error('Les trois assets de signatures du kit sont requis.');
      }
      // Le calque combiné conserve le positionnement exact; les sources individuelles sont contrôlées ici.
      return { base, signatures };
    })().catch((error) => {
      assetsPromise = null;
      throw new Error(`Assets privés du certificat indisponibles: ${error.message}`);
    });
  }
  return assetsPromise;
}

function setFont(context, key, size) {
  context.font = `${size}px "${FONT_SPECS[key].family}"`;
}

function measure(context, text, key, size) {
  setFont(context, key, size);
  return context.measureText(text).width;
}

function drawFit(context, text, x, y, key, initialSize, maxWidth, color, align = 'center', minimumSize = 30) {
  let size = initialSize;
  while (size > minimumSize && measure(context, text, key, size) > maxWidth) size -= 2;
  setFont(context, key, size);
  context.fillStyle = color;
  context.textAlign = align;
  context.textBaseline = 'middle';
  context.fillText(text, x, y);
}

function shortenName(name, context) {
  const tokens = String(name).trim().replace(/\s+/g, ' ').split(' ').filter(Boolean);
  const fits = (value) => measure(context, value, 'script', 158) <= 3200;
  if (fits(tokens.join(' ')) || tokens.length < 2) return tokens.join(' ');
  for (let index = 1; index < tokens.length - 1; index += 1) {
    tokens[index] = tokens[index].split('-').filter(Boolean).map((part) => `${part[0].toUpperCase()}.`).join('-');
    if (fits(tokens.join(' '))) return tokens.join(' ');
  }
  tokens[0] = tokens[0].split('-').filter(Boolean).map((part) => `${part[0].toUpperCase()}.`).join('-');
  return tokens.join(' ');
}

function wrapText(context, text, key, size, maximumWidth) {
  setFont(context, key, size);
  const lines = [];
  let current = '';
  for (const word of text.split(/\s+/)) {
    const candidate = current ? `${current} ${word}` : word;
    if (current && context.measureText(candidate).width > maximumWidth) {
      lines.push(current);
      current = word;
    } else {
      current = candidate;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function formatEnglishDate(date) {
  const month = new Intl.DateTimeFormat('en-US', { month: 'long', timeZone: 'UTC' }).format(date);
  return `${date.getUTCDate()} ${month} ${date.getUTCFullYear()}`;
}

function drawMixedLine(context, parts, y) {
  const widths = parts.map(({ text, font, size }) => measure(context, text, font, size));
  let x = 2096 - widths.reduce((total, width) => total + width, 0) / 2;
  parts.forEach(({ text, font, size }, index) => {
    setFont(context, font, size);
    context.fillStyle = WHITE;
    context.textAlign = 'left';
    context.textBaseline = 'middle';
    context.fillText(text, x, y);
    x += widths[index];
  });
}

async function renderOne(payload) {
  const { base, signatures } = await loadAssets();
  const canvas = createCanvas(WIDTH, HEIGHT);
  try {
    const context = canvas.getContext('2d');
    context.drawImage(base, 0, 0);

  for (const [text, x, y] of [
    [TEXT.capLeft, 754, 2830],
    [TEXT.capMid, 2093, 3017],
    [TEXT.capRight, 3466, 2833]
  ]) {
    setFont(context, 'light', 63);
    context.fillStyle = NAVY;
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.fillText(text, x, y);
  }
  context.drawImage(signatures, 0, 0);

  setFont(context, 'light', 58);
  context.fillStyle = NAVY;
  context.textAlign = 'left';
  context.textBaseline = 'alphabetic';
  context.fillText(TEXT.tagline, 1532, 381);
  drawFit(context, TEXT.title, 2095, 690, 'title', 159, 1520, NAVY);
  drawFit(context, TEXT.subtitle, 2095, 784, 'lightItalic', 74, 1000, NAVY);

  const name = String(payload.name || '').trim().replace(/\s+/g, ' ');
  const formation = String(payload.formation || '').trim();
  const duration = String(payload.duration || '1-day');
  if (!name || name.length > 120 || !formation || formation.length > 120) {
    throw new Error('Nom étudiant ou formation invalide pour le rendu du certificat.');
  }
  const displayName = shortenName(name, context);
  drawFit(context, displayName, 2096, 1181, 'script', 158, 3200, WHITE);

  const intro = TEXT.intro.replace('{duration}', duration);
  setFont(context, 'light', 58);
  context.fillStyle = WHITE;
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.fillText(intro, 2096, 1326);
  drawFit(context, formation.toUpperCase(), 2096, 1444, 'medium', 60.9, 3700, WHITE);

  const endDate = new Date(payload.endDate);
  const startDate = new Date(payload.startDate);
  if (!Number.isFinite(endDate.getTime()) || !Number.isFinite(startDate.getTime())) {
    throw new Error('Dates invalides pour le rendu du certificat.');
  }
  const startLabel = startDate.getUTCFullYear() === endDate.getUTCFullYear()
    ? formatEnglishDate(startDate).replace(` ${startDate.getUTCFullYear()}`, '')
    : formatEnglishDate(startDate);
  const periodParts = startDate.getTime() === endDate.getTime()
    ? TEXT.deliveredSameDay
    : TEXT.delivered;
  const postText = periodParts[2]
    .replace('{start}', startLabel)
    .replace('{end}', formatEnglishDate(endDate));
  drawMixedLine(context, [
    { text: periodParts[0], font: 'light', size: 58 },
    { text: periodParts[1], font: 'impact', size: 58 },
    { text: postText, font: 'light', size: 58 }
  ], 1564);

  let paragraphY = 1682;
  for (const line of wrapText(context, TEXT.paragraph, 'light', 58, 3700)) {
    context.fillStyle = WHITE;
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.fillText(line, 2096, paragraphY);
    paragraphY += 58;
  }
  context.fillStyle = WHITE;
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.fillText(TEXT.witness, 2096, paragraphY);
  context.textAlign = 'center';
  context.fillText(`Issued on ${formatEnglishDate(endDate)}`, 3484, 2184);

  const codeSize = Math.round(WIDTH / 1200 * 10);
  const rightEdge = WIDTH - 150;
  for (const [index, label, value] of [
    [0, TEXT.authLabel, String(payload.authenticationCode || '')],
    [1, TEXT.validLabel, String(payload.validationNo || '')]
  ]) {
    const y = 120 + index * Math.round(codeSize * 1.5);
    const valueWidth = measure(context, value, 'medium', codeSize);
    setFont(context, 'medium', codeSize);
    context.fillStyle = NAVY;
    context.textAlign = 'right';
    context.textBaseline = 'alphabetic';
    context.fillText(value, rightEdge, y);
    setFont(context, 'light', codeSize);
    context.fillText(label, rightEdge - valueWidth - codeSize * 0.4, y);
  }

  const png = await canvas.encode('png');
  const pdfDocument = await PDFDocument.create();
  const embeddedPng = await pdfDocument.embedPng(png);
  const scale = 72 / 300;
  const page = pdfDocument.addPage([WIDTH * scale, HEIGHT * scale]);
  page.drawImage(embeddedPng, {
    x: 0,
    y: 0,
    width: WIDTH * scale,
    height: HEIGHT * scale
  });
  const pdf = Buffer.from(await pdfDocument.save({ useObjectStreams: true }));
  return {
    png,
    pdf,
    displayName
  };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

function renderCertificateInMemory(payload) {
  const task = renderQueue.then(() => renderOne(payload));
  renderQueue = task.catch(() => undefined);
  return task;
}

module.exports = { renderCertificateInMemory };


