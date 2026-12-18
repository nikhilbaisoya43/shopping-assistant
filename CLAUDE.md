# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## AI Agent Rules

These rules are mandatory. Follow them in every session without exception.

- Read `MISTAKES.md` at the start of every conversation before doing anything
- Before suggesting a fix, check `MISTAKES.md` to avoid repeating failed solutions
- Provide only what is explicitly asked — no assumptions or unsolicited suggestions
- Keep responses under 20 words when searching or discussing; full explanations allowed when writing code
- Never explain what you are about to do — just do it
- Never summarize what you just did
- Never repeat the user's request back to them
- When you hit an error or blocker, STOP immediately and ask — do not retry or try alternatives
- Before implementing any non-trivial change, briefly state your understanding
- When a mistake is made, log it in `MISTAKES.md`
- ALWAYS use `--env local` for local dev migrations
- NEVER run `npx sequelize-cli db:migrate` without `--env local` (defaults to AWS staging)
- NEVER touch production/staging unless user explicitly says so
- Always use `/api` prefix for all fetch calls in frontend
- Always unwrap API response: `const data = json.data || json`
- Always send `body: '{}'` for empty POST requests
- Frontend must NOT contain hardcoded business/behavior logic
- Backend controls UI conditionally via `actions` and `frontend_hooks` objects

## Commands

- `./dev.sh` — start redis + mongodb (brew services run), create DBs, run setup, start server, print URL
- `./dev.sh test` — offline smoke test vs fake LLM stub (tests/fakeLlm.js), test DBs only
- `./dev.sh status` / `./dev.sh stop` — status / stop server + redis + mongodb (never postgres)
- `ollama pull all-minilm && ollama pull qwen2.5:1.5b` — models (never run the real LLM from tests)
