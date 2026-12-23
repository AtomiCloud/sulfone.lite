import { chmodSync, mkdirSync, statSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { collectPipe } from './spawn';

/** Mount options have no escape every version understands, and must fit one page. */
const SAFE_PATH = /^[\w./@+-]+$/;
const MAX_BELOW = 200;

/**
 * A `/tmp` (and `TMPDIR`) of its own for healthy probes that run side by side, so that they
 * can neither see nor hide each other's files there. A mount namespace shows the machine's
 * own directory with a private writable layer on top.
 *
 * Needs root on Linux. Where it is refused the probes share `/tmp`, and the report says so.
 * Not covered: a file a probe hands to a daemon by its `/tmp` path (`docker run -v`).
 */
export class PrivateTmp {
  private constructor(
    private readonly root: string,
    /** The machine's directories to cover; none contains another. */
    private readonly directories: string[],
  ) {}

  /** The reason instead, where this machine does not allow it. */
  static async open(engineRoot: string, mostBelow: number): Promise<PrivateTmp | { unavailable: string }> {
    if (process.platform !== 'linux' || process.getuid?.() !== 0) {
      return { unavailable: 'needs root on Linux' };
    }
    if (mostBelow > MAX_BELOW) {
      return { unavailable: `more than ${MAX_BELOW} features` };
    }
    const directories: string[] = [];
    for (const directory of ['/tmp', process.env.TMPDIR ?? '/tmp']) {
      const real = await realpath(directory).catch(() => undefined);
      if (real && !directories.some(each => real === each || real.startsWith(`${each}/`))) {
        directories.push(real);
      }
    }
    const root = await realpath(engineRoot);
    if (directories.some(directory => root.startsWith(`${directory}/`))) {
      return { unavailable: `the sandboxes themselves are inside ${directories.join(' or ')}` };
    }
    const unsafe = [root, ...directories].find(path => !SAFE_PATH.test(path));
    if (unsafe) {
      return { unavailable: `cannot mount over a path like ${unsafe}` };
    }
    const tmp = new PrivateTmp(root, directories);
    // The proof that it works here is doing it.
    try {
      const trial = Bun.spawn(tmp.view('trial')(['true']), { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
      const stderr = collectPipe(trial.stderr);
      const exitCode = await trial.exited;
      return exitCode === 0 ? tmp : { unavailable: (await stderr.text).trim() || `mounting exited ${exitCode}` };
    } catch (error) {
      return { unavailable: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * Turns a command into one that sees its own `/tmp`: the machine's, then what the views
   * `below` left (the last on top), then what this view writes. Use one name for one view.
   */
  view(name: string, below: string[] = []): (argv: string[]) => string[] {
    const layer = (view: string, index: number): string => `tmp/${view}/${index}`;
    const mounts = this.directories.map((directory, index) => {
      const own = layer(name, index);
      mkdirSync(join(this.root, own), { recursive: true });
      mkdirSync(join(this.root, `${own}-work`));
      chmodSync(join(this.root, own), statSync(directory).mode & 0o7777);
      const lower = [...below.toReversed().map(view => layer(view, index)), directory].join(':');
      return `mount -t overlay -o lowerdir=${lower},upperdir=${own},workdir=${own}-work overlay ${directory}`;
    });
    // Not every `unshare` detaches the new namespace from the machine's (toybox does not), and a mount
    // would then cover the machine's own `/tmp`: detach it here, and mount nothing unless that worked.
    const script = [
      'mount -o rprivate none /',
      '! grep -q " shared:" /proc/self/mountinfo',
      `(cd ${this.root} && ${mounts.join(' && ')})`,
      'exec "$@"',
    ].join(' && ');
    return argv => ['unshare', '--mount', '--', 'sh', '-c', script, 'sh', ...argv];
  }
}
