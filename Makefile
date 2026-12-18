SHELL := /bin/bash
.SHELLFLAGS := -euo pipefail -c

PNPM ?= $(shell if command -v corepack >/dev/null 2>&1; then printf 'corepack pnpm'; elif command -v pnpm >/dev/null 2>&1; then printf 'pnpm'; else printf 'corepack pnpm'; fi)
API_PORT ?= 8081
WEB_PORT ?= 8080
BASE_PATH ?= /tts/
APP_PACKAGES := --filter @workspace/api-server... --filter @workspace/kitabsawt...

.PHONY: install update run venv

venv:
	@if command -v uv >/dev/null 2>&1; then \
		uv venv --clear --python 3.13 --seed .venv || uv venv --clear --python ">=3.11" --seed .venv; \
	else \
		python_bin=""; \
		for candidate in python3.13 python3.12 python3.11 python3; do \
			if command -v "$$candidate" >/dev/null 2>&1 && \
				"$$candidate" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3,11) else 1)' 2>/dev/null; then \
				python_bin="$$candidate"; break; \
			fi; \
		done; \
		if [[ -z "$$python_bin" ]]; then echo "Python >=3.11 is required (install uv or python3.11+)." >&2; exit 1; fi; \
		"$$python_bin" -m venv --clear .venv; \
	fi
	.venv/bin/python -m pip install -r requirements.txt

install:
	@node -e 'const [major,minor]=process.versions.node.split(".").map(Number); if (major < 22 || (major === 22 && minor < 12)) { console.error("Node.js >=22.12 is required. Run: nvm install 24 && nvm use 24"); process.exit(1); }'
	@command -v pnpm >/dev/null || command -v corepack >/dev/null || { echo "Install Node.js 24 with nvm first."; exit 1; }
	if ! command -v ffmpeg >/dev/null || ! python3 -c 'import venv' >/dev/null 2>&1; then \
		sudo apt-get update && sudo apt-get install -y ffmpeg python3-venv; \
	fi
	$(PNPM) $(APP_PACKAGES) install --frozen-lockfile
	$(MAKE) venv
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
	$(PNPM) $(APP_PACKAGES) install --frozen-lockfile
	$(MAKE) venv

run:
	@set -a; \
	inherited_session_secret="$${SESSION_SECRET:-}"; \
	[[ ! -f .env ]] || source .env; \
	SESSION_SECRET="$${inherited_session_secret:-$${SESSION_SECRET:-}}"; export SESSION_SECRET; \
	set +a; \
	export PATH="$(CURDIR)/.venv/bin:$$PATH"; \
	WEB_PORT="$(WEB_PORT)" ./ttscf url; \
	BASE_PATH="$(BASE_PATH)" $(PNPM) --filter @workspace/kitabsawt run build; \
	PORT=$(API_PORT) WEB_PORT=$(WEB_PORT) BASE_PATH="$(BASE_PATH)" \
		$(PNPM) --filter @workspace/api-server run dev & API_PID=$$!; \
	trap 'kill $$API_PID 2>/dev/null || true' INT TERM EXIT; \
	wait -n $$API_PID
