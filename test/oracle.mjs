import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFrozenHistory } from './fixtures.mjs';
import { launchHeadlessWebKit } from './browser.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const overlayPath = path.join(root, 'build', 'overlay.html');
const goldensPath = path.join(__dirname, 'goldens.json');

const sha256 = (str) => crypto.createHash('sha256').update(str).digest('hex');

function startStaticServer(htmlPath) {
  const html = fs.readFileSync(htmlPath);
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}/overlay.html` });
    });
  });
}

async function waitForRender(page) {
  await page.evaluate(
    () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  );
}

async function captureSnapshot(page, name) {
  await waitForRender(page);
  const data = await page.evaluate(async () => {
    const canvas = document.getElementById('canvas');
    const ctx = canvas.getContext('2d');
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const hashBuf = await crypto.subtle.digest('SHA-256', img.data.buffer);
    const pixelHash = Array.from(new Uint8Array(hashBuf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    const elementsJson = JSON.stringify(window.SD.state.elements);
    const boardsJson = JSON.stringify(window.SD.boards.list);
    const bridgeHistory = window.__SD_BRIDGE_HISTORY;
    return {
      width: canvas.width,
      height: canvas.height,
      pixelHash,
      elementsJson,
      boardsJson,
      bridgeHistory,
      elementCount: window.SD.state.elements.length,
      selectedCount: window.SD.state.selected.size,
      boardCount: window.SD.boards.list.length,
    };
  });
  return {
    name,
    width: data.width,
    height: data.height,
    pixelHash: data.pixelHash,
    elementsHash: sha256(data.elementsJson),
    boardsHash: sha256(data.boardsJson),
    bridgeHistoryHash: data.bridgeHistory ? sha256(data.bridgeHistory) : null,
    elementCount: data.elementCount,
    selectedCount: data.selectedCount,
    boardCount: data.boardCount,
  };
}

async function mouseDrag(page, points, { release = true } = {}) {
  const [x0, y0] = points[0];
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  for (let i = 1; i < points.length; i++) {
    await page.mouse.move(points[i][0], points[i][1]);
  }
  if (release) await page.mouse.up();
}

async function runOracle() {
  if (!fs.existsSync(overlayPath)) {
    throw new Error(`Missing ${overlayPath}. Run node scripts/build-web.mjs first.`);
  }

  const frozenHistory = buildFrozenHistory();
  const { server, url } = await startStaticServer(overlayPath);
  const { page, cleanup } = await launchHeadlessWebKit({
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
  });

  const steps = [];
  const snap = async (name) => {
    steps.push(await captureSnapshot(page, name));
  };

  try {
    await page.addInitScript(({ history }) => {
      // Seed Math.random deterministically (Mulberry32).
      let seed = 424242;
      Math.random = () => {
        seed = (seed + 0x6d2b79f5) >>> 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };

      // Deterministic Date.now().
      let dateTick = 0;
      Date.now = () => 1700000000000 + (++dateTick);

      // Deterministic performance.now() for sizeHint / double-Esc.
      let perfNow = 10000;
      const origPerfNow = performance.now.bind(performance);
      performance.now = () => perfNow;
      window.__sdAdvanceClock = (ms) => { perfNow += ms; };
      window.__sdRealPerfNow = origPerfNow;

      // Capture native bridge calls.
      window.__SD_BRIDGE_LOG = [];
      window.__SD_BRIDGE_HISTORY = null;
      window.webkit = {
        messageHandlers: {
          bridge: {
            postMessage(msg) {
              window.__SD_BRIDGE_LOG.push(msg);
              if (msg?.type === 'history') window.__SD_BRIDGE_HISTORY = msg.json;
            },
          },
        },
      };

      // Preset frozen boards.
      window.__SD_HISTORY = history;

      // Allow synthetic pen PointerEvents to call setPointerCapture cleanly.
      const origCapture = Element.prototype.setPointerCapture;
      Element.prototype.setPointerCapture = function (id) {
        try {
          return origCapture.call(this, id);
        } catch {
          // Synthetic PointerEvents have no active browser pointer id.
        }
      };
    }, { history: frozenHistory });

    await page.goto(url, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);
    await waitForRender(page);

    // 1. Initial empty canvas
    await snap('01_initial_empty');

    // 2-4. Navigate frozen boards (300, 100, 20 strokes)
    await page.keyboard.press('ArrowUp');
    await snap('02_board_300_loaded');

    await page.keyboard.press('ArrowUp');
    await snap('03_board_100_loaded');

    await page.keyboard.press('ArrowUp');
    await snap('04_board_20_loaded');

    // 5-6. Draw a pen stroke on top of the 20-stroke board (mid + done)
    const board20Stroke = [];
    for (let i = 0; i <= 30; i++) {
      board20Stroke.push([120 + i * 8, 120 + Math.sin(i * 0.3) * 30]);
    }
    await mouseDrag(page, board20Stroke, { release: false });
    await snap('05_board_20_draw_mid');
    await page.mouse.up();
    await snap('06_board_20_draw_done');

    // 7. Navigate down -> triggers saveBoard() and saves edited board to history
    await page.keyboard.press('ArrowDown');
    await snap('07_board_20_saved_nav_down');

    // 8. Navigate to fresh empty board (past newest)
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await snap('08_fresh_board');

    // 9-10. Freedraw mouse stroke (mid + done)
    await page.keyboard.press('q');
    await page.keyboard.press('Digit1');
    const penPts = [];
    for (let i = 0; i <= 25; i++) {
      penPts.push([100 + i * 10, 140 + Math.cos(i * 0.35) * 40]);
    }
    await mouseDrag(page, penPts, { release: false });
    await snap('09_freedraw_mouse_mid');
    await page.mouse.up();
    await snap('10_freedraw_mouse_done');

    // 11. Freedraw stylus variable-pressure stroke (synthetic pen PointerEvents)
    await page.keyboard.press('Digit2');
    await page.evaluate(() => {
      const c = document.getElementById('canvas');
      const fire = (type, x, y, pressure) => {
        c.dispatchEvent(new PointerEvent(type, {
          bubbles: true,
          button: 0,
          buttons: type === 'pointerup' ? 0 : 1,
          clientX: x,
          clientY: y,
          pointerId: 99,
          pointerType: 'pen',
          pressure,
        }));
      };
      fire('pointerdown', 100, 260, 0.2);
      for (let i = 1; i <= 24; i++) {
        const p = 0.2 + 0.7 * Math.sin((i / 24) * Math.PI);
        fire('pointermove', 100 + i * 10, 260 + Math.sin(i * 0.4) * 28, p);
      }
      fire('pointerup', 340, 260, 0.2);
    });
    await snap('11_freedraw_stylus_variable');

    // 12-13. Rectangle with fill (mid + done)
    await page.keyboard.press('r');
    await page.keyboard.press('Digit3');
    await page.keyboard.press('Shift+Digit2');
    await mouseDrag(page, [[420, 100], [520, 160], [640, 220]], { release: false });
    await snap('12_rect_filled_mid');
    await page.mouse.up();
    await snap('13_rect_filled_done');

    // 14. Diamond with fill and dotted stroke
    await page.keyboard.press('d');
    await page.keyboard.press('Digit4');
    await page.keyboard.press('Shift+Digit4');
    await page.keyboard.press('x');
    await mouseDrag(page, [[700, 100], [860, 230]]);
    await snap('14_diamond_dotted');

    // 15. Ellipse without fill and solid stroke
    await page.keyboard.press('c');
    await page.keyboard.press('Digit1');
    await page.keyboard.press('Shift+Digit6');
    await page.keyboard.press('x');
    await mouseDrag(page, [[920, 100], [1120, 220]]);
    await snap('15_ellipse_solid');

    // 16. Arrow drag-drawn (2 points)
    await page.keyboard.press('a');
    await page.keyboard.press('Digit2');
    await mouseDrag(page, [[120, 380], [340, 440]]);
    await snap('16_arrow_drag');

    // 17. Curved multi-point arrow (click-click-click-Enter)
    await page.keyboard.press('a');
    await page.keyboard.press('Digit1');
    await page.mouse.click(420, 360);
    await page.mouse.move(520, 430);
    await page.mouse.click(520, 430);
    await page.mouse.move(640, 360);
    await page.mouse.click(640, 360);
    await page.keyboard.press('Enter');
    await snap('17_arrow_multipoint');

    // 18. Dotted multi-point line
    await page.keyboard.press('w');
    await page.keyboard.press('Digit3');
    await page.keyboard.press('x');
    await page.mouse.click(700, 360);
    await page.mouse.move(800, 440);
    await page.mouse.click(800, 440);
    await page.mouse.move(900, 380);
    await page.mouse.click(900, 380);
    await page.keyboard.press('Enter');
    await snap('18_line_multipoint');
    // Toggle dotted back to solid
    await page.keyboard.press('Escape');
    await page.keyboard.press('x');

    // 19. Standalone text
    await page.keyboard.press('t');
    await page.keyboard.press('Digit4');
    await page.mouse.click(960, 360);
    await page.locator('textarea.text-editor').focus();
    await page.keyboard.type('Hello');
    await page.keyboard.press('Enter');
    await page.keyboard.type('World 123');
    await page.keyboard.press('Meta+Enter');
    await snap('19_text_standalone');

    // 20. Bound text inside the rectangle (center is around 530, 160)
    await page.keyboard.press('Digit4');
    await page.mouse.dblclick(530, 160);
    await page.keyboard.type('Bound label text that wraps inside the box');
    await page.keyboard.press('Meta+Enter');
    await snap('20_text_bound_on_rect');

    // 21-22. Select & move the rectangle with its bound text (mid + done)
    await page.keyboard.press('v');
    await page.mouse.click(530, 160);
    await mouseDrag(page, [[530, 160], [560, 190], [590, 210]], { release: false });
    await snap('21_select_move_mid');
    await page.mouse.up();
    await snap('22_select_move_done');

    // 23-24. Resize the selected rectangle via its SE corner handle
    const seHandle = await page.evaluate(() => {
      const rect = window.SD.state.elements.find((e) => e.type === 'rectangle');
      // SE corner handle: R + HANDLE_SIZE/2, B + HANDLE_SIZE/2 where R = x+w+4, B = y+h+4, o = 4
      return [rect.x + rect.width + 8, rect.y + rect.height + 8];
    });
    await mouseDrag(page, [seHandle, [seHandle[0] - 40, seHandle[1] + 20]], { release: false });
    await snap('23_resize_box_mid');
    await page.mouse.up();
    await snap('24_resize_box_done');

    // 25-26. Rotate the selected rectangle via its rotate handle
    const rotHandle = await page.evaluate(() => {
      const rect = window.SD.state.elements.find((e) => e.type === 'rectangle');
      // Rotate handle is at (cx, y - SELECTION_PADDING - ROTATION_OFFSET) = (cx, y - 20)
      return [rect.x + rect.width / 2, rect.y - 20];
    });
    await mouseDrag(page, [rotHandle, [rotHandle[0] + 60, rotHandle[1] + 25]], { release: false });
    await snap('25_rotate_box_mid');
    await page.mouse.up();
    await snap('26_rotate_box_done');

    // 27. Select the 2-point arrow (from [120, 380] to [340, 440]) and drag its midpoint handle
    await page.mouse.click(230, 410);
    await mouseDrag(page, [[230, 410], [230, 340]]);
    await snap('27_arrow_midpoint_bend');

    // 28-29. Marquee select across top-left freedraw strokes + arrow (mid + done)
    await page.keyboard.press('Escape');
    await mouseDrag(page, [[50, 60], [390, 480]], { release: false });
    await snap('28_marquee_select_mid');
    await page.mouse.up();
    await snap('29_marquee_select_done');

    // 30. Group selection and nudge
    await page.keyboard.press('Meta+g');
    await page.keyboard.press('Shift+ArrowRight');
    await page.keyboard.press('Shift+ArrowRight');
    await page.keyboard.press('ArrowDown');
    await snap('30_group_and_nudge');

    // 31. Resize group, then ungroup
    const groupSE = await page.evaluate(() => {
      const els = window.SD.state.elements.filter((e) => window.SD.state.selected.has(e.id));
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const el of els) {
        if (el.points) {
          for (const [x, y] of el.points) {
            if (x < x0) x0 = x;
            if (y < y0) y0 = y;
            if (x > x1) x1 = x;
            if (y > y1) y1 = y;
          }
          if (el.type === 'freedraw') {
            const r = (el.strokeWidth * 4.25) / 2;
            x0 -= r; y0 -= r; x1 += r; y1 += r;
          }
        }
      }
      return [x1 + 8, y1 + 8];
    });
    await mouseDrag(page, [groupSE, [groupSE[0] + 30, groupSE[1] + 20]]);
    await page.keyboard.press('Meta+g'); // ungroup
    await snap('31_multi_resize_and_ungroup');

    // 32. Style & font size commands on standalone text and diamond
    await page.mouse.click(980, 365);
    await page.keyboard.press('Meta+Shift+.');
    await page.keyboard.press('Meta+Shift+.');
    await page.keyboard.press('Digit2');
    await snap('32_style_and_fontsize');

    // 33. Duplicate, layer order, copy, paste
    await page.keyboard.press('Meta+d');
    await page.keyboard.press('Meta+ArrowDown');
    await page.keyboard.press('Meta+c');
    await page.mouse.move(980, 560);
    await page.keyboard.press('Meta+v');
    await page.keyboard.press('Meta+Shift+ArrowUp');
    await snap('33_duplicate_copy_paste_layer');

    // 34-35. Eraser (mid-erase alpha 0.2 + committed delete)
    await page.keyboard.press('e');
    await mouseDrag(page, [[80, 140], [220, 160], [320, 260]], { release: false });
    await snap('34_eraser_mid');
    await page.mouse.up();
    await snap('35_eraser_done');

    // 36. Undo 5 steps
    for (let i = 0; i < 5; i++) await page.keyboard.press('Meta+z');
    await snap('36_undo_5_steps');

    // 37. Redo 3 steps
    for (let i = 0; i < 3; i++) await page.keyboard.press('Meta+Shift+z');
    await snap('37_redo_3_steps');

    // 38. Branch history with a new stroke, then undo & redo it
    await page.keyboard.press('q');
    await page.keyboard.press('Digit1');
    await mouseDrag(page, [[100, 620], [180, 650], [260, 620]]);
    await page.keyboard.press('Meta+z');
    await page.keyboard.press('Meta+Shift+z');
    await snap('38_undo_branch_new_edit');

    // 39. Switch back to 300-stroke frozen board, draw, erase (mid + done), undo, redo
    await page.keyboard.press('Escape');
    // Save current board by navigating up: boards currently has [20, 100, 300, edited_20],
    // pressing ArrowUp saves current fresh board as index 4 and shows index 3 (edited_20),
    // another ArrowUp shows index 2 (300-stroke board).
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('q');
    await page.keyboard.press('Digit3');
    await mouseDrag(page, [[200, 200], [260, 240], [320, 210]]);
    await page.keyboard.press('e');
    await mouseDrag(page, [[220, 210], [290, 230]], { release: false });
    await snap('39a_dense_board_300_erase_mid');
    await page.mouse.up();
    await snap('39b_dense_board_300_erase_done');
    await page.keyboard.press('Meta+z');
    await snap('39c_dense_board_300_undo');
    await page.keyboard.press('Meta+Shift+z');
    await snap('39d_dense_board_300_redo');

    // 40. Wheel size hint with deterministic performance.now clock
    await page.keyboard.press('q');
    await page.mouse.move(640, 400);
    await page.mouse.wheel(0, -60);
    await snap('40a_wheel_size_hint_visible');
    await page.evaluate(() => window.__sdAdvanceClock(1000));
    await snap('40b_wheel_size_hint_faded');

    // 41. Close & persist boards
    await page.evaluate(() => window.SD.close());
    await snap('41_close_and_save_history');

    // 42-45. Close a line into a filled polygon, then reload it from history
    await page.keyboard.press('Digit2');
    await page.keyboard.press('F3');
    await page.keyboard.press('w');
    for (const [x, y] of [[300, 200], [600, 180], [450, 320], [620, 460], [310, 440]]) {
      await page.mouse.move(x, y);
      await page.mouse.click(x, y);
    }
    await page.mouse.move(360, 300);
    await snap('42_polygon_open');
    await page.mouse.move(304, 205);
    await snap('43_polygon_join_preview');
    await page.mouse.click(304, 205);
    await snap('44_polygon_closed');
    await page.evaluate(() => window.SD.close());
    await page.keyboard.press('ArrowUp');
    await snap('45_polygon_from_history');
  } finally {
    await cleanup();
    server.close();
  }

  return steps;
}

const update = process.argv.includes('--update');

const actual = await runOracle();

if (update) {
  fs.writeFileSync(goldensPath, JSON.stringify({ version: 1, steps: actual }, null, 2) + '\n');
  console.log(`Wrote ${actual.length} golden snapshots to ${path.relative(root, goldensPath)}`);
} else {
  if (!fs.existsSync(goldensPath)) {
    console.error(`Missing ${goldensPath}. Run with --update first.`);
    process.exit(1);
  }
  const expected = JSON.parse(fs.readFileSync(goldensPath, 'utf8')).steps;
  let failures = 0;
  if (actual.length !== expected.length) {
    console.error(`Step count mismatch: expected ${expected.length}, got ${actual.length}`);
    failures++;
  }
  const n = Math.min(actual.length, expected.length);
  for (let i = 0; i < n; i++) {
    const a = actual[i];
    const e = expected[i];
    const diffs = [];
    for (const key of ['name', 'width', 'height', 'pixelHash', 'elementsHash', 'boardsHash', 'bridgeHistoryHash', 'elementCount', 'selectedCount', 'boardCount']) {
      if (a[key] !== e[key]) {
        diffs.push(`${key}: expected ${JSON.stringify(e[key])}, got ${JSON.stringify(a[key])}`);
      }
    }
    if (diffs.length) {
      console.error(`FAIL [${a.name}]:\n  ${diffs.join('\n  ')}`);
      failures++;
    }
  }
  if (failures) {
    console.error(`\nOracle FAILED with ${failures} mismatched step(s).`);
    process.exit(1);
  }
  console.log(`Oracle PASSED (${actual.length}/${actual.length} pixel & JSON snapshots identical).`);
}
