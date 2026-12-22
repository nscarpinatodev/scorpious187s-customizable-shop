import {
  MODULE_ID, SOCKET_NAME, SETTINGS, FLAGS, SHOP_MODE, SOCKET_TYPES,
  DEFAULT_MARKUP, DEFAULT_SELL_RATE, DEFAULT_ACTOR_IMG, DEFAULT_ITEM_IMG,
} from '../constants.js';
import { ThemeManager } from '../theme-manager.js';
import {
  getCurrencyPreset, getItemBaseValue, getWealth, adjustWealth, wholeCoins, hasPurse,
  roundCoin, lineTotal, formatPrice,
} from '../data/currency-presets.js';
import {
  primaryGM, isPrimaryGM, itemTypeLabel, itemRarity, rawItemDescription, enrichItemDescription, extractItemStats,
} from '../lib.js';
import {
  getActiveBuyerActor, ensurePlayersCanObserve, canReadInventory,
} from '../helpers.js';
import { HUD_DESIGNS, designForTheme, designSize, fitZoom, rarityTier, buildTabs } from '../data/hud-designs.js';
import { designArt } from '../data/hud-art.js';
import { sellerArt } from '../data/seller-art.js';
import { canTurn, copyBook, turnPage } from '../page-turn.js';
import { standBehindCounter } from '../shopkeeper.js';

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

/** Item types that are never merchandise (character-build / world types). */
const NON_PHYSICAL = new Set([
  // dnd5e / pf2e / sf2e
  'spell', 'feat', 'feature', 'class', 'subclass', 'background', 'race',
  'ancestry', 'heritage', 'deity', 'lore', 'action', 'effect', 'condition',
  'status', 'classfeature', 'heritagefeature', 'spellcastingEntry', 'formula',
  'campaignFeature', 'proficiency', 'specialability', 'buff', 'attack', 'aura',
  'trait', 'talent', 'spell-effect', 'kit', 'script',
  // fallout 2d20
  'skill', 'perk', 'addiction', 'disease', 'special_ability', 'origin',
  'object_or_structure', 'leveling',
  // more of dnd5e / pf2e / D35E
  'renown', 'facility', 'melee', 'affliction', 'full-attack', 'alignment', 'damage-type',
  // outgunned
  'role', 'trope', 'age', 'experience', 'superpower', 'specialAction', 'weaponfeat', 'enemyFeat', 'shot',
  // wfrp4e coins
  'money',
]);

/** How long the GM's client may take to start on a player's deal (ms). */
const REQUEST_LIFE = 10000;
/** How long the player's client waits for the answer. Longer, so a deal that has
 *  been reported as timed out can't still go through afterwards. */
const REPLY_WAIT = 20000;

export class ShopApp extends HandlebarsApplicationMixin(ApplicationV2) {

  /** Open shop windows keyed by actor UUID: tokens of one actor are separate shops. */
  static instances = new Map();

  /** Pending player-initiated transactions awaiting a GM result, by requestId. */
  static _pending = new Map();

  /** True while executeTransaction is mutating inventories; pauses re-renders. */
  static _transacting = false;

  /** Tail of the transaction queue: deals run one at a time, in arrival order. */
  static _queue = Promise.resolve();

  static DEFAULT_OPTIONS = {
    id: 'scs-shop',
    classes: ['scs-window', 'scs-shop'],
    tag: 'div',
    window: {
      frame: true,
      positioned: true,
      title: 'SCS.Shop.Title',
      icon: 'fas fa-store',
      resizable: true,
    },
    position: { width: 980, height: 640 },
    actions: {
      setMode(event, target)     { this._setMode(target.dataset.mode); },
      addItem(event, target)     { this._onAddItem(target); },
      showDetail(event, target)  { this._showDetail(target); },
      closeDetail()              { this._closeDetail(); },
      incLine(event, target)     { this._stepLine(target.dataset.key, +1); },
      decLine(event, target)     { this._stepLine(target.dataset.key, -1); },
      removeLine(event, target)  { this._removeLine(target.dataset.key); },
      clearCart()                { this._clearCart(); },
      checkout()                 { this._checkout(); },
      openConfig()               { this._openConfig(); },
      showToPlayers()            { this._showToPlayers(); },
      viewLog()                  { this._viewLog(); },
      setCategory(event, target) { this._setCategory(target.dataset.category); },
    },
  };

  static PARTS = {
    shop: {
      template: `modules/${MODULE_ID}/templates/shop.hbs`,
      scrollable: ['.scs-inventory-body', '.scs-cart-rows', '.scsd-items', '.scsd-lines', '.scsd-info'],
    },
  };

  /**
   * @param {Actor} actor  The merchant NPC.
   */
  constructor(actor, options = {}) {
    // Unique id per merchant so multiple shops can be open at once. Set via
    // options so ApplicationV2 uses it for the element id (a get id() override
    // would not change the internally-stored id).
    const design = designForTheme(ThemeManager.drawnThemeId(actor));
    super({ id: `scs-shop-${ShopApp.elementKey(actor)}`, position: designSize(design), ...options });
    this.actor = actor;
    this._mode = SHOP_MODE.BUY;
    /** @type {Map<string, object>} key `${side}::${itemId}` → cart line */
    this._cart = new Map();
    /** @type {{side: string, itemId: string}|null} currently inspected item */
    this._detail = null;
    /** HUD design the window is drawn in, or null for the standard window. */
    this._design = design;
    /** Chosen category tab and search text (HUD designs only). */
    this._category = '';
    this._query = '';
  }

  get title() {
    const name = this.actor.getFlag(MODULE_ID, FLAGS.SHOP_NAME) || this.actor.name;
    return name;
  }

  /** An actor's UUID in a form that can be part of an element id. */
  static elementKey(actor) {
    return actor.uuid.replace(/^Actor\./, '').replaceAll('.', '-');
  }

  /** Open (or focus) the shop window for an actor. */
  static open(actor) {
    const existing = ShopApp.instances.get(actor.uuid);
    if (existing) {
      // Not rendered yet means it is still opening, e.g. on a double click.
      if (existing.rendered) existing.bringToFront();
      else existing.render(true);
      return existing;
    }
    const app = new ShopApp(actor);
    ShopApp.instances.set(actor.uuid, app);
    app.render(true);
    return app;
  }

  /**
   * Resolve an actor by UUID (preferred — works for world actors and synthetic
   * unlinked-token actors), falling back to a bare world-actor id.
   */
  static _resolveActor(uuid, id) {
    if (uuid) {
      const doc = fromUuidSync(uuid);
      if (doc?.documentName === 'Actor') return doc;
    }
    return id ? game.actors.get(id) : null;
  }

  // ── Config accessors ───────────────────────────────────────────────────

  get _preset() { return ShopApp.presetNow(); }
  get _markup() { return ShopApp.markupOf(this.actor); }
  get _sellRate() { return ShopApp.sellRateOf(this.actor); }

  // ── Pricing (static so the GM can recompute authoritatively) ────────────

  static presetNow() {
    const cfg = game.settings.get(MODULE_ID, SETTINGS.SYSTEM_CONFIG);
    return getCurrencyPreset(cfg?.currencyPreset);
  }

  static markupOf(actor) {
    const flag = actor.getFlag(MODULE_ID, FLAGS.MARKUP);
    if (Number.isFinite(flag)) return flag;
    return game.settings.get(MODULE_ID, SETTINGS.DEFAULTS)?.markup ?? DEFAULT_MARKUP;
  }

  static sellRateOf(actor) {
    const flag = actor.getFlag(MODULE_ID, FLAGS.SELL_RATE);
    if (Number.isFinite(flag)) return flag;
    return game.settings.get(MODULE_ID, SETTINGS.DEFAULTS)?.sellRate ?? DEFAULT_SELL_RATE;
  }

  /** Base value of an item (fixed-price override or system price). */
  static baseValueOf(preset, item) {
    if (item.getFlag(MODULE_ID, FLAGS.PRICE_MODE) === 'fixed') {
      const fixed = item.getFlag(MODULE_ID, FLAGS.FIXED_PRICE);
      if (Number.isFinite(fixed)) return fixed;
    }
    return getItemBaseValue(preset, item);
  }

  // Not rounded: goods priced by the dozen can be worth less than a copper each.
  static buyUnitOf(merchant, preset, item)  { return ShopApp.baseValueOf(preset, item) * ShopApp.markupOf(merchant); }
  static sellUnitOf(merchant, preset, item) { return ShopApp.baseValueOf(preset, item) * ShopApp.sellRateOf(merchant); }

  _baseValue(item) { return ShopApp.baseValueOf(this._preset, item); }
  _buyUnit(item)   { return ShopApp.buyUnitOf(this.actor, this._preset, item); }
  _sellUnit(item)  { return ShopApp.sellUnitOf(this.actor, this._preset, item); }

  /** The price of one, or of a batch where one is worth less than a coin. */
  _unitLabel(unit, side) {
    return formatPrice(this._preset, unit, { selling: side === SHOP_MODE.SELL, each: true });
  }

  // ── Item collection ────────────────────────────────────────────────────

  static _quantity(item) {
    const q = foundry.utils.getProperty(item, 'system.quantity');
    if (typeof q === 'object' && q !== null) return Number(q.value) || 0;
    return Number.isFinite(Number(q)) ? Number(q) : 1;
  }

  static _isMerchandise(item) {
    if (NON_PHYSICAL.has(item.type)) return false;
    // PF2e / SF2e store coins (gp, credits, UPB…) as inventory items — never sell those.
    if (foundry.utils.getProperty(item, 'system.stackGroup') === 'coins') return false;
    if (item.isCurrency === true) return false; // credsticks and UPB too
    return true;
  }

  /** Whether an item's real nature is still unknown (dnd5e, pf2e / sf2e). */
  static _isUnidentified(item) {
    return foundry.utils.getProperty(item, 'system.identified') === false
      || foundry.utils.getProperty(item, 'system.identification.status') === 'unidentified';
  }

  /** Whether this user must not be shown what an item really is. */
  static _isSecret(item) {
    return !game.user.isGM && ShopApp._isUnidentified(item);
  }

  /**
   * Whether the owner currently has this item equipped/worn/held. Used to keep a
   * merchant from accidentally selling gear off its own body. Equip state is
   * stored differently per system, so we check the common shapes:
   *   • pf2e / sf2e  — `item.isEquipped` getter (carryType held/worn)
   *   • dnd5e / fallout / sfrpg — boolean `system.equipped`
   *   • nested boolean `system.equipped.value`
   */
  static _isEquipped(item) {
    const eq = foundry.utils.getProperty(item, 'system.equipped');
    if (typeof item.isEquipped === 'boolean') {
      // pf2e / sf2e call "carried" gear and slotless "worn" gear equipped just
      // for being in someone's possession, which would hide most of a
      // merchant's goods. Only investing such an item shows it is really in use.
      const usage = foundry.utils.getProperty(item, 'system.usage');
      const passive = usage?.type === 'carried'
        || (usage?.type === 'worn' && !usage.where && eq?.carryType === 'worn');
      return item.isEquipped && (!passive || eq?.invested === true);
    }
    if (eq === true) return true;
    if (eq && typeof eq === 'object') {
      if (eq.value === true) return true;
      if (typeof eq.carryType === 'string') return ['held', 'worn'].includes(eq.carryType);
    }
    return false;
  }

  /** Mark plain item data as carried rather than equipped (same shapes as above). */
  static _unequipData(data) {
    // dnd5e: the new owner has not attuned to it.
    if (data.system?.attuned === true) data.system.attuned = false;
    const eq = foundry.utils.getProperty(data, 'system.equipped');
    if (eq === true) foundry.utils.setProperty(data, 'system.equipped', false);
    else if (eq && typeof eq === 'object') {
      if (eq.value === true) eq.value = false;
      if (typeof eq.carryType === 'string') {
        eq.carryType = 'worn'; // pf2e's own default for gear that is just carried
        eq.handsHeld = 0;
        if ('inSlot' in eq) eq.inSlot = false;
        if (eq.invested === true) eq.invested = false;
      }
    }
  }

  /** Items the merchant offers for sale (buy mode source). */
  _merchantStock() {
    return this.actor.items
      // Never offer gear the merchant has equipped/worn/held on its own body.
      .filter(i => ShopApp._isMerchandise(i) && !ShopApp._isEquipped(i) && !i.getFlag(MODULE_ID, FLAGS.NO_SELL))
      .map(i => ({
        id: i.id,
        name: i.name,
        img: i.img || DEFAULT_ITEM_IMG,
        infinite: !!i.getFlag(MODULE_ID, FLAGS.INFINITE),
        qty: ShopApp._quantity(i),
        unit: this._buyUnit(i),
      }))
      .filter(row => row.infinite || row.qty > 0);
  }

  /** Items the active buyer can sell (sell mode source). */
  _buyerStock(buyer) {
    if (!buyer) return [];
    return buyer.items
      .filter(i => ShopApp._isMerchandise(i))
      .map(i => ({
        id: i.id,
        name: i.name,
        img: i.img || DEFAULT_ITEM_IMG,
        infinite: false,
        qty: ShopApp._quantity(i),
        unit: this._sellUnit(i),
      }))
      .filter(row => row.qty > 0);
  }

  // ── HUD designs ────────────────────────────────────────────────────────

  /** @override A HUD design has its own template; everything else is shared. */
  _configureRenderParts(options) {
    const parts = super._configureRenderParts(options);
    const design = designForTheme(ThemeManager.drawnThemeId(this.actor));
    if (design) parts.shop.template = `modules/${MODULE_ID}/templates/shop-hud.hbs`;
    return parts;
  }

  /**
   * What the HUD designs show beyond the standard window: category tabs, rarity
   * colors, what is already in the cart, the buyer's purse, and an item panel
   * that is always open.
   */
  async _designContext(design, themeId, base, buyer) {
    const source = base.isBuy ? this.actor : buyer;
    const rows = !base.canRead ? [] : base.inventory.map(row => {
      const item = source.items.get(row.id);
      const inCart = this._cart.get(`${this._mode}::${row.id}`)?.qty ?? 0;
      return {
        ...row,
        type: itemTypeLabel(item),
        tier: rarityTier(ShopApp._isSecret(item) ? '' : itemRarity(item)),
        equipped: !base.isBuy && ShopApp._isEquipped(item),
        inCart,
        soldOut: !row.infinite && inCart >= row.qty,
      };
    });
    const { tabs, shown } = buildTabs(rows, this._category, {
      all: game.i18n.localize('SCS.Design.AllGoods'),
      other: game.i18n.localize('SCS.Design.Other'),
    });

    // With nothing picked, the panel shows the first item in the list.
    let detail = base.canRead ? base.detail : null;
    if (!detail && shown.length) {
      detail = await this._buildDetail(buyer, { side: this._mode, itemId: shown[0].id });
    }
    if (detail) {
      const row = rows.find(r => r.id === detail.itemId && detail.side === this._mode);
      const item = (detail.isBuy ? this.actor : buyer).items.get(detail.itemId);
      Object.assign(detail, { tier: rarityTier(ShopApp._isSecret(item) ? '' : itemRarity(item)), soldOut: !!row?.soldOut });
      if (row) row.selected = true;
    }

    const { layout, items } = HUD_DESIGNS[design];
    // The tower's elevator rides from the last floor chosen to this one.
    const at = tabs.findIndex(tab => tab.active);
    const car = { at, from: this._floor ?? at, floors: tabs.length };
    this._floor = at;

    const wealth = buyer ? getWealth(this._preset, buyer) : NaN;
    const left = roundCoin(wealth - base.net);
    const purse = !Number.isFinite(wealth) ? null : {
      label: formatPrice(this._preset, wealth, { selling: true }),
      leftLabel: formatPrice(this._preset, left, { selling: left > 0 }),
      short: left < 0,
    };

    return {
      design, layout, items, tabs, rows: shown, detail, purse,
      dark: themeId.endsWith('-dark'),
      query: this._query,
      art: designArt(design, this.id),
      scene: sellerArt(design, { inStock: game.i18n.localize('SCS.Item.InStock') }),
      car,
      cantDeal: base.cartEmpty || !!purse?.short,
      verb: game.i18n.localize(base.isBuy ? 'SCS.Shop.Buy' : 'SCS.Shop.Sell'),
    };
  }

  /** Dress the window for its design, or undress it for the standard one. */
  _applyDesign(design) {
    const el = this.element;
    if (design) Object.assign(el.dataset, { scsDesign: design, scsLayout: HUD_DESIGNS[design].layout });
    else { delete el.dataset.scsDesign; delete el.dataset.scsLayout; }
    ThemeManager.dress(el, this.actor, !!design);

    if (design && HUD_DESIGNS[design].layout === 'front') standBehindCounter(el.querySelector('.scsd-pic'));

    const search = el.querySelector('.scsd-search');
    search?.addEventListener('input', () => { this._query = search.value; this._filterRows(); });
    this._filterRows();

    // Goods dealt in one long row: let an ordinary mouse wheel move along it.
    const dealt = el.querySelector('.scsd-spread .scsd-items');
    dealt?.addEventListener('wheel', event => {
      if (event.deltaX || event.ctrlKey || dealt.scrollWidth <= dealt.clientWidth) return;
      event.preventDefault();
      dealt.scrollLeft += event.deltaY;
    }, { passive: false });

    const turn = this._turning;
    this._turning = null;
    if (turn && turn.design === design) turnPage(el.querySelector('.scsd'), turn.was, turn.dir);
  }

  /**
   * Give the window the size of the design it is now drawn in, however that design
   * came about, unless the user has resized the window.
   */
  _followSize(design) {
    const { width, height } = this.position;
    const untouched = !this._sized || (width === this._sized.width && height === this._sized.height);
    if (untouched && this._sized && design !== this._sized.design) this.setPosition(designSize(design));
    if (untouched) this._sized = { design, width: this.position.width, height: this.position.height };
  }

  /** Draw a design smaller where the window has less room than it needs, so it never scrolls. */
  _fitDesign() {
    const content = this.element?.querySelector(':scope > .window-content');
    if (!content?.clientWidth || !content.clientHeight) return;
    const zoom = this._design ? fitZoom(content.clientWidth, content.clientHeight) : 1;
    content.style.setProperty('--scsd-zoom', zoom);
  }

  /** Hide the stock rows that don't match the search box. */
  _filterRows() {
    const rows = [...this.element.querySelectorAll('.scsd-item')];
    const query = this._query.trim().toLowerCase();
    for (const row of rows) row.hidden = !row.dataset.name.toLowerCase().includes(query);
    const none = this.element.querySelector('.scsd-nomatch');
    if (none) none.hidden = !rows.length || rows.some(row => !row.hidden);
  }

  /**
   * The library re-stamps the window whenever its theme may have changed, such
   * as when a player puts on another HUD device. A new design needs a new
   * render; the same design only needs its colors again.
   */
  _onThemeStamped() {
    if (!this.rendered) return;
    const themeId = ThemeManager.drawnThemeId(this.actor);
    const design = designForTheme(themeId);
    if (themeId === this._drawnTheme) {
      if (design || ThemeManager.ownThemeId(this.actor)) ThemeManager.setOwnVars(this.element, themeId);
      return;
    }
    if (!design && !this._design) { this._drawnTheme = themeId; return; }
    this.render();
  }

  /**
   * In a design drawn as a book, remember the pages as they are now, so the next
   * render turns from them to the new ones. `dir` is 1 for on, -1 for back.
   */
  _turnPages(dir) {
    const book = this._design && HUD_DESIGNS[this._design].layout === 'book'
      && this.element?.querySelector('.scsd');
    if (book && dir && canTurn()) this._turning = { design: this._design, dir: Math.sign(dir), was: copyBook(book) };
  }

  _setCategory(category) {
    const tabs = [...this.element.querySelectorAll('.scsd-tabs button')];
    this._turnPages(tabs.findIndex(tab => tab.dataset.category === (category ?? ''))
      - tabs.findIndex(tab => tab.classList.contains('on')));
    this._category = category ?? '';
    this._detail = null;
    this.render();
  }

  // ── Context ────────────────────────────────────────────────────────────

  async _prepareContext(options) {
    const ctx = await super._prepareContext(options);
    const isGM = game.user.isGM;
    const buyer = getActiveBuyerActor(this.actor);
    const preset = this._preset;
    const themeId = ThemeManager.drawnThemeId(this.actor);
    const layoutSide = game.settings.get(MODULE_ID, SETTINGS.SYSTEM_CONFIG)?.layoutSide === 'right'
      ? 'right' : 'left';

    const inventory = this._mode === SHOP_MODE.BUY
      ? this._merchantStock()
      : this._buyerStock(buyer);

    // Build cart sections from the unified cart.
    this._syncCart(buyer);
    const buying = [];
    const selling = [];
    let buyTotal = 0;
    let sellTotal = 0;
    for (const line of this._cart.values()) {
      const total = lineTotal(line.unit, line.qty);
      const row = { ...line, lineTotal: total, lineTotalLabel: formatPrice(preset, total, { selling: line.side === SHOP_MODE.SELL }) };
      if (line.side === SHOP_MODE.BUY) { buying.push(row); buyTotal += total; }
      else { selling.push(row); sellTotal += total; }
    }
    buying.sort((a, b) => a.name.localeCompare(b.name));
    selling.sort((a, b) => a.name.localeCompare(b.name));

    const net = wholeCoins(preset, buyTotal - sellTotal);

    const detail = await this._buildDetail(buyer);

    const context = {
      ...ctx,
      isGM,
      themeId,
      layoutSide,
      canRead: canReadInventory(this.actor),
      detail,
      mode: this._mode,
      isBuy: this._mode === SHOP_MODE.BUY,
      merchant: {
        name: this.title,
        img: this.actor.img || DEFAULT_ACTOR_IMG,
        subtitle: this.actor.getFlag(MODULE_ID, FLAGS.SHOP_NAME) ? this.actor.name : '',
      },
      buyer: buyer ? { name: buyer.name, id: buyer.id } : null,
      hasBuyer: !!buyer,
      markupPct: Math.round(this._markup * 100),
      sellPct: Math.round(this._sellRate * 100),
      inventory: inventory.map(row => ({ ...row, unitLabel: this._unitLabel(row.unit, this._mode) })),
      inventoryTitle: this._mode === SHOP_MODE.BUY
        ? game.i18n.localize('SCS.Shop.ForSale')
        : game.i18n.format('SCS.Shop.SellingFrom', { name: buyer?.name ?? '—' }),
      buying,
      selling,
      buyTotal, sellTotal, net,
      buyTotalLabel: formatPrice(preset, buyTotal),
      sellTotalLabel: formatPrice(preset, sellTotal, { selling: true }),
      netLabel: formatPrice(preset, net),
      netDirection: net > 0 ? 'pay' : (net < 0 ? 'receive' : 'even'),
      cartEmpty: this._cart.size === 0,
    };

    this._drawnTheme = themeId;
    this._design = designForTheme(this._drawnTheme);
    if (this._design) {
      Object.assign(context, await this._designContext(this._design, this._drawnTheme, context, buyer));
    }
    return context;
  }

  _onRender(context, options) {
    super._onRender(context, options);
    this._applyDesign(context.design ?? null);
    this._followSize(context.design ?? null);
    this._fitDesign();
    if (!this._hooked) {
      this._themeObserver = new MutationObserver(() => this._onThemeStamped());
      this._themeObserver.observe(this.element, { attributes: true, attributeFilter: ['data-scs-theme'] });
      this._sizeObserver = new ResizeObserver(() => this._fitDesign());
      this._sizeObserver.observe(this.element.querySelector(':scope > .window-content'));
      const reapplyTheme = () => ThemeManager.dress(this.element, this.actor, !!this._design);
      this._hookTheme = Hooks.on('scs.themeChanged', reapplyTheme);
      // Follow Quest Tracker too — when QT is active it controls the theme.
      this._hookThemeQt = Hooks.on('sqt.themeChanged', reapplyTheme);
      this._hookActor = Hooks.on('updateActor', (doc) => {
        if (ShopApp._transacting) return;
        if (doc.id === this.actor.id || doc.id === getActiveBuyerActor(this.actor)?.id) this.render();
      });
      this._hookItem = Hooks.on('updateItem', (item) => this._maybeRefresh(item));
      this._hookItemC = Hooks.on('createItem', (item) => this._maybeRefresh(item));
      this._hookItemD = Hooks.on('deleteItem', (item) => this._maybeRefresh(item));
      this._hookCfg = Hooks.on('scs.systemConfigChanged', () => this.render());
      // Selecting a different token changes who is trading.
      this._hookToken = Hooks.on('controlToken', foundry.utils.debounce(() => {
        if (this.rendered) this.render();
      }, 50));
      this._hooked = true;
    }
  }

  _onPosition(position) {
    super._onPosition(position);
    this._fitDesign();
  }

  _maybeRefresh(item) {
    // Hold off while a transaction is mutating inventories — executeTransaction
    // issues a single refresh (and a SHOP_UPDATED broadcast) when it finishes.
    if (ShopApp._transacting) return;
    const parentId = item.parent?.id;
    if (parentId === this.actor.id || parentId === getActiveBuyerActor(this.actor)?.id) this.render();
  }

  _onClose(options) {
    super._onClose(options);
    Hooks.off('scs.themeChanged', this._hookTheme);
    Hooks.off('sqt.themeChanged', this._hookThemeQt);
    Hooks.off('updateActor', this._hookActor);
    Hooks.off('updateItem', this._hookItem);
    Hooks.off('createItem', this._hookItemC);
    Hooks.off('deleteItem', this._hookItemD);
    Hooks.off('scs.systemConfigChanged', this._hookCfg);
    Hooks.off('controlToken', this._hookToken);
    this._themeObserver?.disconnect();
    this._sizeObserver?.disconnect();
    this._sized = null;
    this._hooked = false;
    ShopApp.instances.delete(this.actor.uuid);
  }

  // ── Cart operations ────────────────────────────────────────────────────

  /**
   * Bring the cart up to date with the goods behind it: prices and stock can
   * change while something sits in it, and the deal is always made at today's
   * price. Lines that can no longer be part of a deal are dropped.
   */
  _syncCart(buyer) {
    if (this._checkingOut) return; // the goods are changing hands right now
    for (const [key, line] of this._cart) {
      const buying = line.side === SHOP_MODE.BUY;
      if (!buying) {
        if (!buyer) continue; // nobody selected for the moment
        // Someone else is trading now, and these goods aren't theirs.
        if (line.sourceUuid !== buyer.uuid) { this._cart.delete(key); continue; }
      }
      const item = (buying ? this.actor : buyer).items.get(line.itemId);
      if (!item) {
        this._cart.delete(key);
        ui.notifications.warn(game.i18n.format(buying ? 'SCS.Warn.GoneStock' : 'SCS.Warn.SellGone', { name: line.name }));
        continue;
      }
      line.unit = buying ? this._buyUnit(item) : this._sellUnit(item);
      line.unitLabel = this._unitLabel(line.unit, line.side);
      line.infinite = buying && !!item.getFlag(MODULE_ID, FLAGS.INFINITE);
      line.maxQty = line.infinite ? null : ShopApp._quantity(item);
    }
  }

  _setMode(mode) {
    if (mode !== SHOP_MODE.BUY && mode !== SHOP_MODE.SELL) return;
    if (mode !== this._mode) this._turnPages(mode === SHOP_MODE.SELL ? 1 : -1);
    this._mode = mode;
    this._detail = null; // a detail may not exist on the other side
    this._category = '';
    this._query = '';
    this.render();
  }

  _onAddItem(target) {
    const itemId = target.dataset.itemId ?? target.closest('[data-item-id]')?.dataset.itemId;
    if (!itemId) return;
    const side = target.dataset.side ?? this._mode; // buy from merchant, sell from buyer
    const sourceActor = side === SHOP_MODE.BUY ? this.actor : getActiveBuyerActor(this.actor);
    const item = sourceActor?.items.get(itemId);
    if (!item) return;

    const infinite = side === SHOP_MODE.BUY && !!item.getFlag(MODULE_ID, FLAGS.INFINITE);
    const maxQty = infinite ? Infinity : ShopApp._quantity(item);
    const unit = side === SHOP_MODE.BUY ? this._buyUnit(item) : this._sellUnit(item);
    const key = `${side}::${itemId}`;

    const existing = this._cart.get(key);
    const nextQty = (existing?.qty ?? 0) + 1;
    if (nextQty > maxQty) {
      ui.notifications.warn(game.i18n.format('SCS.Warn.StockLimit', { name: item.name, max: maxQty }));
      return;
    }
    this._cart.set(key, {
      key, side, itemId,
      sourceUuid: sourceActor.uuid,
      name: item.name,
      img: item.img || DEFAULT_ITEM_IMG,
      unit,
      unitLabel: this._unitLabel(unit, side),
      qty: nextQty,
      infinite,
      maxQty: infinite ? null : maxQty,
    });
    this.render();
  }

  _stepLine(key, delta) {
    const line = this._cart.get(key);
    if (!line) return;
    const next = line.qty + delta;
    if (next <= 0) { this._cart.delete(key); this.render(); return; }
    if (!line.infinite && line.maxQty != null && next > line.maxQty) {
      ui.notifications.warn(game.i18n.format('SCS.Warn.StockLimit', { name: line.name, max: line.maxQty }));
      return;
    }
    line.qty = next;
    this.render();
  }

  _removeLine(key) {
    this._cart.delete(key);
    this.render();
  }

  _clearCart() {
    this._cart.clear();
    this.render();
  }

  // ── Item detail (inline) ───────────────────────────────────────────────

  _showDetail(target) {
    const itemId = target.dataset.itemId ?? target.closest('[data-item-id]')?.dataset.itemId;
    if (!itemId) return;
    const side = target.dataset.side ?? this._mode;
    this._detail = { side, itemId };
    this.render();
  }

  _closeDetail() {
    this._detail = null;
    this.render();
  }

  /** Resolve the inspected item (or the one given) and build its display context. */
  async _buildDetail(buyer, inspected = this._detail) {
    if (!inspected) return null;
    const { side, itemId } = inspected;
    const sourceActor = side === SHOP_MODE.BUY ? this.actor : buyer;
    const item = sourceActor?.items.get(itemId);
    if (!item) { this._detail = null; return null; }

    const infinite = side === SHOP_MODE.BUY && !!item.getFlag(MODULE_ID, FLAGS.INFINITE);
    const unit = side === SHOP_MODE.BUY ? this._buyUnit(item) : this._sellUnit(item);
    const secret = ShopApp._isSecret(item);
    const description = secret && item.system?.unidentified
      ? item.system.unidentified.description
      : rawItemDescription(item);

    return {
      side,
      itemId,
      isBuy: side === SHOP_MODE.BUY,
      name: item.name,
      img: item.img || DEFAULT_ITEM_IMG,
      typeLabel: itemTypeLabel(item),
      priceLabel: side === SHOP_MODE.BUY
        ? game.i18n.localize('SCS.Item.BuyPrice')
        : game.i18n.localize('SCS.Item.SellPrice'),
      price: this._unitLabel(unit, side),
      infinite,
      stock: infinite ? game.i18n.localize('SCS.Item.Unlimited') : ShopApp._quantity(item),
      // System-aware stat block and description, from the shared library.
      stats: secret ? [] : extractItemStats(item),
      descriptionHTML: await enrichItemDescription(description, item),
    };
  }

  // ── Checkout ───────────────────────────────────────────────────────────

  async _checkout() {
    // A second click while the first is being handled would make the deal twice.
    if (this._cart.size === 0 || this._checkingOut) return;
    this._checkingOut = true;
    try {
      await this._makeDeal();
    } finally {
      this._checkingOut = false;
      this.render();
    }
  }

  async _makeDeal() {
    const buyer = getActiveBuyerActor(this.actor);
    if (!buyer) {
      ui.notifications.warn(game.i18n.localize('SCS.Warn.NoBuyer'));
      return;
    }
    // Only side/itemId/qty are sent; the GM recomputes prices authoritatively.
    const lines = [...this._cart.values()].map(l => ({ side: l.side, itemId: l.itemId, qty: l.qty }));
    // UUIDs (not bare ids) so the executor resolves the *same* actor instance we
    // see — critical for unlinked tokens, whose item ids differ from the world actor.
    const payload = {
      merchantId: this.actor.id, merchantUuid: this.actor.uuid,
      buyerId: buyer.id, buyerUuid: buyer.uuid,
      lines,
    };

    // The primary GM executes directly; everyone else relays to them, so all
    // deals pass through one queue. A GM may also trade with an actor that isn't
    // marked as a shop, which only that GM's own client will allow.
    const direct = isPrimaryGM()
      || (game.user.isGM && !this.actor.getFlag(MODULE_ID, FLAGS.IS_SHOP));
    const result = direct
      ? await ShopApp.executeTransaction(payload, { requireShop: false })
      : await this._requestTransaction(payload);

    if (!result?.ok) {
      ui.notifications.error(result?.message ?? game.i18n.localize('SCS.Warn.TxnFailed'));
      return;
    }
    ui.notifications.info(`${game.i18n.localize('SCS.Notify.Done')} — ${ShopApp._summaryText(result)}`);
    this._cart.clear();
  }

  /** Player path: ask an active GM to run the transaction; await the result. */
  _requestTransaction(payload) {
    if (!primaryGM()) {
      return Promise.resolve({ ok: false, message: game.i18n.localize('SCS.Warn.NoGM') });
    }
    const requestId = foundry.utils.randomID();
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        ShopApp._pending.delete(requestId);
        resolve({ ok: false, message: game.i18n.localize('SCS.Warn.TxnTimeout') });
      }, REPLY_WAIT);
      ShopApp._pending.set(requestId, { resolve, timeout });
      // No user id here: the GM's client takes it from the server, not from us.
      game.socket.emit(SOCKET_NAME, {
        type: SOCKET_TYPES.TXN_REQUEST, requestId, payload: { ...payload, sentAt: game.time.serverTime },
      });
    });
  }

  /** Resolve a pending player transaction (called from the socket handler). */
  static resolvePending(requestId, result) {
    const entry = ShopApp._pending.get(requestId);
    if (!entry) return;
    clearTimeout(entry.timeout);
    ShopApp._pending.delete(requestId);
    entry.resolve(result);
  }

  static _summaryText(result) {
    const net = result.net ?? 0;
    const amount = formatPrice(ShopApp.presetNow(), net);
    if (net > 0) return game.i18n.format('SCS.Notify.Paid', { amount });
    if (net < 0) return game.i18n.format('SCS.Notify.Received', { amount });
    return game.i18n.localize('SCS.Notify.EvenTrade');
  }

  /**
   * Authoritative transaction executor — runs on a client with permission to
   * modify both actors (the GM). Recomputes all prices from live documents;
   * never trusts client-supplied prices. Returns { ok, message?, net?, currency? }.
   *
   * Deals are queued, so each one is checked against the stock and coins the
   * previous one left behind. `requireShop: false` lets a GM trade with an actor
   * that isn't marked as a shop; never pass it for a player's request.
   */
  static executeTransaction(payload, { requireShop = true } = {}) {
    const run = ShopApp._queue
      .then(() => ShopApp._runTransaction(payload, requireShop))
      .catch(err => {
        console.error(`${MODULE_ID} | transaction failed`, err);
        return ShopApp._refuse('SCS.Warn.TxnFailed');
      });
    ShopApp._queue = run;
    return run;
  }

  static _refuse(key, data) {
    return { ok: false, message: data ? game.i18n.format(key, data) : game.i18n.localize(key) };
  }

  /**
   * Check the requested lines and combine repeats of the same item, so stock is
   * compared with the full amount asked for. Returns null if any line is invalid.
   */
  static _normalizeLines(lines) {
    if (!Array.isArray(lines) || !lines.length) return null;
    const merged = new Map();
    for (const { side, itemId, qty } of lines.map(l => l ?? {})) {
      if (side !== SHOP_MODE.BUY && side !== SHOP_MODE.SELL) return null;
      if (!Number.isSafeInteger(qty) || qty < 1) return null;
      const key = `${side}::${itemId}`;
      const line = merged.get(key);
      if (line) line.qty += qty;
      else merged.set(key, { side, itemId, qty });
    }
    return [...merged.values()];
  }

  static async _runTransaction({ merchantId, merchantUuid, buyerId, buyerUuid, lines, sentAt }, requireShop) {
    const refuse = ShopApp._refuse;
    // The player has given up on a request this old, and may have sent another.
    if (sentAt !== undefined && !(game.time.serverTime - sentAt < REQUEST_LIFE)) return refuse('SCS.Warn.TxnTimeout');
    const merchant = ShopApp._resolveActor(merchantUuid, merchantId);
    const buyer = ShopApp._resolveActor(buyerUuid, buyerId);
    const deal = ShopApp._normalizeLines(lines);
    if (!merchant || !buyer || merchant.uuid === buyer.uuid || !deal) return refuse('SCS.Warn.TxnFailed');
    if (requireShop && !merchant.getFlag(MODULE_ID, FLAGS.IS_SHOP))
      return refuse('SCS.Warn.NotAShop', { name: merchant.name });

    const preset = ShopApp.presetNow();
    const cfg = game.settings.get(MODULE_ID, SETTINGS.SYSTEM_CONFIG);

    let buyTotal = 0;
    let sellTotal = 0;
    const logLines = [];
    const gives = [];
    const takes = [];

    // Validate + price every line against the live inventories.
    for (const { side, itemId, qty } of deal) {
      const buying = side === SHOP_MODE.BUY;
      const from = buying ? merchant : buyer;
      const to = buying ? buyer : merchant;
      const item = from.items.get(itemId);
      const gone = buying ? 'SCS.Warn.GoneStock' : 'SCS.Warn.SellGone';
      if (!item || !ShopApp._isMerchandise(item)) return refuse(gone, { name: item?.name ?? game.i18n.localize('SCS.Warn.ThatItem') });

      let infinite = false;
      if (buying) {
        // Guard: the merchant may have hidden or equipped it after it was carted.
        if (item.getFlag(MODULE_ID, FLAGS.NO_SELL)) return refuse(gone, { name: item.name });
        if (ShopApp._isEquipped(item)) return refuse('SCS.Warn.Equipped', { name: item.name });
        infinite = !!item.getFlag(MODULE_ID, FLAGS.INFINITE);
      }
      const stock = ShopApp._quantity(item);
      if (!infinite && stock < qty) {
        return buying
          ? refuse('SCS.Warn.StockLimit', { name: item.name, max: stock })
          : refuse(gone, { name: item.name });
      }

      const unit = buying
        ? ShopApp.buyUnitOf(merchant, preset, item)
        : ShopApp.sellUnitOf(merchant, preset, item);
      const amount = lineTotal(unit, qty);
      if (buying) buyTotal += amount; else sellTotal += amount;
      logLines.push({ name: item.name, qty, side, amount });
      gives.push({ actor: to, item, qty });
      if (!infinite) takes.push({ actor: from, item, qty });
    }

    const net = wholeCoins(preset, buyTotal - sellTotal); // >0 buyer pays, <0 buyer receives
    // Coins paid to an actor that can't hold them would vanish along with the goods.
    if (net !== 0 && !hasPurse(preset, buyer)) return refuse('SCS.Warn.NoPurse', { name: buyer.name });

    // Every step that succeeds adds its reversal here; if a later one fails they
    // are run newest first, so a deal either completes or never happened.
    const undo = [];

    // Suppress the document-change re-renders that every open shop window would
    // otherwise fire on each create/delete during this loop. Those re-renders,
    // multiplied across viewers, run mid-`await` and were preventing the
    // merchant-side removals from completing. We refresh once at the end.
    ShopApp._transacting = true;
    try {
      if (net !== 0) {
        const amount = Math.abs(net);
        const [payer, payee] = net > 0 ? [buyer, merchant] : [merchant, buyer];
        // The merchant's own coins only count when the world setting says so.
        const pays = (actor) => actor === buyer || !!cfg?.adjustMerchantCurrency;
        if (pays(payer)) {
          if (!await adjustWealth(preset, payer, -amount)) {
            return payer === buyer
              ? refuse('SCS.Warn.CantAfford')
              : refuse('SCS.Warn.MerchantCantAfford', { name: merchant.name });
          }
          undo.push(() => ShopApp._moveCoins(preset, payer, amount));
        }
        if (pays(payee)) {
          await ShopApp._moveCoins(preset, payee, amount);
          undo.push(() => ShopApp._moveCoins(preset, payee, -amount));
        }
      }
      // Hand everything over before removing anything, so undoing a refused item
      // rarely has to bring back a deleted one.
      for (const { actor, item, qty } of gives)
        await ShopApp._giveItem(actor, item, qty, { undo, toMerchant: actor === merchant });
      for (const { actor, item, qty } of takes)
        await ShopApp._takeItem(actor, item, qty, { undo });
    } catch (err) {
      console.error(`${MODULE_ID} | transaction failed, undoing it`, err);
      const clean = await ShopApp._rollBack(undo);
      ShopApp._broadcastUpdate(merchant.uuid);
      if (clean) return refuse('SCS.Warn.TxnFailed');
      const result = refuse('SCS.Warn.UndoFailed', { buyer: buyer.name, merchant: merchant.name });
      ui.notifications.error(result.message, { permanent: true }); // the GM has to sort it out
      return result;
    } finally {
      ShopApp._transacting = false;
    }

    // Record the transaction on the merchant and feed the GM's chat log.
    await ShopApp._recordTransaction(merchant, buyer, logLines, net, preset)
      .catch(err => console.error(`${MODULE_ID} | failed to record transaction`, err));

    ShopApp._broadcastUpdate(merchant.uuid);
    return { ok: true, net };
  }

  /** Change an actor's coins, treating a refusal as an error. */
  static async _moveCoins(preset, actor, delta) {
    if (!await adjustWealth(preset, actor, delta)) throw new Error(`could not adjust coins of "${actor.name}"`);
  }

  /** Run the reversals newest first. Returns false if any of them failed. */
  static async _rollBack(undo) {
    let clean = true;
    for (const step of undo.reverse()) {
      try {
        await step();
      } catch (err) {
        clean = false;
        console.error(`${MODULE_ID} | could not undo part of a failed transaction`, err);
      }
    }
    return clean;
  }

  /** Refresh this client's shop window and tell every other viewer to do the same. */
  static _broadcastUpdate(merchantUuid) {
    ShopApp.instances.get(merchantUuid)?.render();
    game.socket.emit(SOCKET_NAME, { type: SOCKET_TYPES.SHOP_UPDATED, merchantUuid });
  }

  // ── Transaction log ─────────────────────────────────────────────────────

  /**
   * Append a completed transaction to the merchant's log flag (newest first,
   * capped) and whisper a summary card to the GMs so purchases can be followed
   * live from the chat log.
   */
  static async _recordTransaction(merchant, buyer, lines, net, preset) {
    if (!lines.length) return;
    const entry = { t: Date.now(), buyer: buyer.name, lines, net };

    const log = foundry.utils.deepClone(merchant.getFlag(MODULE_ID, FLAGS.TXN_LOG) ?? []);
    log.unshift(entry);
    if (log.length > 200) log.length = 200; // cap so the flag can't grow unbounded
    await merchant.setFlag(MODULE_ID, FLAGS.TXN_LOG, log);

    const esc      = Handlebars.escapeExpression;
    const shopName = merchant.getFlag(MODULE_ID, FLAGS.SHOP_NAME) || merchant.name;
    const rows = lines.map(l => {
      const verb = l.side === SHOP_MODE.BUY
        ? game.i18n.localize('SCS.Log.Bought')
        : game.i18n.localize('SCS.Log.Sold');
      const qty = l.qty > 1 ? `${l.qty}× ` : '';
      return `<li class="scs-txn-line ${l.side}">${verb} ${qty}${esc(l.name)} — ${esc(formatPrice(preset, l.amount, { selling: l.side === SHOP_MODE.SELL }))}</li>`;
    }).join('');
    const netLine = net > 0
      ? game.i18n.format('SCS.Log.NetPaid',     { amount: esc(formatPrice(preset, net)) })
      : net < 0
        ? game.i18n.format('SCS.Log.NetReceived', { amount: esc(formatPrice(preset, net)) })
        : game.i18n.localize('SCS.Log.NetEven');

    const gmIds = game.users.filter(u => u.isGM).map(u => u.id);
    await ChatMessage.create({
      content: `<div class="scs-txn-card">
        <header class="scs-txn-header"><i class="fas fa-receipt"></i> ${esc(shopName)} — ${esc(buyer.name)}</header>
        <ul class="scs-txn-lines">${rows}</ul>
        <footer class="scs-txn-net">${netLine}</footer>
      </div>`,
      whisper: gmIds,
      speaker: { alias: shopName },
    });
  }

  /** GM: show this shop's transaction history in a dialog. */
  _viewLog() {
    const esc = Handlebars.escapeExpression;
    const log = this.actor.getFlag(MODULE_ID, FLAGS.TXN_LOG) ?? [];

    const body = log.length ? log.map(e => {
      const when  = new Date(e.t).toLocaleString();
      const rows  = (e.lines ?? []).map(l => {
        const verb = l.side === SHOP_MODE.BUY
          ? game.i18n.localize('SCS.Log.Bought')
          : game.i18n.localize('SCS.Log.Sold');
        const qty = l.qty > 1 ? `${l.qty}× ` : '';
        return `<li class="scs-txn-line ${l.side}">${verb} ${qty}${esc(l.name)} — ${esc(formatPrice(this._preset, l.amount, { selling: l.side === SHOP_MODE.SELL }))}</li>`;
      }).join('');
      return `<div class="scs-txn-entry">
        <div class="scs-txn-entry-head"><strong>${esc(e.buyer)}</strong><span class="scs-txn-when">${esc(when)}</span></div>
        <ul class="scs-txn-lines">${rows}</ul>
      </div>`;
    }).join('') : `<p class="scs-txn-empty">${game.i18n.localize('SCS.Log.Empty')}</p>`;

    new Dialog({
      title: game.i18n.format('SCS.Log.Title', { name: this.title }),
      content: `<div class="scs-txn-log">${body}</div>`,
      buttons: {
        clear: {
          icon: '<i class="fas fa-trash"></i>',
          label: game.i18n.localize('SCS.Log.Clear'),
          callback: () => this.actor.unsetFlag(MODULE_ID, FLAGS.TXN_LOG),
        },
        close: {
          icon: '<i class="fas fa-times"></i>',
          label: game.i18n.localize('SCS.Log.Close'),
        },
      },
      default: 'close',
    }, { width: 460, classes: ['dialog', 'scs-txn-dialog'] }).render(true);
  }

  // ── Share with players ─────────────────────────────────────────────────

  /** GM action: grant read access + broadcast the shop to all player clients. */
  async _showToPlayers() {
    await ensurePlayersCanObserve(this.actor);
    // Players can only trade with actors marked as shops, and showing it to them
    // makes it one.
    if (!this.actor.getFlag(MODULE_ID, FLAGS.IS_SHOP)) await this.actor.setFlag(MODULE_ID, FLAGS.IS_SHOP, true);
    // Give the ownership change a moment to propagate so players' clients have
    // the actor + its items before they open the window.
    await new Promise(r => setTimeout(r, 300));
    game.socket.emit(SOCKET_NAME, { type: SOCKET_TYPES.OPEN_SHOP, actorUuid: this.actor.uuid });
    ui.notifications.info(game.i18n.localize('SCS.Notify.Shared'));
  }

  /**
   * Clone `qty` of `item` onto `actor` (merges quantity into an existing copy).
   * Throws if the system or another module blocks it; pushes reversals to `undo`.
   */
  static async _giveItem(actor, item, qty, { undo, toMerchant = false }) {
    const data = item.toObject();
    delete data._id;
    if (data.flags) delete data.flags[MODULE_ID]; // strip shop flags
    ShopApp._unequipData(data);
    const hasQty = foundry.utils.getProperty(item, 'system.quantity') !== undefined;

    // Merge into an identically-named item the actor already owns, if any — but
    // never into gear a merchant is wearing or has hidden, which isn't for sale,
    // nor when either could be something else: unidentified items share names.
    const price = JSON.stringify(item.system?.price);
    const existing = ShopApp._isUnidentified(item) ? null : actor.items.find(i => i.name === item.name
      && i.type === item.type && JSON.stringify(i.system?.price) === price && !ShopApp._isUnidentified(i)
      && !(toMerchant && (ShopApp._isEquipped(i) || i.getFlag(MODULE_ID, FLAGS.NO_SELL))));
    if (existing && hasQty) {
      await ShopApp._changeQuantity(actor, existing.id, ShopApp._quantity(existing) + qty, undo);
      return;
    }

    if (hasQty) ShopApp._setQuantityData(data, qty);
    // No quantity concept — create N copies.
    const copies = hasQty ? [data] : Array.from({ length: qty }, () => foundry.utils.deepClone(data));
    // A blocked creation doesn't throw: the document is just missing from the result.
    const created = (await actor.createEmbeddedDocuments('Item', copies) ?? []).filter(Boolean);
    undo.push(async () => {
      const ids = created.map(d => d.id).filter(id => actor.items.get(id));
      if (ids.length) await actor.deleteEmbeddedDocuments('Item', ids);
      if (ids.some(id => actor.items.get(id))) throw new Error(`could not take "${item.name}" back`);
    });
    if (created.length < copies.length) throw new Error(`"${item.name}" could not be added to "${actor.name}"`);
  }

  /** Remove `qty` of `item` from its actor (delete when depleted). Throws if blocked. */
  static async _takeItem(actor, item, qty, { undo }) {
    const live = actor.items.get(item.id);
    if (!live) throw new Error(`"${item.name}" is no longer on "${actor.name}"`);
    const hasQty = foundry.utils.getProperty(live, 'system.quantity') !== undefined;
    const remaining = hasQty ? ShopApp._quantity(live) - qty : 0;
    if (remaining > 0) {
      await ShopApp._changeQuantity(actor, live.id, remaining, undo);
      return;
    }
    const data = live.toObject();
    await live.delete();
    if (actor.items.get(item.id)) throw new Error(`"${item.name}" could not be removed from "${actor.name}"`);
    undo.push(async () => {
      const restored = await actor.createEmbeddedDocuments('Item', [data], { keepId: true });
      if (!restored?.length) throw new Error(`could not restore "${item.name}"`);
    });
  }

  /** Set an owned item's quantity and make sure it took. */
  static async _changeQuantity(actor, itemId, quantity, undo) {
    const before = ShopApp._quantity(actor.items.get(itemId));
    const write = async (q) => {
      await ShopApp._setQuantity(actor.items.get(itemId), q);
      // Look the item up again: updating an unlinked token's item replaces it.
      const item = actor.items.get(itemId);
      if (!item || ShopApp._quantity(item) !== q) throw new Error(`could not change the quantity of "${item?.name ?? itemId}"`);
    };
    await write(quantity);
    undo.push(() => write(before));
  }

  static _quantityPath(item) {
    const q = foundry.utils.getProperty(item, 'system.quantity');
    return (typeof q === 'object' && q !== null) ? 'system.quantity.value' : 'system.quantity';
  }

  static async _setQuantity(item, q) {
    await item.update({ [ShopApp._quantityPath(item)]: q });
  }

  static _setQuantityData(data, q) {
    const existing = foundry.utils.getProperty(data, 'system.quantity');
    if (typeof existing === 'object' && existing !== null) {
      foundry.utils.setProperty(data, 'system.quantity.value', q);
    } else {
      foundry.utils.setProperty(data, 'system.quantity', q);
    }
  }

  // ── Config window ──────────────────────────────────────────────────────

  async _openConfig() {
    const { ShopConfigApp } = await import('./shop-config.js');
    new ShopConfigApp(this.actor).render(true);
  }
}
