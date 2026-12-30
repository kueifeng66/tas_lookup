/**
 * TAS Query Website — Static Configuration
 *
 * Works identically when:
 *  1. Double-clicking `index.html` directly (file://)
 *  2. Published publicly on GitHub Pages (root `/` on `main` branch)
 *
 * All 145 original source documents (PDF / PPTX / PPT / DOC / XLSX / ZIP)
 * open directly from your Google Drive `TAS_DataBase` folder.
 */
window.TAS_CONFIG = {
  appTitle: 'TAS Knowledge Base',
  appSubtitle: '塔台自動化系統技術文件查詢平台 · Tower Automation System Documentation',

  /**
   * Database index source mode:
   *  - 'local'              : Uses `./data/tas-database.json.gz` on GitHub Pages (and `./data/local-bundle.js`
   *                           when double-clicking `index.html`), while every document links to Google Drive.
   *  - 'gdrive-apps-script' : Fetch the search index from your deployed Google Apps Script Web App (`google-drive/Code.gs`).
   *  - 'gdrive-api'         : Fetch the search index via Google Drive API v3 (`files/{id}?alt=media&key={key}`).
   *  - 'custom-url'         : Fetch a `.json.gz` or `.json` database from any CORS-enabled HTTPS URL.
   */
  sourceMode: 'local',

  local: {
    databaseUrl: './data/tas-database.json.gz',
    driveFileMapUrl: '',
  },

  googleDrive: {
    rootFolderId: '1CETw6b997klBCvXdYQVE38KJFdtVdA6N',
    rootFolderUrl: 'https://drive.google.com/drive/folders/1CETw6b997klBCvXdYQVE38KJFdtVdA6N',

    // Optional: if you also move `tas-database.json.gz` into Google Drive via Apps Script:
    appsScriptUrl: '',

    // Optional: if you fetch `tas-database.json.gz` via Google Drive API v3:
    databaseFileId: '',
    apiKey: '',
  },

  customUrl: '',

  // Cache remote Google Drive databases in IndexedDB for instant repeat visits
  enableCache: true,
};
