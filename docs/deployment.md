# Deploying a BloodScript Server

A BloodScript server compiles to a single native executable. It speaks plain HTTP/1.1 on `127.0.0.1` and is designed to sit behind a TLS-terminating reverse proxy.

```powershell
bloodscript build examples/server/journal/server.bloodscript --target server -o journal.exe
$env:PORT = "8080"; $env:WORKERS = "16"; $env:SHUTDOWN_TOKEN = "<random secret>"
.\journal.exe               # run from the project directory (static dirs, journal.db and uploads/ are relative to it)
```

Servers that use `dbOpen(...)` need Blood's `sql` + `sql.sqlite` packages at **build** time only: `bloodscript build`/`serve` generate a manifest with those dependencies and run `blood pkg lock` automatically (first build fetches them; later builds use the local Blood package cache). The resulting executable is self-contained.

## Runtime settings

All environment variables are read once at startup:

| Environment variable | Meaning | Default |
| --- | --- | --- |
| `PORT` | Listening port (overrides `listen(port)` in the source) | value from `listen(...)`, else `8080` |
| `WORKERS` | Worker threads serving connections (1–64) | `16` |
| `IDLE_TIMEOUT_MS` | Keep-alive idle timeout per connection (poll slices of 100 ms) | `5000` |
| `READ_TIMEOUT_MS` | Total budget to receive one request head + body (slowloris protection) | `10000` |
| `MAX_BODY_BYTES` | Request body limit; larger requests get `413 Payload Too Large` (uploads share this limit) | `1048576` (1 MiB) |
| `LOG_REQUESTS` | `1`/`true`/`yes`/`on` → one `[bs] <METHOD> <path> <status> <ms>ms` line per request on stdout | off |
| `SHUTDOWN_TOKEN` | Enables `POST /__shutdown` (header `X-Shutdown-Token: <token>`) for graceful drain | disabled (`404`) |
| `SESSION_TTL_SECONDS` | Sliding session lifetime | `86400` (24 h) |
| any other variable | Read by handlers via `env("NAME")` from the startup snapshot | — |

The server listens on `127.0.0.1` only. Put a reverse proxy on the same host (or use an SSH tunnel / WireGuard) to expose it. Handler-side `env()` is a snapshot: change a variable and restart the process.

## What to deploy

- the compiled server executable;
- `static()` directories (e.g. `public/`) — read at request time, relative to the working directory;
- data the program reads/writes by relative path: SQLite database files (`journal.db`, plus `journal.db-wal` / `journal.db-shm` while running), text files (`notes.txt`), upload directories (`uploads/` — create it before first use);
- the environment variables above.

HTML templates are **not** needed at runtime — `render(...)` templates are compiled into the binary. Keep `WorkingDirectory` set to the folder that holds the data and static files.

## Reverse proxy with TLS

### Caddy (automatic HTTPS)

```
journal.example.com {
    encode zstd gzip
    reverse_proxy 127.0.0.1:8080
}
```

Caddy obtains and renews certificates automatically and forwards `X-Forwarded-For` / `X-Forwarded-Proto` headers that your handlers can read with `req.header("x-forwarded-for")`.

### nginx

```nginx
server {
    listen 443 ssl http2;
    server_name journal.example.com;

    ssl_certificate     /etc/letsencrypt/live/journal.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/journal.example.com/privkey.pem;

    client_max_body_size 1m;      # keep aligned with MAX_BODY_BYTES (the default limit is 1 MiB)

    location / {
        proxy_pass         http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header   Host $host;
        proxy_set_header   X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;
        proxy_read_timeout 65s;
    }
}
```

Both proxies reuse upstream keep-alive connections; the server closes idle upstream connections after `IDLE_TIMEOUT_MS` (5 s by default) and the proxy reconnects as needed. Block `/__shutdown` from the public internet at the proxy (or leave `SHUTDOWN_TOKEN` unset) so only the service manager can call it.

## Graceful shutdown

- **Graceful drain:** with `SHUTDOWN_TOKEN` set, `curl -fsS -X POST -H "X-Shutdown-Token: $SHUTDOWN_TOKEN" http://127.0.0.1:8080/__shutdown` returns `200 shutting down`, stops accepting new connections, lets in-flight requests finish, closes connections (keep-alive/slow ones within ~100 ms) and exits with code **0** — usually in ~0.1 s when idle. Wrong/missing token or an unset `SHUTDOWN_TOKEN` gives `404`.
- **`SIGTERM` / `SIGINT` (Ctrl+C):** stop the process immediately — no draining. Service managers that send `SIGTERM` should call the shutdown endpoint first (see the systemd `ExecStop` line below) or accept that in-flight requests are cut off.
- **Crash containment:** handled (DB errors, faults in generated code) requests return errors without exiting; an uncovered Blood trap still aborts the process (exit code 101), so keep `Restart=on-failure` / supervisor restarts on.

## Running as a service

### Linux (systemd)

`/etc/systemd/system/bloodscript-journal.service`:

```ini
[Unit]
Description=BloodScript journal server
After=network.target

[Service]
Type=simple
User=www-data
Group=www-data
WorkingDirectory=/srv/bloodscript/journal
Environment=PORT=8080
Environment=WORKERS=16
Environment=LOG_REQUESTS=1
EnvironmentFile=/etc/bloodscript-journal.env     # SHUTDOWN_TOKEN=..., SESSION_TTL_SECONDS=...
ExecStart=/srv/bloodscript/journal/journal
ExecStop=/bin/sh -c 'curl -fsS -m 5 -X POST -H "X-Shutdown-Token: $SHUTDOWN_TOKEN" http://127.0.0.1:$PORT/__shutdown || true; sleep 1'
TimeoutStopSec=15
Restart=on-failure
RestartSec=2
# hardening
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=/srv/bloodscript/journal

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now bloodscript-journal
journalctl -u bloodscript-journal -f      # request log, fault log and console.log go to stdout
```

`/etc/bloodscript-journal.env` holds `SHUTDOWN_TOKEN=<random secret>` (root-readable; systemd passes it to both `ExecStop` and the service).

### Windows (Task Scheduler or NSSM)

Register a scheduled task that runs at startup in the project directory:

```powershell
$action  = New-ScheduledTaskAction -Execute "C:\srv\journal\journal.exe" -WorkingDirectory "C:\srv\journal"
$trigger = New-ScheduledTaskTrigger -AtStartup
Register-ScheduledTask -TaskName "BloodScript Journal" -Action $action -Trigger $trigger -User "SYSTEM" -RunLevel Highest
```

Or use [NSSM](https://nssm.cc/) (`nssm install BloodScriptJournal C:\srv\journal\journal.exe`, set *Startup directory* to `C:\srv\journal` and the environment variables above). For a graceful stop on Windows, call the shutdown endpoint from a small script before stopping the service:

```powershell
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$env:PORT/__shutdown" -Headers @{ "X-Shutdown-Token" = $env:SHUTDOWN_TOKEN }
```

## Data and persistence

- **SQLite (`dbOpen("journal.db")`):** the database runs in WAL mode (`journal.db` + `journal.db-wal` + `journal.db-shm`). Writes are serialized under the server state lock. Back up by either (a) calling the shutdown endpoint and copying all three files after the process exits, or (b) using SQLite's online backup (`sqlite3 journal.db ".backup 'backup.db'"`, available in the `sqlite3` CLI, not in BloodScript). Never copy only `journal.db` while the server is running under load.
- **Uploads / text files:** `fileWriteBytes`/`fileWrite` are plain truncate-and-write calls inside the request lock; keep upload directories on the same volume and include them in backups. Validate/sanitize anything derived from client filenames — the journal example stores uploads under server-chosen names (`uploads/<username>.bin`).
- **Sessions** live in memory (signed cookies, sliding expiry) and reset when the process restarts; a single process keeps one session store (no multi-process sharing yet).
- **Logs:** `console.log(...)`, the `LOG_REQUESTS=1` request lines and `[bs] 500 ... (fault)` lines are written to stdout — capture them with the service manager / `journalctl`.
- **Upgrades:** keep the `SHUTDOWN_TOKEN` steady across restarts if you script rolling restarts; `SESSION_TTL_SECONDS` and other env changes need a restart.

## Production checklist

- [ ] TLS terminated by Caddy/nginx; the BloodScript server itself is bound to `127.0.0.1`; `/__shutdown` blocked at the proxy (or `SHUTDOWN_TOKEN` used only by the service manager).
- [ ] `PORT`/`WORKERS` set explicitly; `LOG_REQUESTS=1` and log collection configured; service restarts on failure.
- [ ] Working directory contains `public/`, the SQLite database and upload directories; backups scheduled and restore tested.
- [ ] `MAX_BODY_BYTES` set for your uploads (default 1 MiB) and the proxy `client_max_body_size` aligned; `READ_TIMEOUT_MS`/`IDLE_TIMEOUT_MS` fit your proxy's timeouts.
- [ ] `SHUTDOWN_TOKEN` set (long random value) and `ExecStop`/stop script calls `/__shutdown`.
- [ ] Health endpoint for monitoring (e.g. `route("GET", "/healthz", health)` returning `res.text("ok")`) — the journal example has `/health`.
- [ ] Auth flows: passwords hashed with `hashPassword` (scrypt), forms carry `csrfToken()`/`csrfCheck(...)`, cookies with `secure: true` once TLS is in front; put login rate limiting at the proxy or in handlers.
- [ ] Know the limits: SQLite only (string-bound parameters, DB calls serialized under the state lock), sessions in-memory and per process, uploads buffered in memory up to `MAX_BODY_BYTES`, fault containment covers division/modulo and array indexing but not every possible Blood trap; upstream Blood is pre-alpha (no backward compatibility between versions — pin the toolchain and re-test after upgrades).
