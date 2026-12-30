/* TAS Knowledge Base — Static Client-Side Query Engine (Serverless file:// + GitHub Pages + Google Drive) */
(() => {
'use strict';

const STORAGE_KEY_SETTINGS = 'tas-kb-settings-v1';
const STORAGE_KEY_DRIVE_MAP = 'tas-kb-drive-map-v1';
const STORAGE_KEY_THEME = 'tas-color-scheme';
const IDB_NAME = 'tas-knowledge-base-cache';
const IDB_STORE = 'databases';

const state = {
  db: null, // { manifest, pagesByDocId: Map<string, Page[]>, tables: [] }
  sourceLabel: '',
  driveFileMap: {}, // relPath -> Google Drive File ID
  settings: null,
  query: '',
  filters: {
    categories: new Set(),
    exts: new Set(),
    tags: new Set(),
    hideDups: true,
    titleOnly: false,
    sort: 'relevance',
  },
  lastResults: [],
  resultsShown: 30,
  rvmRowsShown: 150,
  reader: {
    doc: null,
    pages: [],
    findTerm: '',
    onlyMatches: false,
    matchNodes: [],
    activeMatchIdx: -1,
  },
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

/* -------------------- Formatting & Safe DOM Helpers -------------------- */

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'className') node.className = v;
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, String(v));
  }
  for (const child of children) {
    if (child === undefined || child === null || child === false) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function buildHighlightedFragment(text, terms) {
  const frag = document.createDocumentFragment();
  if (!text) return frag;
  const cleanTerms = [...new Set(terms.filter((t) => t && t.length > 0))].sort((a, b) => b.length - a.length);
  if (cleanTerms.length === 0) {
    frag.append(document.createTextNode(text));
    return frag;
  }
  const escaped = cleanTerms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const rx = new RegExp(`(${escaped.join('|')})`, 'gi');
  let lastIndex = 0;
  let m;
  while ((m = rx.exec(text)) !== null) {
    if (m.index > lastIndex) {
      frag.append(document.createTextNode(text.slice(lastIndex, m.index)));
    }
    const mark = document.createElement('mark');
    mark.textContent = m[0];
    frag.append(mark);
    lastIndex = rx.lastIndex;
    if (rx.lastIndex === m.index) rx.lastIndex++;
  }
  if (lastIndex < text.length) {
    frag.append(document.createTextNode(text.slice(lastIndex)));
  }
  return frag;
}

function escapeCsvCell(val) {
  const s = String(val ?? '');
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function downloadCsv(filename, headers, rows) {
  const lines = [headers.map(escapeCsvCell).join(',')];
  for (const row of rows) {
    lines.push(row.map(escapeCsvCell).join(','));
  }
  const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = el('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/* -------------------- Settings & IndexedDB Cache -------------------- */

function loadSettings() {
  const defaults = structuredClone(window.TAS_CONFIG || {});
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(STORAGE_KEY_SETTINGS) || 'null');
  } catch {
    saved = null;
  }
  if (!saved) return defaults;
  return {
    ...defaults,
    sourceMode: saved.sourceMode || defaults.sourceMode || 'local',
    customUrl: saved.customUrl ?? defaults.customUrl ?? '',
    googleDrive: {
      ...(defaults.googleDrive || {}),
      ...(saved.googleDrive || {}),
    },
  };
}

function saveSettings(next) {
  state.settings = next;
  try {
    localStorage.setItem(
      STORAGE_KEY_SETTINGS,
      JSON.stringify({
        sourceMode: next.sourceMode,
        customUrl: next.customUrl,
        googleDrive: next.googleDrive,
      })
    );
  } catch {
    // ignore storage quota / private mode errors
  }
}

function openCacheDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(IDB_STORE)) {
        req.result.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(key) {
  try {
    const db = await openCacheDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

async function idbSet(key, value) {
  try {
    const db = await openCacheDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // ignore cache write failure
  }
}

async function idbClear() {
  try {
    const db = await openCacheDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // ignore
  }
}

/* -------------------- Decompression & Database Loaders -------------------- */

function base64ToUint8Array(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function parseDatabaseBuffer(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const isGzip = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  if (isGzip) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('This browser does not support native DecompressionStream("gzip").');
    }
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    const text = await new Response(stream).text();
    return JSON.parse(text);
  }
  const text = new TextDecoder('utf-8').decode(bytes);
  return JSON.parse(text);
}

function loadLocalBundleScript() {
  return new Promise((resolve, reject) => {
    if (window.__TAS_LOCAL_DB_GZ_B64__) {
      resolve(window.__TAS_LOCAL_DB_GZ_B64__);
      return;
    }
    const s = document.createElement('script');
    s.src = './data/local-bundle.js';
    s.onload = () => {
      if (window.__TAS_LOCAL_DB_GZ_B64__) resolve(window.__TAS_LOCAL_DB_GZ_B64__);
      else reject(new Error('local-bundle.js did not expose database payload.'));
    };
    s.onerror = () => reject(new Error('Could not load ./data/local-bundle.js'));
    document.head.append(s);
  });
}

async function fetchDatabasePayload(forceRefresh = false) {
  const cfg = state.settings;
  const mode = cfg.sourceMode || 'local';
  const cacheKey = `db:${mode}:${cfg.googleDrive?.appsScriptUrl || ''}:${cfg.googleDrive?.databaseFileId || ''}:${cfg.customUrl || ''}`;

  // 1. Check IndexedDB cache for remote sources (unless forceRefresh)
  if (!forceRefresh && cfg.enableCache && mode !== 'local') {
    const cached = await idbGet(cacheKey);
    if (cached?.payload) {
      return {
        raw: cached.payload,
        sourceLabel: `${cached.sourceLabel} (Cached ${new Date(cached.savedAt).toLocaleDateString()})`,
      };
    }
  }

  // 2. Bundled static index (works on GitHub Pages HTTPS AND double-clicked file:// with zero server!)
  if (mode === 'local') {
    if (location.protocol === 'file:') {
      setBanner('Loading search index…', 'Launching directly from index.html (Google Drive linked).');
      const b64 = await loadLocalBundleScript();
      const raw = await parseDatabaseBuffer(base64ToUint8Array(b64).buffer);
      return { raw, sourceLabel: 'TAS_DataBase (Google Drive)' };
    }

    const dbUrl = cfg.local?.databaseUrl || './data/tas-database.json.gz';
    setBanner('Loading search index…', `Fetching ${dbUrl}`);
    const res = await fetch(dbUrl, { cache: forceRefresh ? 'reload' : 'default' });
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${dbUrl}`);
    const raw = await parseDatabaseBuffer(await res.arrayBuffer());
    return { raw, sourceLabel: 'TAS_DataBase (Google Drive)' };
  }

  // 3. Google Drive — Apps Script Web App
  if (mode === 'gdrive-apps-script') {
    const url = (cfg.googleDrive?.appsScriptUrl || '').trim();
    if (!url) throw new Error('Please configure your Google Apps Script Web App URL in Data Source & Settings.');
    setBanner('Syncing from Google Drive (Apps Script)…', url);
    const res = await fetch(url, { redirect: 'follow' });
    if (!res.ok) throw new Error(`Google Apps Script returned HTTP ${res.status}`);
    const envelope = await res.json();
    let raw;
    if (envelope.encoding === 'gzip+base64' && envelope.data) {
      raw = await parseDatabaseBuffer(base64ToUint8Array(envelope.data).buffer);
    } else if (envelope.manifest) {
      raw = envelope;
    } else {
      throw new Error('Unexpected response format from Google Apps Script.');
    }
    const label = 'Google Drive (Apps Script)';
    if (cfg.enableCache) await idbSet(cacheKey, { payload: raw, sourceLabel: label, savedAt: Date.now() });

    // Opportunistically fetch Drive file map in background
    fetch(`${url}${url.includes('?') ? '&' : '?'}action=filemap`, { redirect: 'follow' })
      .then((r) => (r.ok ? r.json() : null))
      .then((mapObj) => {
        if (mapObj?.files && Object.keys(mapObj.files).length > 0) {
          applyDriveFileMap(mapObj.files);
        }
      })
      .catch(() => {});

    return { raw, sourceLabel: label };
  }

  // 4. Google Drive — API v3
  if (mode === 'gdrive-api') {
    const fileId = (cfg.googleDrive?.databaseFileId || '').trim();
    const apiKey = (cfg.googleDrive?.apiKey || '').trim();
    if (!fileId || !apiKey) {
      throw new Error('Please provide both the Google Drive File ID and Google API Key in Data Source & Settings.');
    }
    const apiUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&key=${encodeURIComponent(apiKey)}`;
    setBanner('Downloading from Google Drive API v3…', `File ID: ${fileId}`);
    const res = await fetch(apiUrl);
    if (!res.ok) {
      throw new Error(`Google Drive API returned HTTP ${res.status}. Verify file sharing ("Anyone with the link") and API key restrictions.`);
    }
    const raw = await parseDatabaseBuffer(await res.arrayBuffer());
    const label = 'Google Drive (API v3)';
    if (cfg.enableCache) await idbSet(cacheKey, { payload: raw, sourceLabel: label, savedAt: Date.now() });
    return { raw, sourceLabel: label };
  }

  // 5. Custom HTTPS URL
  if (mode === 'custom-url') {
    const url = (cfg.customUrl || '').trim();
    if (!url) throw new Error('Please enter a custom database URL in Data Source & Settings.');
    setBanner('Downloading database from custom URL…', url);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
    const raw = await parseDatabaseBuffer(await res.arrayBuffer());
    const label = 'Custom Remote URL';
    if (cfg.enableCache) await idbSet(cacheKey, { payload: raw, sourceLabel: label, savedAt: Date.now() });
    return { raw, sourceLabel: label };
  }

  throw new Error(`Unknown source mode: ${mode}`);
}

function hydrateDatabase(raw, sourceLabel) {
  if (!raw?.manifest?.documents) {
    throw new Error('Invalid database file: missing manifest.documents');
  }
  const pagesByDocId = new Map();
  for (const item of raw.documentsContent || []) {
    pagesByDocId.set(item.docId, item.pages || []);
  }

  // Pre-compute NFKC-normalized lowercase search blobs (handles CJK compatibility ideographs like 說 -> 說)
  const docs = raw.manifest.documents.map((doc) => {
    const rawPages = pagesByDocId.get(doc.id) || [];
    const pages = rawPages.map((pg) => ({
      ...pg,
      text: (pg.text || '').normalize('NFKC'),
    }));
    const headerBlob = `${doc.title} ${doc.filename} ${doc.relPath} ${doc.docCode} ${doc.revision} ${doc.category} ${doc.subcategory} ${(doc.tags || []).join(' ')}`
      .normalize('NFKC')
      .toLowerCase();
    const pagesLower = pages.map((pg) => pg.text.toLowerCase());
    return {
      ...doc,
      summary: (doc.summary || '').normalize('NFKC'),
      _headerLower: headerBlob,
      _pages: pages,
      _pagesLower: pagesLower,
    };
  });

  state.db = {
    manifest: { ...raw.manifest, documents: docs },
    pagesByDocId,
    tables: raw.tables || [],
  };
  state.sourceLabel = sourceLabel;
}

function applyDriveFileMap(filesObj, persist = true) {
  state.driveFileMap = { ...state.driveFileMap, ...filesObj };
  if (persist) {
    try {
      localStorage.setItem(STORAGE_KEY_DRIVE_MAP, JSON.stringify(state.driveFileMap));
    } catch {
      // ignore
    }
  }
  if (state.db) {
    renderSearchResults();
    renderCatalogTable();
  }
}

async function loadDriveFileMap() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY_DRIVE_MAP) || 'null');
    if (saved && typeof saved === 'object') state.driveFileMap = saved;
  } catch {
    // ignore
  }
  if (location.protocol !== 'file:' && state.settings.local?.driveFileMapUrl) {
    try {
      const res = await fetch(state.settings.local.driveFileMapUrl);
      if (res.ok) {
        const json = await res.json();
        if (json?.files) state.driveFileMap = { ...json.files, ...state.driveFileMap };
      }
    } catch {
      // optional file
    }
  }
}

function getOriginalFileUrl(doc) {
  const driveId = state.driveFileMap[doc.relPath] || doc.driveFileId;
  if (driveId) {
    return {
      url: `https://drive.google.com/file/d/${encodeURIComponent(driveId)}/view`,
      label: 'Open in Google Drive',
    };
  }
  const folderUrl =
    state.settings.googleDrive?.rootFolderUrl ||
    state.db?.manifest?.googleDriveFolderUrl;
  if (folderUrl) {
    return { url: folderUrl, label: 'Open Drive Folder' };
  }
  return null;
}

/* -------------------- Query Parser & Full-Text Search Engine -------------------- */

function parseQuery(raw) {
  const must = [];
  const mustNot = [];
  const normalized = (raw || '').normalize('NFKC');
  const tokenRx = /(-?)"([^"]+)"|(-?)(\S+)/g;
  let m;
  while ((m = tokenRx.exec(normalized)) !== null) {
    if (m[2]) {
      const term = m[2].trim().toLowerCase();
      if (!term) continue;
      if (m[1] === '-') mustNot.push(term);
      else must.push(term);
    } else if (m[4]) {
      const term = m[4].trim().toLowerCase();
      if (!term) continue;
      if (m[3] === '-') mustNot.push(term);
      else must.push(term);
    }
  }
  return { must, mustNot };
}

function extractSnippet(text, term, radius = 95) {
  const lower = text.toLowerCase();
  const idx = lower.indexOf(term);
  if (idx === -1) return text.slice(0, 200);
  const start = Math.max(0, idx - radius);
  const end = Math.min(text.length, idx + term.length + radius);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return prefix + text.slice(start, end).replace(/\s+/g, ' ').trim() + suffix;
}

function runSearch() {
  if (!state.db) return;
  const docs = state.db.manifest.documents;
  const { must, mustNot } = parseQuery(state.query);
  const { categories, exts, tags, hideDups, titleOnly, sort } = state.filters;

  const hits = [];

  for (const doc of docs) {
    if (hideDups && doc.duplicateOf) continue;
    if (categories.size > 0 && !categories.has(doc.categoryKey)) continue;
    if (exts.size > 0 && !exts.has(doc.ext)) continue;
    if (tags.size > 0 && !doc.tags.some((t) => tags.has(t))) continue;

    // Empty query: return filtered documents
    if (must.length === 0 && mustNot.length === 0) {
      hits.push({ doc, score: 1, matchCount: 0, snippets: [] });
      continue;
    }

    // Check exclusions first
    let excluded = false;
    for (const neg of mustNot) {
      if (doc._headerLower.includes(neg)) {
        excluded = true;
        break;
      }
      if (!titleOnly && doc._pagesLower.some((pl) => pl.includes(neg))) {
        excluded = true;
        break;
      }
    }
    if (excluded) continue;

    let score = 0;
    let totalMatches = 0;
    const snippets = [];
    const matchedTerms = new Set();

    // Score header / code / title matches highly
    for (const term of must) {
      if (doc._headerLower.includes(term)) {
        matchedTerms.add(term);
        score += doc.docCode.toLowerCase().includes(term) ? 50 : 25;
        totalMatches++;
      }
    }

    if (!titleOnly && doc._pages.length > 0) {
      for (let i = 0; i < doc._pages.length; i++) {
        const pl = doc._pagesLower[i];
        let pageHits = 0;
        let firstTermOnPage = null;

        for (const term of must) {
          let pos = pl.indexOf(term);
          if (pos !== -1) {
            matchedTerms.add(term);
            if (!firstTermOnPage) firstTermOnPage = term;
            // Count occurrences (capped per page so huge boilerplate doesn't dominate)
            let count = 0;
            while (pos !== -1 && count < 8) {
              count++;
              pos = pl.indexOf(term, pos + term.length);
            }
            pageHits += count;
          }
        }

        if (pageHits > 0) {
          totalMatches += pageHits;
          score += Math.min(pageHits * 3, 18);
          if (snippets.length < 3 && firstTermOnPage) {
            snippets.push({
              pageIndex: i,
              label: doc._pages[i].label,
              text: extractSnippet(doc._pages[i].text, firstTermOnPage),
            });
          }
        }
      }
    }

    // Require ALL positive terms (AND semantics)
    if (matchedTerms.size < must.length) continue;

    hits.push({ doc, score, matchCount: totalMatches, snippets });
  }

  // Sort results
  hits.sort((a, b) => {
    if (sort === 'relevance') return b.score - a.score || a.doc.title.localeCompare(b.doc.title, 'en');
    if (sort === 'code') return (a.doc.docCode || 'zzz').localeCompare(b.doc.docCode || 'zzz', 'en');
    if (sort === 'title') return a.doc.title.localeCompare(b.doc.title, 'en');
    if (sort === 'pages') return b.doc.pageCount - a.doc.pageCount;
    if (sort === 'size') return b.doc.sizeBytes - a.doc.sizeBytes;
    return 0;
  });

  state.lastResults = hits;
  state.resultsShown = 30;
  renderSearchResults();
}

/* -------------------- Rendering: Search, Catalog, Tables -------------------- */

function setBanner(title, detail, isError = false) {
  const banner = $('#load-banner');
  banner.hidden = false;
  $('#load-banner-title').textContent = title;
  $('#load-banner-detail').textContent = detail;
  $('#load-spinner').hidden = isError;
  $('#load-banner-actions').hidden = !isError;
}

function hideBanner() {
  $('#load-banner').hidden = true;
}

function setStatusPill(stateName, text) {
  const pill = $('#db-status-pill');
  pill.dataset.state = stateName;
  $('#db-status-text').textContent = text;
}

function renderCorpusStats() {
  const s = state.db.manifest.stats;
  $('#stats-strip').hidden = false;
  $('#stat-files').textContent = s.totalFiles.toLocaleString();
  $('#stat-pages').textContent = s.totalPagesIndexed.toLocaleString();
  $('#stat-chars').textContent = `${(s.totalCharacters / 1_000_000).toFixed(2)}M`;
  $('#stat-rows').textContent = s.structuredTableRows.toLocaleString();
  $('#stat-size').textContent = `${(s.totalSizeBytes / 1024 / 1024).toFixed(1)} MB`;
  $('#count-catalog').textContent = String(s.totalFiles);
  $('#count-tables').textContent = String(s.structuredTableRows);
}

function renderFilterSidebar() {
  const { categories, extensions, tags } = state.db.manifest;

  const catWrap = $('#filter-categories');
  catWrap.replaceChildren(
    ...categories.map((c) => {
      const input = el('input', {
        type: 'checkbox',
        checked: state.filters.categories.has(c.key),
        onChange: (e) => {
          if (e.target.checked) state.filters.categories.add(c.key);
          else state.filters.categories.delete(c.key);
          runSearch();
        },
      });
      return el(
        'label',
        { className: 'checkbox-row' },
        input,
        el('span', {}, c.label),
        el('span', { className: 'count-badge' }, String(c.count))
      );
    })
  );

  const extWrap = $('#filter-extensions');
  extWrap.replaceChildren(
    ...Object.entries(extensions)
      .sort((a, b) => b[1] - a[1])
      .map(([ext, count]) =>
        el(
          'button',
          {
            type: 'button',
            className: 'pill-toggle',
            'aria-pressed': String(state.filters.exts.has(ext)),
            onClick: (e) => {
              if (state.filters.exts.has(ext)) state.filters.exts.delete(ext);
              else state.filters.exts.add(ext);
              e.currentTarget.setAttribute('aria-pressed', String(state.filters.exts.has(ext)));
              runSearch();
            },
          },
          `${ext.toUpperCase()} (${count})`
        )
      )
  );

  const tagWrap = $('#filter-tags');
  tagWrap.replaceChildren(
    ...tags.map(({ tag, count }) =>
      el(
        'button',
        {
          type: 'button',
          className: 'pill-toggle',
          'aria-pressed': String(state.filters.tags.has(tag)),
          onClick: (e) => {
            if (state.filters.tags.has(tag)) state.filters.tags.delete(tag);
            else state.filters.tags.add(tag);
            e.currentTarget.setAttribute('aria-pressed', String(state.filters.tags.has(tag)));
            runSearch();
          },
        },
        `${tag} (${count})`
      )
    )
  );
}

function renderActiveFilterChips() {
  const wrap = $('#active-filters');
  const chips = [];
  const catMap = new Map(state.db.manifest.categories.map((c) => [c.key, c.label]));

  for (const key of state.filters.categories) {
    chips.push(
      el(
        'button',
        {
          type: 'button',
          className: 'active-filter-chip',
          onClick: () => {
            state.filters.categories.delete(key);
            renderFilterSidebar();
            runSearch();
          },
        },
        `Category: ${catMap.get(key) || key} ×`
      )
    );
  }
  for (const ext of state.filters.exts) {
    chips.push(
      el(
        'button',
        {
          type: 'button',
          className: 'active-filter-chip',
          onClick: () => {
            state.filters.exts.delete(ext);
            renderFilterSidebar();
            runSearch();
          },
        },
        `Format: ${ext.toUpperCase()} ×`
      )
    );
  }
  for (const tag of state.filters.tags) {
    chips.push(
      el(
        'button',
        {
          type: 'button',
          className: 'active-filter-chip',
          onClick: () => {
            state.filters.tags.delete(tag);
            renderFilterSidebar();
            runSearch();
          },
        },
        `Topic: ${tag} ×`
      )
    );
  }

  wrap.hidden = chips.length === 0;
  wrap.replaceChildren(...chips);
}

function renderSearchResults() {
  const list = $('#results-list');
  const hits = state.lastResults;
  const { must } = parseQuery(state.query);

  $('#count-search').textContent = String(hits.length);
  renderActiveFilterChips();

  const summary = state.query.trim()
    ? `Found ${hits.length} matching document${hits.length === 1 ? '' : 's'} for “${state.query.trim()}”`
    : `Showing ${hits.length} document${hits.length === 1 ? '' : 's'} in corpus`;
  $('#results-summary').textContent = summary;

  if (hits.length === 0) {
    list.replaceChildren(
      el(
        'div',
        { className: 'empty-state' },
        el('strong', {}, 'No matching documents found.'),
        el('p', {}, 'Try fewer keywords, check spelling, or clear active category/format filters.')
      )
    );
    $('#results-pagination').hidden = true;
    return;
  }

  const visible = hits.slice(0, state.resultsShown);
  const cards = visible.map((hit, idx) => {
    const { doc, matchCount, snippets } = hit;
    const origLink = getOriginalFileUrl(doc);

    const badges = [
      el('span', { className: 'badge badge-ext' }, doc.ext),
      doc.docCode ? el('span', { className: 'badge badge-code' }, doc.docCode) : null,
      doc.revision ? el('span', { className: 'badge' }, doc.revision) : null,
      el('span', { className: 'badge' }, doc.category),
      doc.status === 'scanned' ? el('span', { className: 'badge badge-warn' }, 'Scanned PDF (metadata only)') : null,
      doc.status === 'archive-dedup' ? el('span', { className: 'badge' }, 'ZIP Archive (members indexed)') : null,
      doc.duplicateOf ? el('span', { className: 'badge' }, 'Exact Duplicate') : null,
      matchCount > 0 ? el('span', { className: 'badge badge-ok' }, `${matchCount} match${matchCount === 1 ? '' : 'es'}`) : null,
    ];

    const titleBtn = el(
      'button',
      {
        type: 'button',
        className: 'result-title-btn',
        onClick: () => openReader(doc, snippets[0]?.pageIndex ?? 0, state.query),
      },
      buildHighlightedFragment(doc.title, must)
    );

    const actions = el(
      'div',
      { className: 'result-actions' },
      el(
        'button',
        {
          type: 'button',
          className: 'btn btn-sm btn-primary',
          onClick: () => openReader(doc, snippets[0]?.pageIndex ?? 0, state.query),
        },
        'Inspect Text'
      ),
      origLink
        ? el(
            'a',
            {
              className: 'btn btn-sm btn-secondary',
              href: origLink.url,
              target: '_blank',
              rel: 'noopener noreferrer',
            },
            origLink.label
          )
        : null
    );

    const snippetNodes = [];
    if (snippets.length > 0) {
      for (const sn of snippets) {
        snippetNodes.push(
          el(
            'button',
            {
              type: 'button',
              className: 'snippet-item',
              onClick: () => openReader(doc, sn.pageIndex, state.query),
            },
            el('span', { className: 'snippet-page' }, sn.label),
            buildHighlightedFragment(sn.text, must)
          )
        );
      }
    } else if (doc.summary) {
      snippetNodes.push(
        el(
          'button',
          {
            type: 'button',
            className: 'snippet-item',
            onClick: () => openReader(doc, 0, ''),
          },
          el('span', { className: 'snippet-page' }, 'Preview'),
          document.createTextNode(doc.summary + (doc.summary.length >= 255 ? '…' : ''))
        )
      );
    }

    // Apply content-visibility: auto only below the initial fold (cards 6+)
    const cardClass = idx >= 6 ? 'result-card is-deferred' : 'result-card';
    return el(
      'article',
      { className: cardClass },
      el('div', { className: 'result-head' }, titleBtn, actions),
      el('div', { className: 'badge-row' }, ...badges),
      el(
        'div',
        { className: 'result-meta' },
        `${doc.relPath} · ${doc.pageCount} ${doc.ext === 'pptx' || doc.ext === 'ppt' ? 'slides' : doc.ext === 'xlsx' ? 'sheets' : 'pages'} · ${formatBytes(doc.sizeBytes)}`
      ),
      snippetNodes.length > 0 ? el('div', { className: 'snippet-list' }, ...snippetNodes) : null
    );
  });

  list.replaceChildren(...cards);

  const pag = $('#results-pagination');
  if (hits.length > state.resultsShown) {
    pag.hidden = false;
    $('#btn-load-more').textContent = `Show more results (${state.resultsShown} of ${hits.length} shown)`;
  } else {
    pag.hidden = true;
  }
}

function initCatalogControls() {
  const catSel = $('#catalog-category-select');
  catSel.replaceChildren(
    el('option', { value: '' }, 'All categories'),
    ...state.db.manifest.categories.map((c) => el('option', { value: c.key }, `${c.label} (${c.count})`))
  );

  const extSel = $('#catalog-ext-select');
  extSel.replaceChildren(
    el('option', { value: '' }, 'All formats'),
    ...Object.entries(state.db.manifest.extensions)
      .sort((a, b) => b[1] - a[1])
      .map(([ext, cnt]) => el('option', { value: ext }, `${ext.toUpperCase()} (${cnt})`))
  );
}

function getFilteredCatalogDocs() {
  const cat = $('#catalog-category-select').value;
  const ext = $('#catalog-ext-select').value;
  const q = $('#catalog-filter-input').value.trim().toLowerCase();
  return state.db.manifest.documents.filter((d) => {
    if (cat && d.categoryKey !== cat) return false;
    if (ext && d.ext !== ext) return false;
    if (q && !d._headerLower.includes(q)) return false;
    return true;
  });
}

function renderCatalogTable() {
  if (!state.db) return;
  const docs = getFilteredCatalogDocs();
  const tbody = $('#catalog-tbody');

  const rows = docs.map((doc) => {
    const origLink = getOriginalFileUrl(doc);
    const statusLabel =
      doc.status === 'ok'
        ? 'Indexed'
        : doc.status === 'scanned'
          ? 'Scanned PDF'
          : doc.status === 'duplicate'
            ? 'Duplicate'
            : doc.status === 'archive-dedup'
              ? 'ZIP Archive'
              : doc.status;

    return el(
      'tr',
      {},
      el(
        'th',
        { scope: 'row' },
        el(
          'button',
          {
            type: 'button',
            className: 'link-btn',
            style: 'text-align:left;font-weight:600;padding:0;',
            onClick: () => openReader(doc, 0, ''),
          },
          doc.title
        ),
        el('div', { className: 'muted-text', style: 'margin:0.15rem 0 0;font-size:0.74rem;font-family:var(--font-mono);' }, doc.relPath)
      ),
      el('td', { dataset: { label: 'Code/Rev' } }, [doc.docCode, doc.revision].filter(Boolean).join(' · ') || '—'),
      el('td', { dataset: { label: 'Category' } }, `${doc.category} / ${doc.subcategory}`),
      el('td', { dataset: { label: 'Type' } }, el('span', { className: 'badge badge-ext' }, doc.ext)),
      el('td', { dataset: { label: 'Pages' } }, String(doc.pageCount)),
      el('td', { dataset: { label: 'Size' } }, formatBytes(doc.sizeBytes)),
      el('td', { dataset: { label: 'Status' } }, statusLabel),
      el(
        'td',
        { dataset: { label: 'Actions' } },
        el(
          'div',
          { className: 'result-actions' },
          el('button', { type: 'button', className: 'btn btn-sm btn-secondary', onClick: () => openReader(doc, 0, '') }, 'Inspect'),
          origLink
            ? el('a', { className: 'btn btn-sm btn-secondary', href: origLink.url, target: '_blank', rel: 'noopener noreferrer' }, 'Open')
            : null
        )
      )
    );
  });

  tbody.replaceChildren(...rows);
}

/* -------------------- Structured RVM & Cost Spreadsheet Viewer -------------------- */

function initTablesControls() {
  const wbSel = $('#table-workbook-select');
  const tables = state.db.tables || [];
  if (tables.length === 0) {
    wbSel.replaceChildren(el('option', { value: '' }, 'No spreadsheets found'));
    $('#table-sheet-select').replaceChildren();
    $('#rvm-thead').replaceChildren();
    $('#rvm-tbody').replaceChildren();
    return;
  }

  wbSel.replaceChildren(
    ...tables.map((t, i) => {
      const totalRows = t.sheets.reduce((s, sh) => s + sh.rowCount, 0);
      return el('option', { value: String(i) }, `${t.title} (${totalRows.toLocaleString()} rows)`);
    })
  );
  populateSheetSelect();
}

function populateSheetSelect() {
  const tables = state.db?.tables || [];
  const wbIdx = Number($('#table-workbook-select').value || 0);
  const wb = tables[wbIdx];
  const shSel = $('#table-sheet-select');
  if (!wb) {
    shSel.replaceChildren();
    return;
  }
  shSel.replaceChildren(
    ...wb.sheets.map((sh, i) => el('option', { value: String(i) }, `${sh.name} (${sh.rowCount.toLocaleString()} rows)`))
  );
  state.rvmRowsShown = 150;
  renderRvmTable();
}

function getFilteredRvmSheet() {
  const tables = state.db?.tables || [];
  const wb = tables[Number($('#table-workbook-select').value || 0)];
  if (!wb) return null;
  const sheet = wb.sheets[Number($('#table-sheet-select').value || 0)];
  if (!sheet) return null;
  const q = $('#table-filter-input').value.trim().toLowerCase();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  const rows =
    terms.length === 0
      ? sheet.rows
      : sheet.rows.filter((r) => {
          const joined = r.join(' ').toLowerCase();
          return terms.every((t) => joined.includes(t));
        });
  return { wb, sheet, rows, terms };
}

function renderRvmTable() {
  const data = getFilteredRvmSheet();
  if (!data) return;
  const { sheet, rows, terms } = data;

  $('#table-row-count').textContent = `${rows.length.toLocaleString()} / ${sheet.rowCount.toLocaleString()} rows`;

  $('#rvm-thead').replaceChildren(
    el('tr', {}, ...sheet.headers.map((h) => el('th', { scope: 'col' }, h)))
  );

  const visible = rows.slice(0, state.rvmRowsShown);
  const bodyRows = visible.map((row) =>
    el(
      'tr',
      {},
      ...row.map((cell, ci) =>
        el(ci === 0 ? 'th' : 'td', ci === 0 ? { scope: 'row' } : {}, buildHighlightedFragment(cell, terms))
      )
    )
  );
  $('#rvm-tbody').replaceChildren(...bodyRows);

  const pag = $('#rvm-pagination');
  if (rows.length > state.rvmRowsShown) {
    pag.hidden = false;
    $('#btn-rvm-more').textContent = `Show more rows (${state.rvmRowsShown} of ${rows.length} shown)`;
  } else {
    pag.hidden = true;
  }
}

/* -------------------- Document Reader Modal -------------------- */

function openReader(doc, targetPageIndex = 0, initialSearch = '') {
  // If duplicate, resolve pages from the primary copy
  let pages = doc._pages;
  if ((!pages || pages.length === 0) && doc.duplicateOf) {
    const orig = state.db.manifest.documents.find((d) => d.id === doc.duplicateOf);
    if (orig) pages = orig._pages;
  }

  state.reader.doc = doc;
  state.reader.pages = pages || [];
  state.reader.findTerm = initialSearch.trim();
  state.reader.onlyMatches = false;

  $('#reader-title').textContent = doc.title;
  $('#reader-path').textContent = `${doc.relPath} · ${formatBytes(doc.sizeBytes)} · SHA-256: ${doc.sha256}`;
  $('#reader-badges').replaceChildren(
    ...[
      el('span', { className: 'badge badge-ext' }, doc.ext),
      doc.docCode ? el('span', { className: 'badge badge-code' }, doc.docCode) : null,
      doc.revision ? el('span', { className: 'badge' }, doc.revision) : null,
      el('span', { className: 'badge' }, doc.category),
      ...(doc.tags || []).slice(0, 5).map((t) => el('span', { className: 'badge' }, t)),
    ].filter(Boolean)
  );

  const origLink = getOriginalFileUrl(doc);
  const openBtn = $('#reader-open-original');
  if (origLink) {
    openBtn.href = origLink.url;
    openBtn.textContent = origLink.label;
    openBtn.hidden = false;
  } else {
    openBtn.hidden = true;
  }

  $('#reader-find-input').value = state.reader.findTerm;
  $('#reader-only-matches').checked = false;

  const pageSelect = $('#reader-page-select');
  pageSelect.replaceChildren(
    ...state.reader.pages.map((pg, idx) => el('option', { value: String(idx) }, pg.label))
  );
  if (targetPageIndex < state.reader.pages.length) {
    pageSelect.value = String(targetPageIndex);
  }

  renderReaderPages(targetPageIndex);
  const dialog = $('#reader-dialog');
  if (!dialog.open) dialog.showModal();
}

function renderReaderPages(scrollToIndex = null) {
  const body = $('#reader-body');
  const { doc, pages, findTerm, onlyMatches } = state.reader;
  const { must } = parseQuery(findTerm);

  if (!pages || pages.length === 0) {
    const msg =
      doc.status === 'scanned'
        ? 'This PDF appears to contain scanned images without an embedded text layer. Use "Open Original" to view the full pages.'
        : 'No extractable text was found in this file.';
    body.replaceChildren(el('div', { className: 'empty-state' }, el('p', {}, msg)));
    $('#reader-match-info').textContent = '';
    $('#reader-prev-match').disabled = true;
    $('#reader-next-match').disabled = true;
    return;
  }

  const blocks = [];
  for (let i = 0; i < pages.length; i++) {
    const pg = pages[i];
    const lower = pg.text.toLowerCase();
    const hasMatch = must.length > 0 && must.some((t) => lower.includes(t));
    if (onlyMatches && must.length > 0 && !hasMatch) continue;

    const copyBtn = el(
      'button',
      {
        type: 'button',
        className: 'link-btn',
        onClick: async (e) => {
          try {
            await navigator.clipboard.writeText(pg.text);
            const btn = e.currentTarget;
            btn.textContent = 'Copied!';
            setTimeout(() => (btn.textContent = 'Copy text'), 1400);
          } catch {
            // clipboard unavailable
          }
        },
      },
      'Copy text'
    );

    blocks.push(
      el(
        'section',
        {
          className: `page-block${scrollToIndex === i ? ' is-target' : ''}`,
          dataset: { pageIndex: String(i) },
        },
        el('div', { className: 'page-block-head' }, el('span', {}, pg.label), copyBtn),
        el('pre', { className: 'page-block-text' }, buildHighlightedFragment(pg.text, must))
      )
    );
  }

  if (blocks.length === 0) {
    body.replaceChildren(el('div', { className: 'empty-state' }, el('p', {}, 'No pages match your in-document search.')));
  } else {
    body.replaceChildren(...blocks);
  }

  state.reader.matchNodes = $$('#reader-body mark');
  state.reader.activeMatchIdx = state.reader.matchNodes.length > 0 ? 0 : -1;
  updateReaderMatchControls();

  if (scrollToIndex !== null) {
    const target = body.querySelector(`[data-page-index="${scrollToIndex}"]`);
    if (target) {
      requestAnimationFrame(() => target.scrollIntoView({ block: 'start' }));
    }
  }
}

function updateReaderMatchControls() {
  const count = state.reader.matchNodes.length;
  const idx = state.reader.activeMatchIdx;
  $('#reader-match-info').textContent = state.reader.findTerm ? `${count > 0 ? idx + 1 : 0} / ${count}` : '';
  $('#reader-prev-match').disabled = count === 0;
  $('#reader-next-match').disabled = count === 0;
}

function jumpReaderMatch(delta) {
  const nodes = state.reader.matchNodes;
  if (nodes.length === 0) return;
  state.reader.activeMatchIdx = (state.reader.activeMatchIdx + delta + nodes.length) % nodes.length;
  const node = nodes[state.reader.activeMatchIdx];
  node.scrollIntoView({ block: 'center', behavior: 'smooth' });
  updateReaderMatchControls();
}

/* -------------------- Tabs, Dialog Light-Dismiss Fallback, Theme -------------------- */

function initTabs() {
  const tabs = $$('.tablist [role="tab"]');
  const panels = [$('#panel-search'), $('#panel-catalog'), $('#panel-tables')];

  function activateTab(idx, focus = false) {
    tabs.forEach((tab, i) => {
      const selected = i === idx;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      panels[i].hidden = !selected;
    });
    if (focus) tabs[idx].focus();
  }

  tabs.forEach((tab, idx) => {
    tab.addEventListener('click', () => activateTab(idx));
    tab.addEventListener('keydown', (e) => {
      let next = idx;
      if (e.key === 'ArrowRight') next = (idx + 1) % tabs.length;
      else if (e.key === 'ArrowLeft') next = (idx - 1 + tabs.length) % tabs.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = tabs.length - 1;
      else return;
      e.preventDefault();
      activateTab(next, true);
    });
  });
}

function initDialogFallbacks() {
  // Mandatory fallback for browsers without native <dialog closedby="any"> (e.g. Safari)
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    for (const dialog of $$('dialog[closedby="any"]')) {
      dialog.addEventListener('click', (event) => {
        if (event.target !== dialog) return;
        const rect = dialog.getBoundingClientRect();
        const inside =
          rect.top <= event.clientY &&
          event.clientY <= rect.top + rect.height &&
          rect.left <= event.clientX &&
          event.clientX <= rect.left + rect.width;
        if (!inside) dialog.close();
      });
    }
  }

  for (const btn of $$('[data-close-dialog]')) {
    btn.addEventListener('click', () => {
      const dlg = document.getElementById(btn.dataset.closeDialog);
      if (dlg?.open) dlg.close();
    });
  }
}

function initThemeControls() {
  const meta = $('meta[name="color-scheme"]');
  const mq = window.matchMedia('(prefers-color-scheme: dark)');

  function updateSystemLabel() {
    const osState = mq.matches ? 'dark' : 'light';
    $('#theme-system-label').textContent = `System (Currently ${osState})`;
  }

  function syncRadios() {
    let saved = null;
    try {
      saved = localStorage.getItem(STORAGE_KEY_THEME);
    } catch {
      saved = null;
    }
    const val = saved === 'light' || saved === 'dark' ? saved : 'system';
    for (const r of $$('input[name="color-scheme"]')) {
      r.checked = r.value === val;
    }
  }

  function applyTheme(choice) {
    if (choice === 'light' || choice === 'dark') {
      meta.content = choice;
      try {
        localStorage.setItem(STORAGE_KEY_THEME, choice);
      } catch {}
    } else {
      meta.content = 'light dark';
      try {
        localStorage.removeItem(STORAGE_KEY_THEME);
      } catch {}
    }
  }

  for (const radio of $$('input[name="color-scheme"]')) {
    radio.addEventListener('change', (e) => applyTheme(e.target.value));
  }

  mq.addEventListener('change', updateSystemLabel);
  window.addEventListener('storage', (e) => {
    if (e.key === STORAGE_KEY_THEME) {
      meta.content = e.newValue === 'light' || e.newValue === 'dark' ? e.newValue : 'light dark';
      syncRadios();
    }
  });

  updateSystemLabel();
  syncRadios();
}

/* -------------------- Settings Modal Wiring -------------------- */

function syncSettingsUi() {
  const s = state.settings;
  const mode = s.sourceMode || 'local';
  $('#cfg-source-mode').value = mode;
  $('#cfg-apps-script-url').value = s.googleDrive?.appsScriptUrl || '';
  $('#cfg-gdrive-file-id').value = s.googleDrive?.databaseFileId || '';
  $('#cfg-gdrive-api-key').value = s.googleDrive?.apiKey || '';
  $('#cfg-custom-url').value = s.customUrl || '';
  $('#cfg-root-folder-url').value = s.googleDrive?.rootFolderUrl || '';
  toggleSettingsPanels(mode);
  const mapCount = Object.keys(state.driveFileMap || {}).length;
  $('#cache-info').textContent = `Active source: ${state.sourceLabel || 'Not loaded'} · Mapped Google Drive original links: ${mapCount}`;
}

function toggleSettingsPanels(mode) {
  $('#cfg-panel-apps-script').hidden = mode !== 'gdrive-apps-script';
  $('#cfg-panel-gdrive-api').hidden = mode !== 'gdrive-api';
  $('#cfg-panel-custom-url').hidden = mode !== 'custom-url';
}

/* -------------------- Main Startup & Events -------------------- */

async function loadAndRender(forceRefresh = false) {
  setStatusPill('loading', 'Loading database…');
  try {
    const { raw, sourceLabel } = await fetchDatabasePayload(forceRefresh);
    hydrateDatabase(raw, sourceLabel);
    hideBanner();
    setStatusPill('ready', `${sourceLabel} · ${state.db.manifest.stats.totalFiles} docs`);
    renderCorpusStats();
    renderFilterSidebar();
    initCatalogControls();
    initTablesControls();
    runSearch();
    renderCatalogTable();
    syncSettingsUi();
  } catch (err) {
    console.error(err);
    setStatusPill('error', 'Database not loaded');
    setBanner('Could not load database', err.message, true);
  }
}

async function handleManualDbFile(file) {
  if (!file) return;
  setBanner('Reading selected database file…', file.name);
  try {
    const buf = await file.arrayBuffer();
    const raw = await parseDatabaseBuffer(buf);
    hydrateDatabase(raw, `Manual File (${file.name})`);
    hideBanner();
    setStatusPill('ready', `Loaded ${file.name} · ${state.db.manifest.stats.totalFiles} docs`);
    renderCorpusStats();
    renderFilterSidebar();
    initCatalogControls();
    initTablesControls();
    runSearch();
    renderCatalogTable();
    syncSettingsUi();
    const dlg = $('#settings-dialog');
    if (dlg.open) dlg.close();
  } catch (err) {
    setBanner('Failed to read database file', err.message, true);
  }
}

function bindEvents() {
  let searchTimer = null;
  const searchInput = $('#search-input');

  const triggerSearch = () => {
    state.query = searchInput.value;
    $('#btn-clear-search').hidden = state.query.length === 0;
    runSearch();
  };

  searchInput.addEventListener('input', () => {
    $('#btn-clear-search').hidden = searchInput.value.length === 0;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(triggerSearch, 140);
  });

  $('#search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    clearTimeout(searchTimer);
    triggerSearch();
  });

  $('#btn-clear-search').addEventListener('click', () => {
    searchInput.value = '';
    triggerSearch();
    searchInput.focus();
  });

  for (const chip of $$('.quick-chips .chip')) {
    chip.addEventListener('click', () => {
      searchInput.value = chip.dataset.query || '';
      triggerSearch();
      $('#tab-search').click();
    });
  }

  // Keyboard shortcut: `/` focuses search
  window.addEventListener('keydown', (e) => {
    if (
      e.key === '/' &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      document.activeElement?.tagName !== 'INPUT' &&
      document.activeElement?.tagName !== 'TEXTAREA' &&
      !$('#reader-dialog').open &&
      !$('#settings-dialog').open
    ) {
      e.preventDefault();
      searchInput.focus();
      searchInput.select();
    }
  });

  $('#opt-hide-dups').addEventListener('change', (e) => {
    state.filters.hideDups = e.target.checked;
    runSearch();
  });
  $('#opt-title-only').addEventListener('change', (e) => {
    state.filters.titleOnly = e.target.checked;
    runSearch();
  });
  $('#sort-select').addEventListener('change', (e) => {
    state.filters.sort = e.target.value;
    runSearch();
  });
  $('#btn-reset-filters').addEventListener('click', () => {
    state.filters.categories.clear();
    state.filters.exts.clear();
    state.filters.tags.clear();
    state.filters.hideDups = true;
    state.filters.titleOnly = false;
    $('#opt-hide-dups').checked = true;
    $('#opt-title-only').checked = false;
    renderFilterSidebar();
    runSearch();
  });

  $('#btn-load-more').addEventListener('click', () => {
    state.resultsShown += 40;
    renderSearchResults();
  });

  // Catalog controls
  $('#catalog-category-select').addEventListener('change', renderCatalogTable);
  $('#catalog-ext-select').addEventListener('change', renderCatalogTable);
  $('#catalog-filter-input').addEventListener('input', renderCatalogTable);
  $('#btn-export-catalog').addEventListener('click', () => {
    const docs = getFilteredCatalogDocs();
    downloadCsv(
      'tas-document-catalog.csv',
      ['ID', 'Title', 'Doc Code', 'Revision', 'Category', 'Subcategory', 'Type', 'Pages', 'SizeBytes', 'Status', 'RelativePath'],
      docs.map((d) => [d.id, d.title, d.docCode, d.revision, d.category, d.subcategory, d.ext, d.pageCount, d.sizeBytes, d.status, d.relPath])
    );
  });

  // RVM / Excel tables controls
  $('#table-workbook-select').addEventListener('change', populateSheetSelect);
  $('#table-sheet-select').addEventListener('change', () => {
    state.rvmRowsShown = 150;
    renderRvmTable();
  });
  let tableTimer = null;
  $('#table-filter-input').addEventListener('input', () => {
    clearTimeout(tableTimer);
    tableTimer = setTimeout(() => {
      state.rvmRowsShown = 150;
      renderRvmTable();
    }, 120);
  });
  $('#btn-rvm-more').addEventListener('click', () => {
    state.rvmRowsShown += 200;
    renderRvmTable();
  });
  $('#btn-export-sheet').addEventListener('click', () => {
    const data = getFilteredRvmSheet();
    if (!data) return;
    const safeName = `${data.wb.title}-${data.sheet.name}`.replace(/[^\w\u4e00-\u9fff-]+/g, '_');
    downloadCsv(`${safeName}.csv`, data.sheet.headers, data.rows);
  });

  // Document reader controls
  let readerTimer = null;
  $('#reader-find-input').addEventListener('input', (e) => {
    clearTimeout(readerTimer);
    readerTimer = setTimeout(() => {
      state.reader.findTerm = e.target.value.trim();
      renderReaderPages();
    }, 150);
  });
  $('#reader-only-matches').addEventListener('change', (e) => {
    state.reader.onlyMatches = e.target.checked;
    renderReaderPages();
  });
  $('#reader-page-select').addEventListener('change', (e) => {
    const idx = Number(e.target.value);
    const target = $('#reader-body').querySelector(`[data-page-index="${idx}"]`);
    if (target) target.scrollIntoView({ block: 'start', behavior: 'smooth' });
  });
  $('#reader-prev-match').addEventListener('click', () => jumpReaderMatch(-1));
  $('#reader-next-match').addEventListener('click', () => jumpReaderMatch(1));

  // Settings modal
  $('#btn-open-settings').addEventListener('click', () => {
    syncSettingsUi();
    $('#settings-dialog').showModal();
  });
  $('#cfg-source-mode').addEventListener('change', (e) => toggleSettingsPanels(e.target.value));
  $('#settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const next = {
      ...state.settings,
      sourceMode: $('#cfg-source-mode').value,
      customUrl: $('#cfg-custom-url').value.trim(),
      googleDrive: {
        appsScriptUrl: $('#cfg-apps-script-url').value.trim(),
        databaseFileId: $('#cfg-gdrive-file-id').value.trim(),
        apiKey: $('#cfg-gdrive-api-key').value.trim(),
        rootFolderUrl: $('#cfg-root-folder-url').value.trim(),
      },
    };
    saveSettings(next);
    $('#settings-dialog').close();
    await loadAndRender(true);
  });
  $('#btn-force-sync').addEventListener('click', async () => {
    $('#settings-dialog').close();
    await loadAndRender(true);
  });
  $('#btn-clear-cache').addEventListener('click', async () => {
    await idbClear();
    syncSettingsUi();
    $('#cache-info').textContent = 'IndexedDB cache cleared.';
  });
  $('#btn-retry-load').addEventListener('click', () => loadAndRender(true));
  $('#btn-load-file-fallback').addEventListener('click', () => $('#hidden-db-picker').click());
  $('#hidden-db-picker').addEventListener('change', (e) => handleManualDbFile(e.target.files?.[0]));
  $('#input-load-db-file').addEventListener('change', (e) => handleManualDbFile(e.target.files?.[0]));
  $('#input-load-map-file').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const json = JSON.parse(await file.text());
      applyDriveFileMap(json.files || json);
      syncSettingsUi();
    } catch (err) {
      alert(`Invalid JSON file: ${err.message}`);
    }
  });
  $('#btn-export-config').addEventListener('click', async (e) => {
    const snippet = `window.TAS_CONFIG = ${JSON.stringify(state.settings, null, 2)};\n`;
    try {
      await navigator.clipboard.writeText(snippet);
      const btn = e.currentTarget;
      btn.textContent = 'Copied config.js!';
      setTimeout(() => (btn.textContent = 'Copy config.js Snippet'), 1600);
    } catch {
      prompt('Copy this into docs/config.js:', snippet);
    }
  });
}

async function init() {
  state.settings = loadSettings();
  if (state.settings.appTitle) $('#app-title').textContent = state.settings.appTitle;
  if (state.settings.appSubtitle) $('#app-subtitle').textContent = state.settings.appSubtitle;
  const driveFolderBtn = $('#btn-drive-folder');
  if (driveFolderBtn && state.settings.googleDrive?.rootFolderUrl) {
    driveFolderBtn.href = state.settings.googleDrive.rootFolderUrl;
  }

  initTabs();
  initDialogFallbacks();
  initThemeControls();
  bindEvents();
  await loadDriveFileMap();
  await loadAndRender(false);
}

init();
})();
