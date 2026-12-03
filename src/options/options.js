import { DEFAULT_SETTINGS, loadSettings, saveSettings } from '../shared/settings.js';

const $ = (id) => document.getElementById(id);

const fields = {
  showVideoButton: $('showVideoButton'),
  showOverlayButton: $('showOverlayButton'),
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

function apply(settings) {
  fields.showVideoButton.checked = Boolean(settings.showVideoButton);
  fields.showOverlayButton.checked = Boolean(settings.showOverlayButton);
  fields.muteSource.checked = Boolean(settings.muteSource);
  fields.capturePadding.value = String(settings.capturePadding ?? 0);
}

async function init() {
  const settings = await loadSettings();
  apply(settings);

  const manifest = chrome.runtime.getManifest();
  $('version').textContent = `v${manifest.version}`;

  fields.showVideoButton.addEventListener('change', () =>
    persist({ showVideoButton: fields.showVideoButton.checked })
  );

  fields.showOverlayButton.addEventListener('change', () =>
    persist({ showOverlayButton: fields.showOverlayButton.checked })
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
