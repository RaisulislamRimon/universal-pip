import {
  DEFAULT_SETTINGS,
  VIDEO_BUTTON_POSITIONS,
  loadSettings,
  saveSettings,
} from '../shared/settings.js';

const $ = (id) => document.getElementById(id);

const fields = {
  showVideoButton: $('showVideoButton'),
  videoButtonPosition: $('videoButtonPosition'),
  showOverlayButton: $('showOverlayButton'),
  autoPipOnTabSwitch: $('autoPipOnTabSwitch'),
  muteSource: $('muteSource'),
  capturePadding: $('capturePadding'),
};

const savedEl = $('saved');
let savedTimer = 0;

function flashSaved() {
  savedEl.classList.add('show');
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => savedEl.classList.remove('show'), 1400);
}

async function persist(patch) {
  await saveSettings(patch);
  flashSaved();
}

function readPadding() {
  const value = Number(fields.capturePadding.value);
  if (!Number.isFinite(value)) return DEFAULT_SETTINGS.capturePadding;
  return Math.min(40, Math.max(0, Math.round(value)));
}

function normalizePosition(value) {
  return VIDEO_BUTTON_POSITIONS.includes(value)
    ? value
    : DEFAULT_SETTINGS.videoButtonPosition;
}

function syncVideoControls() {
  fields.videoButtonPosition.disabled = !fields.showVideoButton.checked;
}

function apply(settings) {
  fields.showVideoButton.checked = Boolean(settings.showVideoButton);
  fields.videoButtonPosition.value = normalizePosition(settings.videoButtonPosition);
  syncVideoControls();
  fields.showOverlayButton.checked = Boolean(settings.showOverlayButton);
  fields.autoPipOnTabSwitch.checked = Boolean(settings.autoPipOnTabSwitch);
  fields.muteSource.checked = Boolean(settings.muteSource);
  fields.capturePadding.value = String(settings.capturePadding ?? 0);
}

async function init() {
  const settings = await loadSettings();
  apply(settings);

  const manifest = chrome.runtime.getManifest();
  $('version').textContent = `v${manifest.version}`;

  fields.showVideoButton.addEventListener('change', () => {
    syncVideoControls();
    persist({ showVideoButton: fields.showVideoButton.checked });
  });

  fields.videoButtonPosition.addEventListener('change', () =>
    persist({
      videoButtonPosition: normalizePosition(fields.videoButtonPosition.value),
    })
  );

  fields.showOverlayButton.addEventListener('change', () =>
    persist({ showOverlayButton: fields.showOverlayButton.checked })
  );

  fields.autoPipOnTabSwitch.addEventListener('change', () =>
    persist({ autoPipOnTabSwitch: fields.autoPipOnTabSwitch.checked })
  );

  fields.muteSource.addEventListener('change', () =>
    persist({ muteSource: fields.muteSource.checked })
  );

  fields.capturePadding.addEventListener('change', () => {
    const padding = readPadding();
    fields.capturePadding.value = String(padding);
    persist({ capturePadding: padding });
  });

  $('reset').addEventListener('click', async () => {
    apply(DEFAULT_SETTINGS);
    await persist({ ...DEFAULT_SETTINGS });
  });
}

init().catch((error) => {
  console.error('Universal PiP options failed to load:', error);
});
