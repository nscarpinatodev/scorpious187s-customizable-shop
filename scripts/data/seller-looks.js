/**
 * Looks for a kind of seller: the shopkeeper stands behind the counter of their
 * own shop. Unlike the HUD designs they belong to this module alone, not to the
 * family's themes, and are only ever picked for a single shop.
 *
 * Each is a color scheme in the same --s187-* names the library's themes use, so
 * everything that dresses a window can treat it as one. Its arrangement is a row
 * in hud-designs.js, its scene is in seller-art.js, and what its boards and
 * paper are made of is in styles/hud-designs.css.
 */

const OLD_STYLE = { head: "'IM Fell English SC', Cinzel, Georgia, serif", body: "'EB Garamond', 'Crimson Text', Georgia, serif" };
const TECHNICAL = { head: "Michroma, Rajdhani, sans-serif", body: 'Rajdhani, sans-serif' };

/** A whole color scheme from the few colors that make it. */
function scheme({ bar, bg, cell, hover, line, faint, hot, ink, text, bright, dim, good = '#6fbf5a', bad = '#ff7a66', fonts = OLD_STYLE }) {
  const vars = {
    'accent': hot, 'accent-hover': bright, 'active-col': hot, 'available-col': good, 'badge-bg': hot, 'badge-text': ink,
    'bg-header': bar, 'bg-item': cell, 'bg-item-hover': hover, 'bg-primary': bg, 'bg-right': bg, 'bg-secondary': bar,
    'border': line, 'border-light': faint, 'border-right': line, 'btn-bg': hot, 'btn-hover': bright, 'btn-text': ink,
    'buy': good, 'completed-col': good, 'failed-col': bad, 'font-body': fonts.body, 'font-heading': fonts.head,
    'header-texture': 'none', 'inactive-col': dim, 'infinite': hot, 'input-bg': cell, 'input-border': line, 'input-text': text,
    'radius': '4px', 'sell': bad, 'shadow': '0 8px 30px rgba(0, 0, 0, .7)', 'text-header': bright, 'text-primary': text,
    'text-right': text, 'text-secondary': dim,
  };
  return Object.freeze(Object.fromEntries(Object.entries(vars).map(([name, value]) => [`--s187-${name}`, value])));
}

/** Look id → its colors. The id without "seller-" is the design's. */
export const SELLER_LOOKS = Object.freeze({
  'seller-smith': scheme({
    bar: '#17120f', bg: '#2b211b', cell: '#1c1511', hover: '#4a3420', line: '#7a5a38', faint: '#4d3b2b',
    hot: '#ff9b3d', ink: '#1d1008', text: '#ecdcc0', bright: '#fff3dc', dim: '#c9ae8c',
  }),
  'seller-mage': scheme({
    bar: '#130b2a', bg: '#241a3e', cell: '#180f30', hover: '#43306e', line: '#7a58b0', faint: '#43346a',
    hot: '#c79bff', ink: '#170a2a', text: '#e9ddff', bright: '#ffffff', dim: '#bfa9e0',
  }),
  'seller-alchemist': scheme({
    bar: '#161a0e', bg: '#2a2f1c', cell: '#181d11', hover: '#333c20', line: '#6a7a48', faint: '#434b2f',
    hot: '#8fd05a', ink: '#0f1c08', text: '#e8e6c8', bright: '#fbfbe6', dim: '#b8c096',
  }),
  'seller-innkeeper': scheme({
    bar: '#24140a', bg: '#3a2614', cell: '#22170d', hover: '#412e1a', line: '#8a6a44', faint: '#55402a',
    hot: '#ffd27a', ink: '#2a1606', text: '#f0e2c8', bright: '#fff6e2', dim: '#cfb793',
  }),
  'seller-fence': scheme({
    bar: '#0e1211', bg: '#1c2322', cell: '#111615', hover: '#2c312a', line: '#55665f', faint: '#33403c',
    hot: '#e8b04a', ink: '#1a1206', text: '#dfe0cf', bright: '#fbf7e6', dim: '#a9b4ac',
  }),
  'seller-arms': scheme({
    bar: '#0a0f14', bg: '#121a22', cell: '#0a1118', hover: '#1b3a48', line: '#3a6478', faint: '#23404e',
    hot: '#4ee0ff', ink: '#04161c', text: '#d3e9f2', bright: '#ffffff', dim: '#93b8c8', good: '#5ee08a', fonts: TECHNICAL,
  }),
});

/** Is this one of the seller looks rather than a theme of the library? */
export const isSellerLook = id => Object.hasOwn(SELLER_LOOKS, id ?? '');

/** The looks for a shop's list, id → name. */
export function getSellerChoices() {
  return Object.fromEntries(Object.keys(SELLER_LOOKS).map(id => {
    const name = id.replace('seller-', '');
    return [id, game.i18n.localize(`SCS.Seller.${name[0].toUpperCase()}${name.slice(1)}`)];
  }));
}
