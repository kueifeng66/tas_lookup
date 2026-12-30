/**
 * TAS Query Website — Google Drive Database Bridge (Google Apps Script)
 *
 * How to deploy (free, no Google Cloud API key required):
 * 1. Upload `docs/data/tas-database.json.gz` (and optionally your source folders)
 *    to a folder in your Google Drive.
 * 2. Copy the Database File ID (from its Drive share URL: /file/d/<FILE_ID>/view)
 *    and optionally the Root Folder ID (from /drive/folders/<FOLDER_ID>).
 * 3. Go to https://script.google.com → New Project → Paste this file.
 * 4. Fill in DB_FILE_ID (and optional SOURCE_FOLDER_ID) below.
 * 5. Click Deploy → New deployment → Web app:
 *      - Execute as: Me
 *      - Who has access: Anyone (or Anyone within your organization)
 * 6. Copy the Web App URL (https://script.google.com/macros/s/.../exec)
 *    into `docs/config.js` → `googleDrive.appsScriptUrl` (or paste it in the
 *    website's Data Source Settings dialog).
 */

const DB_FILE_ID = 'PASTE_YOUR_TAS_DATABASE_JSON_GZ_FILE_ID_HERE';
const SOURCE_FOLDER_ID = '1CETw6b997klBCvXdYQVE38KJFdtVdA6N'; // TAS_DataBase Google Drive folder ID

function doGet(e) {
  const action = (e && e.parameter && e.parameter.action) || 'db';

  if (action === 'filemap') {
    return jsonResponse(buildDriveFileMap());
  }

  // Default: return base64-encoded tas-database.json.gz (CORS-safe via Apps Script redirect)
  const file = DriveApp.getFileById(DB_FILE_ID);
  const bytes = file.getBlob().getBytes();
  const payload = {
    name: file.getName(),
    updatedAt: file.getLastUpdated().toISOString(),
    sizeBytes: file.getSize(),
    encoding: 'gzip+base64',
    data: Utilities.base64Encode(bytes),
  };
  return jsonResponse(payload);
}

/**
 * Recursively scans SOURCE_FOLDER_ID and maps each relative path
 * (e.g. "Flight_Plan/ATMAS_E-Feed_Point-to-Point_ICD_RevF.pdf")
 * to its Google Drive File ID so the website can link directly to Drive originals.
 */
function buildDriveFileMap() {
  if (!SOURCE_FOLDER_ID) {
    return { files: {}, note: 'SOURCE_FOLDER_ID not configured.' };
  }
  const files = {};
  const root = DriveApp.getFolderById(SOURCE_FOLDER_ID);

  function walk(folder, prefix) {
    const fileIt = folder.getFiles();
    while (fileIt.hasNext()) {
      const f = fileIt.next();
      const relPath = prefix ? prefix + '/' + f.getName() : f.getName();
      files[relPath] = f.getId();
    }
    const subIt = folder.getFolders();
    while (subIt.hasNext()) {
      const sub = subIt.next();
      const nextPrefix = prefix ? prefix + '/' + sub.getName() : sub.getName();
      walk(sub, nextPrefix);
    }
  }

  walk(root, '');
  return { generatedAt: new Date().toISOString(), count: Object.keys(files).length, files: files };
}

function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON
  );
}
