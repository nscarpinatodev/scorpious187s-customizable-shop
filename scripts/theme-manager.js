import { MODULE_ID, FLAGS } from './constants.js';
import { ThemeManager as LibThemeManager } from './lib.js';

/** Element → the variable names setOwnVars() put on it. */
const ownVars = new WeakMap();

/**
 * Thin delegate to the shared library's ThemeManager (scorpious187s-lib).
 *
 * The theming engine — canonical --s187-* variables mirrored onto this
 * module's --scs-* prefix, window-chrome styling, inline punch-through —
 * lives in the library, which is also the family-wide theme authority.
 * The old "Quest Tracker wins" sibling hierarchy and prefix translation are
 * gone: every Scorpious187 module now follows the library's theme setting.
 *
 * What stays here is the one Shop-specific rule: a per-actor theme override
 * flag on the merchant beats the family theme for that shop's window.
 */

export class ThemeManager {

  /** Kept for template/back-compat; the lib is the single authority now. */
  static isControlledByQt() { return false; }

  /** The family-wide active theme id (lib is the authority). */
  static activeThemeId() {
    return LibThemeManager.activeThemeId();
  }

  /**
   * Resolve the theme id to apply for a shop window: a per-actor override
   * flag wins, then the family theme.
   */
  static resolveThemeId(actor = null) {
    const actorTheme = actor?.getFlag?.(MODULE_ID, FLAGS.THEME);
    if (actorTheme) return actorTheme;
    return ThemeManager.activeThemeId();
  }

  /**
   * The theme id a shop is really drawn in on this user's screen. The family
   * theme gives way to the player's HUD device when they match it; a shop's own
   * theme does not (the same rule the library uses to pick the colors).
   */
  static drawnThemeId(actor = null) {
    const themeId = ThemeManager.resolveThemeId(actor);
    return themeId === ThemeManager.activeThemeId() ? LibThemeManager.displayedThemeId() : themeId;
  }

  /**
   * Set a theme's colors on one element, or clear them with a null id. The
   * library puts the last theme applied on :root for every window; a HUD design
   * has to keep its own colors when a shop in another theme opens beside it.
   */
  static setOwnVars(el, themeId) {
    for (const name of ownVars.get(el) ?? []) el.style.removeProperty(name);
    const vars = Object.entries(themeId ? LibThemeManager.composeVars(themeId) : {})
      .map(([key, value]) => [key.replace('--s187-', '--scs-'), value]);
    for (const [name, value] of vars) el.style.setProperty(name, value);
    ownVars.set(el, vars.map(([name]) => name));
  }

  /** Apply the family theme (or an explicit id) globally. */
  static apply(themeId) {
    return LibThemeManager.apply(themeId);
  }

  /** Apply the theme to a single application element. */
  static applyToElement(el, themeId) {
    LibThemeManager.applyToElement(el, MODULE_ID, themeId);
  }

  /** Live-preview an arbitrary canonical var map (theme editor). */
  static previewVars(vars) {
    LibThemeManager.previewVars(vars);
  }
}
