# Shipping Chromium with this app — the numbers, and the recommendation

**Recommendation: do not enable the browser transport on the current Fly
deployment.** It is off by default in code (`WEB_BROWSER_ENABLED` unset), the
default `Dockerfile` does not contain Chromium, and nothing in the app changes
until someone deliberately turns both on.

The feature works. This document is about whether the current *deployment* can
afford it.

## Memory

Measured on this repo's own transport (`server/browserFetch.js`), one shared
browser, one context, headless shell, images/media/fonts blocked, on a trivial
local page — PSS across all Chromium processes:

| what | processes | resident (PSS) |
| --- | --- | --- |
| browser launched, one page rendered | 6 | ~135 MB |
| two contexts open at once (the default cap) | 6 | ~140 MB |

That is the floor, on a page with no images, no ads and a tiny DOM. A real
news or docs page — the kind the council would actually be sent at — routinely
lands between 250 MB and 400 MB in the renderer alone, and a page that is
hostile or merely badly built can go higher.

The Node process itself sits around 60–90 MB.

The Fly machine in `deploy/fly/app.fly.toml` is **512 MB, shared-cpu-1x**, with
no swap. 80 MB of Node plus a floor of 135 MB leaves roughly 300 MB of
headroom, and a single ordinary content page eats most or all of it. The
failure mode is not a slow page: it is the OOM killer taking the whole machine
down mid-request, for every user, because one person pasted a heavy link.

What it would actually take:

* **1 GB** — works for light pages, still one bad page away from an OOM.
* **2 GB** — what I would want before enabling this for real traffic, with
  `WEB_BROWSER_MAX_CONTEXTS=1` and the byte budget left at its default.

Deliberately **not** changed here: `app.fly.toml` still says 512 MB. Raising it
is a billing decision, and this repo is on a free/cheap tier on purpose.

## Image size

| component | size |
| --- | --- |
| `playwright-core` (npm) | ~9 MB |
| `chromium-headless-shell` browser build | ~320 MB |
| full `chromium` build (not needed here) | ~600 MB |
| system libraries `--with-deps` adds to `node:20-slim` | ~120–180 MB |

So `deploy/docker/Dockerfile.browser` is roughly **+450 MB** over the default
image — call it a 2.5–3.5x increase depending on what the base already carries.
That is slower deploys, a bigger registry bill, and a much larger patch surface
to keep current.

## The sandbox

The default `Dockerfile` runs as the unprivileged `node` user. Chromium's own
renderer sandbox needs an unprivileged user namespace, and Docker's default
seccomp profile blocks the `clone` flags it uses — which is why every
tutorial reaches for `--no-sandbox`.

`--no-sandbox` is a genuine weakening, not a formality: it removes the
containment between a renderer parsing attacker-controlled HTML/JS and the
process running your app. A renderer exploit then has the app's privileges,
the app's filesystem, and the app's network position — which for this app
includes the FreeLLMAPI router credentials.

So:

* `Dockerfile.browser` leaves the sandbox **on**. Run the container with
  `--security-opt seccomp=unconfined` (or a Chromium-aware seccomp profile) so
  the user namespace can be created. On Fly, machines are Firecracker VMs
  without Docker's seccomp layer, so the sandbox generally works as-is.
* If a platform genuinely cannot allow user namespaces, `WEB_BROWSER_NO_SANDBOX=true`
  adds `--no-sandbox`. It is an env flag rather than a default precisely so
  that choosing it is visible. Do not set it on a machine that holds
  credentials you care about.

## If you enable it anyway

```
WEB_BROWSER_ENABLED=true          # honour `browser: true` on a request
WEB_BROWSER_DEFAULT=false         # do NOT render every web request in Chromium
WEB_BROWSER_MAX_CONTEXTS=1        # one page at a time on a small machine
WEB_BROWSER_TIMEOUT_MS=15000
WEB_BROWSER_MAX_BYTES=4194304
```

And watch the machine's memory before letting anyone else use it.
