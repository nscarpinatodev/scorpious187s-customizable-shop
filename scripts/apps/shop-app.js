import {
  MODULE_ID, SOCKET_NAME, SETTINGS, FLAGS, SHOP_MODE, SOCKET_TYPES,
  DEFAULT_MARKUP, DEFAULT_SELL_RATE, DEFAULT_ACTOR_IMG, DEFAULT_ITEM_IMG,
} from '../constants.js';
import { ThemeManager } from '../theme-manager.js';
import {
  getCurrencyPreset, getItemBaseValue, getWealth, adjustWealth, baseLabel,
} from '../data/currency-presets.js';
import {
  primaryGM, isPrimaryGM, itemTypeLabel, itemRarity, rawItemDescription, enrichItemDescription, extractItemStats,
} from '../lib.js';
import {
  getActiveBuyerActor, formatPrice, roundCoin, ensurePlayersCanObserve, canReadInventory,
} from '../helpers.js';
import { designForTheme, designSize, rarityTier, buildTabs } from '../data/hud-designs.js';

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
]);

export class ShopApp extends HandlebarsApplicationMixin(ApplicationV2) {

  /** Open shop windows keyed by actor id (one per merchant). */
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
      scrollable: ['.scs-inventory-body', '.scs-cart-rows', '.scsd-items', '.scsd-lines'],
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
    super({ id: `scs-shop-${actor.id}`, position: designSize(design), ...options });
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

  /** Open (or focus) the shop window for an actor. */
  static open(actor) {
    const existing = ShopApp.instances.get(actor.id);
    if (existing?.rendered) {
      existing.bringToFront();
      return existing;
    }
    const app = new ShopApp(actor);
    ShopApp.instances.set(actor.id, app);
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

  static buyUnitOf(merchant, preset, item)  { return roundCoin(ShopApp.baseValueOf(preset, item) * ShopApp.markupOf(merchant)); }
  static sellUnitOf(merchant, preset, item) { return roundCoin(ShopApp.baseValueOf(preset, item) * ShopApp.sellRateOf(merchant)); }

  _baseValue(item) { return ShopApp.baseValueOf(this._preset, item); }
  _buyUnit(item)   { return ShopApp.buyUnitOf(this.actor, this._preset, item); }
  _sellUnit(item)  { return ShopApp.sellUnitOf(this.actor, this._preset, item); }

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
    return true;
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
        tier: rarityTier(itemRarity(item)),
        equipped: !base.isBuy && ShopApp._isEquipped(item),
        unitLabel: formatPrice(row.unit),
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
      Object.assign(detail, { tier: rarityTier(itemRarity(item)), soldOut: !!row?.soldOut });
      if (row) row.selected = true;
    }

    const wealth = buyer ? getWealth(this._preset, buyer) : NaN;
    const left = roundCoin(wealth - base.net);
    const purse = !Number.isFinite(wealth) ? null : {
      label: formatPrice(wealth),
      leftLabel: formatPrice(Math.abs(left)),
      short: left < 0,
    };

    return {
      design, tabs, rows: shown, detail, purse,
      dark: themeId.endsWith('-dark'),
      query: this._query,
      cantDeal: base.cartEmpty || !!purse?.short,
      verb: game.i18n.localize(base.isBuy ? 'SCS.Shop.Buy' : 'SCS.Shop.Sell'),
    };
  }

  /** Dress the window for its design, or undress it for the standard one. */
  _applyDesign(design) {
    const el = this.element;
    if (design) el.dataset.scsDesign = design;
    else delete el.dataset.scsDesign;
    ThemeManager.setOwnVars(el, design ? ThemeManager.drawnThemeId(this.actor) : null);

    const search = el.querySelector('.scsd-search');
    search?.addEventListener('input', () => { this._query = search.value; this._filterRows(); });
    this._filterRows();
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
    if (!design && !this._design) return;
    if (themeId === this._drawnTheme) {
      ThemeManager.setOwnVars(this.element, themeId);
      return;
    }
    // Follow the new design's size, unless the user has resized the window.
    const old = designSize(this._design);
    if (design !== this._design && this.position.width === old.width && this.position.height === old.height) {
      this.setPosition(designSize(design));
    }
    this.render();
  }

  _setCategory(category) {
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
    const themeId = ThemeManager.resolveThemeId(this.actor);
    const layoutSide = game.settings.get(MODULE_ID, SETTINGS.SYSTEM_CONFIG)?.layoutSide === 'right'
      ? 'right' : 'left';

    const inventory = this._mode === SHOP_MODE.BUY
      ? this._merchantStock()
      : this._buyerStock(buyer);

    // Build cart sections from the unified cart.
    const buying = [];
    const selling = [];
    let buyTotal = 0;
    let sellTotal = 0;
    for (const line of this._cart.values()) {
      const lineTotal = roundCoin(line.unit * line.qty);
      const row = { ...line, lineTotal, lineTotalLabel: formatPrice(lineTotal) };
      if (line.side === SHOP_MODE.BUY) { buying.push(row); buyTotal += lineTotal; }
      else { selling.push(row); sellTotal += lineTotal; }
    }
    buying.sort((a, b) => a.name.localeCompare(b.name));
    selling.sort((a, b) => a.name.localeCompare(b.name));

    const net = roundCoin(buyTotal - sellTotal);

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
      currencyLabel: baseLabel(preset),
      markupPct: Math.round(this._markup * 100),
      sellPct: Math.round(this._sellRate * 100),
      inventory,
      inventoryTitle: this._mode === SHOP_MODE.BUY
        ? game.i18n.localize('SCS.Shop.ForSale')
        : game.i18n.format('SCS.Shop.SellingFrom', { name: buyer?.name ?? '—' }),
      buying,
      selling,
      buyTotal, sellTotal, net,
      buyTotalLabel: formatPrice(buyTotal),
      sellTotalLabel: formatPrice(sellTotal),
      netLabel: formatPrice(Math.abs(net)),
      netDirection: net > 0 ? 'pay' : (net < 0 ? 'receive' : 'even'),
      cartEmpty: this._cart.size === 0,
    };

    this._drawnTheme = ThemeManager.drawnThemeId(this.actor);
    this._design = designForTheme(this._drawnTheme);
    if (this._design) {
      Object.assign(context, await this._designContext(this._design, this._drawnTheme, context, buyer));
    }
    return context;
  }

  _onRender(context, options) {
    super._onRender(context, options);
    ThemeManager.applyToElement(this.element, context.themeId);
    this._applyDesign(context.design ?? null);
    if (!this._hooked) {
      this._themeObserver = new MutationObserver(() => this._onThemeStamped());
      this._themeObserver.observe(this.element, { attributes: true, attributeFilter: ['data-scs-theme'] });
      const reapplyTheme = () =>
        ThemeManager.applyToElement(this.element, ThemeManager.resolveThemeId(this.actor));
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
    this._hooked = false;
    ShopApp.instances.delete(this.actor.id);
  }

  // ── Cart operations ────────────────────────────────────────────────────

  _setMode(mode) {
    if (mode !== SHOP_MODE.BUY && mode !== SHOP_MODE.SELL) return;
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
      sourceActorId: sourceActor.id,
      name: item.name,
      img: item.img || DEFAULT_ITEM_IMG,
      unit,
      unitLabel: formatPrice(unit),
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
      price: formatPrice(unit),
      infinite,
      stock: infinite ? game.i18n.localize('SCS.Item.Unlimited') : ShopApp._quantity(item),
      // System-aware stat block and description, from the shared library.
      stats: extractItemStats(item),
      descriptionHTML: await enrichItemDescription(rawItemDescription(item), item),
    };
  }

  // ── Checkout ───────────────────────────────────────────────────────────

  async _checkout() {
    if (this._cart.size === 0) return;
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
    this.render();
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
      }, 15000);
      ShopApp._pending.set(requestId, { resolve, timeout });
      // No user id here: the GM's client takes it from the server, not from us.
      game.socket.emit(SOCKET_NAME, { type: SOCKET_TYPES.TXN_REQUEST, requestId, payload });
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
    if (net > 0) return game.i18n.format('SCS.Notify.Paid', { amount: formatPrice(net), cur: result.currency });
    if (net < 0) return game.i18n.format('SCS.Notify.Received', { amount: formatPrice(-net), cur: result.currency });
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

  static async _runTransaction({ merchantId, merchantUuid, buyerId, buyerUuid, lines }, requireShop) {
    const refuse = ShopApp._refuse;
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
      if (!item || !ShopApp._isMerchandise(item)) return refuse(gone, { name: item?.name ?? itemId });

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
      const amount = roundCoin(unit * qty);
      if (buying) buyTotal += amount; else sellTotal += amount;
      logLines.push({ name: item.name, qty, side, amount });
      gives.push({ actor: to, item, qty });
      if (!infinite) takes.push({ actor: from, item, qty });
    }

    const net = roundCoin(buyTotal - sellTotal); // >0 buyer pays, <0 buyer receives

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
        const hasPurse = (actor) => actor === buyer || !!cfg?.adjustMerchantCurrency;
        if (hasPurse(payer)) {
          if (!await adjustWealth(preset, payer, -amount)) {
            return payer === buyer
              ? refuse('SCS.Warn.CantAfford')
              : refuse('SCS.Warn.MerchantCantAfford', { name: merchant.name });
          }
          undo.push(() => ShopApp._moveCoins(preset, payer, amount));
        }
        if (hasPurse(payee)) {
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
      ShopApp._broadcastUpdate(merchantId);
      if (clean) return refuse('SCS.Warn.TxnFailed');
      const result = refuse('SCS.Warn.UndoFailed', { buyer: buyer.name, merchant: merchant.name });
      ui.notifications.error(result.message, { permanent: true }); // the GM has to sort it out
      return result;
    } finally {
      ShopApp._transacting = false;
    }

    // Record the transaction on the merchant and feed the GM's chat log.
    await ShopApp._recordTransaction(merchant, buyer, logLines, net, baseLabel(preset))
      .catch(err => console.error(`${MODULE_ID} | failed to record transaction`, err));

    ShopApp._broadcastUpdate(merchantId);
    return { ok: true, net, currency: baseLabel(preset) };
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
  static _broadcastUpdate(merchantId) {
    ShopApp.instances.get(merchantId)?.render();
    game.socket.emit(SOCKET_NAME, { type: SOCKET_TYPES.SHOP_UPDATED, merchantId });
  }

  // ── Transaction log ─────────────────────────────────────────────────────

  /**
   * Append a completed transaction to the merchant's log flag (newest first,
   * capped) and whisper a summary card to the GMs so purchases can be followed
   * live from the chat log.
   */
  static async _recordTransaction(merchant, buyer, lines, net, cur) {
    if (!lines.length) return;
    const entry = { t: Date.now(), buyer: buyer.name, lines, net, cur };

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
      return `<li class="scs-txn-line ${l.side}">${verb} ${qty}${esc(l.name)} — ${formatPrice(l.amount)} ${esc(cur)}</li>`;
    }).join('');
    const netLine = net > 0
      ? game.i18n.format('SCS.Log.NetPaid',     { amount: formatPrice(net),  cur })
      : net < 0
        ? game.i18n.format('SCS.Log.NetReceived', { amount: formatPrice(-net), cur })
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
        return `<li class="scs-txn-line ${l.side}">${verb} ${qty}${esc(l.name)} — ${formatPrice(l.amount)} ${esc(e.cur)}</li>`;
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
    // makes it one. They open the world actor, which for an unlinked token is a
    // separate document from the one shown here.
    for (const actor of new Set([this.actor, game.actors.get(this.actor.id)])) {
      if (actor && !actor.getFlag(MODULE_ID, FLAGS.IS_SHOP)) await actor.setFlag(MODULE_ID, FLAGS.IS_SHOP, true);
    }
    // Give the ownership change a moment to propagate so players' clients have
    // the actor + its items before they open the window.
    await new Promise(r => setTimeout(r, 300));
    game.socket.emit(SOCKET_NAME, { type: SOCKET_TYPES.OPEN_SHOP, actorId: this.actor.id });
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
    // never into gear a merchant is wearing, which isn't for sale.
    const existing = actor.items.find(i => i.name === item.name && i.type === item.type
      && !(toMerchant && ShopApp._isEquipped(i)));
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
