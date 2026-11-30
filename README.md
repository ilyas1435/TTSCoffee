```bash
git clone https://github.com/ilyas1435/TTSCoffee.git
cd TTSCoffee
nvm install 24
nvm use 24
make install
# Optional: set DATABASE_URL in .env to migrate old PostgreSQL data once.
# Run `make migrate-json` before starting the app.
make run
```

```bash
make update
```

The app stores data in `artifacts/api-server/data/app-state.json`; keep that file on persistent storage.
