/**
 * Universal PiP - toolbar popup
 */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const listEl = $('list');
  const emptyEl = $('empty');
  const subtitleEl = $('subtitle');
  const bannerEl = $('banner');
  const captureTabBtn = $('captureTab');

  const state = {
    tab: null,
    candidates: [],
    viewport: null,
  };

  function send(message) {
    return chrome.runtime.sendMessage(message).catch((error) => ({
      ok: false,
      error: (error && error.message) || String(error),
    }));
  }

  function setBusy(busy) {
    document.body.classList.toggle('busy', busy);
  }

  function isRestricted(url = '') {
    return /^(chrome|edge|about|devtools|chrome-extension|view-source):/i.test(url);
  }

  function formatTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return '';
    const total = Math.round(seconds);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const mm = hours ? String(minutes).padStart(2, '0') : String(minutes);
    return `${hours ? `${hours}:` : ''}${mm}:${String(secs).padStart(2, '0')}`;
  }

  function showBanner(message, action) {
    bannerEl.innerHTML = '';
    const text = document.createElement('span');
    text.textContent = message;
    bannerEl.appendChild(text);

    if (action) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = action.label;
      button.addEventListener('click', () => {
        clearBanner();
        action.onClick();
      });
      bannerEl.appendChild(button);
    }

    bannerEl.classList.remove('hidden');
  }

  function clearBanner() {
    bannerEl.classList.add('hidden');
    bannerEl.innerHTML = '';
  }

  function metaLine(candidate) {
    const bits = [];
    const host = candidate.host || (() => {
      try {
        return new URL(candidate.frameUrl).host;
      } catch {
        return '';
      }
    })();
    if (host) bits.push(host);
    if (!candidate.isTop) bits.push('embedded');
    if (candidate.displayWidth && candidate.displayHeight) {
      bits.push(`${candidate.displayWidth}\u00d7${candidate.displayHeight}`);
    }
    bits.push(candidate.paused ? 'paused' : 'playing');
    const time = formatTime(candidate.currentTime);
    if (time) bits.push(time);
    return bits.join(' \u00b7 ');
  }

  function makeCard(candidate, index) {
    const card = document.createElement('article');
    card.className = index === 0 ? 'card best' : 'card';

    const head = document.createElement('div');
    head.className = 'card-head';

    const title = document.createElement('h2');
    title.className = 'card-title';
    title.textContent = candidate.title || (candidate.isTop ? 'This page' : 'Embedded video');
    title.title = candidate.title || '';
    head.appendChild(title);

    if (index === 0) {
      const pill = document.createElement('span');
      pill.className = 'pill';
      pill.textContent = 'Best';
      head.appendChild(pill);
    }

    const meta = document.createElement('p');
    meta.className = 'card-meta';
    meta.textContent = metaLine(candidate);
    meta.title = meta.textContent;

    const actions = document.createElement('div');
    actions.className = 'card-actions';

    const pip = document.createElement('button');
    pip.type = 'button';
    pip.className = index === 0 ? 'btn primary' : 'btn';
    pip.textContent = 'Picture-in-Picture';
    pip.addEventListener('click', () => enterPip(candidate));

    const capture = document.createElement('button');
    capture.type = 'button';
    capture.className = 'btn';
    capture.textContent = 'Capture';
    capture.title = 'Capture just this video area (works on canvas / DRM-free players)';
    capture.addEventListener('click', () => startCapture(candidate));

    actions.append(pip, capture);
    card.append(head, meta, actions);
    return card;
  }

  function render() {
    listEl.innerHTML = '';
    const candidates = state.candidates;
    const restricted = isRestricted(state.tab && state.tab.url);

    if (candidates.length === 0) {
      emptyEl.classList.remove('hidden');
      subtitleEl.textContent = restricted
        ? 'This page cannot be scanned.'
        : 'No video detected';
      captureTabBtn.disabled = restricted;
      captureTabBtn.title = restricted
        ? 'Browser pages like this one cannot be captured.'
        : 'Capture the visible tab, even without a video element';
      return;
    }

    emptyEl.classList.add('hidden');
    subtitleEl.textContent = `${candidates.length} video${
      candidates.length === 1 ? '' : 's'
    } found`;
    captureTabBtn.disabled = false;
    captureTabBtn.title = 'Capture the visible tab, even without a video element';

    candidates.slice(0, 12).forEach((candidate, index) => {
      listEl.appendChild(makeCard(candidate, index));
    });
  }

  async function refresh() {
    if (!state.tab) return;
    setBusy(true);
    clearBanner();

    const response = await send({
      type: 'GET_CANDIDATES',
      tabId: state.tab.id,
    });

    setBusy(false);

    if (!response || !response.ok) {
      state.candidates = [];
      state.viewport = null;
      render();
      showBanner((response && response.error) || 'Could not read this page.');
      return;
    }

    state.candidates = response.candidates || [];
    state.viewport = response.viewport || null;
    render();
  }

  async function enterPip(candidate) {
    if (!state.tab) return;
    clearBanner();
    setBusy(true);

    const response = await send({
      type: 'ENTER_PIP',
      tabId: state.tab.id,
      frameId: candidate.frameId,
      candidateId: candidate.id,
    });

    setBusy(false);

    if (response && response.ok) {
      window.close();
      return;
    }

    const message =
      (response && (response.message || response.error)) ||
      'Picture-in-Picture failed on this page.';

    showBanner(message, {
      label: 'Use Capture mode',
      onClick: () =>
        startCapture({
          ...candidate,
          rect: (response && response.rect) || candidate.rect,
          tabRect:
            response && response.tabRect !== undefined
              ? response.tabRect
              : candidate.tabRect,
        }),
    });
  }

  async function startCapture(candidate) {
    if (!state.tab) return;

    if (isRestricted(state.tab.url)) {
      showBanner('This browser page cannot be captured. Open a normal website and try again.');
      return;
    }

    clearBanner();
    setBusy(true);

    const viewport = state.viewport;
    let rect = null;
    if (candidate) {
      rect =
        candidate.tabRect ||
        (candidate.frameId === 0 ? candidate.rect : null);
    } else if (viewport) {
      rect = { x: 0, y: 0, width: viewport.width, height: viewport.height };
    }

    try {
      const streamId = await chrome.tabCapture.getMediaStreamId({
        targetTabId: state.tab.id,
      });

      const response = await send({
        type: 'START_CAPTURE',
        streamId,
        tabId: state.tab.id,
        frameId: candidate ? candidate.frameId : 0,
        candidateId: candidate ? candidate.id : null,
        rect,
        viewport,
        title: (candidate && candidate.title) || state.tab.title,
      });

      if (response && response.ok) {
        window.close();
        return;
      }

      showBanner((response && response.error) || 'Could not start capture.');
    } catch (error) {
      showBanner(
        `Capture failed: ${(error && error.message) || 'the tab refused to be captured.'}`
      );
    } finally {
      setBusy(false);
    }
  }

  async function init() {
    $('refresh').addEventListener('click', refresh);

    $('settings').addEventListener('click', () => {
      chrome.runtime.openOptionsPage();
    });

    captureTabBtn.addEventListener('click', () => startCapture(null));

    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    state.tab = tab || null;

    if (!tab) {
      subtitleEl.textContent = 'No active tab';
      render();
      return;
    }

    subtitleEl.textContent = isRestricted(tab.url)
      ? 'This page cannot be scanned'
      : 'Scanning this page…';

    await refresh();
  }

  init();
})();
