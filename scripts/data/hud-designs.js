/**
 * Shop designs that go with the color schemes of Scorpious187's HUD UI.
 *
 * A design is a different arrangement and set of materials for the shop window
 * (templates/shop-hud.hbs, styles/hud-designs.css). It comes with its color
 * scheme: a shop drawn in one of `themes` uses the design, and any other theme
 * keeps the standard window. That covers all three ways a scheme is chosen: the
 * HUD device a player wears, the family theme, and one shop's own theme.
 *
 * To add a design, add a row here, its frame or backdrop in the template if it
 * has one, and a `.scsd-<id>` block in the stylesheet.
 */
export const HUD_DESIGNS = Object.freeze({
  omni:    { themes: ['hud-omni'], width: 1080, height: 740 },
  journal: { themes: ['hud-journal', 'hud-journal-dark'], width: 1080, height: 740 },
  gdi:     { themes: ['hud-gdi'], width: 1080, height: 740 },
});

/** The standard shop window. */
export const STANDARD_SIZE = Object.freeze({ width: 980, height: 640 });

const BY_THEME = new Map(
  Object.entries(HUD_DESIGNS).flatMap(([id, d]) => d.themes.map(theme => [theme, id])),
);

/** The design drawn for a theme id, or null for the standard window. */
export function designForTheme(themeId) {
  return BY_THEME.get(themeId) ?? null;
}

/** The window size a design is drawn for, kept inside the browser window. */
export function designSize(design) {
  const { width, height } = HUD_DESIGNS[design] ?? STANDARD_SIZE;
  return {
    width: Math.min(width, Math.max(600, window.innerWidth - 20)),
    height: Math.min(height, Math.max(400, window.innerHeight - 20)),
  };
}

const RARITY_TIERS = {
  uncommon: 1, rare: 2, veryrare: 3, unique: 3, epic: 3, legendary: 4, artifact: 4,
};

/** An item rarity from any system → 0 (common or unknown) to 4, for name colors. */
export function rarityTier(rarity) {
  if (typeof rarity === 'number') return Math.min(4, Math.max(0, Math.floor(rarity) - 1));
  return RARITY_TIERS[String(rarity ?? '').toLowerCase().replace(/[^a-z]/g, '')] ?? 0;
}

/** Tabs a design has room for, counting "All goods". */
const MAX_TABS = 5;

/** Marks the tab that gathers the item types without one of their own. */
const OTHER = '~other';

/**
 * Group stock rows into tabs by item type, most common first. Types past the
 * last tab share an "Other" tab.
 * @param {Array<{type: string}>} rows
 * @param {string} current  The chosen tab id ('' = everything).
 * @returns {{tabs: Array<{id: string, label: string, active: boolean}>, shown: object[]}}
 */
export function buildTabs(rows, current, { all, other }) {
  const counts = new Map();
  for (const { type } of rows) counts.set(type, (counts.get(type) ?? 0) + 1);
  const types = [...counts.keys()].sort((a, b) => counts.get(b) - counts.get(a) || a.localeCompare(b));
  const own = types.length < MAX_TABS ? types : types.slice(0, MAX_TABS - 2);
  const tabs = [{ id: '', label: all }, ...own.map(t => ({ id: t, label: t }))];
  if (own.length < types.length) tabs.push({ id: OTHER, label: other });

  const chosen = tabs.some(t => t.id === current) ? current : '';
  for (const tab of tabs) tab.active = tab.id === chosen;
  const shown = !chosen ? rows
    : rows.filter(r => (chosen === OTHER ? !own.includes(r.type) : r.type === chosen));
  return { tabs, shown };
}
