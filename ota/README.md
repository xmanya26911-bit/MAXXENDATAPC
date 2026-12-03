# MAXXENDATA Vercel OTA Update Server

Serves your private GitHub Release APKs (`xmanya26911-bit/MAXXENDATA`) to your Android phone via `/api/latest` and `/api/download`, keeping your GitHub repo private and your `GITHUB_TOKEN` strictly on Vercel.

## 1. Deploy This Folder to Vercel
1. Push `D:\MAXXENDATA_Apps\OTA-Vercel` to a private GitHub repo (e.g. `maxxendata-ota`), or import it in Vercel.
2. In **Vercel Project → Settings → Environment Variables**, set:
   - `GITHUB_OWNER`: `xmanya26911-bit`
   - `GITHUB_REPO`: `MAXXENDATA`
   - `GITHUB_TOKEN`: Fine-grained GitHub PAT with **Contents: Read-only** on `MAXXENDATA`
   - `OTA_ACCESS_KEY` *(optional)*: Any shared secret you want to require in the Android app

## 2. Configure GitHub Actions Secrets on `MAXXENDATA`
Generate your permanent Android release keystore once on Windows (PowerShell):
```powershell
keytool -genkeypair -v -keystore my-upload-key.jks -alias upload -keyalg RSA -keysize 2048 -validity 10000
[Convert]::ToBase64String([IO.File]::ReadAllBytes("my-upload-key.jks")) | Set-Clipboard
```
In `xmanya26911-bit/MAXXENDATA` → **Settings → Secrets and variables → Actions**, add:
- `SIGNING_KEYSTORE_BASE64`: paste from clipboard
- `STORE_PASSWORD`: your keystore password
- `KEY_PASSWORD`: your key password

## 3. Workflow
Every time you push Android code changes to `main`:
1. GitHub Actions builds a signed `MAXXENDATA-v1.0.<run>.apk` + `release-meta.json` and publishes a GitHub Release.
2. Vercel `/api/latest` immediately serves the new version + `SHA-256`.
3. Your phone's **MAXXENDATA** app detects the update, verifies `SHA-256`, and opens Android's 1-tap updater.
