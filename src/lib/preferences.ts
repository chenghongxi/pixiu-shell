import { defaultPreferences, type Preferences } from "./api";

const cacheKey = "pixiu-shell:preferences:v2";

export function cachedPreferences(): Preferences {
  try {
    for (const key of Object.keys(localStorage)) {
      if (key !== cacheKey && key.endsWith(":preferences:v2")) {
        localStorage.removeItem(key);
      }
    }
    const stored = localStorage.getItem(cacheKey);
    if (stored) return { ...defaultPreferences, ...JSON.parse(stored) };
  } catch {
    return defaultPreferences;
  }
  return defaultPreferences;
}

export function cachePreferences(preferences: Preferences): void {
  try {
    localStorage.setItem(cacheKey, JSON.stringify(preferences));
  } catch {
    // SQLite remains the source of truth when browser storage is unavailable.
  }
}
