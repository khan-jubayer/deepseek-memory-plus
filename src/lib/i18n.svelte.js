const localeModules = import.meta.glob("../locales/*.json", { eager: true });
let locales = $state({});
const availableLocaleCodes = [];

const FALLBACK_LOCALE = "en";

function getLocaleCode(path) {
  return path.match(/([^/\\]+)\.json$/)?.[1];
}

function resolveLocaleCode(lang) {
  const normalized = String(lang || "").trim().toLowerCase();
  if (!normalized) return null;
  if (locales[normalized]) return normalized;

  const base = normalized.split("-")[0];
  if (locales[base]) return base;
  return availableLocaleCodes.find(code => code.split("-")[0] === base) || null;
}

for (const [path, mod] of Object.entries(localeModules)) {
  const code = getLocaleCode(path);
  const data = mod.default || mod;
  if (code && data && data.messages) {
    locales[code] = data;
    availableLocaleCodes.push(code);
  }
}

function getSystemLanguageCode() {
  let rawLocale = null;

  if (
    typeof window !== "undefined" &&
    window.AndroidBridge &&
    typeof window.AndroidBridge.getSystemLocale === "function"
  ) {
    try {
      rawLocale = window.AndroidBridge.getSystemLocale();
    } catch {
      rawLocale = null;
    }
  }

  if (!rawLocale && typeof navigator !== "undefined") {
    rawLocale = navigator.language;
  }

  return String(rawLocale || FALLBACK_LOCALE).replace("_", "-").split("-")[0];
}

class I18nManager {
  locale = $state(locales[FALLBACK_LOCALE] ? FALLBACK_LOCALE : availableLocaleCodes[0] || FALLBACK_LOCALE);

  messages = $derived(locales[this.locale] || locales[FALLBACK_LOCALE] || locales[availableLocaleCodes[0]]);

  /**
   * Sets the locale from the saved setting, or from the site cookie / browser language.
   * @param {string} [savedLocale] Custom saved locale code
   */
  init(savedLocale) {
    const resolvedSavedLocale = resolveLocaleCode(savedLocale);
    if (resolvedSavedLocale) {
      this.locale = resolvedSavedLocale;
      return;
    }

    let detectedLang = null;

    // Only check NEXT_LOCALE cookie in manual mode (savedLocale was a valid code
    // that didn't resolve — edge case).  In sync mode the cookie is stale by
    // design and would override the browser / system locale, so go straight to
    // getSystemLanguageCode() instead.
    if (savedLocale !== null && savedLocale !== undefined) {
      if (typeof document !== "undefined" && document.cookie) {
        const cookies = document.cookie.split(";");
        for (const cookie of cookies) {
          const [name, val] = cookie.trim().split("=");
          if (name === "NEXT_LOCALE" && val) {
            detectedLang = val.trim();
            break;
          }
        }
      }
    }

    if (!detectedLang) {
      detectedLang = getSystemLanguageCode();
    }

    const resolvedDetectedLocale = resolveLocaleCode(detectedLang)
      || resolveLocaleCode(typeof navigator !== "undefined" ? navigator.language : null);

    this.locale =
      resolvedDetectedLocale || (locales[FALLBACK_LOCALE] ? FALLBACK_LOCALE : availableLocaleCodes[0] || FALLBACK_LOCALE);
  }

  /**
   * Switch the active locale. The setting itself is stored by the UI through
   * the store; nothing is written here.
   * @param {string} lang Language code
   */
  setLocale(lang) {
    const code = resolveLocaleCode(lang);
    if (code) this.locale = code;
  }

  /**
   * Returns the native name of a locale (from its own data), falling back to the code itself.
   * @param {string} code Locale code
   * @returns {string}
   */
  getNativeName(code) {
    return locales[code]?.messages?.language?.[code] || code;
  }

  /**
   * Resolves a dotted-path localization key and performs template variable interpolation.
   * Supports falling back to English if the translation is missing in the active language.
   * 
   * @param {string} path Dotted key path (e.g. 'settings.advancedSettings')
   * @param {Record<string, any>} [vars] Template variables to interpolate (e.g. { version: '2.0' })
   * @returns {string} The localized and interpolated string
   */
  t(path, vars = {}) {
    const parts = path.split(".");

    let value = this.resolvePath(this.messages?.messages, parts);

    // Missing in the active language: fall back to English.
    if (value === undefined && this.locale !== FALLBACK_LOCALE && locales[FALLBACK_LOCALE]?.messages) {
      value = this.resolvePath(locales[FALLBACK_LOCALE].messages, parts);
    }

    // Still missing (or not a leaf): return the key path as a safe string.
    if (value === undefined || value === null || typeof value === "object") {
      return path;
    }

    let str = String(value);

    // Fill in {{name}} placeholders. Values are inserted literally.
    for (const [key, val] of Object.entries(vars || {})) {
      str = str.split(new RegExp(`\\{\\{\\s*${key}\\s*\\}\\}`)).join(String(val));
    }

    return str;
  }

  /**
   * Helper to traverse a nested dictionary path
   * @private
   */
  resolvePath(obj, parts) {
    let current = obj;
    for (const part of parts) {
      if (current && typeof current === "object") {
        current = current[part];
      } else {
        return undefined;
      }
    }
    return current;
  }
}

export const i18n = new I18nManager();
export const t = (path, vars) => i18n.t(path, vars);
export { availableLocaleCodes };
