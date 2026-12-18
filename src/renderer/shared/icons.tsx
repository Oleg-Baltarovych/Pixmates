// Pixel icons of the radial menu and the chat bubble (UI-GUIDE §3, from the D-26 spike `a-pixel.html`), drawn by code:
// 10 × 10 bitmaps, one `#` per lit pixel, rendered as crisp SVG rects in `currentColor`. Decorative: the item's label
// names it (`aria-hidden`).
const ICONS = {
  swap: [
    '..#.......',
    '.##.......',
    '##########',
    '.##.......',
    '..#.......',
    '.......#..',
    '.......##.',
    '##########',
    '.......##.',
    '.......#..',
  ],
  moon: [
    '..#####...',
    '.###......',
    '###.......',
    '##........',
    '##........',
    '##........',
    '###.......',
    '.###....#.',
    '..#######.',
    '...#####..',
  ],
  gear: [
    '....##....',
    '.#.####.#.',
    '..######..',
    '.###..###.',
    '####..####',
    '####..####',
    '.###..###.',
    '..######..',
    '.#.####.#.',
    '....##....',
  ],
  hide: [
    '#.........',
    '.#..###...',
    '..######..',
    '.##.#..##.',
    '##..##..##',
    '##...##.##',
    '.##...#.#.',
    '..####.#..',
    '........#.',
    '.........#',
  ],
  check: [
    '.........#',
    '........##',
    '.......##.',
    '#.....##..',
    '##...##...',
    '.##.##....',
    '..###.....',
    '...#......',
    '..........',
    '..........',
  ],
  lock: [
    '...####...',
    '..##..##..',
    '..#....#..',
    '..#....#..',
    '.########.',
    '.###..###.',
    '.###..###.',
    '.####.###.',
    '.########.',
    '..........',
  ],
  cross: [
    '##......##',
    '.##....##.',
    '..##..##..',
    '...####...',
    '....##....',
    '...####...',
    '..##..##..',
    '.##....##.',
    '##......##',
    '..........',
  ],
  plus: [
    '....##....',
    '....##....',
    '....##....',
    '....##....',
    '##########',
    '##########',
    '....##....',
    '....##....',
    '....##....',
    '....##....',
  ],
  copy: [
    '..########',
    '..#......#',
    '..#......#',
    '######...#',
    '#....#...#',
    '#....#...#',
    '#....#####',
    '#....#....',
    '#....#....',
    '######....',
  ],
  send: [
    '##........',
    '####......',
    '.#####....',
    '.#######..',
    '..########',
    '..########',
    '.#######..',
    '.#####....',
    '####......',
    '##........',
  ],
  /** A notebook with a bookmark (the settings «Memory» section). */
  memory: [
    '.########.',
    '.#....#.#.',
    '.#....#.#.',
    '.#.####.#.',
    '.#......#.',
    '.#.####.#.',
    '.#......#.',
    '.#.###..#.',
    '.#......#.',
    '.########.',
  ],
  stop: [
    '..........',
    '.########.',
    '.########.',
    '.########.',
    '.########.',
    '.########.',
    '.########.',
    '.########.',
    '.########.',
    '..........',
  ],
  /** A globe: outline, meridians and two parallels (settings nav «Загальне», language switch LS-06). */
  globe: [
    '...####...',
    '.##.##.##.',
    '.#.#..#.#.',
    '##########',
    '#..#..#..#',
    '#..#..#..#',
    '##########',
    '.#.#..#.#.',
    '.##.##.##.',
    '...####...',
  ],
  /** A terminal prompt `>_` (settings nav «Dev companion», M4-19). */
  terminal: [
    '##........',
    '.##.......',
    '..##......',
    '...##.....',
    '..##......',
    '.##.......',
    '##........',
    '..........',
    '....######',
    '....######',
  ],
} as const;

export type IconName = keyof typeof ICONS;

/** One path of unit squares per lit pixel. */
const pathOf = (rows: readonly string[]): string =>
  rows
    .flatMap((row, y) =>
      row.split('').flatMap((cell, x) => (cell === '#' ? [`M${String(x)} ${String(y)}h1v1h-1z`] : [])),
    )
    .join('');

const PATHS = Object.fromEntries(Object.entries(ICONS).map(([name, rows]) => [name, pathOf(rows)])) as Record<
  IconName,
  string
>;

export function Icon({
  name,
  className,
  testId,
}: {
  readonly name: IconName;
  readonly className?: string | undefined;
  /** `data-testid`, for a glyph that has no role or name of its own (the disabled lock). */
  readonly testId?: string | undefined;
}) {
  return (
    <svg
      className={className}
      viewBox="0 0 10 10"
      shapeRendering="crispEdges"
      aria-hidden="true"
      focusable="false"
      data-testid={testId}
    >
      <path fill="currentColor" d={PATHS[name]} />
    </svg>
  );
}
