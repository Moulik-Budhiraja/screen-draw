// Deterministic fixtures for the oracle and render/memory benchmarks.

export const PALETTE = ['#e03131', '#1971c2', '#2f9e44', '#1e1e1e', '#ffffff'];

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function generateStroke(rand, index, pointCount, width = 1280, height = 800) {
  const margin = 50;
  let x = margin + rand() * (width - margin * 2);
  let y = margin + rand() * (height - margin * 2);
  let angle = rand() * Math.PI * 2;
  const points = [[+x.toFixed(2), +y.toFixed(2)]];
  const variable = index % 4 === 0;
  const pressures = variable ? [+(0.3 + rand() * 0.5).toFixed(3)] : null;

  for (let i = 1; i < pointCount; i++) {
    angle += (rand() - 0.5) * 0.45;
    const step = 2.5 + rand() * 3.5;
    x += Math.cos(angle) * step;
    y += Math.sin(angle) * step;
    if (x < margin || x > width - margin) {
      angle = Math.PI - angle;
      x = Math.max(margin, Math.min(width - margin, x));
    }
    if (y < margin || y > height - margin) {
      angle = -angle;
      y = Math.max(margin, Math.min(height - margin, y));
    }
    points.push([+x.toFixed(2), +y.toFixed(2)]);
    if (pressures) {
      const p = 0.25 + 0.65 * (0.5 + 0.5 * Math.sin(i * 0.08 + index));
      pressures.push(+p.toFixed(3));
    }
  }

  const widths = [1, 1.5, 2, 2.5];
  const el = {
    id: `frozen_${index}_${Math.floor(rand() * 1e9).toString(36)}`,
    type: 'freedraw',
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    angle: 0,
    strokeColor: PALETTE[index % (PALETTE.length - 1)],
    backgroundColor: null,
    strokeStyle: 'solid',
    strokeWidth: widths[index % widths.length],
    seed: Math.floor(rand() * 2 ** 31),
    groupIds: [],
    points,
    variable,
    finished: true,
  };
  if (pressures) el.pressures = pressures;
  return el;
}

export function generateFrozenBoard(strokeCount, pointsPerStroke, seed) {
  const rand = mulberry32(seed);
  const elements = [];
  for (let i = 0; i < strokeCount; i++) {
    elements.push(generateStroke(rand, i, pointsPerStroke));
  }
  return {
    savedAt: 1700000000000 + strokeCount,
    elements,
  };
}

export const FROZEN_SPECS = [
  { name: 'board_20x200', strokes: 20, points: 200, seed: 10020 },
  { name: 'board_100x300', strokes: 100, points: 300, seed: 10100 },
  { name: 'board_300x400', strokes: 300, points: 400, seed: 10300 },
];

export function buildFrozenHistory() {
  return FROZEN_SPECS.map((s) => generateFrozenBoard(s.strokes, s.points, s.seed));
}
