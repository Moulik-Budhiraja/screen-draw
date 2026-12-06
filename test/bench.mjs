import { execSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFrozenHistory, FROZEN_SPECS } from './fixtures.mjs';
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

function parseSizeToMB(numStr, unit) {
  const n = Number(numStr);
  switch (unit) {
    case 'B': return n / (1024 * 1024);
    case 'KB': return n / 1024;
    case 'MB': return n;
    case 'GB': return n * 1024;
    default: return n;
  }
}

function measureProcessMemory(pid) {
  if (!pid) return null;
  let rssMB = null;
  try {
    const rssKB = Number(execSync(`ps -o rss= -p ${pid}`, { encoding: 'utf8' }).trim());
    if (Number.isFinite(rssKB)) rssMB = rssKB / 1024;
  } catch {}

  let footprintMB = null;
  let webkitMallocMB = null;
  try {
    const out = execSync(`footprint -p ${pid} 2>/dev/null`, { encoding: 'utf8' });
    const fpMatch = out.match(/Footprint:\s+([\d.]+)\s+(B|KB|MB|GB)/);
    if (fpMatch) footprintMB = parseSizeToMB(fpMatch[1], fpMatch[2]);
    const wmMatch = out.match(/([\d.]+)\s+(B|KB|MB|GB)\s+[\d.]+\s+(?:B|KB|MB|GB)\s+[\d.]+\s+(?:B|KB|MB|GB)\s+\d+\s+WebKit Malloc/);
    if (wmMatch) webkitMallocMB = parseSizeToMB(wmMatch[1], wmMatch[2]);
  } catch {}

  return { pid, footprintMB, webkitMallocMB, rssMB };
}

async function benchFrozenBoards(url) {
  const frozenHistory = buildFrozenHistory();
  const { page, cleanup } = await launchHeadlessWebKit({
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 2,
  });

  const results = {};

  try {
    await page.addInitScript(({ history }) => {
      let seed = 99999;
      Math.random = () => {
        seed = (seed + 0x6d2b79f5) >>> 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      window.__SD_HISTORY = history;
      window.webkit = { messageHandlers: { bridge: { postMessage() {} } } };

      // Capture the app's render() function from the first requestAnimationFrame(render) call.
      const origRAF = window.requestAnimationFrame.bind(window);
      window.__sdRenderFn = null;
      window.requestAnimationFrame = (cb) => {
        if (!window.__sdRenderFn) window.__sdRenderFn = cb;
        return origRAF(cb);
      };

      const origCapture = Element.prototype.setPointerCapture;
      Element.prototype.setPointerCapture = function (id) {
        try { return origCapture.call(this, id); } catch {}
      };
    }, { history: frozenHistory });

    await page.goto(url, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    // Navigate up through the 3 frozen boards: index 2 (300), index 1 (100), index 0 (20).
    // Test in ascending order: first press ArrowUp 3 times to reach index 0 (20), then ArrowDown to 1 (100) and 2 (300).
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');

    for (let idx = 0; idx < FROZEN_SPECS.length; idx++) {
      const spec = FROZEN_SPECS[idx];
      if (idx > 0) await page.keyboard.press('ArrowDown');
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

      // 1. Static render() over >= 200 frames (batched to overcome WebKit's 1 ms performance.now() step)
      const staticStats = await page.evaluate(() => {
        const render = window.__sdRenderFn;
        if (!render) throw new Error('Could not capture render()');
        // Warmup
        for (let i = 0; i < 10; i++) render();

        // Probe batch size so each sample spans >= 25 ms for sub-0.05ms accuracy on 1ms timer.
        let batch = 1;
        while (batch < 200) {
          const t0 = performance.now();
          for (let i = 0; i < batch; i++) render();
          const dt = performance.now() - t0;
          if (dt >= 25) break;
          batch = Math.min(200, batch * 2);
        }

        const sampleCount = batch === 1 ? 200 : Math.max(15, Math.ceil(200 / batch));
        const samples = [];
        let totalMs = 0;
        for (let s = 0; s < sampleCount; s++) {
          const t0 = performance.now();
          for (let i = 0; i < batch; i++) render();
          const dt = performance.now() - t0;
          totalMs += dt;
          samples.push(dt / batch);
        }
        samples.sort((a, b) => a - b);
        const mid = Math.floor(samples.length / 2);
        const medianMs = samples.length % 2 ? samples[mid] : (samples[mid - 1] + samples[mid]) / 2;
        const p95Ms = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.95))];
        return {
          elements: window.SD.state.elements.length,
          batch,
          totalFrames: sampleCount * batch,
          medianMs,
          meanMs: totalMs / (sampleCount * batch),
          p95Ms,
        };
      });

      // 2. Active drawing on top of frozen board: 200 frames adding 1 point per frame to a live stroke
      const activeDrawStats = await page.evaluate(() => {
        const render = window.__sdRenderFn;
        const canvas = document.getElementById('canvas');
        const fire = (type, x, y) => {
          canvas.dispatchEvent(new PointerEvent(type, {
            bubbles: true,
            button: 0,
            buttons: type === 'pointerup' ? 0 : 1,
            clientX: x,
            clientY: y,
            pointerId: 1,
            pointerType: 'mouse',
            pressure: 0.5,
          }));
        };
        // Start a live stroke
        fire('pointerdown', 100, 100);
        render();

        // Warmup 10 points
        for (let i = 1; i <= 10; i++) {
          fire('pointermove', 100 + i * 3, 100 + Math.sin(i * 0.2) * 20);
          render();
        }

        // Time 200 live drawing frames (batched into 20 chunks of 10 frames so 1ms timer resolves 0.1ms)
        const chunks = 20;
        const perChunk = 10;
        const samples = [];
        let totalMs = 0;
        let step = 11;
        for (let c = 0; c < chunks; c++) {
          const t0 = performance.now();
          for (let k = 0; k < perChunk; k++, step++) {
            fire('pointermove', 100 + (step % 350) * 3, 100 + Math.floor(step / 350) * 80 + Math.sin(step * 0.2) * 25);
            render();
          }
          const dt = performance.now() - t0;
          totalMs += dt;
          samples.push(dt / perChunk);
        }
        // Cancel the temporary live stroke so board stays clean
        fire('pointerup', 200, 200);
        window.SD.state.elements.pop();
        render();

        samples.sort((a, b) => a - b);
        const mid = Math.floor(samples.length / 2);
        const medianMs = samples.length % 2 ? samples[mid] : (samples[mid - 1] + samples[mid]) / 2;
        return {
          medianMs,
          meanMs: totalMs / (chunks * perChunk),
        };
      });

      // 3. Dragging 1 selected stroke on the frozen board for 200 frames
      const moveStats = await page.evaluate(() => {
        const render = window.__sdRenderFn;
        const el = window.SD.state.elements[window.SD.state.elements.length - 1];
        const origPoints = el.points.map((p) => p.slice());
        window.SD.state.selected = new Set([el.id]);
        render();

        const chunks = 20;
        const perChunk = 10;
        const samples = [];
        let totalMs = 0;
        let step = 0;
        for (let c = 0; c < chunks; c++) {
          const t0 = performance.now();
          for (let k = 0; k < perChunk; k++, step++) {
            const dx = (step % 40) - 20;
            const dy = ((step * 3) % 40) - 20;
            el.points = origPoints.map(([x, y]) => [x + dx, y + dy]);
            render();
          }
          const dt = performance.now() - t0;
          totalMs += dt;
          samples.push(dt / perChunk);
        }
        el.points = origPoints;
        window.SD.state.selected.clear();
        render();

        samples.sort((a, b) => a - b);
        const mid = Math.floor(samples.length / 2);
        const medianMs = samples.length % 2 ? samples[mid] : (samples[mid - 1] + samples[mid]) / 2;
        return {
          medianMs,
          meanMs: totalMs / (chunks * perChunk),
        };
      });

      results[spec.name] = {
        static: staticStats,
        activeDraw: activeDrawStats,
        moveSelected: moveStats,
      };
    }
  } finally {
    await cleanup();
  }

  return results;
}

async function benchSessionMemory(url) {
  const { page, getWebContentPid, cleanup } = await launchHeadlessWebKit({
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 2,
  });

  try {
    await page.addInitScript(() => {
      let seed = 77777;
      Math.random = () => {
        seed = (seed + 0x6d2b79f5) >>> 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      window.__SD_HISTORY = [];
      window.webkit = { messageHandlers: { bridge: { postMessage() {} } } };
      const origCapture = Element.prototype.setPointerCapture;
      Element.prototype.setPointerCapture = function (id) {
        try { return origCapture.call(this, id); } catch {}
      };
    });

    await page.goto(url, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    const pid = getWebContentPid();
    const memBefore = measureProcessMemory(pid);

    // Draw 200 strokes of 200 points each onto a fresh board.
    const sessionStats = await page.evaluate(() => {
      const canvas = document.getElementById('canvas');
      const fire = (type, x, y) => {
        canvas.dispatchEvent(new PointerEvent(type, {
          bubbles: true,
          button: 0,
          buttons: type === 'pointerup' ? 0 : 1,
          clientX: x,
          clientY: y,
          pointerId: 1,
          pointerType: 'mouse',
          pressure: 0.5,
        }));
      };

      const STROKES = 200;
      const PTS = 200;
      const tStart = performance.now();
      const commitTimes = [];

      for (let s = 0; s < STROKES; s++) {
        const baseX = 60 + (s % 20) * 55;
        const baseY = 60 + Math.floor(s / 20) * 68;
        fire('pointerdown', baseX, baseY);
        for (let p = 1; p < PTS; p++) {
          const x = baseX + Math.sin(p * 0.15 + s) * 28 + (p * 0.4);
          const y = baseY + Math.cos(p * 0.12 + s) * 22 + (p * 0.15);
          fire('pointermove', x, y);
        }
        const tc0 = performance.now();
        fire('pointerup', baseX + 80, baseY + 30);
        commitTimes.push(performance.now() - tc0);
      }
      const totalDrawMs = performance.now() - tStart;

      // Measure 25 undos and 25 redos via keyboard shortcuts.
      const tu0 = performance.now();
      for (let i = 0; i < 25; i++) {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true }));
      }
      for (let i = 0; i < 25; i++) {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, shiftKey: true, bubbles: true }));
      }
      const undoRedo50Ms = performance.now() - tu0;

      commitTimes.sort((a, b) => a - b);
      const mid = Math.floor(commitTimes.length / 2);
      const medianCommitMs = commitTimes[mid];
      const p95CommitMs = commitTimes[Math.floor(commitTimes.length * 0.95)];

      return {
        strokes: window.SD.state.elements.length,
        totalDrawMs,
        medianCommitMs,
        p95CommitMs,
        undoRedo50Ms,
        avgUndoRedoMs: undoRedo50Ms / 50,
      };
    });

    // Let WebKit finish any pending frame / settle before reading process footprint.
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await new Promise((r) => setTimeout(r, 300));
    const memAfter = measureProcessMemory(pid);

    return {
      sessionStats,
      memBefore,
      memAfter,
      deltaFootprintMB: memAfter && memBefore && memAfter.footprintMB != null && memBefore.footprintMB != null
        ? memAfter.footprintMB - memBefore.footprintMB : null,
      deltaWebkitMallocMB: memAfter && memBefore && memAfter.webkitMallocMB != null && memBefore.webkitMallocMB != null
        ? memAfter.webkitMallocMB - memBefore.webkitMallocMB : null,
      deltaRssMB: memAfter && memBefore && memAfter.rssMB != null && memBefore.rssMB != null
        ? memAfter.rssMB - memBefore.rssMB : null,
    };
  } finally {
    await cleanup();
  }
}

if (!fs.existsSync(overlayPath)) {
  throw new Error(`Missing ${overlayPath}. Run node scripts/build-web.mjs first.`);
}

const { server, url } = await startStaticServer(overlayPath);
try {
  const boards = await benchFrozenBoards(url);
  const memory = await benchSessionMemory(url);

  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ boards, memory }, null, 2));
  } else {
    console.log('=== Render Benchmark (Playwright WebKit headless, 1280x800 @2x) ===');
    for (const [name, r] of Object.entries(boards)) {
      console.log(
        `${name.padEnd(15)} | static median=${r.static.medianMs.toFixed(3)}ms (mean=${r.static.meanMs.toFixed(3)}ms, batch=${r.static.batch}) | ` +
        `activeDraw=${r.activeDraw.medianMs.toFixed(3)}ms | moveSel=${r.moveSelected.medianMs.toFixed(3)}ms`
      );
    }
    console.log('\n=== 200-Stroke Session Memory & History ===');
    const s = memory.sessionStats;
    console.log(
      `strokes=${s.strokes} | totalDraw=${s.totalDrawMs.toFixed(0)}ms | ` +
      `commit median=${s.medianCommitMs.toFixed(2)}ms p95=${s.p95CommitMs.toFixed(2)}ms | ` +
      `undo/redo avg=${s.avgUndoRedoMs.toFixed(2)}ms (50 ops=${s.undoRedo50Ms.toFixed(0)}ms)`
    );
    const fmt = (v) => (v == null ? 'n/a' : `${v.toFixed(1)} MB`);
    console.log(
      `Footprint: ${fmt(memory.memBefore?.footprintMB)} -> ${fmt(memory.memAfter?.footprintMB)} (delta ${fmt(memory.deltaFootprintMB)}) | ` +
      `WebKit Malloc: ${fmt(memory.memBefore?.webkitMallocMB)} -> ${fmt(memory.memAfter?.webkitMallocMB)} (delta ${fmt(memory.deltaWebkitMallocMB)}) | ` +
      `RSS: ${fmt(memory.memBefore?.rssMB)} -> ${fmt(memory.memAfter?.rssMB)} (delta ${fmt(memory.deltaRssMB)})`
    );
  }
} finally {
  server.close();
}
