import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import path from 'node:path';

/**
 * Regression test for the deployment bug that made `docker compose up` dead on
 * arrival: the receiver's CLI called `startBackupServer()` without reading
 * `process.env.PORT`, so it bound a random ephemeral port while compose
 * published 8787. Every in-process test passed because they all pass a port.
 *
 * This one starts the real CLI, the same way the container does.
 */

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForHealth(baseUrl, child, stderr) {
  for (let i = 0; i < 80; i += 1) {
    if (child.exitCode !== null) throw new Error(`receiver exited (${child.exitCode}): ${stderr()}`);
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return;
    } catch {
      // not listening yet
    }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`receiver never answered on ${baseUrl}: ${stderr()}`);
}

describe('backup receiver CLI', () => {
  it('binds the port from PORT instead of a random ephemeral one', async () => {
    const port = await freePort();
    const dir = '.tmp-cli-receiver';
    let stderr = '';
    const child = spawn(process.execPath, [path.resolve(process.cwd(), 'server/backup-server.mjs')], {
      env: { ...process.env, PORT: String(port), BACKUP_TOKEN: 'cli-token', BACKUP_DIR: dir, WAKULIMA_SERVER_QUIET: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr.on('data', c => (stderr += String(c)));

    try {
      await waitForHealth(`http://127.0.0.1:${port}`, child, () => stderr);

      expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
      // The token guards reads too.
      expect((await fetch(`http://127.0.0.1:${port}/latest`)).status).toBe(401);
      const authed = await fetch(`http://127.0.0.1:${port}/latest`, { headers: { 'x-backup-token': 'cli-token' } });
      expect(authed.status).toBe(404); // nothing stored yet, but authenticated
    } finally {
      child.kill('SIGTERM');
      await new Promise(r => child.once('exit', r));
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it('accepts SHOP_PAIRING_CODE for reads and writes, so a recovered till keeps backing up', async () => {
    const port = await freePort();
    const dir = '.tmp-cli-receiver-pair';
    const base = `http://127.0.0.1:${port}`;
    let stderr = '';
    const child = spawn(process.execPath, [path.resolve(process.cwd(), 'server/backup-server.mjs')], {
      env: {
        ...process.env,
        PORT: String(port),
        BACKUP_TOKEN: 'write-token',
        SHOP_PAIRING_CODE: 'pair-code',
        BACKUP_DIR: dir,
        WAKULIMA_SERVER_QUIET: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr.on('data', c => (stderr += String(c)));

    const payload = {
      schema_version: 4,
      created_at: new Date().toISOString(),
      products: [],
      customers: [],
      sales: [],
      returns: [],
      audit: [],
      users: [],
      settings: {},
    };

    try {
      await waitForHealth(base, child, () => stderr);

      // BACKUP_TOKEN writes the first snapshot.
      const write = await fetch(`${base}/backup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-backup-token': 'write-token' },
        body: JSON.stringify(payload),
      });
      expect(write.status).toBe(200);

      // The pairing code CAN read the snapshot (recovery path)...
      const pairRead = await fetch(`${base}/latest`, { headers: { 'x-backup-token': 'pair-code' } });
      expect(pairRead.status).toBe(200);
      expect((await pairRead.json()).schema_version).toBe(4);

      // ...and CAN write, because a recovered till stores the recovery code
      // as its backup token and must keep pushing backups automatically.
      const pairWrite = await fetch(`${base}/backup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-backup-token': 'pair-code' },
        body: JSON.stringify({ ...payload, created_at: new Date(Date.now() + 1000).toISOString() }),
      });
      expect(pairWrite.status).toBe(200);

      const wrong = await fetch(`${base}/latest`, { headers: { 'x-backup-token': 'nope' } });
      expect(wrong.status).toBe(401);
    } finally {
      child.kill('SIGTERM');
      await new Promise(r => child.once('exit', r));
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
