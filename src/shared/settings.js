export const DEFAULT_SETTINGS = {
  showVideoButton: true,
  showOverlayButton: false,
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
