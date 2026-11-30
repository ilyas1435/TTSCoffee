SHELL := /bin/bash
.SHELLFLAGS := -euo pipefail -c

PNPM ?= $(shell if command -v corepack >/dev/null 2>&1; then printf 'corepack pnpm'; elif command -v pnpm >/dev/null 2>&1; then printf 'pnpm'; else printf 'corepack pnpm'; fi)
API_PORT ?= 8081
WEB_PORT ?= 8080

.PHONY: install update migrate-json run

install:
	@node -e 'const [major,minor]=process.versions.node.split(".").map(Number); if (major < 22 || (major === 22 && minor < 12)) { console.error("Node.js >=22.12 is required. Run: nvm install 24 && nvm use 24"); process.exit(1); }'
	@command -v pnpm >/dev/null || command -v corepack >/dev/null || { echo "Install Node.js 24 with nvm first."; exit 1; }
	if ! command -v ffmpeg >/dev/null || ! python3 -c 'import venv' >/dev/null 2>&1; then \
		sudo apt-get update && sudo apt-get install -y ffmpeg python3-venv; \
	fi
	$(PNPM) install --frozen-lockfile
	python3 -m venv .venv
	.venv/bin/python -m pip install --upgrade pip
	.venv/bin/python -m pip install -r requirements.txt
	@if [[ ! -f .env ]]; then cp .env.example .env; fi
	@if ! grep -q '^SESSION_SECRET=.' .env; then \
		secret=$$(python3 -c 'import secrets; print(secrets.token_hex(32))'); \
		if grep -q '^SESSION_SECRET=' .env; then \
			sed -i "s/^SESSION_SECRET=.*/SESSION_SECRET=$$secret/" .env; \
		else \
			printf '\nSESSION_SECRET=%s\n' "$$secret" >> .env; \
		fi; \
	fi

update:
	git pull --ff-only
	$(PNPM) install --frozen-lockfile
	python3 -m venv .venv
	.venv/bin/python -m pip install -r requirements.txt

migrate-json:
	@set -a; \
	inherited_database_url="$${DATABASE_URL:-}"; \
	[[ ! -f .env ]] || source .env; \
	DATABASE_URL="$${inherited_database_url:-$${DATABASE_URL:-}}"; export DATABASE_URL; \
	[[ -n "$${DATABASE_URL:-}" ]] || { echo "Set DATABASE_URL temporarily to import existing PostgreSQL data."; exit 1; }; \
	APP_STATE_FILE="$(CURDIR)/artifacts/api-server/data/app-state.json" \
		$(PNPM) --filter @workspace/scripts run migrate:json

run:
	@set -a; \
	inherited_session_secret="$${SESSION_SECRET:-}"; \
	[[ ! -f .env ]] || source .env; \
	SESSION_SECRET="$${inherited_session_secret:-$${SESSION_SECRET:-}}"; export SESSION_SECRET; \
	set +a; \
	export PATH="$(CURDIR)/.venv/bin:$$PATH"; \
	PORT=$(API_PORT) $(PNPM) --filter @workspace/api-server run dev & API_PID=$$!; \
	API_PROXY_TARGET="http://127.0.0.1:$(API_PORT)" PORT=$(WEB_PORT) BASE_PATH=/ \
		$(PNPM) --filter @workspace/kitabsawt run dev & WEB_PID=$$!; \
	trap 'kill $$API_PID $$WEB_PID 2>/dev/null || true' INT TERM EXIT; \
	wait -n $$API_PID $$WEB_PID
