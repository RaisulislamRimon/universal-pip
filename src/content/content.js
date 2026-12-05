/**
 * Universal PiP - content script
 *
 * Runs in every frame. Finds <video> elements (including open shadow DOM),
 * enters native Picture-in-Picture, and can move a video into a Document PiP
 * window when the user clicks the in-page button (Document PiP needs a real
 * user gesture in the page). Native PiP can also be opened automatically when
 * the tab goes to the background, when that setting is enabled.
 *
 * The tab-capture fallback is orchestrated by the background worker and the
 * player window, because a content script cannot capture the tab itself.
 */
(() => {
  'use strict';

  if (globalThis.__universalPipLoaded) return;
  globalThis.__universalPipLoaded = true;

  const DEFAULTS = {
    showVideoButton: true,
    videoButtonPosition: 'top-right',
    showOverlayButton: false,
    autoPipOnTabSwitch: true,
    muteSource: true,
    capturePadding: 0,
  };

  const VIDEO_BUTTON_SIZE = 32;
  const VIDEO_BUTTON_MARGIN = 8;
  const VIDEO_BUTTON_MIN_WIDTH = 220;
  const VIDEO_BUTTON_MIN_HEIGHT = 120;
  const VIDEO_BUTTON_POSITIONS = [
    'top-left',
    'top-center',
    'top-right',
    'right-center',
    'bottom-right',
    'bottom-center',
    'bottom-left',
    'left-center',
  ];

  const state = {
    ids: new WeakMap(),
    seq: 1,
    settings: { ...DEFAULTS },
    overlay: null,
    videoHover: null,
    docPip: null,
    autoPip: null,
    autoAttempt: null,
    autoFailure: null,
    notice: null,
  };

  const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

  /* ------------------------------------------------------------------ *
   * Detection
   * ------------------------------------------------------------------ */

  function collectVideos() {
    const out = [];
    const seenRoots = new Set();
    const seenVideos = new Set();

    const visit = (root) => {
      if (!root || seenRoots.has(root)) return;
      seenRoots.add(root);
      if (typeof root.querySelectorAll !== 'function') return;

      for (const video of root.querySelectorAll('video')) {
        if (!seenVideos.has(video)) {
          seenVideos.add(video);
          out.push(video);
        }
      }
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) visit(el.shadowRoot);
      }
    };

    visit(document);
    return out;
  }

  function elementId(el) {
    let id = state.ids.get(el);
    if (!id) {
      id = `v${state.seq++}`;
      state.ids.set(el, id);
    }
    return id;
  }

  function viewportInfo() {
    return {
      width: window.innerWidth,
      height: window.innerHeight,
      dpr: window.devicePixelRatio || 1,
      scrollX: Math.round(window.scrollX),
      scrollY: Math.round(window.scrollY),
      pageWidth: document.documentElement.scrollWidth,
      pageHeight: document.documentElement.scrollHeight,
    };
  }

  /**
   * Viewport of the tab (top frame). Tab-capture coordinates are relative to
   * the whole tab, so an iframe crop must be clamped with these dimensions,
   * not with the iframe's own smaller viewport.
   */
  function tabViewportInfo() {
    if (window === window.top) return viewportInfo();
    try {
      const top = window.top;
      return {
        width: top.innerWidth,
        height: top.innerHeight,
        dpr: top.devicePixelRatio || 1,
        scrollX: Math.round(top.scrollX),
        scrollY: Math.round(top.scrollY),
        pageWidth: top.document.documentElement.scrollWidth,
        pageHeight: top.document.documentElement.scrollHeight,
      };
    } catch {
      return null;
    }
  }

  function clampRect(rect) {
    const x = clamp(rect.left, 0, window.innerWidth);
    const y = clamp(rect.top, 0, window.innerHeight);
    const right = clamp(rect.right, 0, window.innerWidth);
    const bottom = clamp(rect.bottom, 0, window.innerHeight);
    return {
      x: Math.round(x),
      y: Math.round(y),
      width: Math.max(0, Math.round(right - x)),
      height: Math.max(0, Math.round(bottom - y)),
    };
  }

  /**
   * Offset of this frame inside the tab, for tab-capture cropping.
   * Returns null for cross-origin frames, where the offset cannot be read.
   */
  function frameOffset() {
    let x = 0;
    let y = 0;
    let current = window;
    try {
      while (current !== current.top) {
        const frame = current.frameElement;
        if (!frame) return null;
        const rect = frame.getBoundingClientRect();
        x += rect.left + frame.clientLeft;
        y += rect.top + frame.clientTop;
        current = current.parent;
      }
    } catch {
      return null;
    }
    return { x: Math.round(x), y: Math.round(y) };
  }

  function tabRectFor(rect) {
    if (window === window.top) return rect;
    const offset = frameOffset();
    if (!offset) return null;
    return {
      x: rect.x + offset.x,
      y: rect.y + offset.y,
      width: rect.width,
      height: rect.height,
    };
  }

  function visibility(el) {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const onScreen =
      rect.width >= 16 &&
      rect.height >= 16 &&
      rect.bottom > 0 &&
      rect.right > 0 &&
      rect.top < window.innerHeight &&
      rect.left < window.innerWidth;
    const styled =
      style.display !== 'none' &&
      style.visibility !== 'hidden' &&
      Number(style.opacity || 1) > 0.01;
    return {
      rect,
      visible: el.isConnected && onScreen && styled,
    };
  }

  function scoreVideo(video) {
    const { rect, visible } = visibility(video);
    if (!visible) return -1;
    let score = Math.max(1, rect.width * rect.height);
    if (video.readyState >= 2) score *= 1.5;
    if (!video.paused && !video.ended) score *= 2;
    if (video.videoWidth > 0 && video.videoHeight > 0) score *= 1.2;
    return Math.round(score);
  }

  function safeSrc(src) {
    if (!src) return '';
    try {
      const url = new URL(src, location.href);
      if (url.protocol === 'blob:' || url.protocol === 'data:') {
        return `${url.protocol}(inline)`;
      }
      return `${url.origin}${url.pathname}`.slice(0, 160);
    } catch {
      return String(src).slice(0, 160);
    }
  }

  function serialize(video) {
    const { rect, visible } = visibility(video);
    const clamped = clampRect(rect);
    return {
      id: elementId(video),
      title: (document.title || '').slice(0, 120),
      src: safeSrc(video.currentSrc || video.src),
      width: video.videoWidth || Math.round(rect.width),
      height: video.videoHeight || Math.round(rect.height),
      displayWidth: Math.round(rect.width),
      displayHeight: Math.round(rect.height),
      paused: video.paused,
      ended: video.ended,
      muted: video.muted,
      readyState: video.readyState,
      duration: Number.isFinite(video.duration) ? Math.round(video.duration) : null,
      currentTime: Math.round(video.currentTime || 0),
      hasAudio: Boolean(
        video.mozHasAudio ||
          video.webkitAudioDecodedByteCount ||
          (video.audioTracks && video.audioTracks.length)
      ),
      canNative: document.pictureInPictureEnabled !== false,
      disablePiP: Boolean(video.disablePictureInPicture),
      rect: clamped,
      tabRect: tabRectFor(clamped),
      visible,
      score: scoreVideo(video),
      isTop: window === window.top,
      frameUrl: location.href,
      host: (() => {
        try {
          return new URL(location.href).host;
        } catch {
          return '';
        }
      })(),
    };
  }

  function scan() {
    const candidates = [];
    for (const video of collectVideos()) {
      const item = serialize(video);
      if (item.visible && item.score >= 0) candidates.push(item);
    }
    candidates.sort((a, b) => b.score - a.score);
    return candidates;
  }

  function findVideo(id) {
    scan(); // Re-registers ids for every connected element.
    for (const video of collectVideos()) {
      if (state.ids.get(video) === id) return video;
    }
    return null;
  }

  /* ------------------------------------------------------------------ *
   * Native PiP
   * ------------------------------------------------------------------ */

  function waitFor(el, event, timeout) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        el.removeEventListener(event, onEvent);
        reject(new Error(`Timed out waiting for ${event}`));
      }, timeout);
      function onEvent() {
        clearTimeout(timer);
        resolve();
      }
      el.addEventListener(event, onEvent, { once: true });
    });
  }

  function friendlyError(err) {
    const name = err && err.name ? err.name : '';
    if (name === 'NotAllowedError') {
      return 'The page blocked Picture-in-Picture, or the click did not count as a user gesture. Try Capture mode instead.';
    }
    if (name === 'NotSupportedError') {
      return 'This player does not expose a normal video element. Try Capture mode instead.';
    }
    if (name === 'InvalidStateError') {
      return 'The video is not ready yet. Start playback, then try again.';
    }
    return (err && err.message) || String(err) || 'Picture-in-Picture failed.';
  }

  async function enterNative(video) {
    if (document.pictureInPictureEnabled === false) {
      throw new DOMException('Picture-in-Picture is disabled in this browser.', 'NotSupportedError');
    }
    if (video.disablePictureInPicture) {
      video.disablePictureInPicture = false;
      video.removeAttribute('disablepictureinpicture');
    }
    if (document.pictureInPictureElement === video) return;

    if (document.pictureInPictureElement) {
      await document.exitPictureInPicture().catch(() => {});
    }
    if (video.readyState === 0) {
      await waitFor(video, 'loadedmetadata', 4000).catch(() => {});
    }
    await video.requestPictureInPicture();
  }

  /* ------------------------------------------------------------------ *
   * Automatic PiP while the tab is in the background
   *
   * Chrome only allows requestPictureInPicture() for a short window after a
   * real interaction (or when PiP is already open), so this is best-effort.
   * The top frame tries first on visibilitychange to keep that window as
   * short as possible; the background worker retries for videos in iframes.
   * Only PiP opened here is remembered in state.autoPip and closed again;
   * a manually opened PiP window is left alone.
   * ------------------------------------------------------------------ */

  function autoPipCandidate(candidateId) {
    if (candidateId) {
      const requested = findVideo(candidateId);
      if (
        requested &&
        !requested.paused &&
        !requested.ended &&
        requested.readyState >= 1
      ) {
        return requested;
      }
    }

    let best = null;
    let bestScore = -1;
    for (const video of collectVideos()) {
      if (!video.isConnected) continue;
      if (video.paused || video.ended || video.readyState < 1) continue;
      const score = scoreVideo(video);
      if (score > bestScore) {
        best = video;
        bestScore = score;
      }
    }
    return best;
  }

  async function runAutoEnter(candidateId) {
    if (!state.settings.autoPipOnTabSwitch) {
      return { ok: false, code: 'disabled', message: 'Auto PiP is off in Settings.' };
    }
    if (document.visibilityState === 'visible') {
      return { ok: false, code: 'tab-visible' };
    }
    if (state.docPip) {
      return { ok: false, code: 'busy' };
    }
    if (state.autoPip) {
      return { ok: true, method: 'native', already: true };
    }
    if (document.pictureInPictureElement) {
      return { ok: false, code: 'busy' };
    }

    const video = autoPipCandidate(candidateId);
    if (!video) {
      return { ok: false, code: 'no-playing-video' };
    }

    try {
      await enterNative(video);
      // If the user came back while the request was pending, undo it instead
      // of leaving a PiP that no visibilitychange will close.
      if (document.visibilityState === 'visible') {
        if (document.pictureInPictureElement === video) {
          await document.exitPictureInPicture().catch(() => {});
        }
        return { ok: false, code: 'tab-visible' };
      }
      state.autoPip = video;
      state.autoFailure = null;
      return { ok: true, method: 'native' };
    } catch (err) {
      return {
        ok: false,
        code: (err && err.name) || 'error',
        message: friendlyError(err),
      };
    }
  }

  function autoEnterPip(candidateId) {
    if (state.autoAttempt) return state.autoAttempt;
    state.autoAttempt = runAutoEnter(candidateId).finally(() => {
      state.autoAttempt = null;
    });
    return state.autoAttempt;
  }

  async function autoExitPip() {
    const video = state.autoPip;
    if (!video) return { ok: false, code: 'not-auto' };

    state.autoPip = null;
    if (document.pictureInPictureElement === video) {
      await document.exitPictureInPicture().catch(() => {});
    }
    return { ok: true, method: 'native', action: 'exit' };
  }

  /**
   * Chrome rejects a hidden-tab PiP request when the last click is too old.
   * Remember that failure so the top frame can explain it when the user
   * comes back, instead of silently doing nothing.
   */
  function noteAutoFailure(result) {
    if (!result || result.ok) return;
    if (result.code !== 'NotAllowedError') return;
    if (document.visibilityState !== 'hidden') return;
    // A late failure from one frame must not nag the user when another frame
    // already opened the floating video.
    if (state.autoPip || document.pictureInPictureElement || state.docPip) return;
    state.autoFailure = { code: result.code, at: Date.now() };
  }

  function ensureNotice() {
    if (state.notice) return state.notice;
    if (window !== window.top || !document.documentElement) return null;

    const host = document.createElement('div');
    host.style.cssText =
      'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
    const root = host.attachShadow({ mode: 'closed' });

    const text = document.createElement('div');
    text.setAttribute('role', 'status');
    text.style.cssText = [
      'position: fixed',
      'left: 50%',
      'bottom: 22px',
      'box-sizing: border-box',
      'max-width: min(440px, calc(100vw - 32px))',
      'padding: 10px 14px',
      'border: 1px solid rgba(255, 255, 255, .16)',
      'border-radius: 10px',
      'background: rgba(9, 13, 24, .94)',
      'color: #e7ecff',
      'font: 600 12px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif',
      'text-align: center',
      'box-shadow: 0 10px 30px rgba(0, 0, 0, .5)',
      'opacity: 0',
      'visibility: hidden',
      'pointer-events: none',
      'transform: translate(-50%, 8px)',
      'transition: opacity .16s ease, transform .16s ease',
    ].join(';') + ';';

    root.append(text);
    document.documentElement.appendChild(host);
    state.notice = { host, root, text, timer: 0 };
    return state.notice;
  }

  function showNotice(message, timeout = 5200) {
    const notice = ensureNotice();
    if (!notice) return;
    notice.text.textContent = message;
    notice.text.style.opacity = '1';
    notice.text.style.visibility = 'visible';
    notice.text.style.transform = 'translate(-50%, 0)';
    clearTimeout(notice.timer);
    notice.timer = setTimeout(() => {
      notice.text.style.opacity = '0';
      notice.text.style.visibility = 'hidden';
      notice.text.style.transform = 'translate(-50%, 8px)';
    }, timeout);
  }

  function onVisibilityChange() {
    if (document.hidden) {
      if (!state.settings.autoPipOnTabSwitch) return;
      if (state.autoPip || document.pictureInPictureElement || state.docPip) return;
      // The top frame keeps the activation window short. If the video lives in
      // an iframe, the background worker retries there over messaging.
      if (window !== window.top) return;
      autoEnterPip()
        .then((result) => noteAutoFailure(result))
        .catch(() => {});
      return;
    }

    const hadAutoPip = Boolean(state.autoPip);
    if (hadAutoPip) autoExitPip().catch(() => {});

    const failure = state.autoFailure;
    state.autoFailure = null;
    if (!hadAutoPip && failure && Date.now() - failure.at < 90000) {
      showNotice(
        'Auto PiP needs a click just before switching tabs. Press Alt+P to pop the video out.'
      );
    }
  }

  /* ------------------------------------------------------------------ *
   * Document PiP (needs a user gesture in this page)
   * ------------------------------------------------------------------ */

  async function enterDocumentPip(video) {
    if (!('documentPictureInPicture' in window)) {
      throw new Error('Document Picture-in-Picture is not supported in this browser.');
    }
    if (state.docPip) {
      state.docPip.win.close();
      state.docPip = null;
    }

    const rect = video.getBoundingClientRect();
    const aspect = rect.width > 0 && rect.height > 0 ? rect.height / rect.width : 9 / 16;
    const width = Math.round(clamp(rect.width || 480, 280, 720));
    const height = Math.round(clamp(width * aspect, 160, 560));

    const win = await documentPictureInPicture.requestWindow({
      width,
      height,
      disallowReturnToOpener: false,
    });

    const doc = win.document;
    doc.title = 'Universal PiP';

    Object.assign(doc.documentElement.style, { height: '100%' });
    Object.assign(doc.body.style, {
      margin: '0',
      height: '100%',
      background: '#070b16',
      overflow: 'hidden',
    });

    const stage = doc.createElement('div');
    Object.assign(stage.style, {
      position: 'absolute',
      inset: '0',
      display: 'grid',
      placeItems: 'center',
    });

    const placeholder = document.createComment('universal-pip');
    const parent = video.parentNode;
    const originalStyle = video.style.cssText;
    const originalControls = video.controls;
    if (parent) parent.insertBefore(placeholder, video);

    video.controls = true;
    Object.assign(video.style, {
      width: '100%',
      height: '100%',
      objectFit: 'contain',
      background: '#000',
    });

    try {
      stage.appendChild(video);
    } catch (error) {
      placeholder.remove();
      win.close();
      throw error;
    }
    video.play().catch(() => {});

    const close = doc.createElement('button');
    close.className = 'close';
    close.type = 'button';
    close.textContent = '\u00d7';
    close.title = 'Close Picture-in-Picture';
    Object.assign(close.style, {
      position: 'fixed',
      top: '10px',
      right: '10px',
      zIndex: '10',
      width: '30px',
      height: '30px',
      border: '0',
      borderRadius: '999px',
      background: 'rgba(10, 14, 26, .72)',
      color: '#fff',
      font: '18px/1 system-ui, sans-serif',
      cursor: 'pointer',
    });
    close.addEventListener('click', () => win.close());

    doc.body.append(stage, close);

    state.docPip = {
      win,
      video,
      parent,
      placeholder,
      originalStyle,
      originalControls,
    };

    win.addEventListener('pagehide', () => {
      try {
        if (placeholder.parentNode) {
          placeholder.parentNode.insertBefore(video, placeholder);
        } else if (parent && parent.isConnected) {
          parent.appendChild(video);
        } else if (document.body) {
          document.body.appendChild(video);
        }
        placeholder.remove();
        video.style.cssText = originalStyle;
        video.controls = originalControls;
        video.play().catch(() => {});
      } catch {
        /* The page may already be gone. */
      }
      state.docPip = null;
    });
  }

  /* ------------------------------------------------------------------ *
   * In-page button (optional, gives Document PiP a real user gesture)
   * ------------------------------------------------------------------ */

  function ensureOverlay() {
    if (state.overlay || window !== window.top || !document.documentElement) return;

    const host = document.createElement('div');
    host.style.cssText =
      'position:fixed;right:18px;bottom:18px;z-index:2147483647;pointer-events:auto;';
    const root = host.attachShadow({ mode: 'closed' });

    const button = document.createElement('button');
    button.type = 'button';
    button.title = 'Pop the largest video out of this page';
    Object.assign(button.style, {
      display: 'inline-flex',
      alignItems: 'center',
      gap: '7px',
      padding: '9px 13px',
      border: '1px solid rgba(255,255,255,.14)',
      borderRadius: '999px',
      cursor: 'pointer',
      background: 'linear-gradient(135deg, #4f46e5, #7c3aed)',
      color: '#fff',
      font: '600 12px/1 system-ui, -apple-system, "Segoe UI", sans-serif',
      boxShadow: '0 8px 24px rgba(15, 23, 42, .45)',
      opacity: '.92',
    });
    button.addEventListener('mouseenter', () => {
      button.style.opacity = '1';
    });
    button.addEventListener('mouseleave', () => {
      button.style.opacity = '.92';
    });

    const svg = createPipGlyph(13);

    const label = document.createElement('span');
    label.textContent = 'PiP';
    button.append(svg, label);

    button.addEventListener('click', async () => {
      const best = scan()[0];
      if (!best) {
        label.textContent = 'No video';
        setTimeout(() => {
          label.textContent = 'PiP';
        }, 1600);
        return;
      }
      const video = findVideo(best.id);
      if (!video) return;
      try {
        await enterDocumentPip(video);
      } catch {
        try {
          await enterNative(video);
        } catch {
          button.title =
            'Could not open PiP here. Use the toolbar popup and choose Capture mode.';
        }
      }
    });

    root.append(button);
    document.documentElement.appendChild(host);
    state.overlay = host;
  }

  function removeOverlay() {
    if (state.overlay) {
      state.overlay.remove();
      state.overlay = null;
    }
  }

  /* ------------------------------------------------------------------ *
   * Hover control (appears over the video the pointer is on)
   * ------------------------------------------------------------------ */

  function pageFullscreen() {
    if (document.fullscreenElement) return true;
    try {
      return Boolean(window.top.document.fullscreenElement);
    } catch {
      return false;
    }
  }

  function hoverEligible(video) {
    if (!video || !video.isConnected) return false;
    if (!state.settings.showVideoButton) return false;
    if (document.pictureInPictureElement === video) return false;
    if (state.docPip && state.docPip.video === video) return false;
    if (pageFullscreen()) return false;
    if (video.readyState < 1) return false;

    const { rect, visible } = visibility(video);
    if (!visible) return false;
    return rect.width >= VIDEO_BUTTON_MIN_WIDTH && rect.height >= VIDEO_BUTTON_MIN_HEIGHT;
  }

  /**
   * Finds the video under the pointer. The composed path catches videos inside
   * open shadow roots; elementsFromPoint catches videos under player overlays.
   */
  function videoAtPoint(x, y, path) {
    for (const node of path || []) {
      if (node && node.tagName === 'VIDEO') return node;
    }
    let stack = [];
    try {
      stack = document.elementsFromPoint(x, y);
    } catch {
      stack = [];
    }
    for (const node of stack) {
      if (node && node.tagName === 'VIDEO') return node;
    }
    return null;
  }

  function createPipGlyph(size = 15) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('aria-hidden', 'true');
    Object.assign(svg.style, { width: `${size}px`, height: `${size}px` });

    const screen = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    screen.setAttribute('x', '1.2');
    screen.setAttribute('y', '2.2');
    screen.setAttribute('width', '13.6');
    screen.setAttribute('height', '9.6');
    screen.setAttribute('rx', '1.6');
    screen.setAttribute('stroke', 'currentColor');
    screen.setAttribute('stroke-width', '1.3');

    const inset = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    inset.setAttribute('x', '8.4');
    inset.setAttribute('y', '8');
    inset.setAttribute('width', '5.2');
    inset.setAttribute('height', '4.4');
    inset.setAttribute('rx', '.9');
    inset.setAttribute('fill', 'currentColor');

    svg.append(screen, inset);
    return svg;
  }

  function hoverFailureMessage(err) {
    const name = err && err.name ? err.name : '';
    if (name === 'NotAllowedError') {
      return 'This page blocked Picture-in-Picture for that click. Open the toolbar popup to use Capture mode.';
    }
    if (name === 'NotSupportedError') {
      return 'This player does not expose a normal video element. Open the toolbar popup to use Capture mode.';
    }
    return 'Picture-in-Picture could not start here. Open the toolbar popup to use Capture mode.';
  }

  function setVideoHoverVisible(hover, visible) {
    if (!hover) return;
    const style = hover.button.style;
    style.opacity = visible ? '1' : '0';
    style.visibility = visible ? 'visible' : 'hidden';
    style.pointerEvents = visible ? 'auto' : 'none';
    style.transform = visible ? 'scale(1)' : 'scale(.85)';
    hover.button.classList.toggle('upip-show', visible);
  }

  function setVideoHoverHintVisible(hover, visible) {
    if (!hover) return;
    const style = hover.hint.style;
    style.opacity = visible ? '1' : '0';
    style.visibility = visible ? 'visible' : 'hidden';
    style.transform = visible ? 'translate(-50%, 0)' : 'translate(-50%, 8px)';
    hover.hint.classList.toggle('upip-show', visible);
  }

  function showVideoHoverHint(message) {
    const hover = state.videoHover;
    if (!hover) return;
    hover.hint.textContent = message;
    setVideoHoverHintVisible(hover, true);
    clearTimeout(hover.hintTimer);
    hover.hintTimer = setTimeout(() => {
      setVideoHoverHintVisible(hover, false);
    }, 4200);
  }

  function normalizeVideoButtonPosition(value) {
    return VIDEO_BUTTON_POSITIONS.includes(value)
      ? value
      : DEFAULTS.videoButtonPosition;
  }

  function positionVideoHover(hover) {
    if (!hover || !hover.video) return;
    const rect = hover.video.getBoundingClientRect();
    const position = normalizeVideoButtonPosition(
      state.settings.videoButtonPosition
    );
    const margin = VIDEO_BUTTON_MARGIN;
    const maxLeft = Math.max(margin, window.innerWidth - VIDEO_BUTTON_SIZE - margin);
    const maxTop = Math.max(margin, window.innerHeight - VIDEO_BUTTON_SIZE - margin);
    const centerLeft = rect.left + (rect.width - VIDEO_BUTTON_SIZE) / 2;
    const centerTop = rect.top + (rect.height - VIDEO_BUTTON_SIZE) / 2;
    let left;
    let top;

    switch (position) {
      case 'top-left':
        left = rect.left + margin;
        top = rect.top + margin;
        break;
      case 'top-center':
        left = centerLeft;
        top = rect.top + margin;
        break;
      case 'right-center':
        left = rect.right - VIDEO_BUTTON_SIZE - margin;
        top = centerTop;
        break;
      case 'bottom-right':
        left = rect.right - VIDEO_BUTTON_SIZE - margin;
        top = rect.bottom - VIDEO_BUTTON_SIZE - margin;
        break;
      case 'bottom-center':
        left = centerLeft;
        top = rect.bottom - VIDEO_BUTTON_SIZE - margin;
        break;
      case 'bottom-left':
        left = rect.left + margin;
        top = rect.bottom - VIDEO_BUTTON_SIZE - margin;
        break;
      case 'left-center':
        left = rect.left + margin;
        top = centerTop;
        break;
      case 'top-right':
      default:
        left = rect.right - VIDEO_BUTTON_SIZE - margin;
        top = rect.top + margin;
        break;
    }

    hover.button.style.left = `${Math.round(clamp(left, margin, maxLeft))}px`;
    hover.button.style.top = `${Math.round(clamp(top, margin, maxTop))}px`;
  }

  function showVideoHover(video) {
    const hover = state.videoHover;
    if (!hover) return;
    clearTimeout(hover.hideTimer);
    hover.hideTimer = 0;
    hover.video = video;
    positionVideoHover(hover);
    setVideoHoverVisible(hover, true);
  }

  function scheduleVideoHoverHide(hover) {
    if (!hover || hover.hideTimer) return;
    hover.hideTimer = setTimeout(() => {
      hover.hideTimer = 0;
      hideVideoHover();
    }, 220);
  }

  function hideVideoHover() {
    const hover = state.videoHover;
    if (!hover) return;
    clearTimeout(hover.hideTimer);
    hover.hideTimer = 0;
    hover.video = null;
    setVideoHoverVisible(hover, false);
  }

  function ensureVideoHover() {
    if (state.videoHover || !document.documentElement) return;

    const host = document.createElement('div');
    host.style.cssText =
      'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
    const root = host.attachShadow({ mode: 'closed' });

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'upip-video-button';
    button.title = 'Picture-in-Picture';
    button.setAttribute('aria-label', 'Picture-in-Picture');
    button.style.cssText = [
      'all: initial',
      'position: fixed',
      'left: 0',
      'top: 0',
      'display: grid',
      'place-items: center',
      'box-sizing: border-box',
      `width: ${VIDEO_BUTTON_SIZE}px`,
      `height: ${VIDEO_BUTTON_SIZE}px`,
      'padding: 0',
      'margin: 0',
      'border: 1px solid rgba(255, 255, 255, .22)',
      'border-radius: 9px',
      'background: rgba(9, 13, 24, .78)',
      'color: #fff',
      'cursor: pointer',
      'opacity: 0',
      'visibility: hidden',
      'pointer-events: none',
      'transform: scale(.85)',
      'transition: opacity .12s ease, transform .12s ease, background .12s ease',
      'box-shadow: 0 6px 18px rgba(0, 0, 0, .45)',
      '-webkit-backdrop-filter: blur(8px)',
      'backdrop-filter: blur(8px)',
      '-webkit-appearance: none',
      'appearance: none',
    ].join(';') + ';';
    button.append(createPipGlyph());

    const hint = document.createElement('div');
    hint.className = 'upip-hint';
    hint.setAttribute('role', 'status');
    hint.style.cssText = [
      'all: initial',
      'position: fixed',
      'left: 50%',
      'bottom: 22px',
      'box-sizing: border-box',
      'max-width: min(440px, calc(100vw - 32px))',
      'padding: 10px 14px',
      'border: 1px solid rgba(255, 255, 255, .16)',
      'border-radius: 10px',
      'background: rgba(9, 13, 24, .94)',
      'color: #e7ecff',
      'font: 600 12px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif',
      'text-align: center',
      'box-shadow: 0 10px 30px rgba(0, 0, 0, .5)',
      'opacity: 0',
      'visibility: hidden',
      'pointer-events: none',
      'transform: translate(-50%, 8px)',
      'transition: opacity .16s ease, transform .16s ease',
    ].join(';') + ';';

    const hover = {
      host,
      root,
      button,
      hint,
      video: null,
      pending: null,
      hideTimer: 0,
      hintTimer: 0,
      move: 0,
      frame: 0,
    };

    hover.onPointerMove = (event) => {
      if (event.pointerType && event.pointerType !== 'mouse') return;
      const path = event.composedPath();
      if (path.includes(host)) {
        // The pointer is on the control itself; keep the current target.
        clearTimeout(hover.hideTimer);
        hover.hideTimer = 0;
        return;
      }

      hover.pending = {
        x: event.clientX,
        y: event.clientY,
        path,
      };
      if (hover.move) return;
      hover.move = requestAnimationFrame(() => {
        hover.move = 0;
        const next = hover.pending;
        if (!next) return;
        const video = videoAtPoint(next.x, next.y, next.path);
        if (video && hoverEligible(video)) {
          showVideoHover(video);
        } else {
          scheduleVideoHoverHide(hover);
        }
      });
    };

    hover.onFocusIn = (event) => {
      const video = (event.composedPath() || []).find(
        (node) => node && node.tagName === 'VIDEO'
      );
      if (video && hoverEligible(video)) showVideoHover(video);
    };

    hover.onFocusOut = () => {
      if (hover.video) scheduleVideoHoverHide(hover);
    };

    hover.onScroll = () => {
      if (!hover.video || hover.frame) return;
      hover.frame = requestAnimationFrame(() => {
        hover.frame = 0;
        if (!hover.video) return;
        if (!hoverEligible(hover.video)) {
          hideVideoHover();
          return;
        }
        positionVideoHover(hover);
      });
    };

    hover.onPointerLeave = (event) => {
      if (event.relatedTarget) return;
      scheduleVideoHoverHide(hover);
    };

    hover.onPageHide = () => hideVideoHover();

    hover.onButtonPointerDown = (event) => {
      event.stopPropagation();
    };

    hover.onButtonClick = async (event) => {
      event.preventDefault();
      event.stopPropagation();
      const video = hover.video;
      if (!video) return;

      // Hide before entering PiP so the control never ends up in the frame.
      hideVideoHover();

      try {
        await enterNative(video);
        return;
      } catch (nativeError) {
        try {
          await enterDocumentPip(video);
          return;
        } catch {
          showVideoHoverHint(hoverFailureMessage(nativeError));
        }
      }
    };

    root.append(button, hint);

    button.addEventListener('mouseenter', () => {
      button.style.background = 'rgba(79, 70, 229, .92)';
      button.style.borderColor = 'rgba(255, 255, 255, .4)';
    });
    button.addEventListener('mouseleave', () => {
      button.style.background = 'rgba(9, 13, 24, .78)';
      button.style.borderColor = 'rgba(255, 255, 255, .22)';
    });
    button.addEventListener('focus', () => {
      clearTimeout(hover.hideTimer);
      hover.hideTimer = 0;
    });
    button.addEventListener('blur', () => scheduleVideoHoverHide(hover));

    button.addEventListener('pointerdown', hover.onButtonPointerDown, true);
    button.addEventListener('click', hover.onButtonClick);
    document.addEventListener('pointermove', hover.onPointerMove, true);
    document.addEventListener('focusin', hover.onFocusIn, true);
    document.addEventListener('focusout', hover.onFocusOut, true);
    document.documentElement.addEventListener(
      'pointerleave',
      hover.onPointerLeave,
      true
    );
    window.addEventListener('scroll', hover.onScroll, {
      capture: true,
      passive: true,
    });
    window.addEventListener('resize', hover.onScroll, { passive: true });
    document.addEventListener('fullscreenchange', hover.onPageHide, true);
    document.addEventListener('webkitfullscreenchange', hover.onPageHide, true);
    document.addEventListener('enterpictureinpicture', hover.onPageHide, true);

    document.documentElement.appendChild(host);
    state.videoHover = hover;
  }

  function removeVideoHover() {
    const hover = state.videoHover;
    if (!hover) return;
    state.videoHover = null;

    clearTimeout(hover.hideTimer);
    clearTimeout(hover.hintTimer);
    cancelAnimationFrame(hover.move);
    cancelAnimationFrame(hover.frame);

    hover.button.removeEventListener('pointerdown', hover.onButtonPointerDown, true);
    hover.button.removeEventListener('click', hover.onButtonClick);
    document.removeEventListener('pointermove', hover.onPointerMove, true);
    document.removeEventListener('focusin', hover.onFocusIn, true);
    document.removeEventListener('focusout', hover.onFocusOut, true);
    if (document.documentElement) {
      document.documentElement.removeEventListener(
        'pointerleave',
        hover.onPointerLeave,
        true
      );
    }
    window.removeEventListener('scroll', hover.onScroll, true);
    window.removeEventListener('resize', hover.onScroll);
    document.removeEventListener('fullscreenchange', hover.onPageHide, true);
    document.removeEventListener('webkitfullscreenchange', hover.onPageHide, true);
    document.removeEventListener('enterpictureinpicture', hover.onPageHide, true);

    hover.host.remove();
  }

  function applySettings() {
    if (state.settings.showOverlayButton) ensureOverlay();
    else removeOverlay();

    if (state.settings.showVideoButton) {
      ensureVideoHover();
      positionVideoHover(state.videoHover);
    } else {
      removeVideoHover();
    }
  }

  async function loadSettings() {
    try {
      const stored = await chrome.storage.sync.get(DEFAULTS);
      state.settings = { ...DEFAULTS, ...stored };
      state.settings.videoButtonPosition = normalizeVideoButtonPosition(
        state.settings.videoButtonPosition
      );
    } catch {
      /* Extension context can be invalidated while a page is open. */
    }
    applySettings();
  }

  /* ------------------------------------------------------------------ *
   * Commands from the background worker
   * ------------------------------------------------------------------ */

  async function enterPip(message) {
    const video = findVideo(message.candidateId);
    if (!video) {
      return {
        ok: false,
        code: 'not-found',
        message: 'That video is no longer on the page. Refresh the list and try again.',
      };
    }

    if (message.mode === 'document') {
      try {
        await enterDocumentPip(video);
        return { ok: true, method: 'document' };
      } catch (err) {
        return {
          ok: false,
          code: (err && err.name) || 'error',
          message: friendlyError(err),
          canDocumentPip: false,
        };
      }
    }

    try {
      await enterNative(video);
      return { ok: true, method: 'native' };
    } catch (err) {
      const localRect = clampRect(video.getBoundingClientRect());
      return {
        ok: false,
        code: (err && err.name) || 'error',
        message: friendlyError(err),
        canDocumentPip: 'documentPictureInPicture' in window,
        rect: localRect,
        tabRect: tabRectFor(localRect),
        viewport: viewportInfo(),
        title: document.title,
      };
    }
  }

  async function togglePip() {
    if (document.pictureInPictureElement) {
      await document.exitPictureInPicture().catch(() => {});
      return { ok: true, method: 'native', action: 'exit' };
    }
    if (state.docPip) {
      state.docPip.win.close();
      return { ok: true, method: 'document', action: 'exit' };
    }
    const best = scan()[0];
    if (!best) {
      return { ok: false, code: 'no-video', message: 'No video found on this page.' };
    }
    return enterPip({ candidateId: best.id });
  }

  function rectFor(candidateId) {
    const video = candidateId ? findVideo(candidateId) : null;
    const localRect = video
      ? clampRect(video.getBoundingClientRect())
      : { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight };

    const tabRect = video ? tabRectFor(localRect) : localRect;
    return {
      ok: true,
      rect: tabRect,
      viewport: tabRect ? tabViewportInfo() : null,
      title: document.title,
    };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== 'object') return undefined;

    switch (message.type) {
      case 'SCAN':
        sendResponse({
          candidates: scan(),
          viewport: viewportInfo(),
          url: location.href,
        });
        return undefined;

      case 'ENTER_PIP':
        enterPip(message)
          .then(sendResponse)
          .catch((err) =>
            sendResponse({
              ok: false,
              code: 'error',
              message: friendlyError(err),
            })
          );
        return true;

      case 'TOGGLE_PIP':
        togglePip()
          .then(sendResponse)
          .catch((err) =>
            sendResponse({
              ok: false,
              code: 'error',
              message: friendlyError(err),
            })
          );
        return true;

      case 'AUTO_ENTER_PIP':
        autoEnterPip(message.candidateId)
          .then(sendResponse)
          .catch((err) =>
            sendResponse({
              ok: false,
              code: (err && err.name) || 'error',
              message: friendlyError(err),
            })
          );
        return true;

      case 'EXIT_AUTO_PIP':
        autoExitPip()
          .then(sendResponse)
          .catch(() => sendResponse({ ok: false, code: 'error' }));
        return true;

      case 'AUTO_PIP_STATUS':
        sendResponse({
          ok: true,
          active: Boolean(state.autoPip),
          pip: Boolean(document.pictureInPictureElement),
          docPip: Boolean(state.docPip),
        });
        return undefined;

      case 'AUTO_PIP_FAILED':
        // Sent by the background worker when the playing video was in an
        // iframe, so the failure is recorded in the top frame that shows the
        // reminder when the user comes back.
        noteAutoFailure({
          ok: false,
          code: message.code || 'NotAllowedError',
        });
        sendResponse({ ok: true });
        return undefined;

      case 'GET_RECT':
        sendResponse(rectFor(message.candidateId));
        return undefined;

      default:
        return undefined;
    }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    for (const [key, change] of Object.entries(changes)) {
      state.settings[key] = change.newValue;
    }
    state.settings.videoButtonPosition = normalizeVideoButtonPosition(
      state.settings.videoButtonPosition
    );
    applySettings();
  });

  document.addEventListener('visibilitychange', onVisibilityChange);
  document.addEventListener('leavepictureinpicture', (event) => {
    if (state.autoPip && event.target === state.autoPip) {
      state.autoPip = null;
    }
  });

  globalThis.__universalPip = {
    scan,
    enterNative,
    enterDocumentPip,
    autoInfo() {
      return {
        enabled: Boolean(state.settings.autoPipOnTabSwitch),
        active: Boolean(state.autoPip),
        videoConnected: Boolean(state.autoPip && state.autoPip.isConnected),
        failed: Boolean(state.autoFailure),
        notice: state.notice ? state.notice.text.textContent : '',
        noticeVisible: Boolean(
          state.notice && state.notice.text.style.visibility !== 'hidden'
        ),
      };
    },
    hoverInfo() {
      const hover = state.videoHover;
      if (!hover) return null;
      const rect = hover.video ? hover.video.getBoundingClientRect() : null;
      return {
        attached: hover.host.isConnected,
        buttonVisible: hover.button.classList.contains('upip-show'),
        hasVideo: Boolean(hover.video),
        rect: rect
          ? {
              left: Math.round(rect.left),
              top: Math.round(rect.top),
              width: Math.round(rect.width),
              height: Math.round(rect.height),
            }
          : null,
        button: {
          left: hover.button.style.left,
          top: hover.button.style.top,
        },
        hint: hover.hint.classList.contains('upip-show') ? hover.hint.textContent : '',
      };
    },
  };

  loadSettings();
})();
