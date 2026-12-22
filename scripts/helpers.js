import { MODULE_ID } from './constants.js';
import { registerHelpers, preloadTemplates as preloadModuleTemplates } from './lib.js';

/** Register Handlebars helpers used by SCS templates. */
export function registerHandlebarsHelpers() {
  // scs-eq, scs-ne, scs-or, scs-and, scs-not, scs-gt, scs-abs, concat, ...
  // come from the shared library.
  registerHelpers('scs');
}

/** Pre-load all SCS Handlebars templates. */
export async function preloadTemplates() {
  return preloadModuleTemplates(MODULE_ID, [
    'shop.hbs',
    'shop-hud.hbs',
    'shop-config.hbs',
    'theme-editor.hbs',
    'shop-settings.hbs',
  ]);
}

/**
 * Resolve the actor that should act as the "player" side of a transaction:
 * a controlled token's actor first, then the user's assigned character.
 * The merchant itself is never the buyer, even while its token is selected.
 */
export function getActiveBuyerActor(merchant = null) {
  const eligible = (actor) => !!actor && actor.id !== merchant?.id;
  const controlled = (canvas?.tokens?.controlled ?? []).filter(t => !merchant || t?.actor?.id !== merchant.id);
  if (controlled.length === 1 && controlled[0]?.actor) return controlled[0].actor;
  if (eligible(game.user?.character)) return game.user.character;
  // Last resort: a single owned character.
  const owned = game.actors?.filter(a => a.isOwner && a.type === 'character' && eligible(a)) ?? [];
  return owned.length === 1 ? owned[0] : null;
}

/**
 * Ensure every player can at least OBSERVE the actor, so they can read its
 * inventory (LIMITED permission hides embedded items). Raises the default and
 * any explicit below-observer player entries. Returns true if anything changed.
 */
export async function ensurePlayersCanObserve(actor) {
  const OBSERVER = CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER;
  const ownership = foundry.utils.deepClone(actor.ownership ?? {});
  let changed = false;
  if ((ownership.default ?? 0) < OBSERVER) { ownership.default = OBSERVER; changed = true; }
  for (const user of game.users) {
    if (user.isGM) continue;
    if (ownership[user.id] !== undefined && ownership[user.id] < OBSERVER) {
      ownership[user.id] = OBSERVER;
      changed = true;
    }
  }
  if (changed) await actor.update({ ownership });
  return changed;
}

/**
 * The reverse: take back the read access that ensurePlayersCanObserve gives.
 * Anyone given more than that, such as an owner, keeps it.
 */
export async function stopPlayersObserving(actor) {
  const { NONE, OBSERVER } = CONST.DOCUMENT_OWNERSHIP_LEVELS;
  const ownership = foundry.utils.deepClone(actor.ownership ?? {});
  let changed = false;
  for (const id of ['default', ...game.users.filter(u => !u.isGM).map(u => u.id)]) {
    if (ownership[id] === OBSERVER) { ownership[id] = NONE; changed = true; }
  }
  if (changed) await actor.update({ ownership });
  return changed;
}

/** Whether the current user can read the actor's inventory. */
export function canReadInventory(actor) {
  return game.user.isGM || actor.isOwner || actor.testUserPermission(game.user, 'OBSERVER');
}

/**
 * Convert a percentage typed into a form to the multiplier we store (50 → 0.5).
 * 0 is a real choice; only a blank or invalid entry uses the fallback.
 */
export function percentToMultiplier(value, fallback) {
  if (value === null || value === undefined || String(value).trim() === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n / 100 : fallback;
}
