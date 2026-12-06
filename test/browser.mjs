import { webkit } from 'playwright';
import { execSync } from 'node:child_process';

function listWebKitPids() {
  try {
    const out = execSync(
      'ps -axo pid,ppid,command | grep "ms-playwright/webkit" | grep -v grep || true',
      { encoding: 'utf8' }
    ).trim();
    if (!out) return [];
    return out.split('\n').map((line) => {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
      if (!m) return null;
      return { pid: Number(m[1]), ppid: Number(m[2]), command: m[3] };
    }).filter(Boolean);
  } catch {
    return [];
  }
}

export async function launchHeadlessWebKit({ viewport = { width: 1280, height: 800 }, deviceScaleFactor = 1 } = {}) {
  const beforePids = new Set(listWebKitPids().map((p) => p.pid));
  const browser = await webkit.launch({ headless: true });
  const context = await browser.newContext({ viewport, deviceScaleFactor });
  const page = await context.newPage();

  const spawnedPids = () =>
    listWebKitPids().filter((p) => !beforePids.has(p.pid));

  const getWebContentPid = () => {
    const procs = spawnedPids();
    const wc = procs.find((p) => p.command.includes('WebKit.WebContent'));
    return wc ? wc.pid : null;
  };

  const cleanup = async () => {
    const pids = spawnedPids().map((p) => p.pid);
    try {
      await browser.close();
    } catch {
      // ignore close errors
    }
    // Wait briefly, then explicitly kill any remaining PIDs we spawned.
    await new Promise((r) => setTimeout(r, 150));
    const stillAlive = new Set(listWebKitPids().map((p) => p.pid));
    for (const pid of pids) {
      if (stillAlive.has(pid)) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {}
      }
    }
    await new Promise((r) => setTimeout(r, 150));
    const finalAlive = new Set(listWebKitPids().map((p) => p.pid));
    for (const pid of pids) {
      if (finalAlive.has(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
      }
    }
  };

  return { browser, context, page, getWebContentPid, cleanup };
}
