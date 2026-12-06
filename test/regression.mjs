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
  console.log('Regression PASSED (deferred commit mid-stroke snapshot isolation).');
} finally {
  await cleanup();
  server.close();
}
