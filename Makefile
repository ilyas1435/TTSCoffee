SHELL := /bin/bash
.SHELLFLAGS := -euo pipefail -c

PNPM := corepack pnpm
API_PORT ?= 8081
WEB_PORT ?= 8080

.PHONY: install update db-push run

install:
	@node -e 'const [major,minor]=process.versions.node.split(".").map(Number); if (major < 22 || (major === 22 && minor < 12)) { console.error("Node.js >=22.12 is required. Run: nvm install 24 && nvm use 24"); process.exit(1); }'
	@command -v corepack >/dev/null || { echo "Install Node.js 24 with nvm first."; exit 1; }
	@tesseract_langs="$$(tesseract --list-langs 2>/dev/null || true)"; \
	if ! command -v ffmpeg >/dev/null || ! command -v pdftotext >/dev/null || \
		! command -v tesseract >/dev/null || ! python3 -c 'import venv' >/dev/null 2>&1 || \
		! grep -qx 'ara' <<< "$$tesseract_langs" || ! grep -qx 'eng' <<< "$$tesseract_langs"; then \
		sudo apt-get update && sudo apt-get install -y ffmpeg poppler-utils python3-venv tesseract-ocr tesseract-ocr-ara tesseract-ocr-eng; \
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

db-push:
	@set -a; source .env; set +a; \
	[[ -n "$${DATABASE_URL:-}" ]] || { echo "Set DATABASE_URL in .env first."; exit 1; }; \
	$(PNPM) --filter @workspace/db run push

run:
	@[[ -f .env ]] || { echo "Run 'make install' and set DATABASE_URL in .env first."; exit 1; }
	@set -a; source .env; set +a; \
	[[ -n "$${DATABASE_URL:-}" ]] || { echo "Set DATABASE_URL in .env first."; exit 1; }; \
	export PATH="$(CURDIR)/.venv/bin:$$PATH"; \
	PORT=$(API_PORT) $(PNPM) --filter @workspace/api-server run dev & API_PID=$$!; \
	API_PROXY_TARGET="http://127.0.0.1:$(API_PORT)" PORT=$(WEB_PORT) BASE_PATH=/ \
		$(PNPM) --filter @workspace/kitabsawt run dev & WEB_PID=$$!; \
	trap 'kill $$API_PID $$WEB_PID 2>/dev/null || true' INT TERM EXIT; \
	wait -n $$API_PID $$WEB_PID
