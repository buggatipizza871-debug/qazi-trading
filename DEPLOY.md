# Meridian FX — run 24/7 with your PC off, open from any device like an app

Three pieces: a **VPS** (bots live there), **Tailscale** (private access from
anywhere), a **PWA** (home-screen icon on iPhone/iPad — already built into the
console). Total cost ~£4/month. Total setup ~30 minutes.

---

## What was already changed in the code (done, nothing for you to do)

- `server.ts`/`server.js`: bind address is now `HOST` env var (default stays
  `127.0.0.1` so local behaviour is unchanged; pm2 sets `0.0.0.0` on the VPS).
- Console HTML: PWA manifest + Apple home-screen tags injected; the one
  hardcoded `localhost:8181` URL made relative, so the console works from any
  address.
- New server routes: `/manifest.json`, `/icon-192.png`, `/icon-512.png`
  (dark/gold M icon, in `public/`). Smoke-tested: all return 200.
- `ecosystem.config.js`: pm2 file that runs **both** processes side by side —
  `meridian-ui` (console + 15-min scanner) and `meridian-hunter` (autoscan) —
  auto-restarting on crash and reboot.

---

## Step 1 — VPS (~10 min, ~£4/mo)

Hetzner CX22 (2 vCPU/4GB, Falkenstein) or any Ubuntu 24.04 box. DigitalOcean
and OVH equivalents are fine too. **You create the account and pay — that part
is yours.**

Then, on the VPS as root:

```bash
apt update && apt install -y nodejs npm && npm i -g pm2
# firewall: NOTHING public except SSH; the bot is reached only via Tailscale
apt install -y ufw
ufw allow OpenSSH
ufw enable
```

## Step 2 — Tailscale (~5 min, free)

```bash
# on the VPS
curl -fsSL https://tailscale.com/install.sh | sh
tailscale up          # prints a login link — open it, sign in (Google/Apple)
tailscale ip -4       # note the 100.x.x.x address
```

On your **phone / iPad / laptop**: install the Tailscale app, sign in with the
same account, toggle on. That's the whole network. Nothing is exposed to the
public internet — port 8181 is invisible except inside your tailnet, and UFW
blocks everything else anyway.

## Step 3 — put the bot on the VPS (~10 min)

From your PC (PowerShell, in `Course-and-Bot\trading\paper-bot`):

```powershell
scp -r . root@<VPS-IP>:/opt/meridian
```

(or push to a private GitHub repo and `git clone` on the VPS — better for updates)

On the VPS:

```bash
cd /opt/meridian
npm install
# .env came across in the copy — check it: cat .env  (OANDA practice key etc.)
pm2 start ecosystem.config.js
pm2 save
pm2 startup            # run the one-line command it prints — survives reboots
pm2 status             # both meridian-ui and meridian-hunter should be "online"
```

## Step 4 — "my own app" on the phone (~2 min)

1. Phone with Tailscale ON → Safari/Chrome → `http://100.x.x.x:8181`
   (or nicer: enable MagicDNS in the Tailscale admin console, then it's
   `http://meridian:8181` if you name the machine `meridian`).
2. iPhone/iPad: **Share → Add to Home Screen.** Android: **Install app.**
3. You get a dark "Meridian FX" icon that opens fullscreen, no browser chrome.
   Works from any network anywhere — 4G, hotel wifi, college — because
   Tailscale tunnels it.

---

## Sanity checks

| Check | Expect |
|---|---|
| `pm2 status` on VPS | both processes `online`, restarts < 5 |
| Phone on 4G (wifi off), open the app | console loads, ledger populates |
| `curl http://<public-VPS-IP>:8181` from anywhere | **times out** (good — that's UFW doing its job) |
| Reboot the VPS (`reboot`) | both processes back within ~1 min without you touching anything |

## Rules that don't change

- **OANDA key stays practice.** The whitelist in the UI server (paper-only
  commands) is doing real safety work — do not widen it remotely.
- **Never expose 8181 publicly** (no ngrok, no `ufw allow 8181`). The console
  has order-click endpoints; Tailscale-only, always.
- Local use on the PC still works exactly as before: `start-bot.bat`,
  `http://localhost:8181` — the HOST default is unchanged.

## Why not ngrok

ngrok gives a **public** URL to a page that can click orders against your
broker account, guessable/scannable by anyone, and the free-tier URL changes on
every restart. It solves "demo something to a friend for an hour", not "my
private trading console". Tailscale solves exactly this problem, free, with
zero public surface.
