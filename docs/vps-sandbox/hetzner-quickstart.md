# Ubuntu VPS quickstart (Hetzner / DigitalOcean)

This quickstart runs a Joshu box on an Ubuntu server that you rent from Hetzner or DigitalOcean. The box runs as one container from the release image, in single-container mode, as [`self-host.md`](../self-host.md) tells. The Docker Compose runtime is deprecated, so this guide does not use it. Caddy runs on the server, gets the HTTPS certificate for your hostname, and sends the traffic to the box.

You don't download the source code. The release image holds all the code of the box and the template of the instance config, so you need only Docker and the image.

The box has no control plane, so this is a standalone self-host. You add the API keys (OpenRouter, and Gemini for voice) in the **Welcome** app after your first sign-in, not on the command line.

You need before you start:

- A [Hetzner Cloud](https://console.hetzner.cloud/) or [DigitalOcean](https://cloud.digitalocean.com/) account.
- A domain that you control, for the HTTPS hostname of the box, e.g. `mybox.example.com`.

The steps use these example values. Replace them with yours.

| What | Example |
| --- | --- |
| VPS public IP | `203.0.113.50` |
| Hostname | `mybox.example.com` |
| Release image | `ghcr.io/db-aeon/joshu-oss:0.1.68`, or a newer version (see [`deploy/RELEASE.json`](../../deploy/RELEASE.json)) |

Version 0.1.68 is the first public image that starts in single-container mode.

---

## Step 1. Create the Ubuntu server (8 GB RAM)

Pick one provider. The rest of this guide is the same for both.

### Hetzner

1. Open [Hetzner Cloud Console](https://console.hetzner.cloud/), go to your project, and click **Add server**.
2. **Image:** Ubuntu 24.04.
3. **Type:** CPX31 (8 GB RAM) or larger.
4. **Location:** pick a region close to you (`ash` in the US, `nbg1` or `fsn1` in the EU).
5. **SSH key:** add your public key, so that you can sign in with `ssh root@…`.
6. **Firewall (recommended):** allow inbound TCP 22, 80, and 443.
7. Click **Create & buy now**.
8. Copy the **IPv4** address of the server from the dashboard.

### DigitalOcean

1. Open [DigitalOcean](https://cloud.digitalocean.com/), click **Create**, and then **Droplets**.
2. **Image:** Ubuntu 24.04 LTS.
3. **Size:** 4 vCPU and 8 GB RAM (`s-4vcpu-8gb`) or larger, the same class as Hetzner CPX31. A server with 2 GB runs out of memory with Postgres, Hermes, and the local Chromium.
4. **Region:** close to you (`nyc3`, `sfo3`, `ams3`, and so on).
5. **Authentication:** SSH key.
6. **Firewall (recommended):** in **Networking**, **Firewalls**, allow inbound TCP 22, 80, and 443, and all outbound traffic. With no firewall, DigitalOcean allows all inbound traffic, which also works.
7. Create the server and copy its public **IPv4** address.

If your SSH agent has several keys, pin the one that you uploaded: `ssh -i ~/.ssh/id_ed25519 -o IdentitiesOnly=yes root@…`.

---

## Step 2. Point DNS at the server

Make one DNS record for the hostname of the box:

| Type | Name | Points to | Serves |
| --- | --- | --- | --- |
| A | `mybox` | `203.0.113.50` | `https://mybox.example.com/` (the desktop and the Joshu API) |

If your DNS is at Cloudflare, make the record **DNS only** (grey cloud), not proxied, so that Caddy can get a certificate from Let's Encrypt in step 7.

Wait until the name resolves to the IPv4 address of the server:

```bash
dig +short mybox.example.com A
```

---

## Step 3. Sign in to the server

```bash
ssh root@203.0.113.50
```

All the other steps run on the server as `root`.

---

## Step 4. Install Docker and Caddy

These are the Docker install commands of `deploy/scripts/bootstrap-vps.sh`. Caddy comes from the Ubuntu package archive.

```bash
apt-get update
apt-get install -y ca-certificates curl
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
  > /etc/apt/sources.list.d/docker.list
apt-get update
apt-get install -y docker-ce docker-ce-cli containerd.io caddy
```

DigitalOcean Ubuntu often runs `unattended-upgrades` for a minute after the first boot. If `apt-get` fails with `Could not get lock /var/lib/dpkg/lock-frontend`, wait about 30 seconds and run the same command again.

---

## Step 5. Write the instance config

The box keeps all owner data, the instance config, and the service logs in one folder on the disk of the server, the data root. This guide uses `/srv/joshu`, which the container sees as `/data`. The template of the instance config is in the release image, so you read it from there:

```bash
docker pull ghcr.io/db-aeon/joshu-oss:0.1.68
mkdir -p /srv/joshu/secrets
chmod 700 /srv/joshu/secrets
docker run --rm --entrypoint cat ghcr.io/db-aeon/joshu-oss:0.1.68 \
  /opt/joshu/.image/host/deploy/.env.vps.example > /srv/joshu/secrets/instance.env
chmod 600 /srv/joshu/secrets/instance.env
nano /srv/joshu/secrets/instance.env
```

Set these fields. In `nano`, search with **Ctrl+W**.

```dotenv
CUSTOMER_DOMAIN=mybox.example.com
# The same username that you type on the first "Create account" page (step 8):
JOSHU_AROZ_USER=yourname

# The version and the image that you run:
JOSHU_RELEASE_VERSION=0.1.68
JOSHU_IMAGE_REF=ghcr.io/db-aeon/joshu-oss:0.1.68

# Joshu serves Hermes Admin under the hostname of the box (see "Hermes Admin" below):
JOSHU_HERMES_DASHBOARD_DIRECT=false
```

Save with **Ctrl+O** and Enter, and close with **Ctrl+X**.

Set the release version and the image to the image that you run, because the template can name an older version. The health check compares the release version with the version of the code in the image, and it reports `"healthy": false` when they differ. `JOSHU_AROZ_USER` must match the desktop username that you create in step 8, because the paths of the file brain use it. Quote each value that has a space in it.

Then fill in the internal secrets with the script of the image that the Compose installer also runs:

```bash
docker run --rm -v /srv/joshu/secrets:/etc/joshu --entrypoint bash \
  ghcr.io/db-aeon/joshu-oss:0.1.68 \
  /opt/joshu/.image/host/deploy/scripts/ensure-instance-env-secrets.sh /etc/joshu/instance.env
```

The script writes the gateway keys `HERMES_API_KEY` and `API_SERVER_KEY` and the Hermes Admin password `JOSHU_HERMES_DASHBOARD_PASSWORD` when they are empty, and it keeps each value that is already set. Because the template names a voice image (`JOSHU_VOICE_IMAGE_REF`), the script also turns on voice with Gemini Live. You don't set `OPENROUTER_API_KEY` here, because Welcome asks for it after the first sign-in.

---

## Step 6. Start the box

```bash
docker run -d --name joshu --restart unless-stopped \
  -v /srv/joshu:/data \
  -e JOSHU_DATA_ROOT=/data \
  -p 127.0.0.1:8080:8080 \
  ghcr.io/db-aeon/joshu-oss:0.1.68 \
  bash /opt/joshu/.image/scripts/vps-start.sh
```

The box serves plain HTTP on port 8080, and the command publishes the port only on `127.0.0.1`, so only Caddy on the same server reaches it. On the first start, the start script copies what the image has at each data path to a folder under `/srv/joshu`, and that takes some minutes. Then the box answers:

```bash
curl -sS http://127.0.0.1:8080/joshu/api/instance/health
```

The service logs are in `/srv/joshu/logs/`, one file for each service, and `docker logs joshu` shows the same lines.

---

## Step 7. Turn on HTTPS with Caddy

Replace the default Caddyfile with one site for the hostname of the box, and reload Caddy:

```bash
cat > /etc/caddy/Caddyfile <<'EOF'
mybox.example.com {
  reverse_proxy 127.0.0.1:8080
}
EOF
systemctl reload caddy
```

Caddy gets a certificate from Let's Encrypt over ports 80 and 443, so the DNS record of step 2 must point at the server first. Caddy also passes the WebSocket connections that voice uses, with no extra setting.

You can use a Cloudflare Tunnel instead of Caddy, with no open port 80 or 443. [`self-host.md`](../self-host.md), step 1, tells how.

---

## Step 8. Open the desktop

In a browser, open `https://mybox.example.com/`.

On the first visit there are no users yet, so ArozOS opens **Create account** (`/user.html`). Use the same username as `JOSHU_AROZ_USER`, pick the `administrator` group, and then sign in. The box refuses any other username for the first account, and it ignores capital letters. If the page says that the desktop is still starting, wait one minute and click **Create account** again.

**Welcome** opens and asks for your OpenRouter API key in step **Connect AI**. Paste a key from [openrouter.ai/keys](https://openrouter.ai/keys) to turn on jChat. On the same step you can add a [Gemini API key](https://aistudio.google.com/apikey) for the microphone in jChat, because voice uses Gemini Live. You can skip Connect AI and add the keys later. Open **Welcome** again from the desktop, and the **Review** step shows Gemini if you skipped voice.

To check the health from your laptop:

```bash
curl -sS https://mybox.example.com/joshu/api/instance/health
```

Before Connect AI, `"healthy": false` is normal, because `hermes` and `gbrain` wait for the keys. `hindsight` also waits for the keys, but it is not part of `healthy`. For the same reason `curl -fsS`, which fails on HTTP 503, is the wrong check at this stage. Expect `components.joshu.ok` and `components.arozos.ok` to be `true`. After you add the OpenRouter and Gemini keys in Welcome, check again until you see `"healthy": true`.

---

## Hermes Admin

Hermes Admin is the dashboard of Hermes, with the cron jobs, the skills, and the Kanban boards. In single-container mode the box does not serve Hermes Admin on a hostname of its own (`hermes-admin.mybox.example.com`). With `JOSHU_HERMES_DASHBOARD_DIRECT=false` from step 5, Joshu serves it under the hostname of the box.

| | |
| --- | --- |
| **URL** | `https://mybox.example.com/joshu/hermes-admin/` |
| **Open from** | The **Hermes Admin** shortcut on the desktop |
| **Sign-in** | User `admin` (or `JOSHU_HERMES_DASHBOARD_USER`) and the password from the instance config |

To see the password that the script of step 5 made:

```bash
grep JOSHU_HERMES_DASHBOARD_PASSWORD /srv/joshu/secrets/instance.env
```

The box starts no Hermes Admin when `JOSHU_HERMES_DASHBOARD_PASSWORD` is empty. This password is not your desktop password.

To check that the box serves the dashboard:

```bash
curl -fsS https://mybox.example.com/joshu/api/hermes-dashboard/status
# expect: "directExposure":false, "publicUrl":"https://mybox.example.com/joshu/hermes-admin"
```

---

## Optional: voice in jChat

The script of step 5 turns on voice, so you only need a Gemini API key. Add it in **Welcome**, step **Connect AI**, or on the **Review** step if you skipped it. In single-container mode the voice service runs inside the box container.

If voice is off, set `JOSHU_VOICE_MODE=realtime_s2s`, `JOSHU_WEB_VOICE_ENABLED=true`, and `JOSHU_VOICE_PROVIDER=gemini_live` in `/srv/joshu/secrets/instance.env`, and run `docker restart joshu`.

---

## Optional: Twilio phone number

Voice in the browser does not need Twilio. To answer a real phone number on this box, buy a Twilio number and set up the webhooks and secrets yourself, as [`twilio-self-host.md`](twilio-self-host.md) tells.

---

## Update the box

To update the box, start a new container from the newer image with the same data root, as [`self-host.md`](../self-host.md), section "Update the box", tells:

1. Pull the new image: `docker pull ghcr.io/db-aeon/joshu-oss:<version>`.
2. Set `JOSHU_RELEASE_VERSION` and `JOSHU_IMAGE_REF` in `/srv/joshu/secrets/instance.env` to the new version.
3. Remove the old container with `docker rm -f joshu`, and run the command of step 6 with the new version.

---

## Build the image from source

To run an image that you build yourself, build it as [`deploy/README.md`](../../deploy/README.md), section "Build image", tells. Then use the name of your image in place of `ghcr.io/db-aeon/joshu-oss:0.1.68` in steps 5 and 6, and in `JOSHU_IMAGE_REF`. You need a clone of the repository only on the machine where you build the image.

---

## Forgot ArozOS password

A self-hosted box does not send email reset links. If you are locked out but can still sign in to the server as `root` over SSH, set a new password with the password helper of the image. ArozOS keeps its database open while it runs, so stop the box first. Use the image that the box runs.

```bash
ssh root@203.0.113.50

# List the desktop usernames
ls /srv/joshu/arozos/files/users/

docker stop joshu
docker run --rm -v /srv/joshu:/data --entrypoint /opt/joshu-tools/arozos-reset-password \
  ghcr.io/db-aeon/joshu-oss:0.1.68 \
  -db /data/arozos/system/ao.db -user YOUR_USERNAME -password 'your-new-strong-password'
docker start joshu
```

The helper also ends the old desktop sessions. When the box is back, sign in at `https://mybox.example.com/` with the new password.

The **Forgot password?** panel on the sign-in page names the script `/opt/joshu/scripts/arozos-reset-password.sh`. That script is for a box on a Docker Compose host, and a server set up with this guide does not have it. Use the commands above instead.

If another administrator is still signed in to the same box, that person can also reset your password in **System Settings**, under **Users**.

The Hermes Admin password `JOSHU_HERMES_DASHBOARD_PASSWORD` is not your desktop password. See [Hermes Admin](#hermes-admin).

---

## Common problems

| Problem | What to check |
| --- | --- |
| `Could not get lock /var/lib/dpkg/lock-frontend` | `unattended-upgrades` runs after the first boot, which is common on DigitalOcean. Wait and run the same command again. |
| `docker pull` fails with `denied` or `manifest unknown` | The image tag is not published. Check the version in [`deploy/RELEASE.json`](../../deploy/RELEASE.json) and on the releases page. The public images need no `docker login`. |
| Certificate error in the browser | The DNS record does not point at the server yet, or Cloudflare proxies it. Make the record DNS only (grey cloud), and check `journalctl -u caddy`. |
| **502** from Caddy | The box is not up yet, or it restarts. The first start takes some minutes. Check `docker ps`, `docker logs joshu`, and the files in `/srv/joshu/logs/`. |
| Health `curl` fails with **503** | This is expected until Welcome, step Connect AI. Use `curl -sS`, and check `components.joshu.ok` and `components.arozos.ok`. |
| Health shows the `dist` component with status `drift` | `JOSHU_RELEASE_VERSION` names another version than the image. Set it and `JOSHU_IMAGE_REF` to the image that you run, and run `docker restart joshu`. |
| Chat empty, or HTTP 401 | Add the OpenRouter key in **Welcome**, step **Connect AI**, or check the gateway keys in the instance config. |
| `JOSHU_AROZ_USER is required on VPS` | Set `JOSHU_AROZ_USER` to your desktop username, and run `docker restart joshu`. |
| Locked out of the desktop | The box sends no reset email. See [Forgot ArozOS password](#forgot-arozos-password). |
| Hermes Admin does not open | Set `JOSHU_HERMES_DASHBOARD_DIRECT=false` and a `JOSHU_HERMES_DASHBOARD_PASSWORD`, run `docker restart joshu`, and open `https://mybox.example.com/joshu/hermes-admin/`. See [Hermes Admin](#hermes-admin). |

Use a server with 8 GB of RAM or more (CPX31 or `s-4vcpu-8gb`). A server with 2 GB runs out of memory with Postgres, Hermes, and the local Chromium.

---

## Next steps

- [welcome-onboarding.md](../welcome-onboarding.md): the Welcome wizard and Connect AI.
- [connectors.md](../connectors.md): mail and calendar.
- [self-host.md](../self-host.md) and [deploy/README.md](../../deploy/README.md).

Managed hosting with the control plane: control-plane.md.
