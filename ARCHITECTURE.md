# ClawCloud Architecture

Single-admin hosting platform that provisions isolated OpenClaw AI agents in Docker containers on a single VPS. No user signups, no billing, no multi-tenancy -- one admin manages everything through a web dashboard and REST API.

---

## System Overview

```
                          Internet
                             |
                         [ Caddy ]  (auto-TLS, wildcard certs)
                         /        \
         admin.domain.com          agent-{id}.domain.com
                |                           |
                |                    forward_auth ──> GET /api/gateway/validate
                |                    (HMAC cookie)         |
                |                           |          pass/fail
                |                           v
                └───> Express :9000    reverse_proxy ──> Docker container :{port}
                      (admin UI +           |
                       REST API)       OpenClaw agent
                                       (port 18789)
```

All external traffic enters through Caddy. The Express server on port 9000 is never directly exposed to the internet.

---

## Components

### 1. Express Server (`dashboard/server.js`)

Thin entry point. Binds to `0.0.0.0:9000`, mounts three route modules, initializes the in-memory cache from disk, and starts an idle cleanup timer.

**Startup sequence:**
1. Mount routes: provision, gateway, admin
2. Load `profiles.json` into memory (rebuild user indexes)
3. Start idle container cleanup interval (every 5 minutes)

**CORS:** Dynamic origin checking against `https://{domain}` and `https://www.{domain}`, read from `defaults.json` at request time.

**Idle cleanup:** Every 5 minutes, iterates all cached users. Any container running for more than 60 minutes (based on Docker `StartedAt` timestamp) gets deprovisioned. This is a blunt inactivity heuristic -- it uses container uptime, not actual request activity.

### 2. Authentication (`lib/auth.js`)

Two completely separate auth mechanisms:

**Admin Basic Auth** -- Protects the dashboard UI and all `/api/*` admin routes. Username is hardcoded to `admin`, password is read from `defaults.json`. Both username and password use timing-safe comparison to prevent timing attacks.

**Gateway HMAC Cookies** -- Protects per-user agent subdomains. The `gateway_session` cookie contains a base64url-encoded JSON payload (`{t: gatewayToken, e: expiryMs}`) followed by a `.` and a truncated HMAC-SHA256 signature. The HMAC key is `VPS_SHARED_SECRET` from the environment. Verification checks signature validity, expiry, and that the token maps to a real user.

These two mechanisms never interact. Admin auth gates provisioning/management. Gateway auth gates end-user access to agent UIs.

### 3. Cache Layer (`lib/cache.js`)

All user state lives in memory with two indexes:

| Index | Key | Purpose |
|---|---|---|
| `_gatewayTokenIndex` | `gateway_token` | Gateway cookie validation (O(1) lookup) |
| `_customerIdIndex` | `customer_id` | Admin operations (O(1) lookup) |

**Persistence:** Every mutation (`cacheUser`, `uncacheUser`) atomically writes all profiles to `/data/clawcloud/profiles.json` via write-to-tmp-then-rename. On startup, `loadProfilesFromDisk()` reads this file and rebuilds both indexes.

**Defaults:** Platform configuration (`defaults.json`) is lazily loaded and cached in memory. `invalidateDefaultsCache()` forces a re-read on the next access. `writeDefaults()` invalidates automatically.

**Constants defined here:**
- `BASE_DIR`: `/data/clawcloud`
- `PORT_START`: `18001` (first allocatable container port)
- `CADDYFILE`: `/etc/caddy/Caddyfile`

### 4. Docker Management (`lib/docker.js`)

All Docker and host commands use `spawnSync` with array arguments -- no shell interpolation, no injection surface.

**Container lifecycle:**
- `runContainer()` -- `docker run -d` with name, port mapping (`{hostPort}:18789`), volume mounts, restart policy
- `startContainer()`, `stopContainer()`, `restartContainerByName()` -- thin wrappers around `docker start/stop/restart`
- `removeContainer()` -- stops then removes (both swallow errors for idempotency)
- `getLogs()` -- `docker logs --tail N`
- `getContainerInfo()` -- `docker inspect` for status, startedAt, image
- `containerExists()` -- `docker ps -a` filtered by exact name

**System info:**
- `getMemoryInfo()` -- reads `/proc/meminfo` via `cat` spawned as subprocess
- `getDiskInfo()` -- runs `df -h /`
- `getRunningContainerCount()` -- `docker ps -q` line count

### 5. Caddy Reverse Proxy (`lib/caddy.js`)

Generates the entire Caddyfile from scratch on every call to `regenerateCaddy()`. No incremental updates.

**Generated blocks:**

1. **Admin block:** `admin.{domain}` reverse-proxies to `localhost:9000`

2. **Per-user blocks:** For each cached user with a `subdomain` and `container_port`:
   - `forward_auth` sends a subrequest to `/api/gateway/validate` (the gateway route)
   - On success, `reverse_proxy` forwards to `localhost:{container_port}`
   - Strips `X-Frame-Options`, sets `Content-Security-Policy` with `frame-ancestors` for the platform domain
   - Sets CORS headers for the platform domain

**Write strategy:** Atomic write (`.tmp` then `rename`), followed by `systemctl reload caddy`.

### 6. Provisioning (`routes/provision.js`)

**POST /api/provision** (admin auth required)

Core provisioning logic in `provisionCustomer()`:

1. **Create directory structure:**
   ```
   /data/clawcloud/customers/{customerId}/
   ├── openclaw.json                          # Agent runtime config (from template)
   ├── workspace/                             # Agent working directory
   └── agents/main/agent/
       └── auth-profiles.json                 # OpenRouter API key
   ```

2. **Render config from template:** Reads the selected `.json.template` file, replaces `{{PLACEHOLDER}}` tokens with JSON-escaped values (model, concurrency, gateway token, customer ID, domain, and any extra replacements like Slack tokens).

3. **Write auth-profiles.json:** Injects the platform's OpenRouter API key so each agent can make LLM calls without per-user key management.

4. **Fix ownership:** `chown -R 1000:1000` on the customer directory (matches the `node` user inside OpenClaw containers).

5. **Allocate port:** Scans all cached users' `container_port` values, picks the next unused port starting from `18001`.

6. **Start container:** `docker run -d` with the allocated port, volume mounts, and configured Docker image.

7. **Return metadata:** Container name, host port, subdomain (`agent-{customerId}`), Docker image.

**Device pairing auto-approval:** After provisioning, schedules 5 retries at staggered intervals (8s, 15s, 30s, 45s, 60s) to auto-approve any device pairing requests that appear in the container's `devices/pending.json`. This handles the race condition where the container takes variable time to boot and register its first device.

**Two provisioning paths:**
- **New customer** (no `existingCustomerId`): Generates an ID from `agentName` + random hex suffix. Uses `openclaw-web.json.template`.
- **Re-provision** (`existingCustomerId` provided): Archives the old directory, removes the old container, provisions fresh.

### 7. Admin Routes (`routes/admin.js`)

All routes are behind `requireAdmin` middleware (basic auth). Route table:

| Method | Path | Description |
|---|---|---|
| GET | `/api/health` | Memory, disk, running container count |
| GET | `/api/customers` | List all customers with container status |
| POST | `/api/customers` | Create customer (Slack-focused, uses `openclaw.json.template`) |
| DELETE | `/api/customers/:id` | Deprovision customer |
| POST | `/api/customers/:id/start` | Start container |
| POST | `/api/customers/:id/stop` | Stop container |
| POST | `/api/customers/:id/restart` | Restart container |
| GET | `/api/customers/:id/logs` | Container logs (1-1000 lines) |
| GET | `/api/customers/:id/config` | Read `openclaw.json` |
| PUT | `/api/customers/:id/config` | Write `openclaw.json` (validates JSON, 1MB max) |
| GET | `/api/customers/:id/subdomain` | Get subdomain and port |
| GET | `/api/settings` | Read `defaults.json` (API keys masked) |
| PUT | `/api/settings` | Update `defaults.json` (allowlisted fields only) |
| POST | `/api/caddy/regenerate` | Force Caddy config regeneration |

**Deprovisioning flow (`deprovisionUser`):**
1. Stop and remove the Docker container
2. Rename customer directory to `_archived_{id}_{timestamp}` (data preserved, not deleted)
3. Remove user from in-memory cache + persist to disk
4. Regenerate Caddyfile (removes the subdomain block)

**Path traversal protection:** `safeCustomerPath()` validates the customer ID against `/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/`, then resolves the full path and verifies it stays within `CUSTOMERS_DIR`.

### 8. Gateway Route (`routes/gateway.js`)

**ALL /api/gateway/validate**

Called by Caddy's `forward_auth` directive on every request to an agent subdomain. Validation chain:

1. Parse `gateway_session` cookie from request headers
2. Verify HMAC signature and expiry via `verifyGatewaySession()`
3. Look up the gateway token in the user index
4. Check that the `X-Forwarded-Host` matches the user's expected subdomain (`{subdomain}.{domain}`)
5. Return 200 (pass) or 401 (block)

This ensures that a valid cookie for user A cannot be used to access user B's subdomain.

### 9. Admin Frontend (`public/index.html`)

Single HTML file with inline JavaScript. No build step, no framework, no bundler.

**Stack:** Tailwind CSS (vendored `tailwind.min.css`), vanilla JS `fetch()` calls to the REST API.

**Sections:**
- **Top bar:** Live health stats (memory, disk, container count)
- **Customer table:** Status dot, customer ID, container name, model, created date, action buttons (start/stop/restart/logs/config/delete)
- **Settings panel:** Model, Docker image, concurrency limits, OpenRouter API key (masked, edit-to-reveal)

**Modals:** Provision new customer, view logs, edit config, confirm delete.

**Auto-refresh:** Health and customer list reload every 30 seconds.

All user-supplied strings are escaped via `escapeHtml()` (creates a text node, reads innerHTML) before insertion into the DOM. Customer IDs in `onclick` attributes are quote-escaped.

### 10. Config Templates (`templates/`)

Two templates for different agent types:

**`openclaw.json.template`** -- Slack-focused agent:
- Slack channel enabled with `appToken` and `botToken`
- Slack plugin enabled
- Gateway on port 18789, token auth, LAN-bound

**`openclaw-web.json.template`** -- Web/WhatsApp-focused agent:
- WhatsApp channel with open DM policy
- No plugins
- Gateway on port 18789, token auth, LAN-bound

**Shared template structure:**
- OpenRouter auth profile
- Model, concurrency, workspace paths
- Session memory and command logger hooks
- Gateway config with trusted Docker bridge proxies (`172.17.0.0/16`)
- Control UI with allowed origins for the platform domain

Placeholders: `{{MODEL}}`, `{{MAX_CONCURRENT}}`, `{{SUBAGENT_MAX_CONCURRENT}}`, `{{GATEWAY_TOKEN}}`, `{{CUSTOMER_ID}}`, `{{DOMAIN}}`, `{{APP_TOKEN}}`, `{{BOT_TOKEN}}`

### 11. Deploy Script (`deploy.sh`)

Runs from a local Mac, deploys to the VPS via SSH/rsync.

**Steps:**
1. Create base directories on VPS (`/data/clawcloud/templates`, `/data/clawcloud/customers`, `/data/clawcloud/dashboard`)
2. Rsync templates (but NOT `defaults.json` -- the VPS copy has real API keys)
3. Rsync dashboard code (with `--delete`, excluding `node_modules`)
4. Pull the OpenClaw Docker image on VPS
5. `npm install --production` on VPS
6. Write `VPS_SHARED_SECRET` to `/data/clawcloud/.env` with `chmod 600`
7. Create/update systemd service (`clawcloud-dashboard.service`), reload, enable, restart

**Required env vars:** `VPS_HOST` (e.g. `root@1.2.3.4`), `VPS_SHARED_SECRET` (for HMAC cookie signing). Optional: `VPS_KEY` (SSH key path, defaults to `~/.ssh/clawcloud_vps`).

---

## Data Flow

### Provisioning a New Agent

```
Admin Dashboard                Express Server              VPS Filesystem           Docker
     |                              |                           |                      |
     |-- POST /api/provision ------>|                           |                      |
     |                              |-- mkdir customer dir ---->|                      |
     |                              |-- render template ------->|  openclaw.json       |
     |                              |-- write auth-profiles --->|  auth-profiles.json  |
     |                              |-- chown 1000:1000 ------->|                      |
     |                              |-- allocate port           |                      |
     |                              |-- docker run ------------>|--------------------->|
     |                              |-- cache user + persist -->|  profiles.json       |
     |                              |-- regenerate Caddyfile -->|  /etc/caddy/Caddyfile|
     |                              |-- schedule auto-approve   |                      |
     |<---- { customerId, ... } ----|                           |                      |
```

### End User Accessing an Agent Web UI

```
Browser                     Caddy                    Express :9000              Docker Container
   |                          |                           |                          |
   |-- GET agent-x.domain --> |                           |                          |
   |                          |-- forward_auth ---------->|                          |
   |                          |   GET /api/gateway/validate                          |
   |                          |   (with gateway_session   |                          |
   |                          |    cookie forwarded)      |                          |
   |                          |                           |-- verify HMAC            |
   |                          |                           |-- lookup token           |
   |                          |                           |-- check subdomain        |
   |                          |<-- 200 OK ----------------|                          |
   |                          |                                                      |
   |                          |-- reverse_proxy localhost:{port} ------------------->|
   |<-- response -------------|<----------------------------------------------------|
```

### Idle Container Cleanup

```
Every 5 min:
  for each cached user:
    docker inspect container -> get startedAt
    if (now - startedAt) > 60 min:
      deprovision(customerId)
        -> docker stop + rm
        -> archive customer dir
        -> uncache user
        -> regenerate Caddy
```

---

## VPS Filesystem Layout

```
/data/clawcloud/
├── defaults.json                    # Platform config (domain, model, API keys, admin password)
├── profiles.json                    # All user profiles (auto-persisted from memory)
├── .env                             # VPS_SHARED_SECRET for HMAC cookie signing
├── templates/
│   ├── openclaw.json.template       # Slack agent config template
│   └── openclaw-web.json.template   # Web/WhatsApp agent config template
├── customers/
│   ├── {customerId}/
│   │   ├── openclaw.json            # Runtime agent config
│   │   ├── workspace/               # Agent working directory (mounted into container)
│   │   └── agents/main/agent/
│   │       └── auth-profiles.json   # OpenRouter API key for this agent
│   └── _archived_{id}_{timestamp}/  # Deprovisioned customer data (preserved)
└── dashboard/
    ├── server.js                    # Express entry point
    ├── package.json                 # Single dependency: express@4
    ├── lib/
    │   ├── auth.js                  # Admin basic auth + gateway HMAC verification
    │   ├── cache.js                 # In-memory indexes + JSON file persistence
    │   ├── caddy.js                 # Caddyfile generation + reload
    │   └── docker.js                # Docker CLI wrappers (spawnSync, no shell)
    ├── routes/
    │   ├── admin.js                 # Customer CRUD, container control, settings
    │   ├── gateway.js               # forward_auth validation endpoint
    │   └── provision.js             # Agent provisioning logic
    └── public/
        ├── index.html               # Admin dashboard (Tailwind + vanilla JS)
        └── tailwind.min.css         # Vendored Tailwind CSS
```

---

## Container Model

Each agent runs in a Docker container with:

| Property | Value |
|---|---|
| Name | `clawcloud-{customerId}` |
| Host port | Dynamically allocated starting from `18001` |
| Container port | `18789` (fixed, OpenClaw gateway default) |
| Restart policy | `unless-stopped` |
| Volume: config | `{customerDir}` -> `/home/node/.openclaw` |
| Volume: workspace | `{customerDir}/workspace` -> `/home/node/.openclaw/workspace` |
| User inside container | `1000:1000` (`node`) |
| Image | Configurable via `defaults.json`, default `ghcr.io/openclaw/openclaw:latest` |

Containers are isolated from each other. They share the host network only through their individually mapped ports. No container-to-container networking is configured.

---

## Security Model

**Trust boundary:** The VPS. Anyone with SSH access has full control. The admin password, API keys, and gateway tokens all live on the filesystem.

**Admin auth:** HTTP Basic Auth over TLS (Caddy handles TLS). Password stored in plaintext in `defaults.json`. Timing-safe comparison prevents timing attacks on both username and password.

**Gateway auth:** HMAC-SHA256 cookies signed with `VPS_SHARED_SECRET`. The cookie carries the gateway token and an expiry timestamp. Validation checks the HMAC, expiry, token existence, and subdomain match (prevents token reuse across subdomains).

**Input validation:**
- Customer IDs validated against `/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/`
- Path traversal prevented by `safeCustomerPath()` (resolves path, checks it stays within `CUSTOMERS_DIR`)
- All Docker commands use `spawnSync` with array args (no shell interpolation)
- Config writes validated as JSON and capped at 1MB
- API key display masked in settings responses
- HTML output escaped via `escapeHtml()` in the frontend

**What's NOT protected:**
- No rate limiting on any endpoint
- No CSRF protection (relies on CORS + basic auth)
- No audit logging beyond console.log
- Admin password stored in plaintext on disk
- `VPS_SHARED_SECRET` must be set as env var; if missing, all gateway cookies fail closed (return null, which correctly denies access)

---

## Dependencies

The entire backend has a single npm dependency: `express@4`. Everything else uses Node.js built-ins:

| Need | Solution |
|---|---|
| HTTP server | Express |
| HMAC signing | `crypto.createHmac` |
| Timing-safe comparison | `crypto.timingSafeEqual` |
| Random tokens | `crypto.randomBytes`, `crypto.randomUUID` |
| Docker CLI | `child_process.spawnSync` |
| File I/O | `fs` (sync reads/writes) |
| Path safety | `path.resolve` + prefix check |

No database. No Redis. No message queue. State is JSON files on disk and in-memory Maps.

---

## Key Design Decisions

**JSON files instead of a database.** With admin-only provisioning the user count stays small. A JSON file is simpler to operate, back up, and debug than any database. The in-memory Maps provide O(1) lookups; the file is the durable source of truth with atomic writes.

**Full Caddyfile regeneration on every change.** Rather than patching individual blocks, the entire Caddyfile is rewritten from the current cache state. This avoids drift between cache and config, at the cost of a brief Caddy reload on every provision/deprovision.

**Cookie-based gateway auth instead of URL tokens.** URL tokens leak in browser history, referrer headers, and server logs. HMAC cookies are httpOnly, secure, and validated server-side before any request reaches a container.

**Single npm dependency.** HMAC, random bytes, and all crypto done with Node built-ins. One dependency means minimal supply chain surface.

**Archive on deprovision, never delete.** Customer directories are renamed to `_archived_{id}_{timestamp}` rather than removed. Data can always be recovered.

**Staggered device auto-approval.** Five attempts at 8s, 15s, 30s, 45s, 60s post-provision handle the variable container boot time. A single attempt would miss devices that register after the initial check.
