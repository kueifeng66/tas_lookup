# TAS Knowledge Base — Static Query Website

A pure static HTML/CSS/JS full-text query website for all **145 Tower Automation System (TAS)** documents, linked directly to your public Google Drive **`TAS_DataBase`** folder ([Open in Google Drive](https://drive.google.com/drive/folders/1CETw6b997klBCvXdYQVE38KJFdtVdA6N)).

- **No local server or Node.js required:** Double-click `index.html` to launch the website directly in your browser.
- **Public GitHub Pages ready:** Push this folder to GitHub and enable GitHub Pages on `main` → `/ (root)`.
- **1-click automatic updates via GitHub Actions:** Upload new documents to `TAS_DataBase` on Google Drive, then run **Actions → Sync TAS_DataBase Index** on GitHub (or wait for the weekly Sunday sync).

---

## Project Structure

```text
├── index.html                           # Double-click to open locally, or serve via GitHub Pages
├── styles.css                           # Responsive light/dark styles
├── app.js                               # Client-side full-text search, reader & RVM table viewer
├── config.js                            # Static configuration (Google Drive folder & data source)
├── .nojekyll                            # GitHub Pages static marker
├── data/
│   ├── tas-database.json.gz             # Compressed full-text + RVM search index (used on GitHub Pages)
│   └── local-bundle.js                  # Offline bundle wrapper (used when double-clicking index.html)
├── .github/
│   ├── workflows/sync-drive.yml         # 1-click & weekly GitHub Actions indexer
│   └── scripts/sync-drive-index.mjs     # Incremental Drive API v3 -> data/ updater
└── google-drive/
    └── Code.gs                          # Optional Google Apps Script bridge
```

---

## 1. Publish Publicly on GitHub Pages

```powershell
git init
git add .
git commit -m "Publish TAS Knowledge Base static query website"
git branch -M main
git remote add origin https://github.com/<your-username>/<your-repo>.git
git push -u origin main
```

Then in your GitHub repository:
1. Go to **Settings → Pages**.
2. Set **Source** to **Deploy from a branch**, branch **`main`**, folder **`/ (root)`**, and click **Save**.
3. Your site will be live publicly at `https://<your-username>.github.io/<your-repo>/`.

---

## 2. One-Time Setup for Automatic Google Drive Sync (GitHub Actions)

To enable 1-click index updates whenever you upload new files to `TAS_DataBase`:

1. Create a free Google Drive API Key:
   - Go to [Google Cloud Console → APIs & Services](https://console.cloud.google.com/apis/library/drive.googleapis.com) and enable **Google Drive API**.
   - Go to **APIs & Services → Credentials → Create credentials → API key**.
   - Click the new key → **API restrictions** → Restrict key to **Google Drive API** → **Save**.
2. Add the key to GitHub Secrets:
   - In your GitHub repo, go to **Settings → Secrets and variables → Actions → New repository secret**.
   - Name: `GDRIVE_API_KEY`
   - Secret: paste your Google Drive API key.
3. Ensure workflow write permissions are enabled:
   - **Settings → Actions → General → Workflow permissions** → select **Read and write permissions** → **Save**.

### Adding New Documents Later
1. Upload new `.pdf`, `.pptx`, `.ppt`, `.docx`, `.doc`, or `.xlsx` files into your [TAS_DataBase](https://drive.google.com/drive/folders/1CETw6b997klBCvXdYQVE38KJFdtVdA6N) folder on Google Drive.
2. In GitHub, open **Actions → Sync TAS_DataBase Index → Run workflow** (or let the weekly Sunday schedule run automatically).
3. GitHub Actions downloads **only the new/changed files**, updates `data/tas-database.json.gz` & `data/local-bundle.js`, commits them back to `main`, and automatically republishes GitHub Pages.
