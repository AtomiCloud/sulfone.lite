import { chmodSync, mkdirSync, statSync } from 'node:fs';
import { lstat, readdir, readFile, readlink, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256 } from '../util';
import type { AttributeReader } from './extended-attributes';
import { collectPipe } from './spawn';

/**
 * A `/tmp` (and `TMPDIR`) of its own for every sandbox, so that probes running side by
 * side can neither see nor hide each other's files there. A mount namespace shows the
 * machine's own directory with a private writable layer on top.
 *
 * The end sweep must still notice what the runs before it did to `/tmp`, so from
 * `publish()` on every view also contains the layers of all earlier runs, in order.
 *
 * Needs root. Where it is refused the probes share `/tmp`, and the report says so.
 * Not covered: a file a probe hands to a daemon by its `/tmp` path (`docker run -v`);
 * the daemon looks in the machine's own `/tmp`.
 */
type Layer = { directory: string; feature: string; startedMs: number };

/** Mount options have no escape every version understands, and must fit one page. */
const SAFE_PATH = /^[\w./@+-]+$/;
const MAX_LAYERS = 400;

export class PrivateTmp {
  private created = 0;
  private readonly layers = new Map<string, Layer>();
  private published: Array<[sandbox: string, layer: Layer]> = [];
  private seen: Promise<Set<string>> | undefined;

  private constructor(
    private readonly engineRoot: string,
    /** The machine's directories to cover; none contains another. */
    private readonly directories: string[],
  ) {}

  /** The reason instead, where this machine does not allow it. */
  static async open(engineRoot: string, runs: number): Promise<PrivateTmp | { unavailable: string }> {
    if (process.platform !== 'linux') {
      return { unavailable: `not possible on ${process.platform}` };
    }
    if (process.getuid?.() !== 0) {
      return { unavailable: 'needs root' };
    }
    if (runs > MAX_LAYERS) {
      return { unavailable: `more than ${MAX_LAYERS} runs` };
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
      const proc = Bun.spawn(tmp.wrap('trial', 'trial', ['true']), {
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'pipe',
      });
      const stderr = collectPipe(proc.stderr);
      const exitCode = await proc.exited;
      tmp.layers.clear();
      return exitCode === 0 ? tmp : { unavailable: (await stderr.text).trim() || `mounting exited ${exitCode}` };
    } catch (error) {
      return { unavailable: error instanceof Error ? error.message : String(error) };
    }
  }

  /** `argv`, but seeing the sandbox's own `/tmp`. Replaces itself with `argv`, so its pid stays valid. */
  wrap(sandbox: string, feature: string, argv: string[]): string[] {
    let layer = this.layers.get(sandbox);
    if (!layer) {
      layer = { directory: `tmp/${this.created}`, feature, startedMs: Date.now() };
      this.created += 1;
      this.layers.set(sandbox, layer);
      for (const [index, directory] of this.directories.entries()) {
        const upper = join(this.engineRoot, layer.directory, `${index}`);
        mkdirSync(upper, { recursive: true });
        chmodSync(upper, statSync(directory).mode & 0o7777);
        mkdirSync(`${upper}w`);
      }
    }
    const own = layer.directory;
    const below = this.published.filter(([each]) => each !== sandbox).map(([, each]) => each.directory);
    const mounts = this.directories.map((directory, index) => {
      const lower = [...below.toReversed().map(each => `${each}/${index}`), directory].join(':');
      return `mount -t overlay -o lowerdir=${lower},upperdir=${own}/${index},workdir=${own}/${index}w overlay ${directory}`;
    });
    // Not every `unshare` detaches the new namespace from the machine's (toybox does not), and a mount
    // would then cover the machine's own `/tmp`: detach it here, and mount nothing unless that worked.
    const script = [
      'mount -o rprivate none /',
      '! grep -q " shared:" /proc/self/mountinfo',
      `(cd ${this.engineRoot} && ${mounts.join(' && ')})`,
      'exec "$@"',
    ].join(' && ');
    return ['unshare', '--mount', '--', 'sh', '-c', script, 'sh', ...argv];
  }

  /** Every run so far is over: what they left in `/tmp` is there for all that follow. */
  publish(): void {
    this.published = [...this.layers];
  }

  /**
   * What the sandbox left in `/tmp` that the published runs had not already left there:
   * the features after it would have met that in one shared `/tmp`.
   */
  async news(sandbox: string, attributesOf: AttributeReader): Promise<string[]> {
    const layer = this.layers.get(sandbox);
    if (!layer) {
      return [];
    }
    this.seen ??= this.publishedEntries(attributesOf);
    const seen = await this.seen;
    return [...(await this.entriesOf(layer, attributesOf))]
      .filter(([, identity]) => !seen.has(identity))
      .map(([path]) => path);
  }

  private async publishedEntries(attributesOf: AttributeReader): Promise<Set<string>> {
    const visible = new Map<string, string>();
    for (const [, layer] of this.published) {
      for (const [path, identity] of await this.entriesOf(layer, attributesOf)) {
        visible.set(path, identity);
      }
    }
    return new Set(visible.values());
  }

  /** Everything in one layer, as path and comparable description. */
  private async entriesOf(layer: Layer, attributesOf: AttributeReader): Promise<Map<string, string>> {
    const entries = new Map<string, string>();
    const walk = async (root: string, shown: string): Promise<void> => {
      for (const name of await readdir(root)) {
        const absolute = join(root, name);
        const path = `${shown}/${name}`;
        const stat = await lstat(absolute, { bigint: true });
        const ms = Number(stat.mtimeNs / 1_000_000n);
        const content = stat.isFile()
          ? sha256(await readFile(absolute))
          : stat.isSymbolicLink()
            ? await readlink(absolute)
            : stat.isDirectory()
              ? 'directory'
              : // Overlayfs records a deletion as a 0:0 device; anything else special is never the same twice.
                stat.isCharacterDevice() && stat.rdev === 0n
                ? 'removed'
                : `special ${stat.ino}`;
        const identity = [
          withoutRandomName(path),
          content,
          ...(content === 'removed'
            ? []
            : [
                String(stat.mode),
                `${stat.uid}:${stat.gid}`,
                // Two runs never write at the same time of day: what counts is whose probes wrote it.
                ms >= layer.startedMs - 10 ? layer.feature : String(stat.mtimeNs),
                attributesOf(absolute),
              ]),
        ];
        entries.set(path, JSON.stringify(identity));
        if (stat.isDirectory()) {
          await walk(absolute, path);
        }
      }
    };
    for (const [index, directory] of this.directories.entries()) {
      await walk(join(this.engineRoot, layer.directory, `${index}`), directory);
    }
    return entries;
  }
}

/** `mktemp` names differ in every run: `/tmp/nix-shell.aB3xY9` is compared as `/tmp/nix-shell.*`. */
function withoutRandomName(path: string): string {
  return path.replace(/([._-]|\/tmp)([A-Za-z0-9]{6,})(?=\/|$)/g, (match, prefix: string, name: string) =>
    /\d/.test(name) || (/[a-z]/.test(name) && /[A-Z]/.test(name)) ? `${prefix}*` : match,
  );
}
