/**
 * Universal PiP - background service worker
 *
 * Owns the cross-frame orchestration:
 *  - collects video candidates from every frame on demand
 *  - routes native / document PiP requests to the right frame
 *  - opens and closes best-effort PiP when the user switches tabs
 *  - starts the tab-capture fallback and keeps its state in session storage
 *    so it survives service-worker restarts
 */

const PLAYER_URL = chrome.runtime.getURL('src/player/player.html');
const CAPTURE_PREFIX = 'capture:';
const MUTE_PREFIX = 'muted:';
const ACTIVE_TAB_KEY = 'autopip:activeTab';

const DEFAULTS = {
  showVideoButton: true,
  videoButtonPosition: 'top-right',
  showOverlayButton: false,
  autoPipOnTabSwitch: true,
  muteSource: true,
  capturePadding: 0,
};

const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

/* -------------------------------------------------------------------- *
 * Messaging helpers
 * -------------------------------------------------------------------- */

function sendToFrame(tabId, frameId, message, timeout = 2500) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('The page did not respond in time.'));
    }, timeout);

    try {
      chrome.tabs.sendMessage(tabId, message, { frameId }, (response) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const error = chrome.runtime.lastError;
        if (error) reject(new Error(error.message));
        else resolve(response);
      });
    } catch (error) {
      settled = true;
      clearTimeout(timer);
      reject(error);
    }
  });
}

async function collectCandidates(tabId) {
  if (!tabId) return { ok: false, candidates: [], error: 'No active tab.' };

  let frames = [];
  try {
    frames = await chrome.webNavigation.getAllFrames({ tabId });
  } catch {
    /* Restricted pages (chrome://, the Web Store, PDF viewer) have no frames. */
  }
  if (!frames || frames.length === 0) frames = [{ frameId: 0, url: '' }];

  let viewport = null;

  const perFrame = await Promise.all(
    frames.map(async (frame) => {
      try {
        const response = await sendToFrame(
          tabId,
          frame.frameId,
          { type: 'SCAN' },
          2000
        );
        if (!response || !Array.isArray(response.candidates)) return [];
        if (frame.frameId === 0 && response.viewport) viewport = response.viewport;
        return response.candidates.map((candidate) => ({
          ...candidate,
          tabId,
          frameId: frame.frameId,
          frameUrl: frame.url || candidate.frameUrl,
        }));
      } catch {
        return [];
      }
    })
  );

  const candidates = perFrame.flat().sort((a, b) => b.score - a.score);
  return { ok: true, tabId, candidates, viewport };
}

/* -------------------------------------------------------------------- *
 * Capture state (session storage survives service-worker suspension)
 * -------------------------------------------------------------------- */

async function getCapture(token) {
  if (!token) return null;
  const key = CAPTURE_PREFIX + token;
  const stored = await chrome.storage.session.get(key);
  return stored[key] || null;
}

async function setCapture(context) {
  await chrome.storage.session.set({
    [CAPTURE_PREFIX + context.token]: context,
  });
}

async function removeCapture(token) {
  await chrome.storage.session.remove(CAPTURE_PREFIX + token);
}

async function cleanupCapture(token) {
  const context = await getCapture(token);
  if (!context) return;

  await removeCapture(token);

  const muteKey = MUTE_PREFIX + token;
  const muted = await chrome.storage.session.get(muteKey);
  if (muted[muteKey]) {
    try {
      await chrome.tabs.update(context.tabId, { muted: false });
    } catch {
      /* Tab is gone. */
    }
    await chrome.storage.session.remove(muteKey);
  }
}

/* -------------------------------------------------------------------- *
 * Capture fallback
 * -------------------------------------------------------------------- */

function expandRect(rect, viewport, padding) {
  const vw = (viewport && viewport.width) || (rect ? rect.x + rect.width : 0);
  const vh = (viewport && viewport.height) || (rect ? rect.y + rect.height : 0);

  if (!rect) return { x: 0, y: 0, width: vw, height: vh };

  const pad = Math.max(0, Number(padding) || 0);
  const x = clamp(rect.x - pad, 0, vw);
  const y = clamp(rect.y - pad, 0, vh);

  return {
    x,
    y,
    width: clamp(rect.width + pad * 2, 1, vw - x),
    height: clamp(rect.height + pad * 2, 1, vh - y),
  };
}

async function startCapture(message) {
  const { tabId, streamId } = message;
  if (!tabId || !streamId) {
    return { ok: false, error: 'Missing capture data.' };
  }

  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return { ok: false, error: 'That tab is no longer open.' };
  }

  const settings = await chrome.storage.sync.get(DEFAULTS);
  const token = crypto.randomUUID();
  const hasRect =
    message.rect &&
    Number(message.rect.width) > 0 &&
    Number(message.rect.height) > 0;
  const rect = hasRect
    ? expandRect(message.rect, message.viewport, settings.capturePadding)
    : null;

  const context = {
    token,
    tabId,
    frameId: Number.isInteger(message.frameId) ? message.frameId : 0,
    candidateId: message.candidateId || null,
    streamId,
    rect,
    viewport: rect ? message.viewport || null : null,
    title: message.title || tab.title || 'Universal PiP',
    windowId: null,
    createdAt: Date.now(),
  };

  await setCapture(context);

  const width = clamp(Math.round((rect && rect.width) || 480), 280, 820);
  const aspect = rect && rect.width > 0 ? rect.height / rect.width : 9 / 16;
  const height = clamp(Math.round(width * aspect) + 44, 180, 760);

  let window;
  try {
    window = await chrome.windows.create({
      url: `${PLAYER_URL}?token=${encodeURIComponent(token)}`,
      type: 'popup',
      width,
      height,
      focused: true,
    });
  } catch {
    await cleanupCapture(token);
    return { ok: false, error: 'Could not open the capture window.' };
  }

  context.windowId = window.id;
  await setCapture(context);

  return { ok: true, token };
}

async function refreshRect(token, candidateId) {
  const context = await getCapture(token);
  if (!context) return { ok: false, error: 'Capture session expired.' };

  const settings = await chrome.storage.sync.get(DEFAULTS);

  try {
    const response = await sendToFrame(
      context.tabId,
      context.frameId,
      { type: 'GET_RECT', candidateId },
      2500
    );
    if (!response) return { ok: false, error: 'No rectangle found.' };

    if (!response.rect) {
      context.rect = null;
      context.viewport = null;
      await setCapture(context);
      return { ok: true, rect: null, viewport: null };
    }

    context.rect = expandRect(
      response.rect,
      response.viewport,
      settings.capturePadding
    );
    context.viewport = response.viewport || context.viewport;
    await setCapture(context);

    return {
      ok: true,
      rect: context.rect,
      viewport: context.viewport,
    };
  } catch {
    return { ok: false, error: 'Could not read the page position.' };
  }
}

/* -------------------------------------------------------------------- *
 * Auto PiP on tab switch
 *
 * Best-effort by design: Chrome only accepts requestPictureInPicture()
 * without a fresh user gesture for a short time. The content script tries
 * first on visibilitychange; this worker adds cross-frame coverage and
 * closes only PiP that was opened automatically.
 * -------------------------------------------------------------------- */

async function getActiveTabRecord() {
  try {
    const stored = await chrome.storage.session.get(ACTIVE_TAB_KEY);
    return stored[ACTIVE_TAB_KEY] || null;
  } catch {
    return null;
  }
}

async function setActiveTabRecord(record) {
  try {
    await chrome.storage.session.set({ [ACTIVE_TAB_KEY]: record });
  } catch {
    /* Session storage can be unavailable briefly during startup. */
  }
}

async function rememberCurrentTab() {
  try {
    const [tab] = await chrome.tabs.query({
      active: true,
      lastFocusedWindow: true,
    });
    if (tab && Number.isInteger(tab.id)) {
      await setActiveTabRecord({
        tabId: tab.id,
        windowId: tab.windowId,
        at: Date.now(),
      });
    }
  } catch {
    /* No focused window yet. */
  }
}

async function hasActiveAutoPip(tabId) {
  let frames = [];
  try {
    frames = await chrome.webNavigation.getAllFrames({ tabId });
  } catch {
    /* Restricted or closing tab. */
  }
  if (!frames || frames.length === 0) frames = [{ frameId: 0 }];

  const replies = await Promise.all(
    frames.map((frame) =>
      sendToFrame(tabId, frame.frameId, { type: 'AUTO_PIP_STATUS' }, 1200).catch(
        () => null
      )
    )
  );
  return replies.some(
    (reply) => reply && (reply.active || reply.pip || reply.docPip)
  );
}

async function autoEnterForTab(tabId) {
  if (!Number.isInteger(tabId)) return;

  const { ok, candidates } = await collectCandidates(tabId);
  if (!ok) return;

  // Only a video that is actively playing should pop out on its own.
  const target = candidates.find(
    (candidate) =>
      !candidate.paused &&
      !candidate.ended &&
      !candidate.disablePiP &&
      candidate.readyState >= 1
  );
  if (!target) return;

  let response = null;
  try {
    response = await sendToFrame(
      tabId,
      target.frameId,
      { type: 'AUTO_ENTER_PIP', candidateId: target.id },
      6000
    );
  } catch {
    /* Tab closed or the page could not be reached. */
    return;
  }

  // Chrome refused because the last click was too old. Tell the top frame so
  // it can remind the user how to start PiP when they come back — but never
  // when another frame already opened a floating video.
  if (response && !response.ok && response.code === 'NotAllowedError') {
    if (await hasActiveAutoPip(tabId)) return;
    sendToFrame(
      tabId,
      0,
      { type: 'AUTO_PIP_FAILED', code: response.code },
      1000
    ).catch(() => {});
  }
}

async function isOwnPage(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    const base = chrome.runtime.getURL('');
    return typeof tab.url === 'string' && tab.url.startsWith(base);
  } catch {
    return false;
  }
}

async function handleTabActivated({ tabId, windowId }) {
  if (!Number.isInteger(tabId)) return;

  // The capture player (and Settings) are extension pages, not browsing tabs.
  // Ignoring them keeps the previously active page as the auto-PiP target.
  if (await isOwnPage(tabId)) return;

  const previous = await getActiveTabRecord();
  await setActiveTabRecord({ tabId, windowId, at: Date.now() });

  // Returning to a tab closes only the PiP this extension opened. The content
  // script also handles visibilitychange; this is the cross-frame safety net.
  sendToFrame(tabId, 0, { type: 'EXIT_AUTO_PIP' }, 1500).catch(() => {});

  if (!previous || !Number.isInteger(previous.tabId)) return;
  if (previous.tabId === tabId) return;

  const settings = await chrome.storage.sync.get(DEFAULTS);
  if (!settings.autoPipOnTabSwitch) return;

  autoEnterForTab(previous.tabId).catch(() => {});
}

chrome.tabs.onActivated.addListener((activeInfo) => {
  handleTabActivated(activeInfo).catch(() => {});
});

chrome.runtime.onInstalled.addListener(() => {
  rememberCurrentTab();
});

chrome.runtime.onStartup.addListener(() => {
  rememberCurrentTab();
});

/* -------------------------------------------------------------------- *
 * Message router
 * -------------------------------------------------------------------- */

async function handleMessage(message, sender) {
  if (!message || typeof message !== 'object') {
    return { ok: false, error: 'Unknown message.' };
  }

  switch (message.type) {
    case 'GET_CANDIDATES':
      return collectCandidates(message.tabId || (sender.tab && sender.tab.id));

    case 'ENTER_PIP': {
      const tabId = message.tabId || (sender.tab && sender.tab.id);
      if (!tabId) return { ok: false, error: 'No tab to target.' };
      try {
        const response = await sendToFrame(
          tabId,
          message.frameId || 0,
          {
            type: 'ENTER_PIP',
            candidateId: message.candidateId,
            mode: message.mode || 'native',
          },
          10000
        );
        return response || { ok: false, error: 'The page did not respond.' };
      } catch (error) {
        return { ok: false, error: error.message || String(error) };
      }
    }

    case 'START_CAPTURE':
      return startCapture(message);

    case 'GET_CAPTURE_CONTEXT': {
      const context = await getCapture(message.token);
      if (!context) return { ok: false, error: 'Capture session expired.' };
      return {
        ok: true,
        tabId: context.tabId,
        frameId: context.frameId,
        candidateId: context.candidateId,
        rect: context.rect,
        viewport: context.viewport,
        title: context.title,
        streamId: context.streamId,
      };
    }

    case 'REFRESH_RECT':
      return refreshRect(message.token, message.candidateId);

    case 'CAPTURE_READY': {
      const context = await getCapture(message.token);
      if (!context) return { ok: false, error: 'Capture session expired.' };

      const settings = await chrome.storage.sync.get(DEFAULTS);
      if (settings.muteSource !== false) {
        try {
          const info = await chrome.tabs.get(context.tabId);
          if (!info.mutedInfo || !info.mutedInfo.muted) {
            await chrome.tabs.update(context.tabId, { muted: true });
            await chrome.storage.session.set({
              [MUTE_PREFIX + context.token]: true,
            });
          }
        } catch {
          /* The tab may have closed between capture start and playback. */
        }
      }
      return { ok: true };
    }

    case 'STOP_CAPTURE':
      await cleanupCapture(message.token);
      return { ok: true };

    default:
      return { ok: false, error: 'Unknown message type.' };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender)
    .then(sendResponse)
    .catch((error) =>
      sendResponse({ ok: false, error: (error && error.message) || String(error) })
    );
  return true;
});

/* -------------------------------------------------------------------- *
 * Keyboard shortcut
 * -------------------------------------------------------------------- */

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-pip') return;

  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab || !tab.id) return;

  const { candidates } = await collectCandidates(tab.id);
  const target = candidates.find((candidate) => candidate.visible) || candidates[0];

  try {
    if (target) {
      await sendToFrame(tab.id, target.frameId, { type: 'TOGGLE_PIP' }, 10000);
    } else {
      await sendToFrame(tab.id, 0, { type: 'TOGGLE_PIP' }, 10000);
    }
  } catch {
    /* No content script on this page (chrome://, store, etc.). */
  }
});

/* -------------------------------------------------------------------- *
 * Lifecycle cleanup
 * -------------------------------------------------------------------- */

chrome.windows.onRemoved.addListener(async (windowId) => {
  const stored = await chrome.storage.session.get(null);
  for (const [key, context] of Object.entries(stored)) {
    if (key.startsWith(CAPTURE_PREFIX) && context.windowId === windowId) {
      await cleanupCapture(context.token);
    }
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const previous = await getActiveTabRecord();
  if (previous && previous.tabId === tabId) {
    await chrome.storage.session.remove(ACTIVE_TAB_KEY);
  }

  const stored = await chrome.storage.session.get(null);
  for (const [key, context] of Object.entries(stored)) {
    if (key.startsWith(CAPTURE_PREFIX) && context.tabId === tabId) {
      await removeCapture(context.token);
      await chrome.storage.session.remove(MUTE_PREFIX + context.token);
      if (context.windowId) {
        try {
          await chrome.windows.remove(context.windowId);
        } catch {
          /* Window already gone. */
        }
      }
    }
  }
});
