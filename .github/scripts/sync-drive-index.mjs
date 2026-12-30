/**
 * Incremental Google Drive -> Static Database Indexer (for GitHub Actions)
 *
 * Scans the public Google Drive `TAS_DataBase` folder via Drive API v3,
 * compares against existing `data/tas-database.json.gz`, downloads ONLY new
 * or modified files, extracts text/tables, prunes deleted files, and writes:
 *   - data/tas-database.json.gz
 *   - data/local-bundle.js
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..', '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');

const API_KEY = process.env.GDRIVE_API_KEY || '';
const FOLDER_ID = process.env.GDRIVE_FOLDER_ID || '1CETw6b997klBCvXdYQVE38KJFdtVdA6N';
const FORCE_REBUILD = String(process.env.FORCE_REBUILD || 'false').toLowerCase() === 'true';

const NODE_MODULES_DIR = process.env.NODE_PATH || '/tmp/tas-indexer/node_modules';
const JSZip = require(path.join(NODE_MODULES_DIR, 'jszip'));
const XLSX = require(path.join(NODE_MODULES_DIR, 'xlsx'));
const WordExtractor = require(path.join(NODE_MODULES_DIR, 'word-extractor'));
const pdfjsLib = await import(
  pathToFileURL(path.join(NODE_MODULES_DIR, 'pdfjs-dist', 'legacy', 'build', 'pdf.mjs')).href
);

const PDF_CMAP_URL = pathToFileURL(
  path.join(NODE_MODULES_DIR, 'pdfjs-dist', 'cmaps') + path.sep
).href;
const PDF_FONT_URL = pathToFileURL(
  path.join(NODE_MODULES_DIR, 'pdfjs-dist', 'standard_fonts') + path.sep
).href;

const SUPPORTED_EXTS = new Set(['pdf', 'pptx', 'ppt', 'doc', 'docx', 'xlsx', 'zip']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function normalizeText(str) {
  if (!str) return '';
  return str
    .normalize('NFKC')
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function decodeXmlEntities(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)));
}

async function fetchWithRetry(url, attempt = 1) {
  const res = await fetch(url);
  if ((res.status === 429 || res.status >= 500) && attempt <= 5) {
    await sleep(attempt * 2000);
    return fetchWithRetry(url, attempt + 1);
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status} on ${url.replace(API_KEY, '***')}: ${body.slice(0, 300)}`);
  }
  return res;
}

async function listDriveFolderRecursive(folderId, prefix = '') {
  const files = [];
  const subfolders = [];
  let pageToken = '';

  do {
    const params = new URLSearchParams({
      q: `'${folderId}' in parents and trashed = false`,
      fields: 'nextPageToken,files(id,name,mimeType,size,modifiedTime)',
      pageSize: '1000',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
      key: API_KEY,
    });
    if (pageToken) params.set('pageToken', pageToken);

    const res = await fetchWithRetry(`https://www.googleapis.com/drive/v3/files?${params}`);
    const data = await res.json();

    for (const item of data.files || []) {
      const relPath = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.mimeType === 'application/vnd.google-apps.folder') {
        subfolders.push({ id: item.id, relPath });
      } else {
        const ext = path.posix.extname(item.name).toLowerCase().slice(1);
        if (SUPPORTED_EXTS.has(ext)) {
          files.push({
            driveFileId: item.id,
            filename: item.name,
            relPath,
            ext,
            sizeBytes: Number(item.size || 0),
            modifiedTime: item.modifiedTime || '',
            mtime: (item.modifiedTime || '').slice(0, 10),
          });
        }
      }
    }
    pageToken = data.nextPageToken || '';
  } while (pageToken);

  for (const sub of subfolders) {
    await sleep(120);
    files.push(...(await listDriveFolderRecursive(sub.id, sub.relPath)));
  }

  return files;
}

async function downloadDriveFile(fileId) {
  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true&key=${encodeURIComponent(API_KEY)}`;
  const res = await fetchWithRetry(url);
  return Buffer.from(await res.arrayBuffer());
}

function classifyPath(relPath) {
  const parts = relPath.split('/');
  const top = parts.length > 1 ? parts[0] : 'Root';

  const categoryMap = {
    Root: { key: 'core', label: 'Core & Contingency' },
    Flight_Plan: { key: 'flight-plan', label: 'Flight Plan & e-Feed' },
    'OWN_CLOUD & 【ICD】': { key: 'icd', label: 'ICD & System Specs' },
    SAAB_Training: { key: 'saab-training', label: 'SAAB Training' },
    '【TSP__SOW】技術規格書__工作說明書': { key: 'tsp-sow', label: 'TSP / SOW & Proposal' },
  };

  const cat = categoryMap[top] || {
    key: top.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'other',
    label: top,
  };

  let subcategory = 'General';
  if (parts.length >= 3) {
    const sub1 = parts[1];
    const sub2 = parts.length >= 4 ? parts[2] : '';
    if (top === 'OWN_CLOUD & 【ICD】') {
      subcategory = sub2 ? `ICD / ${sub2}` : sub1;
    } else if (top === 'SAAB_Training') {
      subcategory = sub1.replace(/^\d+_/, '');
    } else if (top === '【TSP__SOW】技術規格書__工作說明書') {
      if (sub1 === '2_SAAB' && parts.length >= 5) {
        subcategory = parts[3].replace(/^\d+_/, '');
      } else {
        subcategory = sub1.replace(/^\d+_/, '');
      }
    } else {
      subcategory = sub1;
    }
  }
  return { categoryKey: cat.key, category: cat.label, subcategory };
}

function parseDocMetadata(filename) {
  const base = filename.replace(/\.[^.]+$/, '').replace(/\.pdf$/i, '');
  const codeMatch =
    base.match(/\b(\d{2}-\d{2}-\d{2}\.\d{3}-[A-Z0-9-]+)\b/i) ||
    base.match(/\b(ASE-\d{4}-\d{3}-[A-Z0-9_-]+)\b/i) ||
    base.match(/\b(SSS-[A-Z0-9-]+-\d+(?:\.\d+)?)\b/i) ||
    base.match(/\b(ED-\d+[A-Z]?-[A-Z0-9]+)\b/i) ||
    base.match(/\b(TAS-IMM)\b/i) ||
    base.match(/\b(Doc\s*4444)\b/i) ||
    base.match(/\b(Volume\s*\d+[a-z]?(?:-\d+)?)\b/i);

  const revMatch =
    base.match(/\b(rev\s*[0-9a-zA-Z.-]+)\b/i) ||
    base.match(/\b(ver\s*[0-9.-]+)\b/i) ||
    base.match(/\b(v\d+(?:\.\d+)?)\b/i) ||
    base.match(/\b(\d+(?:st|nd|rd|th))\b/i);

  return {
    title: base.replace(/_/g, ' ').replace(/\s{2,}/g, ' ').trim(),
    docCode: codeMatch ? codeMatch[1] : '',
    revision: revMatch ? revMatch[1] : '',
  };
}

const TAG_RULES = [
  ['A-SMGCS', /\ba-?smgcs\b/i],
  ['e-Strip / EFS', /\b(e-?strip|efs)\b/i],
  ['DVCSS / VCSS', /\b(dvcss|vcss|vcs|divos)\b/i],
  ['ASTERIX', /\b(asterix|cat\s*0?(04|10|21|48|62|65))\b/i],
  ['SMR / Radar', /\b(smr|asr|radar|star\s*2000)\b/i],
  ['MLAT / ADS-B', /\b(mlat|ads-?b)\b/i],
  ['FDPS / e-Feed', /\b(fdps|e-?feed|atmas|flight\s*plan|doc\s*4444)\b/i],
  ['ICD', /\b(icd|00-16-98\.1[234]\d)\b/i],
  ['METEO / LLWAS / ATIS', /\b(meteo|llwas|atis)\b/i],
  ['NAVAIDS / AFL', /\b(navaids?|afl|alcs|adb)\b/i],
  ['DCL / FIDS / PBS', /\b(dcl|fids|pbs|amhs)\b/i],
  ['Simulator', /\b(simulator|micro\s*nav|best\s*tower|fab)\b/i],
  ['TSP / SOW / RVM', /\b(tsp|sow|rvm|proposal|技術規格書|工作說明書)\b/i],
  ['Maintenance', /\b(maintenance|mtn|spare\s*parts|imm)\b/i],
  ['Operational', /\b(operational|user\s*manual|ops|應變程序)\b/i],
  ['Chinese / 中文', /[\u4e00-\u9fff]{3,}/],
];

function inferTags(relPath, sampleText) {
  const haystack = `${relPath}\n${sampleText.slice(0, 6000)}`;
  const tags = [];
  for (const [tag, rx] of TAG_RULES) {
    if (rx.test(haystack)) tags.push(tag);
  }
  return tags;
}

function splitLongText(fullText, chunkSize = 3200) {
  const pages = [];
  let idx = 0;
  let secNum = 1;
  while (idx < fullText.length) {
    let end = Math.min(idx + chunkSize, fullText.length);
    if (end < fullText.length) {
      const nl = fullText.lastIndexOf('\n', end);
      if (nl > idx + 1200) end = nl;
    }
    const chunk = fullText.slice(idx, end).trim();
    if (chunk) {
      pages.push({ p: secNum, label: `Section ${secNum}`, text: chunk });
      secNum++;
    }
    idx = end;
  }
  return pages;
}

async function extractPdf(buf) {
  const data = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  const pdfDoc = await pdfjsLib.getDocument({
    data,
    cMapUrl: PDF_CMAP_URL,
    cMapPacked: true,
    standardFontDataUrl: PDF_FONT_URL,
    useSystemFonts: false,
    verbosity: 0,
  }).promise;

  const pages = [];
  let totalChars = 0;
  for (let p = 1; p <= pdfDoc.numPages; p++) {
    try {
      const page = await pdfDoc.getPage(p);
      const tc = await page.getTextContent();
      const lines = [];
      let currentLine = '';
      let lastY = null;
      for (const item of tc.items) {
        if (!('str' in item)) continue;
        const y = item.transform ? Math.round(item.transform[5]) : lastY;
        if (lastY !== null && y !== null && Math.abs(y - lastY) > 4) {
          if (currentLine.trim()) lines.push(currentLine.trim());
          currentLine = item.str;
        } else {
          if (currentLine && item.str && !currentLine.endsWith(' ') && !item.str.startsWith(' ')) {
            const bothCjk =
              /[\u4e00-\u9fff]/.test(currentLine[currentLine.length - 1]) &&
              /[\u4e00-\u9fff]/.test(item.str[0]);
            currentLine += bothCjk ? item.str : ' ' + item.str;
          } else {
            currentLine += item.str;
          }
        }
        if (item.hasEOL) {
          if (currentLine.trim()) lines.push(currentLine.trim());
          currentLine = '';
        }
        lastY = y;
      }
      if (currentLine.trim()) lines.push(currentLine.trim());
      const text = normalizeText(lines.join('\n'));
      totalChars += text.length;
      if (text) pages.push({ p, label: `Page ${p}`, text });
      page.cleanup();
    } catch (err) {
      pages.push({ p, label: `Page ${p}`, text: `[Page note: ${err.message}]` });
    }
  }
  const numPages = pdfDoc.numPages;
  await pdfDoc.destroy();
  const isScanned = numPages > 0 && totalChars < 60 && totalChars / numPages < 25;
  return { pageCount: numPages, pages, status: isScanned ? 'scanned' : 'ok' };
}

async function extractPptx(buf) {
  const zip = await JSZip.loadAsync(buf);
  const slideNames = Object.keys(zip.files)
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n))
    .sort((a, b) => Number(a.match(/slide(\d+)\.xml/i)[1]) - Number(b.match(/slide(\d+)\.xml/i)[1]));

  const parseXml = (xml) => {
    const out = [];
    for (const para of xml.split(/<\/a:p>/i)) {
      const runs = [];
      const rx = /<a:t[^>]*>([\s\S]*?)<\/a:t>/gi;
      let m;
      while ((m = rx.exec(para)) !== null) runs.push(decodeXmlEntities(m[1]));
      const line = runs.join('').trim();
      if (line) out.push(line);
    }
    return normalizeText(out.join('\n'));
  };

  const pages = [];
  for (let i = 0; i < slideNames.length; i++) {
    const n = i + 1;
    let text = parseXml(await zip.files[slideNames[i]].async('string'));
    const noteName = `ppt/notesSlides/notesSlide${n}.xml`;
    if (zip.files[noteName]) {
      const noteText = parseXml(await zip.files[noteName].async('string'));
      if (noteText) text = text ? `${text}\n[Notes] ${noteText}` : `[Notes] ${noteText}`;
    }
    if (text) pages.push({ p: n, label: `Slide ${n}`, text });
  }
  return { pageCount: slideNames.length, pages, status: pages.length > 0 ? 'ok' : 'empty' };
}

async function extractDocx(buf) {
  const zip = await JSZip.loadAsync(buf);
  const xmlFile = zip.files['word/document.xml'];
  if (!xmlFile) return { pageCount: 0, pages: [], status: 'empty' };
  const xml = await xmlFile.async('string');
  const out = [];
  for (const para of xml.split(/<\/w:p>/i)) {
    const runs = [];
    const rx = /<w:t[^>]*>([\s\S]*?)<\/w:t>/gi;
    let m;
    while ((m = rx.exec(para)) !== null) runs.push(decodeXmlEntities(m[1]));
    const line = runs.join('').trim();
    if (line) out.push(line);
  }
  const pages = splitLongText(normalizeText(out.join('\n')));
  return { pageCount: Math.max(pages.length, 1), pages, status: pages.length > 0 ? 'ok' : 'empty' };
}

async function extractDoc(buf) {
  const tmpFile = path.join(os.tmpdir(), `tas-doc-${Date.now()}-${Math.random().toString(16).slice(2)}.doc`);
  await fs.writeFile(tmpFile, buf);
  try {
    const extractor = new WordExtractor();
    const doc = await extractor.extract(tmpFile);
    const fullText = normalizeText(
      [
        doc.getHeaders?.({ includeFooters: false }),
        doc.getBody?.(),
        doc.getFootnotes?.(),
        doc.getEndnotes?.(),
      ]
        .filter(Boolean)
        .join('\n\n')
    );
    const pages = splitLongText(fullText);
    return { pageCount: Math.max(pages.length, 1), pages, status: pages.length > 0 ? 'ok' : 'empty' };
  } finally {
    await fs.rm(tmpFile, { force: true });
  }
}

async function extractPpt(buf) {
  const tmpFile = path.join(os.tmpdir(), `tas-ppt-${Date.now()}-${Math.random().toString(16).slice(2)}.ppt`);
  await fs.writeFile(tmpFile, buf);
  try {
    let rawText = '';
    try {
      const { stdout } = await execFileAsync('catppt', [tmpFile], { maxBuffer: 20 * 1024 * 1024 });
      rawText = stdout || '';
    } catch {
      const utf16 = buf.toString('utf16le');
      rawText = (utf16.match(/[\u0020-\u007E\u4e00-\u9fff]{6,}/g) || []).join('\n');
    }
    const slides = rawText
      .split(/\f+/)
      .map((s) => normalizeText(s))
      .filter(Boolean);
    const pages =
      slides.length > 1
        ? slides.map((text, idx) => ({ p: idx + 1, label: `Slide ${idx + 1}`, text }))
        : splitLongText(normalizeText(rawText));
    return { pageCount: Math.max(pages.length, 1), pages, status: pages.length > 0 ? 'ok' : 'empty' };
  } finally {
    await fs.rm(tmpFile, { force: true });
  }
}

async function extractXlsx(buf) {
  const wb = XLSX.read(buf, { type: 'buffer', cellDates: true });
  const pages = [];
  const structuredSheets = [];

  for (const sheetName of wb.SheetNames) {
    const ws = wb.Sheets[sheetName];
    const matrix = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: false });
    const nonEmptyRows = matrix
      .map((row) => row.map((c) => normalizeText(String(c ?? ''))))
      .filter((row) => row.some((c) => c.length > 0));
    if (nonEmptyRows.length === 0) continue;

    let headerIdx = 0;
    let bestScore = -1;
    for (let r = 0; r < Math.min(8, nonEmptyRows.length); r++) {
      const filled = nonEmptyRows[r].filter(Boolean).length;
      if (filled > bestScore) {
        bestScore = filled;
        headerIdx = r;
      }
    }
    const rawHeaders = nonEmptyRows[headerIdx];
    const colCount = Math.max(
      rawHeaders.length,
      ...nonEmptyRows.slice(headerIdx + 1, headerIdx + 30).map((r) => r.length)
    );
    const headers = Array.from({ length: colCount }, (_, c) => rawHeaders[c] || `Col ${c + 1}`);
    const dataRows = nonEmptyRows.slice(headerIdx + 1).map((r) => headers.map((_, c) => r[c] || ''));
    let lastCol = headers.length - 1;
    while (lastCol > 0 && !headers[lastCol].replace(/^Col \d+$/, '') && dataRows.every((r) => !r[lastCol])) {
      lastCol--;
    }
    structuredSheets.push({
      name: sheetName,
      headers: headers.slice(0, lastCol + 1),
      rowCount: dataRows.length,
      rows: dataRows.map((r) => r.slice(0, lastCol + 1)),
    });

    const allLines = nonEmptyRows.map((r) => r.filter(Boolean).join(' | '));
    const ROWS_PER_CHUNK = 120;
    for (let start = 0; start < allLines.length; start += ROWS_PER_CHUNK) {
      const part = allLines.length > ROWS_PER_CHUNK ? ` (Rows ${start + 1}-${Math.min(start + ROWS_PER_CHUNK, allLines.length)})` : '';
      pages.push({
        p: pages.length + 1,
        label: `Sheet: ${sheetName}${part}`,
        text: normalizeText(allLines.slice(start, start + ROWS_PER_CHUNK).join('\n')),
      });
    }
  }
  return { pageCount: wb.SheetNames.length, pages, structuredSheets, status: pages.length > 0 ? 'ok' : 'empty' };
}

async function extractZip(buf, relPath, allRelPaths) {
  const zip = await JSZip.loadAsync(buf);
  const entries = Object.values(zip.files).filter((f) => !f.dir).map((f) => f.name);
  const relDir = path.posix.dirname(relPath);
  const zipBase = path.posix.basename(relPath, path.posix.extname(relPath));
  const prefix = relDir === '.' ? `${zipBase}/` : `${relDir}/${zipBase}/`;
  const allExtracted = entries.length > 0 && entries.every((e) => allRelPaths.has(`${prefix}${e}`));
  const text = [
    `Archive: ${path.posix.basename(relPath)}`,
    `Entries (${entries.length}):`,
    ...entries.map((e) => `- ${e}`),
    allExtracted ? `Note: All ${entries.length} files are indexed individually under "${prefix}".` : '',
  ]
    .filter(Boolean)
    .join('\n');
  return {
    pageCount: entries.length,
    pages: [{ p: 1, label: 'Archive Manifest', text }],
    status: allExtracted ? 'archive-dedup' : 'ok',
  };
}

async function main() {
  if (!API_KEY) throw new Error('GDRIVE_API_KEY environment variable is required.');

  console.log(`Listing Google Drive folder: ${FOLDER_ID} ...`);
  const driveFiles = (await listDriveFolderRecursive(FOLDER_ID)).sort((a, b) =>
    a.relPath.localeCompare(b.relPath, 'en')
  );
  console.log(`Found ${driveFiles.length} supported files in Google Drive.`);

  const allDriveRelPaths = new Set(driveFiles.map((f) => f.relPath));

  // Load existing database for incremental sync
  const gzPath = path.join(DATA_DIR, 'tas-database.json.gz');
  let existingByDriveId = new Map();
  let existingPagesById = new Map();
  let existingTablesById = new Map();

  if (!FORCE_REBUILD) {
    try {
      const prev = JSON.parse(zlib.gunzipSync(await fs.readFile(gzPath)).toString('utf8'));
      for (const d of prev.manifest?.documents || []) {
        if (d.driveFileId) existingByDriveId.set(d.driveFileId, d);
      }
      for (const c of prev.documentsContent || []) {
        existingPagesById.set(c.docId, c.pages || []);
      }
      for (const t of prev.tables || []) {
        existingTablesById.set(t.docId, t);
      }
      console.log(`Loaded existing index (${existingByDriveId.size} mapped docs) for incremental sync.`);
    } catch {
      console.log('No existing database found — running full build.');
    }
  }

  const driveIdSet = new Set(driveFiles.map((f) => f.driveFileId));
  const addedList = [];
  const updatedList = [];
  const removedList = [];

  for (const [did, oldDoc] of existingByDriveId.entries()) {
    if (!driveIdSet.has(did)) removedList.push(oldDoc.relPath);
  }

  const docsMeta = [];
  const allDocPages = [];
  const structuredTables = [];
  const seenHashes = new Map();
  let totalPagesExtracted = 0;
  let totalChars = 0;
  let scannedCount = 0;
  let errorCount = 0;

  for (let i = 0; i < driveFiles.length; i++) {
    const df = driveFiles[i];
    const id = `doc-${String(i + 1).padStart(3, '0')}`;
    const { categoryKey, category, subcategory } = classifyPath(df.relPath);
    const { title, docCode, revision } = parseDocMetadata(df.filename);
    const prev = existingByDriveId.get(df.driveFileId);

    const sameFile =
      prev &&
      prev.sizeBytes === df.sizeBytes &&
      (!prev.driveModifiedTime || prev.driveModifiedTime === df.modifiedTime);

    if (sameFile) {
      // Reuse already-extracted pages & tables without re-downloading!
      const prevPages = existingPagesById.get(prev.id) || [];
      const prevTable = existingTablesById.get(prev.id);
      let duplicateOf = null;
      if (prev.sha256) {
        if (seenHashes.has(prev.sha256)) duplicateOf = seenHashes.get(prev.sha256);
        else seenHashes.set(prev.sha256, id);
      }

      const relChanged = prev.relPath !== df.relPath;
      if (relChanged) updatedList.push(`${df.relPath} (moved/renamed)`);

      const record = {
        ...prev,
        id,
        title,
        filename: df.filename,
        relPath: df.relPath,
        categoryKey,
        category,
        subcategory,
        docCode,
        revision,
        duplicateOf,
        chunkKey: categoryKey,
        driveFileId: df.driveFileId,
        driveModifiedTime: df.modifiedTime,
      };
      docsMeta.push(record);
      if (record.status === 'scanned') scannedCount++;
      if (record.status === 'error') errorCount++;
      if (prevPages.length > 0 && !duplicateOf) {
        allDocPages.push({ docId: id, pages: prevPages });
        totalPagesExtracted += prevPages.length;
        totalChars += prevPages.reduce((s, p) => s + (p.text?.length || 0), 0);
      }
      if (prevTable && !duplicateOf) {
        structuredTables.push({ ...prevTable, docId: id, title, filename: df.filename, relPath: df.relPath, category });
      }
      continue;
    }

    // New or modified file -> download and extract
    console.log(`Downloading & indexing: ${df.relPath} ...`);
    if (prev) updatedList.push(df.relPath);
    else addedList.push(df.relPath);

    let sha256 = '';
    let duplicateOf = null;
    let extracted = { pageCount: 0, pages: [], status: 'ok' };

    try {
      const buf = await downloadDriveFile(df.driveFileId);
      sha256 = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12);
      if (seenHashes.has(sha256)) {
        duplicateOf = seenHashes.get(sha256);
        const orig = docsMeta.find((d) => d.id === duplicateOf);
        extracted = {
          pageCount: orig?.pageCount || 0,
          pages: [],
          status: 'duplicate',
          summaryOverride: orig?.summary || '',
          tagsOverride: orig?.tags || [],
        };
      } else {
        seenHashes.set(sha256, id);
        if (df.ext === 'pdf') extracted = await extractPdf(buf);
        else if (df.ext === 'pptx') extracted = await extractPptx(buf);
        else if (df.ext === 'ppt') extracted = await extractPpt(buf);
        else if (df.ext === 'docx') extracted = await extractDocx(buf);
        else if (df.ext === 'doc') extracted = await extractDoc(buf);
        else if (df.ext === 'xlsx') {
          extracted = await extractXlsx(buf);
          if (extracted.structuredSheets?.length) {
            structuredTables.push({
              docId: id,
              title,
              filename: df.filename,
              relPath: df.relPath,
              category,
              sheets: extracted.structuredSheets,
            });
          }
        } else if (df.ext === 'zip') {
          extracted = await extractZip(buf, df.relPath, allDriveRelPaths);
        }
      }
    } catch (err) {
      errorCount++;
      extracted = { pageCount: 0, pages: [], status: 'error', error: err.message };
      console.error(`  [ERR] ${df.relPath}: ${err.message}`);
    }

    if (extracted.status === 'scanned') scannedCount++;
    const sampleText = extracted.pages.slice(0, 3).map((p) => p.text).join(' ');
    const docChars = extracted.pages.reduce((s, p) => s + p.text.length, 0);
    totalChars += docChars;
    totalPagesExtracted += extracted.pages.length;

    docsMeta.push({
      id,
      title,
      filename: df.filename,
      relPath: df.relPath,
      ext: df.ext,
      sizeBytes: df.sizeBytes,
      mtime: df.mtime,
      sha256,
      duplicateOf,
      categoryKey,
      category,
      subcategory,
      docCode,
      revision,
      tags: extracted.tagsOverride || inferTags(df.relPath, sampleText),
      pageCount: extracted.pageCount,
      indexedPages: extracted.pages.length,
      textLength: docChars,
      status: extracted.status,
      error: extracted.error || undefined,
      summary: extracted.summaryOverride || normalizeText(sampleText).replace(/\n+/g, ' ').slice(0, 260),
      chunkKey: categoryKey,
      driveFileId: df.driveFileId,
      driveModifiedTime: df.modifiedTime,
    });

    if (extracted.pages.length > 0) {
      allDocPages.push({ docId: id, pages: extracted.pages });
    }
  }

  // Recompute summaries
  const categoryStats = {};
  const extStats = {};
  const tagStats = {};
  for (const d of docsMeta) {
    if (!categoryStats[d.categoryKey]) {
      categoryStats[d.categoryKey] = {
        key: d.categoryKey,
        label: d.category,
        count: 0,
        sizeBytes: 0,
        indexedPages: 0,
      };
    }
    categoryStats[d.categoryKey].count++;
    categoryStats[d.categoryKey].sizeBytes += d.sizeBytes;
    categoryStats[d.categoryKey].indexedPages += d.indexedPages;
    extStats[d.ext] = (extStats[d.ext] || 0) + 1;
    for (const t of d.tags || []) tagStats[t] = (tagStats[t] || 0) + 1;
  }

  const hasChanges = FORCE_REBUILD || addedList.length > 0 || updatedList.length > 0 || removedList.length > 0;
  console.log(`\nSummary: +${addedList.length} added, ~${updatedList.length} updated, -${removedList.length} removed (total ${docsMeta.length} files).`);

  if (!hasChanges) {
    console.log('Index is already up to date with TAS_DataBase.');
    await writeJobSummary(docsMeta.length, addedList, updatedList, removedList, false);
    return;
  }

  const manifest = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    corpusName: 'TAS Technical Documentation Knowledge Base',
    googleDriveFolderId: FOLDER_ID,
    googleDriveFolderUrl: `https://drive.google.com/drive/folders/${FOLDER_ID}`,
    driveMappedAt: new Date().toISOString(),
    stats: {
      totalFiles: docsMeta.length,
      uniqueFiles: docsMeta.filter((d) => !d.duplicateOf).length,
      duplicateFiles: docsMeta.filter((d) => d.duplicateOf).length,
      scannedFiles: scannedCount,
      errorFiles: errorCount,
      driveMappedFiles: docsMeta.length,
      totalSizeBytes: docsMeta.reduce((s, d) => s + d.sizeBytes, 0),
      totalPagesIndexed: totalPagesExtracted,
      totalCharacters: totalChars,
      structuredTableFiles: structuredTables.length,
      structuredTableRows: structuredTables.reduce(
        (sum, t) => sum + t.sheets.reduce((s2, sh) => s2 + sh.rowCount, 0),
        0
      ),
    },
    categories: Object.values(categoryStats),
    extensions: extStats,
    tags: Object.entries(tagStats)
      .sort((a, b) => b[1] - a[1])
      .map(([tag, count]) => ({ tag, count })),
    documents: docsMeta,
  };

  await fs.mkdir(DATA_DIR, { recursive: true });
  const fullDb = { manifest, documentsContent: allDocPages, tables: structuredTables };
  const gzBuf = zlib.gzipSync(Buffer.from(JSON.stringify(fullDb), 'utf8'), { level: 9 });

  await fs.writeFile(gzPath, gzBuf);
  await fs.writeFile(
    path.join(DATA_DIR, 'local-bundle.js'),
    `window.__TAS_LOCAL_DB_GZ_B64__ = "${gzBuf.toString('base64')}";\n`,
    'utf8'
  );

  const commitMsg = `Sync TAS_DataBase index (+${addedList.length}, ~${updatedList.length}, -${removedList.length} | ${docsMeta.length} docs)`;
  await fs.writeFile('/tmp/tas-sync-commit-msg.txt', commitMsg, 'utf8').catch(() => {});
  await writeJobSummary(docsMeta.length, addedList, updatedList, removedList, true);
  console.log(`Updated data/tas-database.json.gz (${(gzBuf.length / 1024 / 1024).toFixed(2)} MB) & data/local-bundle.js.`);
}

async function writeJobSummary(total, added, updated, removed, changed) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  const lines = [
    `## TAS_DataBase Sync Summary`,
    `- **Total indexed files:** ${total}`,
    `- **Status:** ${changed ? 'Updated index' : 'Already up to date (no changes)'}`,
    `- **Added:** ${added.length} · **Updated:** ${updated.length} · **Removed:** ${removed.length}`,
  ];
  if (added.length) lines.push('', '### Added', ...added.map((f) => `- \`${f}\``));
  if (updated.length) lines.push('', '### Updated', ...updated.map((f) => `- \`${f}\``));
  if (removed.length) lines.push('', '### Removed', ...removed.map((f) => `- \`${f}\``));
  await fs.appendFile(summaryPath, lines.join('\n') + '\n', 'utf8');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
