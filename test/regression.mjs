import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchHeadlessWebKit } from './browser.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const overlayPath = path.join(root, 'build', 'overlay.html');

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

const { server, url } = await startStaticServer(overlayPath);
const { page, cleanup } = await launchHeadlessWebKit({
  viewport: { width: 1280, height: 800 },
  deviceScaleFactor: 1,
});

try {
  await page.addInitScript(() => {
    window.__SD_HISTORY = [];
    window.webkit = { messageHandlers: { bridge: { postMessage() {} } } };
    const origCapture = Element.prototype.setPointerCapture;
    Element.prototype.setPointerCapture = function (id) {
      try { return origCapture.call(this, id); } catch {}
    };
  });

  await page.goto(url, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);

  // Regression: a pending dot's deferred commit() fires at 400 ms while a second
  // stroke (variable-pressure pen) is still being drawn. Subsequent pointermove
  // pushes must not retroactively mutate the earlier history snapshot.
  const result = await page.evaluate(async () => {
    const canvas = document.getElementById('canvas');
    const fire = (type, x, y, { pointerType = 'pen', pressure = 0.7 } = {}) => {
      canvas.dispatchEvent(new PointerEvent(type, {
        bubbles: true,
        button: 0,
        buttons: type === 'pointerup' ? 0 : 1,
        clientX: x,
        clientY: y,
        pointerId: 7,
        pointerType,
        pressure,
      }));
    };

    // 1. Draw a dot (< 3 px), scheduling a 400 ms deferred commit.
    fire('pointerdown', 100, 100, { pointerType: 'mouse', pressure: 0.5 });
    fire('pointerup', 101, 100, { pointerType: 'mouse', pressure: 0.5 });

    // 2. Within 400 ms, start a second variable-pressure stroke with 2 points.
    fire('pointerdown', 200, 200, { pressure: 0.3 });
    fire('pointermove', 220, 200, { pressure: 0.6 });

    // 3. Wait past 400 ms so the dot's deferred commit() fires mid-stroke.
    await new Promise((r) => setTimeout(r, 460));

    // 4. Continue drawing the second stroke (points 3, 4, 5) and finish it.
    fire('pointermove', 240, 200, { pressure: 0.8 });
    fire('pointermove', 260, 200, { pressure: 0.9 });
    fire('pointermove', 280, 200, { pressure: 0.4 });
    fire('pointerup', 280, 200, { pressure: 0.4 });

    const afterFinishPts = window.SD.state.elements[1].points.length;
    const afterFinishPressures = window.SD.state.elements[1].pressures.length;

    // 5. Undo the finished stroke: must restore the 2-point snapshot, not 5 points.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true }));
    const afterUndoPts = window.SD.state.elements[1].points.length;
    const afterUndoPressures = window.SD.state.elements[1].pressures.length;

    // 6. Redo: must restore all 5 points and pressures.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, shiftKey: true, bubbles: true }));
    const afterRedoPts = window.SD.state.elements[1].points.length;
    const afterRedoPressures = window.SD.state.elements[1].pressures.length;

    return {
      afterFinishPts,
      afterFinishPressures,
      afterUndoPts,
      afterUndoPressures,
      afterRedoPts,
      afterRedoPressures,
    };
  });

  assert.equal(result.afterFinishPts, 5, 'finished stroke should have 5 points');
  assert.equal(result.afterFinishPressures, 5, 'finished stroke should have 5 pressures');
  assert.equal(result.afterUndoPts, 2, 'undo snapshot must retain only the 2 points from when deferred commit ran');
  assert.equal(result.afterUndoPressures, 2, 'undo snapshot must retain only the 2 pressures from when deferred commit ran');
  assert.equal(result.afterRedoPts, 5, 'redo must restore all 5 points');
  assert.equal(result.afterRedoPressures, 5, 'redo must restore all 5 pressures');

  // Regression 2: pressing Undo while dragging a line endpoint must not allow
  // subsequent updatePoint() calls to mutate the restored history snapshot in place.
  const pointDrag = await page.evaluate(() => {
    window.SD.reset();
    const canvas = document.getElementById('canvas');
    const fire = (type, x, y) => {
      canvas.dispatchEvent(new PointerEvent(type, {
        bubbles: true,
        button: 0,
        buttons: type === 'pointerup' ? 0 : 1,
        clientX: x,
        clientY: y,
        pointerId: 8,
        pointerType: 'mouse',
        pressure: 0.5,
      }));
    };
    const key = (k, opts = {}) => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, ...opts }));
    };

    // Create a line from (100, 100) to (300, 100) (auto-selected on pointerup).
    key('w');
    fire('pointerdown', 100, 100);
    fire('pointermove', 300, 100);
    fire('pointerup', 300, 100);

    // Change its color to create a second history entry.
    key('2', { code: 'Digit2' });

    // Start dragging the right endpoint handle at (300, 100).
    fire('pointerdown', 300, 100);
    fire('pointermove', 340, 120);

    // Press Undo mid-drag (restores the pre-color-change snapshot where endpoint is [300, 100]).
    key('z', { metaKey: true });

    // Continue dragging and release to commit the new endpoint position.
    fire('pointermove', 380, 150);
    fire('pointerup', 380, 150);

    const movedEnd = window.SD.state.elements[0].points[1].slice();

    // Undo the committed drag: must return to the original [300, 100] endpoint.
    key('z', { metaKey: true });
    const restoredEnd = window.SD.state.elements[0].points[1].slice();

    return { movedEnd, restoredEnd };
  });

  assert.deepEqual(pointDrag.movedEnd, [380, 150], 'dragged endpoint should commit at [380, 150]');
  assert.deepEqual(pointDrag.restoredEnd, [300, 100], 'undoing drag must restore original [300, 100] endpoint');

  // Regression 3: lazily loaded Excalifont unicode-range subsets (e.g. Ł in Excalifont-1)
  // trigger document.fonts loadingdone, which must invalidate text layout and scene caches.
  const fontReload = await page.evaluate(async () => {
    window.SD.reset();
    const el = {
      id: 'subset_text',
      type: 'text',
      x: 100,
      y: 100,
      width: 1,
      height: 1,
      angle: 0,
      strokeColor: '#1e1e1e',
      backgroundColor: null,
      strokeStyle: 'solid',
      strokeWidth: 2,
      seed: 1,
      groupIds: [],
      text: 'Łódź ∑',
      fontSize: 28,
    };
    window.SD.state.elements.push(el);
    // Force a render before subset fonts finish loading, then wait for all subsets.
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    await Promise.all([
      document.fonts.load('28px Excalifont', 'Łódź'),
      document.fonts.load('28px Excalifont', '∑'),
    ]);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const canvas = document.getElementById('canvas');
    const afterLoadData = canvas.getContext('2d').getImageData(90, 90, 260, 60).data;
    const afterLoadSum = afterLoadData.reduce((a, b) => a + b, 0);
    const widthAfterLoad = el.width;

    // Compare against a fresh full redraw after resetting cache via resize.
    window.dispatchEvent(new Event('resize'));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const freshData = canvas.getContext('2d').getImageData(90, 90, 260, 60).data;
    let diffs = 0;
    for (let i = 0; i < afterLoadData.length; i++) {
      if (afterLoadData[i] !== freshData[i]) diffs++;
    }
    return { afterLoadSum, widthAfterLoad, widthFresh: el.width, diffs };
  });

  assert.ok(fontReload.afterLoadSum > 0, 'subset text should render visible pixels');
  assert.equal(fontReload.widthAfterLoad, fontReload.widthFresh, 'text width must update when subset font loads');
  assert.equal(fontReload.diffs, 0, 'rendered pixels after subset load must match a fresh redraw');

  // A 2x history still on a 1x display. Keep a second mark in the padding
  // to distinguish exporting a selection from cropping the visible canvas.
  const crops = await page.evaluate(async () => {
    SD.show('session');
    const key = (key, opts = {}) => window.dispatchEvent(new KeyboardEvent('keydown', { key, ...opts }));
    const crop = (shot = 'old', scale = 2) => SD.annotationCrop(shot, 600 * scale, 400 * scale, scale);
    const empty = crop('session');
    const box = {
      id: 'box', type: 'rectangle', x: 200, y: 120, width: 100, height: 80,
      strokeColor: '#ff0000', strokeWidth: 2, strokeStyle: 'solid', seed: 42, boundTextId: 'label',
    };
    const label = { ...box, id: 'label', type: 'text', containerId: 'box', boundTextId: null, text: 'Test', fontSize: 20 };
    const other = { ...box, id: 'other', boundTextId: null, x: 325, y: 150, strokeColor: '#00ff00' };
    SD.show('old');
    SD.state.elements.push(box, label, other);
    window.dispatchEvent(new Event('resize'));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    await SD.close();
    SD.show('session');
    key('ArrowUp');
    const wrongStill = crop('session');
    // Recalling a board can race the native still decoder. A missing file
    // also leaves the session still in place. Neither should open a note.
    const wrongNote = SD.openNote('drawing', {}, null, 'session');
    const noteHidden = document.getElementById('note').hidden;
    const all = crop();
    SD.state.selected.add('box');
    key('c', { metaKey: true });
    const selected = crop();
    const image = new Image();
    image.src = 'data:image/png;base64,' + all.png;
    await image.decode();
    const allWidth = image.width;
    image.src = 'data:image/png;base64,' + selected.png;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(image, 0, 0);
    const pixels = ctx.getImageData(0, 0, image.width, image.height).data;
    let onlyRed = true;
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i + 3] && (pixels[i + 1] || pixels[i + 2])) onlyRed = false;
    }
    const hasLabel = ctx.getImageData(200, 205, 120, 70).data.some(Boolean);
    const one = crop('old', 1);
    await SD.close();
    const historyLength = SD.boards.list.length;
    SD.show('new');
    key('v', { metaKey: true });
    const pasted = SD.state.elements.map((el) => el.type);
    SD.state.selected.clear();
    const at = (x, y) => {
      SD.state.elements = [{ ...other, x, y, angle: Math.PI / 2 }];
      return crop('new');
    };
    const edge = at(500, 320);
    image.src = 'data:image/png;base64,' + edge.png;
    await image.decode();
    const origin = at(0, 0);
    const offscreen = at(610, 320);
    return {
      empty, wrongStill, wrongNote, noteHidden, onlyRed, hasLabel, historyLength, pasted, offscreen,
      all: [all.x, all.y, allWidth], selected: [selected.x, selected.y, canvas.width, canvas.height],
      one: [one.x, one.y], origin: [origin.x, origin.y],
      edge: [edge.x, edge.y, image.width, image.height],
    };
  });
  assert.deepEqual(crops, {
    empty: null, wrongStill: null, wrongNote: null, noteHidden: true, onlyRed: true, hasLabel: true, historyLength: 1,
    pasted: ['rectangle', 'text'], offscreen: null,
    all: [240, 80, 770], selected: [240, 80, 520, 480], one: [120, 40],
    origin: [0, 0], edge: [860, 460, 340, 340],
  });

  // A held screenshot becomes a drawing without dismissing the overlay.
  await page.evaluate(() => {
    SD.openNote('screenshot');
    SD.show('held@1x');
  });
  await page.keyboard.press('r');
  assert.equal(await page.evaluate(() => SD.state.tool), 'rectangle');
  await page.mouse.move(120, 140);
  await page.mouse.down();
  await page.mouse.move(330, 250);
  await page.mouse.up();
  assert.ok(await page.evaluate(() => SD.annotationCrop('held@1x', 1280, 800, 1)?.png));
  assert.ok(await page.evaluate(() => SD.openNote('drawing', {}, null, 'held@1x').startsWith('data:image/png')));
  // Reopen immediately while the previous save confirmation is visible.
  await page.keyboard.press('Enter');
  assert.ok(await page.locator('.note-toast').isVisible());
  await page.evaluate(() => SD.openNote('drawing', {}, null, 'held@1x'));
  assert.ok(await page.locator('.note-edit').isVisible());
  assert.ok(await page.locator('.note-scrim').isVisible());
  await page.keyboard.press('Escape');
  assert.ok(await page.evaluate(() => SD.annotationCrop('held@1x', 1280, 800, 1)?.png));
  assert.ok(await page.evaluate(() => SD.openNote('drawing', {}, null, null).startsWith('data:image/png')));
  await page.evaluate(async () => {
    await SD.close();
    SD.show('next');
  });
  await page.keyboard.press('c');
  assert.equal(await page.evaluate(() => SD.state.tool), 'ellipse');

  // A pen can have mouse-like pressure and still generate a plain dblclick.
  await page.evaluate(() => {
    SD.reset();
    const canvas = document.getElementById('canvas');
    const point = { bubbles: true, clientX: 120, clientY: 140 };
    for (let i = 0; i < 2; i++) {
      for (const type of ['pointerdown', 'pointerup']) {
        canvas.dispatchEvent(new PointerEvent(type, {
          ...point, pointerId: 7, pointerType: 'pen', pressure: 0.5, button: 0,
        }));
      }
    }
    canvas.dispatchEvent(new MouseEvent('dblclick', point));
  });
  const marks = () => page.evaluate(() => SD.state.elements.map(el => el.type));
  assert.deepEqual(await marks(), ['freedraw', 'freedraw']);
  await page.keyboard.press('Meta+z');
  assert.deepEqual(await marks(), ['freedraw']);

  // macOS can identify a tablet even when WebKit reports a mouse.
  await page.evaluate(() => { SD.tabletInput = true; });
  await page.mouse.dblclick(200, 200);
  assert.deepEqual(await marks(), ['freedraw', 'freedraw', 'freedraw']);
  await page.evaluate(() => { SD.tabletInput = false; });
  await page.mouse.dblclick(300, 300);
  assert.deepEqual(await marks(), ['freedraw', 'freedraw', 'freedraw', 'text']);
  assert.ok(await page.locator('textarea.text-editor').isVisible());

  await page.evaluate(() => { SD.reset(); SD.tabletInput = true; });
  await page.keyboard.press('w');
  await page.mouse.click(300, 200);
  await page.mouse.dblclick(500, 300);
  assert.deepEqual(await marks(), ['line']);
  assert.equal(await page.evaluate(() => SD.state.multi), null);
  await page.keyboard.press('t');
  await page.mouse.click(600, 400);
  await page.keyboard.type('pen');
  assert.equal(await page.locator('textarea.text-editor').inputValue(), 'pen');

  // Space hands off a complete board, never text, a note or an active drag.
  await page.evaluate(() => {
    window.handoffs = 0;
    window.webkit.messageHandlers.bridge.postMessage = msg => {
      if (msg.type === 'interact') window.handoffs++;
    };
  });
  await page.keyboard.press('Space');
  assert.equal(await page.locator('textarea.text-editor').inputValue(), 'pen ');
  await page.evaluate(() => SD.openNote('screenshot'));
  await page.keyboard.press('Space');
  await page.evaluate(() => SD.show('click-through'));
  await page.mouse.move(100, 200);
  await page.mouse.down();
  await page.keyboard.press('Space');
  await page.mouse.move(240, 250);
  await page.mouse.up();
  assert.equal(await page.evaluate(() => window.handoffs), 0);
  await page.keyboard.press('Space');
  assert.equal(await page.evaluate(() => window.handoffs), 1);
  assert.deepEqual(await marks(), ['freedraw']);
  await page.keyboard.press('Meta+z');
  assert.deepEqual(await marks(), []);

  // Clicking a line's start closes it into a polygon with the current fill.
  const line = () => page.evaluate(() => {
    const el = SD.state.elements.at(-1);
    return el && { type: el.type, closed: !!el.closed, fill: el.backgroundColor, points: el.points };
  });
  const clicks = async (...points) => {
    for (const [x, y] of points) {
      await page.mouse.move(x, y);
      await page.mouse.click(x, y);
    }
  };
  const drag = async (from, ...to) => {
    await page.mouse.move(...from);
    await page.mouse.down();
    for (const q of to) await page.mouse.move(...q);
    await page.mouse.up();
  };
  const selected = () => page.evaluate(() => SD.state.selected.size);
  const blue = 'rgba(25, 113, 194, 0.3)';
  const red = 'rgba(224, 49, 49, 0.3)';
  const fresh = async () => {
    await page.evaluate(() => { SD.reset(); SD.tabletInput = false; });
    await page.keyboard.press('F6');
  };

  await fresh();
  await page.keyboard.press('F2');
  await page.keyboard.press('w');
  await clicks([200, 200], [400, 180], [420, 360]);
  await page.mouse.move(205, 204);
  assert.equal((await line()).closed, true, 'hovering the start previews the closed shape');
  await page.mouse.move(260, 300);
  assert.deepEqual([(await line()).closed, (await line()).fill], [false, null], 'moving off the start reopens it');
  await clicks([205, 204]);
  const triangle = { type: 'line', closed: true, fill: blue, points: [[200, 200], [400, 180], [420, 360], [200, 200]] };
  assert.deepEqual(await line(), triangle);
  assert.deepEqual(await page.evaluate(() => [SD.state.tool, SD.state.multi]), ['select', null]);

  // Fill keys recolour and clear it, and undo and redo cover the whole shape.
  await page.keyboard.press('F1');
  assert.equal((await line()).fill, red);
  await page.keyboard.press('F6');
  assert.equal((await line()).fill, null);
  await page.keyboard.press('Meta+z');
  await page.keyboard.press('Meta+z');
  assert.deepEqual(await line(), triangle);
  await page.keyboard.press('Meta+z');
  assert.deepEqual(await marks(), []);
  await page.keyboard.press('Meta+Shift+z');
  assert.deepEqual(await line(), triangle);

  // Its joined corner is one point, and the closing side can be bent like any other.
  await page.keyboard.press('v');
  await clicks([350, 240]);
  assert.equal(await selected(), 1, 'a filled polygon is selected from inside');
  await drag([200, 200], [180, 160], [150, 150]);
  assert.deepEqual((await line()).points, [[150, 150], [400, 180], [420, 360], [150, 150]]);
  await drag([285, 255], [200, 300], [180, 340]);
  assert.deepEqual((await line()).points, [[150, 150], [400, 180], [420, 360], [180, 340], [150, 150]]);

  // It stays closed through a nudge, resize, rotation, copy and paste, and history.
  await page.keyboard.press('Shift+ArrowRight');
  await drag([433, 368], [500, 420]);
  const [left, top, right] = await page.evaluate(() => {
    const { points } = SD.state.elements.at(-1);
    const xs = points.map((p) => p[0]);
    return [Math.min(...xs), Math.min(...points.map((p) => p[1])), Math.max(...xs)];
  });
  assert.deepEqual([left, Math.round(right)], [155, 492], 'the corner handle resizes it');
  await drag([(left + right) / 2, top - 20], [420, 180]);
  assert.notEqual((await line()).points[0][0], left, 'the top handle rotates it');
  await page.keyboard.press('Meta+c');
  await page.mouse.move(800, 500);
  await page.keyboard.press('Meta+v');
  const pasted = await line();
  assert.equal(pasted.closed, true);
  assert.equal(pasted.fill, blue);
  assert.equal(pasted.points.length, 5);
  assert.deepEqual(pasted.points.at(-1), pasted.points[0]);
  await page.evaluate(async () => { await SD.close(); SD.show('polygon'); });
  await page.keyboard.press('ArrowUp');
  assert.deepEqual(await line(), pasted);

  // An unfilled polygon is only hit on its outline, including the closing side.
  await fresh();
  await page.keyboard.press('w');
  await clicks([200, 200], [400, 200], [400, 400], [200, 400], [200, 200]);
  assert.equal((await line()).fill, null);
  await page.keyboard.press('Escape');
  await clicks([300, 300]);
  assert.equal(await selected(), 0);
  await clicks([200, 300]);
  assert.equal(await selected(), 1);
  await page.keyboard.press('Escape');
  await page.keyboard.press('e');
  await clicks([300, 300]);
  assert.deepEqual(await marks(), ['line']);
  await clicks([200, 300]);
  assert.deepEqual(await marks(), []);

  // Dragging either end of a finished line onto the other closes it.
  for (const [from, to] of [[[260, 420], [200, 200]], [[200, 200], [260, 420]]]) {
    await fresh();
    await page.keyboard.press('w');
    await clicks([200, 200], [400, 180], [420, 360], [260, 420]);
    await page.keyboard.press('Enter');
    assert.equal((await line()).closed, false);
    await page.keyboard.press('F1');
    assert.equal((await line()).fill, null, 'an open line has no fill');
    await drag(from, [to[0] + 6, to[1] + 5], [300, 500]);
    assert.deepEqual([(await line()).closed, (await line()).points.length], [false, 4], 'dragging away before release leaves it open');
    await drag([300, 500], [to[0] + 6, to[1] + 5]);
    const joined = await line();
    assert.deepEqual([joined.closed, joined.fill, joined.points], [true, red, [to, [400, 180], [420, 360], to]]);
    await page.keyboard.press('Meta+z');
    assert.deepEqual([(await line()).closed, (await line()).fill], [false, null]);
  }

  // Whatever finishes the line keeps the shape being previewed, in the fill
  // picked last, and what's on screen matches a fresh redraw.
  const pixels = () => page.evaluate(async () => {
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const canvas = document.getElementById('canvas');
    return [...canvas.getContext('2d').getImageData(180, 160, 260, 220).data].join();
  });
  await fresh();
  await page.keyboard.press('w');
  await clicks([200, 200], [400, 180], [420, 360]);
  await page.mouse.move(203, 203);
  await page.keyboard.press('F1');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Escape');
  assert.deepEqual(await line(), { ...triangle, fill: red });
  for (const change of ['F2', 'x', 'F6', 'x']) {
    await clicks([300, 190]);
    await page.keyboard.press(change);
    await page.keyboard.press('Escape');
    const shown = await pixels();
    await page.evaluate(() => window.dispatchEvent(new Event('resize')));
    assert.ok(shown === await pixels(), `stale pixels after ${change}`);
  }

  // Two-segment lines and arrows have nothing to close.
  await fresh();
  await page.keyboard.press('w');
  await clicks([200, 200], [400, 200], [200, 200]);
  await page.keyboard.press('Enter');
  assert.equal((await line()).closed, false);
  await fresh();
  await page.keyboard.press('a');
  await clicks([200, 200], [400, 200], [400, 400], [200, 200]);
  await page.keyboard.press('Enter');
  assert.equal((await line()).closed, false);

  // Finishing a line with a double-click must not open a text box on it.
  for (const end of [[300, 450], [200, 200]]) {
    await fresh();
    await page.keyboard.press('w');
    await clicks([200, 200], [400, 200], [400, 400]);
    await page.mouse.dblclick(...end);
    assert.deepEqual(await marks(), ['line']);
    assert.equal(await page.locator('textarea.text-editor').count(), 0);
    assert.equal((await line()).closed, end[0] === 200);
  }
  await page.mouse.dblclick(800, 500);
  assert.deepEqual(await marks(), ['line', 'text'], 'a later double-click still adds text');

  console.log('Regression PASSED (deferred commit + mid-drag undo + lazy font subset invalidation + annotated crops + tablet gestures + polygons).');
} finally {
  await cleanup();
  server.close();
}
