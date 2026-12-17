# Building Live relay

Reads a short list of Niagara points over oBIX and serves them, read-only, to the
glasses app at `https://balabonov.github.io/glasses-playground/bms/`.

```
glasses ──HTTPS──> Cloudflare tunnel ──> relay on your Mac (127.0.0.1:8787) ──oBIX──> Niagara station
```

Your Niagara user and password live only in `relay/.env` on your Mac (git-ignored).
The glasses get a random access token, which only unlocks the point list you chose.

## 1. Try it with mock data (2 minutes)

```sh
cd relay
node relay.mjs                                  # Node 20+; NIAGARA_URL defaults to "mock"
brew install cloudflared                        # once
cloudflared tunnel --url http://localhost:8787  # second terminal; prints https://<random>.trycloudflare.com
```

Open the link the relay prints, with `<TUNNEL_URL>` swapped in:
`https://balabonov.github.io/glasses-playground/bms/#relay=https://<random>.trycloudflare.com&token=<token>`

The app saves the relay and token, so later launches don't need the `#…` part.

## 2. Station side (check these, they're from memory of N4 and vary by setup)

1. **oBIX on:** while logged in to the station in a browser, open `https://<station>/obix/`.
   If it returns XML, it's on. If not, the station usually needs an **ObixNetwork** added
   under `Drivers` (from the `obixDriver` palette), and the license has to include oBIX.
2. **A read-only user for the relay:** make a new user whose role can only read the points you want.
   oBIX clients log in with HTTP Basic, so that user's **Authentication Scheme** must be
   `HTTPBasicScheme`. If it isn't listed, add it under `Services > AuthenticationService > Authentication Schemes`.
3. **Point paths:** in Workbench, the slot path of a point looks like
   `station:|slot:/Drivers/BacnetNetwork/AHU_1/points/SAT`. Paste it into `ord` (either form works).
   You can check one in a browser: `https://<station>/obix/config/Drivers/BacnetNetwork/AHU_1/points/SAT/out/`.

## 3. Point it at the real station

```sh
cp points.example.json points.json    # edit: site name, your points, lo/hi alarm limits
cat > .env <<'EOF'
NIAGARA_URL=https://10.0.0.5          # whatever address your Mac can reach (on site or over VPN)
NIAGARA_USER=glasses-ro
NIAGARA_PASS=change-me
# NIAGARA_INSECURE=1                  # only if the station uses a self-signed certificate
EOF
node --env-file=.env relay.mjs
```

The startup line `Points readable: N/M` tells you right away if any path or permission is wrong.

## Settings (env vars)

| Var | Default | What it does |
|---|---|---|
| `NIAGARA_URL` | `mock` | Station base URL, or `mock` for fake data |
| `NIAGARA_USER` / `NIAGARA_PASS` | | Station login (HTTP Basic) |
| `NIAGARA_INSECURE` | off | `1` accepts a self-signed station cert |
| `POLL_MS` | `5000` | How often the relay reads the station |
| `PORT` | `8787` | Local port (localhost only) |
| `RELAY_TOKEN` | random, saved in `.token` | Token the glasses must send |
| `ALLOW_ORIGINS` | `https://balabonov.github.io` | Pages allowed to call the relay |
| `POINTS_FILE` | `points.json` | Falls back to `points.example.json` |

Notes:
- The relay only reads. It has no write endpoint.
- Quick tunnels get a new URL each time you start them. For a stable address, use a named
  Cloudflare tunnel or Tailscale Funnel later.
- To change the token, delete `.token` and restart. Old links stop working.
