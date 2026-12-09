# Deploying Scale Insyght v1 on one EC2 instance

**Status: planned for Release 1.** Every step below is checked in CI on every pull request, by the compose job's
deployment smoke test (`scripts/compose-smoke.ts`), except the AWS steps (1–3). Nobody has run the AWS steps yet.
Yashaswi provisions AWS; no script in this repository calls AWS.

- **Shape.** v1 is one instance running `docker compose`: postgres, api, worker, web, sqlparse and caddy.
- **Database.** PostgreSQL stays inside compose, on the instance's encrypted volume.
- **Separate from INSYGHT.** This deployment has its own instance, domain, database and secrets. It never uses
  INSYGHT's servers, domain, credentials or database.

Decisions this runbook follows:
- 92: Caddy for HTTPS.
- 93: backups as si_backup.
- 94: port 80 open for certificate issuance only.

Decisions 92–94 were decided by Yashaswi on 9 Dec 2026.

## 1. Instance

| Setting | Value |
|---|---|
| Size | 4 vCPU, 16 GB memory (for example m7i.xlarge) |
| Image | Ubuntu Server 24.04 LTS, 64-bit x86 |
| Disk | 100 GB gp3 root volume, **encrypted** (AWS-managed or your KMS key) |
| Address | An Elastic IP, associated with the instance |
| Metadata | IMDSv2 required |
| SSH key | A new key pair, kept by Yashaswi only |

## 2. Security group

| Port | Source | Why |
|---|---|---|
| 443 (HTTPS) | Allowed IPs only | The app |
| 80 (HTTP) | Anywhere (0.0.0.0/0) | Let's Encrypt validates the certificate from addresses nobody can list in advance. Caddy answers on port 80 only with the validation response and a redirect to HTTPS, so nothing of the app is reachable on it (decision 94) |
| 22 (SSH) | Yashaswi's IP only | Administration |

- **No other inbound port.**
- **Loopback only.** Compose publishes no PostgreSQL port at all, and binds the api (3000) and web (4173) to
  127.0.0.1 on the instance.
- **If port 80 must be restricted too,** Caddy cannot obtain a certificate by HTTP validation. That would need DNS
  validation with a Caddy build that includes your DNS provider's module (decision 94, alternative).

## 3. DNS

Create an A record for the public name (for example `insyght.example.com`) pointing at the Elastic IP. Do this before
the first start: Caddy requests the certificate when it starts.

## 4. Install Docker

```bash
sudo apt-get update && sudo apt-get install -y ca-certificates curl git
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
  | sudo tee /etc/apt/sources.list.d/docker.list >/dev/null
sudo apt-get update && sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo usermod -aG docker "$USER"   # then log out and back in
docker compose version
```

## 5. Clone

The repository is private, so give the instance a **read-only deploy key**:
1. `ssh-keygen -t ed25519 -f ~/.ssh/scaleinsyght_deploy -N ''`.
2. Add the `.pub` file under the repository's Settings → Deploy keys, with write access off.

```bash
sudo mkdir -p /opt/scaleinsyght && sudo chown "$USER" /opt/scaleinsyght
GIT_SSH_COMMAND='ssh -i ~/.ssh/scaleinsyght_deploy' git clone git@github.com:RandomX707/scaleinsyght.git /opt/scaleinsyght
cd /opt/scaleinsyght && git checkout <release commit>   # a commit whose main CI run is green
```

## 6. Fill `.env` on the instance

Generate every secret **on the instance**. Never paste a secret into chat, a ticket or a commit, never copy one from
another deployment, and never print `.env`. It is git-ignored.

```bash
cd /opt/scaleinsyght
umask 077 && cp .env.production.example .env
for name in POSTGRES_PASSWORD SI_APP_PASSWORD SI_WORKER_PASSWORD SI_MIGRATE_PASSWORD SI_BACKUP_PASSWORD; do
  sed -i "s|^$name=\$|$name=$(openssl rand -hex 24)|" .env
done
sed -i "s|^SESSION_SECRET=\$|SESSION_SECRET=$(openssl rand -base64 48 | tr -d '\n')|" .env
for name in CONNECTION_SECRET_KEY ARTIFACT_MASTER_KEY IDENTIFIER_FINGERPRINT_KEY; do
  sed -i "s|^$name=\$|$name=$(openssl rand -base64 32)|" .env
done
nano .env   # set SI_DOMAIN (no https://) and, if a model is used, OPENAI_API_KEY, MODEL_BASE_URL, the model names and MODEL_PRICING_JSON
```

- **What `.env.production.example` covers.** It names every setting, with what each is for.
- **Model is optional.** With `OPENAI_API_KEY` blank, the app runs with no model; questions that need one say so.
- **Every model needs a price.** With a model set, `MODEL_PRICING_JSON` must price each model named. A model with no
  price is never called, so every question would fail with `model_pricing_not_configured`.
- **Daily caps.** They default to USD 5 per tenant and USD 1 per person.
- **Keep two keys in the team's password manager.** Copy `CONNECTION_SECRET_KEY` and `ARTIFACT_MASTER_KEY` there by
  hand from your SSH session. Without them, stored connection credentials and uploaded files cannot be read, even
  from a backup.

## 7. First start

```bash
docker compose build
docker compose up -d --wait
docker compose ps                     # postgres, api, worker, web, sqlparse and caddy: running and healthy
curl -fsS "https://$(grep '^SI_DOMAIN=' .env | cut -d= -f2)/api/health"
```

What `up` does:
- **Database first.** It runs `db-setup` (roles and database, including si_backup) and `db-migrate` (migrations),
  then starts the services.
- **Restarts.** Every long-running service restarts unless stopped, including after a reboot.

**Memory and log limits.** Each service has a memory limit in `compose.yaml`, and its logs rotate at 50 MB × 5 files
(json-file), so logs use at most 250 MB per service.
- The services that always run add up to 11.5 GB. With the largest one-shot job beside them (setup, migration or the
  nightly backup), that's 12 GB, leaving at least 4 GB of the 16 GB for the system and the page cache.
- The worker is capped below PostgreSQL, so a large profile can't take the database's memory.
- A container that reaches its limit is stopped by the kernel and restarted by compose (`restart: unless-stopped`).
  A run it was working on resumes or fails with a reason (durable runs, contract 5).
- `docker stats --no-stream` shows each container's use against its limit.

| Service | Memory limit | Why this size |
|---|---|---|
| `postgres` | 5632m | 5.5 GB. The database: the shared cache plus each connection's working memory, with the most headroom |
| `worker` | 4g | Profiling, ID fingerprinting and in-memory DuckDB joins, which are the largest working sets after the database |
| `api` | 1g | Requests, server-sent events and Dictionary exports |
| `sqlparse` | 512m | SQLGlot parsing of view and procedure SQL |
| `web` | 256m | Static files and the proxy to the api |
| `caddy` | 256m | HTTPS and the proxy to web |
| `db-setup` | 512m | One-shot: roles and database at start |
| `db-migrate` | 512m | One-shot: migrations at start |
| `db-backup` | 512m | One-shot: the nightly `pg_dump`, which streams to a file |
| `customer-gateway` | 512m | Not used in v1 (the `private-gateway` profile) |

## 8. Create the first tenant and admin

```bash
read -rs -p 'Admin password: ' SI_PW; echo
printf '%s\n' "$SI_PW" | docker compose run --rm --no-deps -T db-migrate pnpm -s tenant:create \
  --name 'Riverside Health (example)' --email admin@example.com --display-name 'First Admin' --password-stdin
unset SI_PW
```

- **Output.** It prints the workspace id and a sign-in link on `https://<SI_DOMAIN>`.
- **Who it creates.** The first user is the tenant's admin; they invite everyone else from the app.
- **Password rules.** At least 12 characters; the password never appears in shell history or in the process list.

## 9. Connector logins and their grants (K42)

Every source is connected with a **read-only login**. That login is the real access boundary; Controls only narrow it.

- **Grants per type.** The add-connector form shows them, with copyable SQL. They are listed in
  [docs/connector-grants.md](../connector-grants.md).
- **Metadata-only grants.** On SQL Server, Snowflake and Databricks, also give the login the metadata-only grant: `VIEW
  DEFINITION`, `REFERENCES` or `BROWSE`. Their catalogs hide every object the login has no privilege on, so without it
  those objects are neither listed nor counted as not accessible (known issue K42).
- **PostgreSQL** lists ungranted objects and counts them as not accessible (decision 88).

## 10. Backups

Two layers. The dump is the one you restore from. The snapshot also covers uploaded files (the `artifact_data`
volume), Caddy's certificates and the instance itself.

| Layer | What | Schedule | Kept |
|---|---|---|---|
| `pg_dump` | The `scale_insyght` database, read as si_backup (read-only, sees every tenant's rows; decision 93), custom format | Nightly, 02:30 instance time | 14 days on the instance |
| EBS snapshot | The whole encrypted volume: dumps, uploaded files, Caddy data | Nightly, by an Amazon Data Lifecycle Manager policy on the volume (set up by Yashaswi) | 7 daily |

```bash
sudo tee /usr/local/sbin/si-backup >/dev/null <<'EOF'
#!/bin/bash
set -euo pipefail
cd /opt/scaleinsyght
dir=/var/backups/scaleinsyght; mkdir -p "$dir"; chmod 700 "$dir"
file="$dir/scale_insyght-$(date +%Y%m%d-%H%M).dump"
docker compose --profile backup run --rm --no-deps -T db-backup > "$file.partial"
mv "$file.partial" "$file"
find "$dir" -name 'scale_insyght-*.dump' -mtime +14 -delete
EOF
sudo chmod 700 /usr/local/sbin/si-backup
echo '30 2 * * * root /usr/local/sbin/si-backup >> /var/log/si-backup.log 2>&1' | sudo tee /etc/cron.d/si-backup
sudo /usr/local/sbin/si-backup && ls -l /var/backups/scaleinsyght   # the first backup, by hand
```

**Restore drill: test once on the instance, after the first backup.** It restores into a separate database and leaves
the live one untouched; CI runs the same drill on every pull request.

```bash
cd /opt/scaleinsyght
latest=$(ls -t /var/backups/scaleinsyght/scale_insyght-*.dump | head -1)
docker compose exec -T postgres psql -U postgres -v ON_ERROR_STOP=1 -c 'CREATE DATABASE si_restore_check'
docker compose exec -T postgres pg_restore -U postgres -d si_restore_check --exit-on-error < "$latest"
docker compose exec -T postgres psql -U postgres -d si_restore_check -tAc 'SELECT count(*) FROM core.tenants'
docker compose exec -T postgres psql -U postgres -v ON_ERROR_STOP=1 -c 'DROP DATABASE si_restore_check'
```

Record the drill here: date, who ran it, the dump's name, and the tenant count it showed.

| Date | By | Dump | Tenants restored |
|---|---|---|---|
| | | | |

**A real restore** (data loss on the live database).
1. Stop the api and worker: `docker compose stop api worker`.
2. Run:
   ```bash
   docker compose exec -T postgres psql -U postgres -v ON_ERROR_STOP=1 -c 'DROP DATABASE scale_insyght WITH (FORCE)' -c 'CREATE DATABASE scale_insyght OWNER si_migrate'
   docker compose exec -T postgres pg_restore -U postgres -d scale_insyght --exit-on-error < /var/backups/scaleinsyght/<dump>
   docker compose up -d --wait   # db-setup runs again and restores the database-level grants
   ```
3. If the uploaded files are lost too, restore the `artifact_data` volume from the EBS snapshot taken the same night.

**The superuser.** The restore steps run as the container's `postgres` superuser. Like `db:setup`, a restore is an
operator step, never part of the running app (decision 93).

## 11. Update

1. **Pick the commit.** Use one whose main CI run is green.
2. **Check nothing is profiling.** Connectors shows no card profiling, and no nightly run is due within the hour.
3. **Back up first:** `sudo /usr/local/sbin/si-backup`.
4. **Update and restart:**
   ```bash
   cd /opt/scaleinsyght
   git rev-parse HEAD > ~/previous-release      # for a rollback
   GIT_SSH_COMMAND='ssh -i ~/.ssh/scaleinsyght_deploy' git fetch origin && git checkout <commit>
   docker compose build && docker compose up -d --wait   # db-migrate applies new migrations before the services start
   docker compose ps && curl -fsS "https://<SI_DOMAIN>/api/health"
   ```
5. **Check the result.** Sign in, open a connector's Profile and Dictionary, and ask one question.

## 12. Rollback

**If no migration came with the update,** go back to the previous commit:

```bash
cd /opt/scaleinsyght && git checkout "$(cat ~/previous-release)" && docker compose build && docker compose up -d --wait
```

**If the update applied a migration** (`git diff --stat <previous>..<commit> -- packages/db/migrations`), restore the
dump taken in step 11.3 over the live database, then go back to the previous commit. Anything written since that
backup is lost.

```bash
cd /opt/scaleinsyght
dump=$(ls -t /var/backups/scaleinsyght/scale_insyght-*.dump | head -1)   # the one taken in step 11.3: check its time
docker compose stop api worker web caddy
docker compose exec -T postgres psql -U postgres -v ON_ERROR_STOP=1 -c 'DROP DATABASE scale_insyght WITH (FORCE)'
docker compose run --rm --no-deps db-setup          # recreates the empty database with its owner and grants
docker compose exec -T postgres pg_restore -U postgres -d scale_insyght --exit-on-error < "$dump"
git checkout "$(cat ~/previous-release)" && docker compose build && docker compose up -d --wait
docker compose ps && curl -fsS "https://<SI_DOMAIN>/api/health"
```

CI runs this update and rollback on every pull request (`scripts/upgrade-test.sh`), from the release in
`deploy/previous-release`: it creates a tenant, profiles the sample source, updates, checks that sign-in, the session,
the connection, its profile and its Dictionary are unchanged, rolls back with the restore above, and checks again.

Never run the older code against the newer schema.

## 13. What this deployment never does

- **INSYGHT.** It never touches INSYGHT's servers, domain, database or secrets.
- **Client systems.** It never changes a client system (Release 1 is read-only), and no connector loads an action
  credential.
- **Secrets.** It never commits `.env`, and never sends secrets anywhere but the instance.
- **Development settings.** It never runs with `MODEL_REPLAY` or any development setting. `MODEL_REPLAY` defaults to
  `off` in compose.
