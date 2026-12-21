// Persistent idb input worker: one Python process keeps the gRPC connection to idb_companion
// open, so each tap/swipe/text costs milliseconds instead of a fresh Python CLI startup.
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';

type WorkerProc = ChildProcessByStdio<Writable, Readable, Readable>;

export const IDB_WORKER_SCRIPT = "import asyncio\nimport json\nimport logging\nimport os\nimport shutil\nimport sys\n\n\nasync def main():\n    udid = sys.argv[1] if len(sys.argv) > 1 else os.environ.get(\"IDB_UDID\")\n    logging.basicConfig(level=logging.CRITICAL, stream=sys.stderr)\n    logger = logging.getLogger(\"opencloudsim-idb-worker\")\n    from idb.common.types import HIDButtonType, HIDDirection, HIDPress, HIDTouch, Point\n    from idb.grpc.management import ClientManager as GrpcClientManager\n\n    companion_path = os.environ.get(\"IDB_COMPANION_PATH\") or shutil.which(\"idb_companion\")\n    if companion_path is None:\n        default_companion = os.path.expanduser(\"~/.local/idb/idb_companion\")\n        if os.path.exists(default_companion):\n            companion_path = default_companion\n    manager = GrpcClientManager(companion_path=companion_path, logger=logger)\n    loop = asyncio.get_running_loop()\n    async with manager.from_udid(udid=udid) as client:\n        # One long-lived HID stream carries live touch down / move / up events, so a drag streams\n        # in real time instead of replaying a swipe after the mouse is released.\n        touches = asyncio.Queue()\n        stream_error = [None]\n\n        async def touch_events():\n            while True:\n                item = await touches.get()\n                if item is None:\n                    break\n                event, done = item\n                yield event\n                # Resumed only after drain_to_stream sent the event to the companion.\n                if not done.done():\n                    done.set_result(None)\n\n        async def run_touch_stream():\n            try:\n                await client.hid(touch_events())\n            except asyncio.CancelledError:\n                raise\n            except Exception as exc:\n                stream_error[0] = str(exc)\n\n        touch_task = asyncio.create_task(run_touch_stream())\n        print(json.dumps({\"ready\": True}), flush=True)\n        while True:\n            line = await loop.run_in_executor(None, sys.stdin.readline)\n            if not line:\n                break\n            try:\n                req = json.loads(line)\n            except Exception:\n                continue\n            req_id = req.get(\"id\")\n            try:\n                cmd = req.get(\"cmd\")\n                if cmd == \"down\" or cmd == \"move\" or cmd == \"up\":\n                    if touch_task.done():\n                        raise RuntimeError(stream_error[0] or \"touch stream closed\")\n                    direction = HIDDirection.UP if cmd == \"up\" else HIDDirection.DOWN\n                    event = HIDPress(\n                        action=HIDTouch(point=Point(x=req[\"x\"], y=req[\"y\"])),\n                        direction=direction,\n                    )\n                    done = loop.create_future()\n                    touches.put_nowait((event, done))\n                    await asyncio.wait_for(done, timeout=2.0)\n                elif cmd == \"tap\":\n                    await client.tap(x=req[\"x\"], y=req[\"y\"])\n                elif cmd == \"swipe\":\n                    await client.swipe(\n                        p_start=(req[\"x1\"], req[\"y1\"]),\n                        p_end=(req[\"x2\"], req[\"y2\"]),\n                        duration=req.get(\"duration\"),\n                        delta=req.get(\"delta\"),\n                    )\n                elif cmd == \"button\":\n                    await client.button(button_type=HIDButtonType[req[\"button\"]])\n                elif cmd == \"text\":\n                    await client.text(text=req[\"text\"])\n                else:\n                    raise ValueError(\"unknown command: %s\" % cmd)\n                print(json.dumps({\"id\": req_id, \"ok\": True}), flush=True)\n            except Exception as exc:\n                print(json.dumps({\"id\": req_id, \"ok\": False, \"error\": str(exc)}), flush=True)\n        touches.put_nowait(None)\n        touch_task.cancel()\n\n\nif __name__ == \"__main__\":\n    try:\n        asyncio.run(main())\n    except Exception as exc:\n        print(json.dumps({\"ready\": False, \"error\": str(exc)}), flush=True)\n        sys.exit(1)\n";

/** Reads the interpreter from the idb console script shebang (the venv that has fb-idb installed). */
export async function resolveIdbPython(idbPath: string): Promise<string | null> {
  let content: string;
  try {
    content = await readFile(idbPath, 'utf8');
  } catch {
    return null;
  }
  // pip writes a /bin/sh trampoline when the interpreter path has spaces: '''exec' "/path/python3" "$0" "$@"
  const trampoline = content.match(/^#!\s*\/bin\/sh\r?\n'''exec' "([^"]+)"/);
  if (trampoline) return trampoline[1]!;
  const firstLine = content.split(/\r?\n/, 1)[0] ?? '';
  const match = firstLine.match(/^#!\s*(\S+)(?:\s+(.*))?$/);
  if (!match) return null;
  const bin = match[1]!;
  if (/(^|\/)env$/.test(bin)) {
    const name = (match[2] ?? '').trim().split(/\s+/)[0];
    return name || null;
  }
  return bin;
}

export async function writeWorkerScript(): Promise<string> {
  const dir = join(tmpdir(), 'opencloudsim');
  await mkdir(dir, { recursive: true });
  const file = join(dir, `idb_worker_${process.pid}.py`);
  await writeFile(file, IDB_WORKER_SCRIPT, 'utf8');
  return file;
}

interface Pending {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class IdbInputWorker {
  private proc: WorkerProc | null = null;
  private ready = false;
  private exited = false;
  private readonly readyPromise: Promise<void>;
  private resolveReady!: () => void;
  private rejectReady!: (error: Error) => void;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private stdoutBuffer = '';
  private stderr = '';

  constructor(
    private readonly python: string,
    private readonly scriptPath: string,
    private readonly udid: string,
    private readonly log: (message: string) => void = () => {},
  ) {
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.readyPromise.catch(() => {});
  }

  start(): void {
    let proc: WorkerProc;
    try {
      proc = spawn(this.python, [this.scriptPath, this.udid], { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    this.proc = proc;
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => this.onStdout(chunk));
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-2000);
    });
    proc.on('error', (error) => this.fail(new Error(`idb input worker failed to start: ${error.message}`)));
    proc.on('exit', (code, signal) => {
      const detail = this.stderr.trim().split('\n').slice(-2).join(' ').slice(-240);
      this.fail(new Error(`idb input worker exited (code=${code} signal=${signal ?? 'none'}): ${detail}`));
    });
  }

  waitReady(timeoutMs = 25_000): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      this.readyPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('idb input worker did not become ready in time')), timeoutMs);
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  async send(command: Record<string, unknown>, timeoutMs = 15_000): Promise<void> {
    if (this.exited || !this.proc) throw new Error('idb input worker is not running');
    await this.readyPromise;
    const proc = this.proc;
    if (this.exited || !proc) throw new Error('idb input worker stopped');
    const id = this.nextId++;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        proc.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  kill(): void {
    const proc = this.proc;
    this.exited = true;
    this.proc = null;
    this.rejectReady(new Error('idb input worker stopped'));
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('idb input worker stopped'));
    }
    this.pending.clear();
    if (proc) {
      try {
        proc.kill('SIGTERM');
      } catch {}
    }
  }

  private onStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    for (;;) {
      const nl = this.stdoutBuffer.indexOf('\n');
      if (nl === -1) break;
      const line = this.stdoutBuffer.slice(0, nl).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(nl + 1);
      if (!line) continue;
      let msg: { ready?: boolean; id?: number; ok?: boolean; error?: string };
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.ready === true) {
        this.ready = true;
        this.resolveReady();
        continue;
      }
      if (msg.ready === false) {
        this.rejectReady(new Error(msg.error || 'idb input worker failed to connect'));
        continue;
      }
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (!entry) continue;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.ok) entry.resolve();
        else entry.reject(new Error(msg.error || 'idb command failed'));
      }
    }
  }

  private fail(error: Error): void {
    if (this.exited) return;
    this.exited = true;
    this.proc = null;
    if (!this.ready) this.rejectReady(error);
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
    if (error.message) this.log(`idb input worker stopped: ${error.message}`);
  }
}
