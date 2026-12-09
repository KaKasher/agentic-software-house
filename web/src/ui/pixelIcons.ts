/** Crisp pixel-art duck mascot SVG for the studio nameplate & loading card */
export function createPixelDuckEmblem(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 12 12');
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('brand-duck-icon');

  const rects: Array<[number, number, number, number, string]> = [
    // Outline silhouette
    [3, 0, 5, 1, '#151220'],
    [2, 1, 8, 2, '#151220'],
    [1, 3, 9, 6, '#151220'],
    [2, 9, 7, 2, '#151220'],
    [3, 11, 5, 1, '#151220'],
    // Crimson cap
    [3, 1, 5, 2, '#dc2632'],
    [4, 1, 2, 1, '#ff6a70'],
    [2, 2, 8, 1, '#b61626'],
    // Yellow duck head & cheek
    [2, 3, 7, 7, '#ffd43b'],
    [3, 3, 4, 2, '#ffe878'],
    [2, 8, 7, 2, '#f0a61c'],
    // Eye
    [4, 5, 1, 2, '#151220'],
    [4, 5, 1, 1, '#ffffff'],
    // Orange beak poking right
    [8, 6, 3, 2, '#f47e20'],
    [9, 6, 2, 1, '#ffaa44'],
    [11, 6, 1, 2, '#151220'],
    [8, 8, 3, 1, '#151220'],
  ];

  for (const [x, y, w, h, fill] of rects) {
    const r = document.createElementNS(ns, 'rect');
    r.setAttribute('x', String(x));
    r.setAttribute('y', String(y));
    r.setAttribute('width', String(w));
    r.setAttribute('height', String(h));
    r.setAttribute('fill', fill);
    svg.append(r);
  }
  return svg;
}

export function createPixelIcon(
  kind: 'pause' | 'play' | 'follow' | 'sound-on' | 'sound-off'
): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 10 10');
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('px-icon');

  const add = (x: number, y: number, w: number, h: number) => {
    const r = document.createElementNS(ns, 'rect');
    r.setAttribute('x', String(x));
    r.setAttribute('y', String(y));
    r.setAttribute('width', String(w));
    r.setAttribute('height', String(h));
    r.setAttribute('fill', 'currentColor');
    svg.append(r);
  };

  if (kind === 'pause') {
    add(1, 1, 3, 8);
    add(6, 1, 3, 8);
  } else if (kind === 'play') {
    add(2, 1, 2, 8);
    add(4, 2, 2, 6);
    add(6, 3, 2, 4);
    add(8, 4, 1, 2);
  } else if (kind === 'sound-on' || kind === 'sound-off') {
    // Chunky pixel speaker cone on the left (x=1..5)
    add(1, 3, 2, 4);
    add(3, 2, 1, 6);
    add(4, 1, 1, 8);
    if (kind === 'sound-on') {
      // Two crisp pixel sound wave arcs on the right (bars at x=7 and x=9)
      add(6, 3, 1, 1);
      add(7, 4, 1, 2);
      add(6, 6, 1, 1);
      add(8, 2, 1, 1);
      add(9, 3, 1, 4);
      add(8, 7, 1, 1);
    } else {
      // Crisp pixel × slash on the right (x=6..9, y=3..6)
      add(6, 3, 1, 1);
      add(9, 3, 1, 1);
      add(7, 4, 2, 2);
      add(6, 6, 1, 1);
      add(9, 6, 1, 1);
    }
  } else {
    // Crisp crosshair pin icon for Follow Duck
    add(4, 0, 2, 3);
    add(4, 7, 2, 3);
    add(0, 4, 3, 2);
    add(7, 4, 3, 2);
    add(4, 4, 2, 2);
  }

  return svg;
}
