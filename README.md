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

Open Cloud Shell Web Preview on port `8080`.

## Manage the app

```bash
ttscf update
ttscf status
ttscf logs
ttscf stop
```

`ttscf install` installs Node.js 24 when `nvm` is available, then syncs Node and Python dependencies and installs FFmpeg if needed. The app stores private state in `artifacts/api-server/data/app-state.json`; keep that file on persistent storage and do not commit it.

For a one-time import from the previous PostgreSQL setup, set `DATABASE_URL` in `.env` and run `make migrate-json` before starting.
