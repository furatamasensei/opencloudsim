// macOS CI smoke test: boots the real iOS Simulator through SimulatorManager,
// waits for a real PNG frame from simctl, then shuts it down. Fails on any error.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SimulatorManager } from '../server/utils/simulator-manager';

async function main(): Promise<void> {
  const manager = new SimulatorManager();
  try {
    const result = await new Promise<{ device: string; width: number; height: number; bytes: number; data: string; mime: string }>(
      (resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('Timed out after 480s waiting for the simulator frame')),
          480_000,
        );
        let deviceLabel = 'unknown';
        let firstFrame = false;
        let unsubscribe = () => {};
        unsubscribe = manager.subscribe((raw) => {
          const msg = raw as any;
          if (msg.type === 'state') {
            if (msg.device) deviceLabel = `${msg.device.name} (${msg.device.runtime})`;
            if (msg.state === 'error' || msg.state === 'unavailable') {
              clearTimeout(timer);
              unsubscribe();
              reject(new Error(msg.error || `Simulator entered state ${msg.state}`));
            }
            return;
          }
          if (msg.type !== 'frame' || firstFrame) return;
          firstFrame = true;
          clearTimeout(timer);
          unsubscribe();
          const bytes = Buffer.from(msg.data, 'base64').length;
          if (!['image/png', 'image/jpeg'].includes(msg.mime) || !(msg.width > 100) || !(msg.height > 100) || bytes < 100) {
            reject(new Error(`Invalid frame: ${msg.mime} ${msg.width}x${msg.height}, ${bytes} bytes`));
            return;
          }
          resolve({ device: deviceLabel, width: msg.width, height: msg.height, bytes, data: msg.data, mime: msg.mime });
        });
      },
    );
    const artifactDir = join(process.cwd(), 'artifacts');
    mkdirSync(artifactDir, { recursive: true });
    const artifactPath = join(artifactDir, result.mime === 'image/jpeg' ? 'ios-simulator-smoke.jpg' : 'ios-simulator-smoke.png');
    writeFileSync(artifactPath, Buffer.from(result.data, 'base64'));
    console.log(
      `iOS simulator smoke OK: ${result.device} — ${result.width}x${result.height}, ${result.bytes} byte image frame -> ${artifactPath}`,
    );
    await manager.stop();
  } finally {
    await manager.dispose();
  }
}

main().catch((error) => {
  console.error('iOS simulator smoke failed:', error instanceof Error ? error.message : error);
  process.exit(1);
});
