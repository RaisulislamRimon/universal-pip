/**
 * Universal PiP - capture player
 *
 * Receives a tab-capture stream id from the background worker, displays the
 * cropped region, and can pop the capture itself into a native PiP window.
 */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const token = new URLSearchParams(location.search).get('token');
  const video = $('capture');
  const stage = $('stage');
  const topButton = $('top');
  const muteButton = $('mute');
  const toastEl = $('toast');

  let context = null;
  let stream = null;
  let windowId = null;
  let minimizedByUs = false;
  let stopped = false;
  let toastTimer = 0;
  let autoPipTried = false;
  let ready = false;

  function send(message) {
    return chrome.runtime.sendMessage(message).catch((error) => ({
      ok: false,
      error: (error && error.message) || String(error),
    }));
  }

  function showToast(text, duration = 3200) {
    clearTimeout(toastTimer);
    toastEl.textContent = text;
    toastEl.classList.remove('hidden');
    toastTimer = setTimeout(() => toastEl.classList.add('hidden'), duration);
  }

  function showError(text) {
    $('errorText').textContent = text;
    $('error').classList.remove('hidden');
    stopCapture();
  }

  function applyCrop() {
    if (!context) return;

    const width = stage.clientWidth;
    const height = stage.clientHeight;

    if (!context.rect || !context.viewport) {
      video.classList.add('full');
      video.style.width = '';
      video.style.height = '';
      video.style.left = '';
      video.style.top = '';
      return;
    }

    video.classList.remove('full');
    const { rect, viewport } = context;

    if (!width || !height || !rect.width || !rect.height) return;

    const scale = Math.max(width / rect.width, height / rect.height);

    video.style.width = `${Math.ceil(viewport.width * scale)}px`;
    video.style.height = `${Math.ceil(viewport.height * scale)}px`;
    video.style.left = `${Math.round(-rect.x * scale)}px`;
    video.style.top = `${Math.round(-rect.y * scale)}px`;
  }

  async function openStream(streamId) {
    const source = {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: streamId,
      },
    };

    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: source,
        video: source,
      });
    } catch (withAudioError) {
      try {
        return await navigator.mediaDevices.getUserMedia({ video: source });
      } catch {
        throw withAudioError;
      }
    }
  }

  async function getOwnWindowId() {
    try {
      const current = await chrome.windows.getCurrent();
      windowId = current.id;
    } catch {
      /* Non-fatal. */
    }
  }

  async function minimizeSelf() {
    if (!windowId) await getOwnWindowId();
    if (!windowId) return;
    try {
      await chrome.windows.update(windowId, { state: 'minimized' });
      minimizedByUs = true;
    } catch {
      /* Some platforms refuse to minimize popups. */
    }
  }

  function setTopState(active) {
    topButton.classList.toggle('active', active);
    topButton.textContent = active ? 'Floating' : 'Always on top';
  }

  async function tryAutoPip() {
    if (autoPipTried) return;
    autoPipTried = true;

    if (!document.pictureInPictureEnabled || typeof video.requestPictureInPicture !== 'function') {
      showToast('Tip: click “Always on top” to float above other windows.');
      return;
    }
    try {
      await video.requestPictureInPicture();
      setTopState(true);
      showToast('Floating above other windows. Close the PiP window to come back here.');
      setTimeout(minimizeSelf, 600);
    } catch {
      showToast('Tip: click “Always on top” to float above other windows.');
    }
  }

  async function toggleTop() {
    if (document.pictureInPictureElement) {
      await document.exitPictureInPicture().catch(() => {});
      setTopState(false);
      return;
    }
    try {
      await video.requestPictureInPicture();
      setTopState(true);
    } catch {
      showToast(
        'This browser blocked the always-on-top window. The capture window still works.'
      );
    }
  }

  async function refit() {
    if (!context) return;
    const response = await send({
      type: 'REFRESH_RECT',
      token,
      candidateId: context.candidateId,
    });
    if (response && response.ok) {
      context.rect = response.rect;
      context.viewport = response.viewport || null;
      applyCrop();
      showToast(
        response.rect
          ? 'Re-fitted to the video.'
          : 'Showing the whole tab (the video is in a cross-origin frame).'
      );
    } else {
      showToast((response && response.error) || 'Could not re-fit.');
    }
  }

  function stopCapture() {
    if (stopped) return;
    stopped = true;
    try {
      if (stream) stream.getTracks().forEach((track) => track.stop());
    } catch {
      /* Already stopped. */
    }
    stream = null;
    send({ type: 'STOP_CAPTURE', token });
  }

  async function init() {
    if (!token) {
      showError('Missing capture token. Close this window and try again.');
      return;
    }

    const response = await send({ type: 'GET_CAPTURE_CONTEXT', token });
    if (!response || !response.ok) {
      showError((response && response.error) || 'Capture session expired.');
      return;
    }

    context = response;
    document.title = `Universal PiP — ${context.title || 'Capture'}`;
    $('label').textContent = context.title || 'Capturing tab';
    $('label').title = context.title || '';

    await getOwnWindowId();

    try {
      stream = await openStream(context.streamId);
    } catch (error) {
      showError(
        `Could not capture this tab. ${(error && error.message) || 'The tab may have closed.'}`
      );
      return;
    }

    video.srcObject = stream;
    video.muted = true;

    const onReady = () => {
      if (ready) return;
      ready = true;
      applyCrop();
      video.play().catch(() => {
        showToast('Click the video to start playback.');
      });
      video.muted = false;
      send({ type: 'CAPTURE_READY', token });
      tryAutoPip();
    };

    video.addEventListener('loadedmetadata', onReady);
    if (video.readyState >= 1) onReady();

    const videoTrack = stream.getVideoTracks()[0];
    if (videoTrack) {
      videoTrack.addEventListener('ended', () => {
        showError('Capture ended because the tab was closed or capture was stopped.');
      });
    }

    video.addEventListener('leavepictureinpicture', async () => {
      setTopState(false);
      if (minimizedByUs) {
        minimizedByUs = false;
        try {
          await chrome.windows.update(windowId, { state: 'normal', focused: true });
        } catch {
          /* Window is gone. */
        }
      }
    });

    video.addEventListener('click', () => {
      if (video.paused) video.play().catch(() => {});
    });

    new ResizeObserver(applyCrop).observe(stage);
    applyCrop();

    $('mute').addEventListener('click', () => {
      video.muted = !video.muted;
      muteButton.textContent = video.muted ? 'Muted' : 'Sound';
      muteButton.classList.toggle('active', video.muted);
    });

    topButton.addEventListener('click', toggleTop);
    $('refit').addEventListener('click', refit);
    $('close').addEventListener('click', () => {
      stopCapture();
      window.close();
    });
    $('errorClose').addEventListener('click', () => {
      stopCapture();
      window.close();
    });

    window.addEventListener('pagehide', stopCapture);
    window.addEventListener('beforeunload', stopCapture);
  }

  init().catch((error) => {
    showError((error && error.message) || 'Could not start capture.');
  });
})();
