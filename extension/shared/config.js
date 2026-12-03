// Single source of truth for the API origin this extension talks to.
// DEFAULT_API_BASE_URL is what ships to real users (the production
// server); an override can be stored locally for development/QA against
// a different environment without rebuilding the extension.
export const DEFAULT_API_BASE_URL = 'https://evenflow-server.onrender.com';

export async function getApiBaseUrl() {
  const { apiBaseUrlOverride } = await chrome.storage.local.get('apiBaseUrlOverride');
  return apiBaseUrlOverride || DEFAULT_API_BASE_URL;
}

export async function setApiBaseUrlOverride(url) {
  if (!url) {
    await chrome.storage.local.remove('apiBaseUrlOverride');
    return;
  }
  await chrome.storage.local.set({ apiBaseUrlOverride: url });
}
