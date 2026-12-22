import { MODULE_ID, FLAGS } from './constants.js';
import { ThemeManager as LibThemeManager } from './lib.js';
import { SELLER_LOOKS } from './data/seller-looks.js';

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

  /** The theme picked for this one shop, or null when it follows the family. */
  static ownThemeId(actor = null) {
    return actor?.getFlag?.(MODULE_ID, FLAGS.THEME) || null;
  }

  /**
   * The theme id a shop is really drawn in on this user's screen. A shop's own
   * theme always stays, even if it happens to be the family theme too. The family
   * theme gives way to the player's HUD device when they match it.
   */
  static drawnThemeId(actor = null) {
    return ThemeManager.ownThemeId(actor) ?? LibThemeManager.displayedThemeId();
  }

  /**
   * Set a theme's colors on one element, or clear them with a null id. The
   * library puts the last theme applied on :root for every window; a HUD design
   * has to keep its own colors when a shop in another theme opens beside it.
   */
  static setOwnVars(el, themeId) {
    for (const name of ownVars.get(el) ?? []) el.style.removeProperty(name);
    const vars = Object.entries(themeId ? SELLER_LOOKS[themeId] ?? LibThemeManager.composeVars(themeId) : {})
      .map(([key, value]) => [key.replace('--s187-', '--scs-'), value]);
    for (const [name, value] of vars) el.style.setProperty(name, value);
    ownVars.set(el, vars.map(([name]) => name));
  }

  /** Apply the family theme (or an explicit id) globally. */
  static apply(themeId) {
    return LibThemeManager.apply(themeId);
  }

  /**
   * Dress a window in the family theme, or in the shop's own if it has one. Its
   * own colors go on the window alone: the library would put them on :root, and
   * so on every other window of the family.
   * @param {boolean} [fixed]  Keep the family theme's colors on the window as well.
   */
  static dress(el, actor = null, fixed = false) {
    LibThemeManager.applyToElement(el, MODULE_ID);
    ThemeManager.setOwnVars(el, fixed || ThemeManager.ownThemeId(actor) ? ThemeManager.drawnThemeId(actor) : null);
  }

  /** Live-preview an arbitrary canonical var map (theme editor). */
  static previewVars(vars) {
    LibThemeManager.previewVars(vars);
  }
}
