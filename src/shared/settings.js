export const VIDEO_BUTTON_POSITIONS = [
  'top-left',
  'top-center',
  'top-right',
  'right-center',
  'bottom-right',
  'bottom-center',
  'bottom-left',
  'left-center',
];

export const DEFAULT_SETTINGS = {
  showVideoButton: true,
  videoButtonPosition: 'top-right',
  showOverlayButton: false,
  autoPipOnTabSwitch: false,
  muteSource: true,
  capturePadding: 0,
};

export async function loadSettings() {
  const stored = await chrome.storage.sync.get(DEFAULT_SETTINGS);
  return { ...DEFAULT_SETTINGS, ...stored };
}

export async function saveSettings(patch) {
  await chrome.storage.sync.set(patch);
}
