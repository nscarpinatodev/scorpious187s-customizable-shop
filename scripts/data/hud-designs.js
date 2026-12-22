/**
 * Shop designs that go with the color schemes of Scorpious187's HUD UI.
 *
 * A design is a different arrangement and set of materials for the shop window
 * (templates/shop-hud.hbs, styles/hud-designs.css). It comes with its color
 * scheme: a shop drawn in one of `themes` uses the design, and any other theme
 * keeps the standard window. That covers all three ways a scheme is chosen: the
 * HUD device a player wears, the family theme, and one shop's own theme. The
 * looks for a kind of seller (seller-looks.js) are designs too.
 *
 * `layout` is where the parts go (`.scsd-<layout>`), and is shared by designs
 * that differ only in materials. `items` is how the goods are shown, where that
 * isn't a plain list (`.scsd-items-<items>`).
 *
 * To add a design, add a row here, its drawings in hud-art.js if it has any, and
 * a `.scsd-<id>` block in the stylesheet.
 */
const design = (layout, items = '', themes = null) => ({ layout, items, themes, width: 1080, height: 740 });
/** A design whose HUD look has a dark side, drawn in its own colors. */
const lightAndDark = id => [`hud-${id}`, `hud-${id}-dark`];

export const HUD_DESIGNS = Object.freeze({
  // Sci-fi
  omni:          design('store'),
  wrist:         design('case'),
  gdi:           design('console'),
  nod:           design('console'),
  tron:          design('disc'),
  holoprojector: design('air'),
  datapad:       design('case', 'type'),
  gauntlet:      design('air', 'tiles'),
  comm:          design('air', 'hex'),
  crystal:       design('glass', 'tiles'),
  retro:         design('case', 'type'),
  cyberdeck:     design('disc'),
  lonestar:      design('air', 'type'),
  // Action
  highrise:      design('tower'),
  // Magician
  vambrace:      design('glass'),
  reliquary:     design('glass'),
  runeforge:     design('glass'),
  witchfire:     design('glass', 'tiles'),
  orb:           design('glass'),
  astrolabe:     design('glass'),
  cards:         design('spread', 'cards'),
  lantern:       design('air', 'tiles'),
  // Adventurer
  journal:       design('book', '', lightAndDark('journal')),
  grove:         design('book', '', lightAndDark('grove')),
  chart:         design('book', '', lightAndDark('chart')),
  logbook:       design('book', '', lightAndDark('logbook')),
  // Warrior
  shield:        design('shield'),
  banner:        design('banner', 'pair'),
  // Sellers in their own shop
  smith:         design('front', '', ['seller-smith']),
  mage:          design('front', '', ['seller-mage']),
  alchemist:     design('front', '', ['seller-alchemist']),
  innkeeper:     design('front', '', ['seller-innkeeper']),
  fence:         design('front', '', ['seller-fence']),
  arms:          design('front', '', ['seller-arms']),
});

/** The standard shop window. */
export const STANDARD_SIZE = Object.freeze({ width: 980, height: 640 });

const BY_THEME = new Map(
  Object.entries(HUD_DESIGNS).flatMap(([id, d]) => (d.themes ?? [`hud-${id}`]).map(theme => [theme, id])),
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

/** The least room the parts of a design need (the smallest size of `.scsd`). */
const LEAST = Object.freeze({ width: 900, height: 680 });

/** How much smaller to draw a design so that all of it fits the given room; 1 when it does. */
export function fitZoom(width, height) {
  // Rounded down, so that it never comes out a pixel too large.
  return Math.min(1, Math.floor(Math.min(width / LEAST.width, height / LEAST.height) * 1000) / 1000);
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
