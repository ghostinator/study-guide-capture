export const DEFAULTS = {
  visionEndpoint: '', visionKey: '',
  aoaiEndpoint: '', aoaiKey: '', aoaiDeployment: '', aoaiApiVersion: '2024-10-21', aoaiRoute: '',
  mode: 'off', lastMode: 'all', session: 'Study Guide', studyFocus: '',
  minTextChars: 25, minImagePx: 150, dwellMs: 1200, slideDelayMs: 1500, allowlist: '',
  unlockSelect: false, watchers: {}, regions: {},
  processMode: 'manual', slideCapture: 'manual', floatButton: true, floatPos: null
};
export async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULTS, ...(settings || {}) };
}
export async function saveSettings(patch) {
  const next = { ...(await getSettings()), ...patch };
  await chrome.storage.local.set({ settings: next });
  return next;
}
