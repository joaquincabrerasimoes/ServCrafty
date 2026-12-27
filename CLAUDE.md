# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

ServCrafty is a self-hosted game-server panel. Each game server runs in its own Docker container. Supported games: Minecraft (Java and Bedrock), Terraria (vanilla, TShock, tModLoader) and any SteamCMD game described by a JSON "game definition". Backend: Node 22 + TypeScript (ESM) Fastify in `server/`, PostgreSQL, `dockerode`. Frontend: React 18 + Vite + Tailwind PWA in `web/` (i18n en + es). npm workspaces: `server`, `web`.

## Commands

```bash
npm install                          # both workspaces, from the repo root
npm run dev:server                   # API on :8080 (tsx watch, loads ../.env)
npm run dev:web                      # Vite on :5173, proxies /api and /ws to :8080
npm run build                        # web, then server
cd server && npm run typecheck       # tsc --noEmit
cd server && npm test                # all unit tests (tsx --test test/*.test.ts); no Docker or DB needed
cd server && npx tsx --test test/steamPlan.test.ts                      # one test file
cd server && npx tsx --test --test-name-pattern "offset" test/*.test.ts # tests by name
cd server && npx tsx scripts/validate-game.ts games/*.json              # validate built-in game definitions
cd web && npx tsc -b                 # web typecheck (there is no linter); `npx vite build` for a build
cd docker/steam && node --test       # tests of the SteamCMD executor (plain Node, zero dependencies)
cd server && npm run migrate         # apply migrations only
```

`.env` (copy `.env.example`) must point at a **dev** database (`serv_crafty_dev`), never production. There is no Docker daemon on the usual dev machine (Windows): container behaviour cannot be run locally, so it is covered by unit tests with injected dependencies. When smoke-testing the API start the server on a spare port and stop it afterwards.

## Architecture

**`SPEC.md` is the binding contract** (data model, REST/WebSocket API, per-feature sections such as "Other games: Terraria" and "SteamCMD games"). Update it when behaviour changes; implementation deviations are listed at its end.

**Multi-game model.** `servers.type` is the variant (`PAPER`, `TSHOCK`, `STEAMCMD`, ...); `servers.game` (`minecraft | terraria | steam`) is always derived by `gameOf(type)` in `server/src/lib/games.ts` and never trusted from the client. Per-game config lives in JSONB columns (`minecraft`, `terraria`, `steam`, `extra_ports`). Game differences are expressed as capability flags (`capsOf` in `web/src/lib/games.ts`, `capabilitiesOf` server-side); add behaviour behind those instead of `if (type === ...)` branches. A new server `type` needs a migration widening `servers_type_check`, and an entry in `validation.ts`, `web/src/api/types.ts` and the i18n `type.*` keys.

**Runtime (`server/src/services/runtime.ts`).** The central state machine for every container: start/stop/restart, log and stats streams, status transitions (`installing`/`starting`/`running`/`stopping`/`crashed`), crash auto-restart, auto-start at boot, `stopAllServers` for host shutdown. Container creation is per game: `services/docker.ts` (Minecraft, itzg images + RCON), `lib/terrariaContainer.ts`, `lib/steamContainer.ts`. Console is RCON (Java), `docker attach` stdin (Terraria, Steam) or `docker exec` inject (tModLoader).

**SteamCMD games.** Flow: a definition (`server/games/*.json` built-ins, custom ones in `game_definitions`; schema and validator in `lib/gameDefinition.ts`) + the server's `steam.vars` → `lib/steamPlan.ts` renders a **plan** (`$DATA_DIR/steam-plans/<id>.json`, mode 0600, mounted at `/servcrafty/plan.json`) → the dumb executor in `docker/steam/` (image `servcrafty-steamcmd`, with its own version: `docker/steam/package.json` = `STEAM_IMAGE_VERSION` in `lib/games.ts`, built by `.github/workflows/steam-image.yml` only when `docker/steam/` changes; bump both together) installs via SteamCMD, writes config files, downloads Workshop items and execs the game, printing `[servcrafty-steam] phase=/progress=/error=` marker lines that the runtime parses. Related: `routes/steam.ts` (Workshop, update, regenerate), `lib/steamWorkshop.ts`, `services/portAlloc.ts` + `steamPorts.ts` (several ports per server, mirror ports, offsets), `lib/a2s.ts` (query), `routes/webui.ts` + `lib/webuiProxy.ts` (token-scoped, sandboxed reverse proxy with WebSocket bridge for the games' own web admin pages). `docs/games.md` is the authoring guide for definitions.

**Left 4 Dead 2 (v0.5.0).** The definition has `profile: "l4d2"`, which adds the Maps, Controls and Plugins tabs (`routes/l4d2.ts`, `services/l4d2.ts`, `lib/l4d2/*`): campaigns are read from the game's VPK files (`lib/vpk.ts`, `lib/keyvalues.ts`), controls write validated commands to the stdin console (`runtime.captureCommand` reads `status`), and the plugin store (`lib/l4d2/pluginCatalog.ts` + `pluginInstall.ts`) downloads Metamod/SourceMod/L4DToolZ/etc. from fixed hosts. Legacy Workshop items need `workshop.legacyAs` (executor renames `*_legacy.bin` to `<id>.vpk`).

**Counter-Strike 1.6 (v0.7.1).** The definition has `profile: "cs16"`: Maps (installed maps, `mapcycle.txt` rotation, a map catalogue that is the panel's own search API in front of GameBanana, `lib/cs16/gamebanana.ts`; map archives are unpacked with `7z-wasm` through `lib/sevenZip.ts`, and `planMapInstall` in `lib/cs16/maps.ts` is the allowlist of what may be installed), Controls and Plugins tabs (`routes/cs16.ts`, `services/cs16.ts`, `lib/cs16/*`). GoldSrc has no Source RCON: console output is read from the log with an `echo` end marker (`captureCommand` option `then`). Metamod-R is enabled by the definition's `postInstall` patching `liblist.gam` at every start.

**Call of Duty 2 and 4 (v0.8.2).** Profiles `cod2` and `cod4` with `steam.source: "files"`: SteamCMD never runs, the user uploads the files of their own copy (Game files tab; never fetch or bundle them). Everything specific to a game (needed files, pinned CoD2x/CoD4x downloads with SHA-256) is data in `OWN_GAMES` (`lib/ownGames.ts`); `services/gameFiles.ts` installs the server program (`prepareOwnGame`) before the container is created.

**BlueMap (v0.4.0).** Optional per Java server (`servers.bluemap`, `lib/bluemap.ts` pure helpers, `services/bluemap.ts` DB provisioning + config files, `routes/bluemap.ts`). Each server gets a PostgreSQL schema and role `bluemap_<uuid>` in the panel's own database (needs CREATEROLE); itzg installs the mod/plugin via `MODRINTH_PROJECTS`; the map is viewed through the web UI proxy as built-in UI id `bluemap` (`routes/webui.ts`). The runtime calls `prepareBluemap` before creating a container and `deleteServer` drops the schema.

**Soulshale (v0.8.0).** Type `SOULSHALE`: a Minecraft Java server in Rust with its own image (`thoenehannes/soulshale`), so nothing of itzg applies. `lib/soulshale.ts` (pure: build tags, container spec, `SOULSHALE_*` env), `services/soulshale.ts` (build resolution, first-start files), `catalog/soulshale.ts` (Docker Hub tags). Its env vars override the config files at every start, so pass only what the panel owns that way. Settings live in `servers.soulshale` (`worldFormat`). Data is chowned to uid 10001 before each start.

**Complete backups (v0.8.2).** `services/backupManifest.ts` stores the server's configuration with each backup; the download route puts it in front of the archive as `servcrafty-backup.json` (`lib/backupArchive.ts`), and `services/restoreNew.ts` creates a server from a stored or uploaded one. A new per-server setting or table belongs in the manifest and in `restoreExtras`.

**Ports.** Host ports come from an admin-configured pool (`port_pool` setting); `servers.port` is the main port, other published ports are in `extra_ports`. Terraria maps the host port to container 7777.

**Auth and settings.** Cookie sessions or `Bearer scf_...` API keys with scopes and an optional server list (v0.6.0: `lib/apiScopes.ts` holds the scope catalogue and the route -> scope table; **every new route needs an entry in `ROUTE_RULES`**, a test enforces it; enforcement is the `onRequest` check in `auth/plugin.ts`), an MCP server at `POST /mcp` (`mcp/`, `routes/mcp.ts`: tools are API operations whose schemas come from `server/docs/openapi.json`, run through the REST API with the caller's key; new user-facing operations should be documented in openapi.json and, if useful, added to `mcp/tools.ts` and `docs/mcp.md`), the agent skill `server/docs/skill.md`, TOTP/passkeys, per-server sharing levels (viewer/operator/manager). The bootstrap admin and admins without 2FA are LAN-only once `lan_networks` is set (`lib/network.ts`, `services/lanOnly.ts`: Cloudflare headers or a socket outside the range mean "remote"). Runtime-editable settings live in the `settings` table (`services/settings.ts`: port pool, public URLs, CurseForge/Steam keys, host-wide caps in `globalLimits.ts`). `routes/internal.ts` is loopback-only (systemd shutdown hook).

**Deployment and self-update.** Docker image (bundled dockerd) or a Proxmox LXC install (`lxc/`). The LXC panel updates itself from GitHub releases (`services/updater.ts` + `lxc/apply-update.sh`, restarts only the panel; game containers keep running) and installs `servcrafty-graceful.service` at boot so a container shutdown stops game servers cleanly (`lib/gracefulUnit.ts`). `server/migrations/*.sql` run automatically at boot.

**Frontend.** TanStack Query for data, `useServerCtx()` from `pages/server/ServerLayout.tsx` for the current server on server pages, one websocket (`web/src/ws/`) for live logs/stats. All user-visible strings go through `t()`; `en.ts` and `es.ts` are type-checked for key parity, so every new key must be added to both.

## Conventions and gotchas

- Releases: `bash scripts/release.sh X.Y.Z` bumps versions, commits "Release vX.Y.Z" and tags; then push `main` and the tag. The tag triggers the GitHub Action (panel image, GitHub Release; the SteamCMD image only if its version is missing from the registry). The tag must equal `server/package.json`'s version.
- **Do not create a root `package-lock.json`.** It is deliberately absent; one generated on Windows lacks Linux optional packages (rollup) and breaks the Docker build. Be careful with `npm install <pkg>` run inside `server/` or `web/`: it can create it. Check `git status` after adding dependencies.
- Never put AI/Claude attribution (Co-Authored-By, "Generated with") in commits or PR text. Do not commit, tag, push or release until the owner asks.
- Repo files use LF (`.gitattributes`); on Windows the working copy may show CRLF warnings, which are harmless.
- Secrets never go into the repo: `.env` is gitignored, and the examples contain placeholders only.
- Game definitions and plans: user-supplied values are never interpolated into shell strings (launch is an argv array); secrets are never logged.
