/**
 * The page turn of the shop designs drawn as a book, matching the Journal of the
 * HUD: a leaf lifts at the spine and comes down on the other side, with the page
 * being left on its front and the page being opened on its back.
 *
 * What is on a leaf is a copy of what was drawn, with nothing live in it. The
 * window itself has already been redrawn underneath and can be used at once;
 * drawing it again takes the leaf away.
 */

/** How long a leaf is in the air (ms). */
const TURN = 760;

/** The parts of the window whose scroll position a copy has to repeat. */
const SCROLLED = '.scsd-items, .scsd-lines, .scsd-desc, .scsd-stats';

/**
 * Copy the open book.
 * @param {HTMLElement} book  The window's `.scsd` element.
 * @returns {() => HTMLElement}  Makes a fresh copy each time, to be put on a page.
 */
export function copyBook(book) {
  const model = book.cloneNode(true);
  model.querySelector(':scope > .scsd-leaves')?.remove();
  model.removeAttribute('data-application-part');
  // Exactly as large as the original, so that it is laid out the same.
  Object.assign(model.style, { width: `${book.offsetWidth}px`, height: `${book.offsetHeight}px` });
  const scrolled = [...book.querySelectorAll(SCROLLED)].map(el => el.scrollTop);
  return () => {
    const copy = model.cloneNode(true);
    copy.settle = () => copy.querySelectorAll(SCROLLED).forEach((el, i) => { el.scrollTop = scrolled[i] ?? 0; });
    return copy;
  };
}

/** Whether this user wants things to move at all. */
export const canTurn = () => !window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Turn from the pages as they were to the ones the book shows now.
 * @param {HTMLElement} book          The window's `.scsd` element, already redrawn.
 * @param {() => HTMLElement} was     The pages as they were (copyBook, before the redraw).
 * @param {number} dir                1 to turn on through the book, -1 to turn back.
 */
export function turnPage(book, was, dir) {
  const now = copyBook(book);
  const div = (cls, ...inner) => {
    const el = document.createElement('div');
    el.className = cls;
    el.append(...inner);
    return el;
  };
  const page = (side, copy) => div(`scsd-page ${side}`, copy);
  // The leaf leaves the near side and comes down on the far one.
  const [near, far] = dir > 0 ? ['r', 'l'] : ['l', 'r'];

  const front = div('scsd-face front', page(near, was()), div('scsd-shade'));
  const back = div('scsd-face back', page(far, now()), div('scsd-shade'));
  const leaf = div(`scsd-leaf ${near}`, front, back);
  const casts = { [near]: div(`scsd-cast ${near}`), [far]: div(`scsd-cast ${far}`) };
  const layer = div('scsd-leaves', div(`scsd-under ${far}`, page(far, was())), casts.l, casts.r, leaf);
  layer.setAttribute('aria-hidden', 'true');
  layer.inert = true;

  // A leaf on its edge is taller than the book. Let it stand out of the window.
  const content = book.closest('.window-content');
  const frames = content ? [content, content.parentElement] : [];
  for (const el of frames) el.style.overflow = 'visible';

  book.append(layer);
  for (const copy of layer.querySelectorAll('.scsd-page > .scsd')) copy.settle();

  const at = deg => `perspective(3200px) rotateY(${dir > 0 ? -deg : deg}deg)`;
  const flat = { boxShadow: '0 0 0 rgba(20, 12, 4, 0)' };
  const lifted = { boxShadow: '0 0 26px rgba(20, 12, 4, .35)' };
  const play = (el, frames, more) => el.animate(frames, { duration: TURN, fill: 'both', ...more });
  // It gathers speed up to the spine and loses it coming down.
  play(leaf, [
    { transform: at(0), easing: 'cubic-bezier(.45, 0, .85, .65)' },
    { transform: at(90), offset: .5, easing: 'cubic-bezier(.15, .35, .3, 1)' },
    { transform: at(180) },
  ]);
  for (const face of [front, back]) play(face, [flat, { ...lifted, offset: .15 }, { ...lifted, offset: .85 }, flat]);
  play(front.lastChild, [{ opacity: 0 }, { opacity: .85, offset: .5 }, { opacity: .85 }]);
  play(back.lastChild, [{ opacity: .85 }, { opacity: .85, offset: .5 }, { opacity: 0 }]);
  // The shadow falls on the page it leaves, then on the one it comes down on.
  play(casts[near], [{ opacity: 0 }, { opacity: .8, offset: .25 }, { opacity: 0 }], { duration: TURN / 2 });
  play(casts[far], [{ opacity: 0 }, { opacity: .8, offset: .6 }, { opacity: 0 }], { duration: TURN / 2, delay: TURN / 2 });

  setTimeout(() => {
    layer.remove();
    // A turn begun since then still needs the room.
    if (!content?.querySelector('.scsd-leaves')) for (const el of frames) el.style.overflow = '';
  }, TURN + 20);
}
