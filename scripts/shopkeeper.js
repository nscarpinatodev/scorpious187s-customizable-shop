/**
 * Stands a shop's actor behind the counter in the seller looks.
 *
 * Actor art comes in three kinds. A figure on a transparent background is used
 * as it is. One on a plain background, whatever its color, is cut out of it. A
 * painted background can't be told from the figure, so such a picture is left
 * whole and its edges fade into the room.
 */

/** The largest side of a cut-out (px): enough for a large window, quick to make. */
const LARGEST = 800;

/** How far a color may be from the background's and still belong to it (0-441). */
const NEAR = 30;

/** The same, along the lower edges: a dark coat there may be close to a black background. */
const NEARLY_SAME = 10;

/** A figure taller than this many times its width is shown from the knees up. */
const TALLEST = 1.7;

/** Picture → what cutOut() made of it, or is making. */
const pictures = new Map();

/** Load a picture. decode() would wait for the window to be on screen. */
const load = src => new Promise((resolve, reject) => {
  const image = new Image();
  image.crossOrigin = 'anonymous';
  image.onload = () => resolve(image);
  image.onerror = reject;
  image.src = src;
});

/**
 * Work out how to stand a picture behind the counter.
 * @param {string} src
 * @returns {Promise<{kind: 'figure'|'painted', src: string}>}
 */
async function cutOut(src) {
  const image = await load(src);
  const from = Math.max(image.naturalWidth, image.naturalHeight) || LARGEST;
  const scale = Math.min(1, LARGEST / from);
  const w = Math.round((image.naturalWidth || LARGEST) * scale), h = Math.round((image.naturalHeight || LARGEST) * scale);
  const canvas = Object.assign(document.createElement('canvas'), { width: w, height: h });
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(image, 0, 0, w, h);
  const data = context.getImageData(0, 0, w, h), p = data.data;

  // The top and the upper sides: a figure may well reach the other edges.
  const edge = [];
  for (let x = 0; x < w; x++) edge.push(x);
  for (let y = 1; y < h * .6; y++) edge.push(y * w, y * w + w - 1);

  if (edge.filter(i => p[i * 4 + 3] < 30).length < edge.length / 2) {
    const middle = k => edge.map(i => p[i * 4 + k]).sort((a, b) => a - b)[edge.length >> 1];
    const plain = [middle(0), middle(1), middle(2)];
    const off = i => Math.hypot(p[i * 4] - plain[0], p[i * 4 + 1] - plain[1], p[i * 4 + 2] - plain[2]);
    const near = i => off(i) < NEAR;
    if (edge.filter(near).length < edge.length * .85) return { kind: 'painted', src };

    // Spread in from the edges, so that the same color inside the figure stays.
    const gone = new Uint8Array(w * h), next = edge.filter(near);
    for (let y = Math.ceil(h * .6); y < h; y++) next.push(...[y * w, y * w + w - 1].filter(i => off(i) < NEARLY_SAME));
    for (const i of next) gone[i] = 1;
    let count = 0;
    const spread = j => { if (!gone[j] && near(j)) { gone[j] = 1; next.push(j); } };
    while (next.length) {
      const i = next.pop(), x = i % w;
      count++;
      if (x) spread(i - 1);
      if (x < w - 1) spread(i + 1);
      if (i >= w) spread(i - w);
      if (i < w * (h - 1)) spread(i + w);
    }
    // Nearly all or next to nothing: the figure and the background are one color.
    if (count > w * h * .92 || count < w * h * .06) return { kind: 'painted', src };
    for (let i = 0; i < w * h; i++) {
      if (gone[i]) p[i * 4 + 3] = 0;
      else {
        const x = i % w;
        const open = (x ? gone[i - 1] : 0) + (x < w - 1 ? gone[i + 1] : 0) + (gone[i - w] ?? 0) + (gone[i + w] ?? 0);
        if (open) p[i * 4 + 3] = 150 - open * 25; // soften the cut
      }
    }
    context.putImageData(data, 0, 0);
  }

  // Trim what is empty, or a figure would float above the counter.
  let left = w, right = -1, top = h, bottom = -1;
  for (let i = 0; i < w * h; i++) {
    if (p[i * 4 + 3] < 40) continue;
    const x = i % w, y = (i - x) / w;
    if (x < left) left = x;
    if (x > right) right = x;
    if (y < top) top = y;
    if (y > bottom) bottom = y;
  }
  if (right < left) return { kind: 'painted', src };
  const width = right - left + 1, height = Math.min(bottom - top + 1, Math.round(width * TALLEST));
  const trimmed = Object.assign(document.createElement('canvas'), { width, height });
  trimmed.getContext('2d').drawImage(canvas, left, top, width, height, 0, 0, width, height);
  // Not toBlob(), which a browser with something to draw puts off for a whole second.
  const blob = await (await fetch(trimmed.toDataURL())).blob();
  return { kind: 'figure', src: URL.createObjectURL(blob) };
}

/**
 * Stand the actor in the window. The picture stays hidden until it is ready, which
 * is at once for one that has been used before.
 * @param {HTMLElement} pic  The `.scsd-pic` element, with the actor's picture in it.
 */
export function standBehindCounter(pic) {
  const image = pic?.querySelector('img');
  if (!image) return;
  const { src } = image; // a full address, as a mask in a stylesheet needs
  const place = made => {
    image.src = made.src;
    pic.style.setProperty('--face', `url(${JSON.stringify(made.src)})`);
    pic.dataset.kind = made.kind;
  };
  const known = pictures.get(src);
  if (known && !(known instanceof Promise)) return place(known);
  const making = known ?? cutOut(src)
    // Missing, or from another site that doesn't let its pictures be read.
    .catch(() => ({ kind: 'painted', src }))
    .then(made => { pictures.set(src, made); return made; });
  if (!known) pictures.set(src, making);
  making.then(place);
}
