# TTS Coffee

Convert Arabic and English text into audio with Edge TTS. Set MP3 quality, follow conversion progress, and download completed audio files or ZIPs.

## Google Cloud Shell

```bash
git clone https://github.com/ilyas1435/TTSCoffee.git
cd TTSCoffee
./ttscf install
source ~/.bashrc
ttscf version
ttscf start
```

`ttscf start` prints your clickable Cloud Shell HTTPS preview URL. The preview is private to your Google account. The command builds the production UI and serves it directly from the API process, so no Vite dev server is needed at runtime.

## Manage the app

```bash
ttscf update
ttscf status
ttscf url
ttscf logs
ttscf stop
```

`ttscf install` installs Node.js 24 when `nvm` is available, the app's Node/Python dependencies, and FFmpeg if needed. Normal installation skips design-sandbox and API-code-generation tools. No PostgreSQL, Tesseract, or Poppler is needed or installed.

Storage is local JSON: `artifacts/api-server/data/app-state.json`. Keep the data directory on persistent storage; never commit it. Outside Cloud Shell, `ttscf url` prints a localhost URL.
