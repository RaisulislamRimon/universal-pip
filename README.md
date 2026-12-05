# Universal PiP

**English** | [বাংলা](README.bn.md)

A Manifest V3 browser extension that pops video (and almost anything else) out of a page into a floating window. It uses a three-tier strategy instead of relying on one fragile API.

```
Tier 1  native <video> PiP        best quality, DRM-safe, zero CPU
Tier 2  Document PiP              arbitrary DOM / custom players
Tier 3  tab capture + crop        canvas, WebGL, closed shadow DOM, odd players
```

Most PiP extensions only do Tier 1 with `document.querySelector('video')`, which is why they fail on embedded players, shadow DOM, canvas players, and sites that disable PiP. This extension scans every frame and every open shadow root, then falls back to capturing the tab's pixels when native PiP is not possible.

---

## Install (unpacked)

1. Open `chrome://extensions`.
2. Turn on **Developer mode**.
3. Click **Load unpacked** and select this folder (`universal-pip`).
4. Pin the extension to the toolbar.

Requires Chrome/Edge 116+ (Document Picture-in-Picture).

## Use

- **Hover button** — point at any video and a small PiP button appears wherever you choose in Settings (top-right by default). There are eight positions: four corners and four edge centers. Clicking it tries native PiP first, then Document PiP. Turn it off with *Show a PiP button when hovering a video*; change the position with *Hover button position*.
- **Auto PiP on tab switch** (on by default) — *Keep a playing video floating when I switch tabs* is enabled in Settings by default. Leaving a tab that is already playing a video makes the extension try native PiP; returning to that tab closes the PiP it opened. PiP that you opened yourself is left alone. This is best-effort (see the limits below); when Chrome refuses because the last click was too old, a short reminder appears as you return to the tab. Turn it off in Settings if you prefer videos to stay in their tab.
- **Toolbar popup** — lists every video on the page (including iframes and shadow DOM). The top result is marked **Best**. Click **Picture-in-Picture** or **Capture**.
- **Keyboard** — `Alt+P` toggles PiP on the largest video. Change it at `chrome://extensions/shortcuts`.
- **Capture whole tab** — works even when there is no `<video>` at all (canvas players, WebGL, closed shadow DOM).
- **Corner button** (optional) — enable *Show a PiP button on every page* in Settings. Clicking it uses Document PiP, which needs a real click inside the page.

The hover button is skipped for tiny previews (under 220×120), videos that have not loaded metadata, and anything already in PiP. If both PiP paths fail, a short hint points to Capture mode in the toolbar popup.

Capture mode opens a player window sized to the video, crops it to the video area, and offers **Always on top** (native PiP on the capture). Chrome needs a real click inside the new window for that, so the automatic attempt usually falls back to a hint; one click makes it float. The source tab is muted as soon as the stream is live, so you don't hear the audio twice, and it is unmuted when capture stops. Use **Re-fit** after scrolling the page.

## Test page

The fixture generates its own video with `canvas.captureStream()`, so it works offline:

```powershell
node test/serve.mjs
# open http://127.0.0.1:8123/fixture.html
```

It contains a normal video, an open-shadow-DOM video, a video with `disablepictureinpicture`, a canvas-only player, and a same-origin iframe.

## How it works

```
manifest.json
src/
  background/background.js   orchestrates frames, starts capture, keeps state
  content/content.js         detection, native PiP, Document PiP, overlay
  player/player.html|js|css  tab-capture window (crop + always-on-top)
  popup/                     toolbar UI
  options/                   settings
  shared/settings.js         defaults for extension pages
test/                        manual fixture + tiny static server
tools/make-icons.ps1         regenerates icons/*.png
```

Flow:

1. The popup asks the background worker for candidates.
2. The background worker enumerates frames with `chrome.webNavigation.getAllFrames` and sends `SCAN` to each content script.
3. Each content script walks the document plus every open shadow root, scores videos by visible area × playing × ready state, and returns serializable candidates.
4. `ENTER_PIP` is routed to the candidate's frame. The content script strips `disablePictureInPicture` and calls `requestPictureInPicture()`.
5. If that fails, the popup offers **Capture mode**: `chrome.tabCapture.getMediaStreamId()` → a player window calls `getUserMedia` with the stream ID → CSS-crops the captured tab to the video rectangle.
6. Capture state lives in `chrome.storage.session`, so it survives service-worker suspension.
7. With *Keep a playing video floating when I switch tabs* on, `chrome.tabs.onActivated` remembers the tab you left and sends `AUTO_ENTER_PIP` to the best playing video there. Returning sends `EXIT_AUTO_PIP`; the content script closes only the PiP it tracked as automatic, so manual PiP stays open.

### Permissions

| Permission | Why |
|---|---|
| `activeTab` | invoke capture from the toolbar |
| `storage` | settings + capture session state |
| `tabs` | tab title, mute state, cleanup |
| `tabCapture` | Tier 3 capture |
| `webNavigation` | enumerate frames for scanning |
| `<all_urls>` | scan/capture any site |

## Known limits (and why they exist)

- **DRM (Netflix, Disney+, etc.)** — native PiP works, tab capture usually renders black. Use the native button, not Capture mode.
- **Cross-origin iframe + Capture** — the iframe's position inside the tab cannot be read, so capture falls back to the whole tab. Same-origin iframes are cropped precisely.
- **Closed shadow DOM** — JavaScript cannot see inside it. Capture mode still works on the whole tab.
- **Document PiP needs a user gesture** — a toolbar click does not count for the page, so it is exposed through the hover button and optional corner button.
- **Automatic PiP is best-effort** — Chrome only accepts `requestPictureInPicture()` without a fresh user gesture for a short window after you interact with the page (or when a PiP window is already open). A tab switch usually happens later, so a long-running video often will not pop out automatically; use the hover button, or enable Chrome's browser-initiated Auto PiP flag for the fully automatic per-site experience. If Chrome refuses, a short reminder appears when you return to that tab. The extension never auto-closes PiP you opened yourself.
- **Always-on-top needs one click** — PiP requires transient activation in the window that owns the video, and a freshly opened capture window has none. The button always works.
- **Restricted pages** — `chrome://`, the Web Store, and the PDF viewer cannot be scanned or captured.
- **Mobile** — Chrome for Android has no page-level PiP API; iOS extensions cannot tab-capture. This is a desktop extension.
- **Firefox** — native PiP works, but there is no `tabCapture` equivalent, so Tier 3 is Chromium-only.
- **`Permissions-Policy: picture-in-picture=()`** — a page can block Tier 1 in an iframe; Tier 3 bypasses it.

## Troubleshooting

- **"No video found"** — the player may be canvas-only or in closed shadow DOM. Use **Capture whole tab**.
- **Capture window is black** — likely DRM. Use native PiP.
- **Capture is off-center after scrolling** — click **Fit** in the player window.
- **Capture did not float automatically** — click **Always on top** in the player window; Chrome requires activation in that window.
- **No audio in capture** — check that the source tab is not muted before starting; the extension mutes it after the stream is live.
- **Extension not updating after edits** — click the reload icon on `chrome://extensions`.

## Roadmap

- Region Capture (`CropTarget`) instead of CSS cropping, so cross-origin iframes crop precisely and follow scroll automatically.
- Per-site overrides ("always use capture here").
- Optional floating in-page control with drag + snap.
- Firefox/Safari builds with graceful Tier 1 only.
