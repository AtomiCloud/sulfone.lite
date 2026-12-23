import { dlopen, FFIType, ptr } from 'bun:ffi';

/**
 * Extended attributes (ACLs and capabilities are stored as such too). No runtime API
 * reads them, so this asks libc; Linux only.
 */
export type AttributeReader = (path: string) => string;

/** What overlayfs notes down for itself on a private `/tmp`: no command ever set it. */
const OVERLAY_NOTES = /^(trusted|user)\.overlay\.(origin|impure|opaque|uuid|nlink)$/;
const BUFFER_BYTES = 64 * 1024;

/** Reads a path's attributes as one comparable string, `''` for none; undefined where that is not possible. */
export function attributeReader(): AttributeReader | undefined {
  if (process.platform !== 'linux') {
    return undefined;
  }
  let libc;
  try {
    libc = dlopen('libc.so.6', {
      llistxattr: { args: [FFIType.cstring, FFIType.ptr, FFIType.u64], returns: FFIType.i64 },
      lgetxattr: { args: [FFIType.cstring, FFIType.cstring, FFIType.ptr, FFIType.u64], returns: FFIType.i64 },
    });
  } catch {
    return undefined;
  }
  const { llistxattr, lgetxattr } = libc.symbols;
  const buffer = Buffer.alloc(BUFFER_BYTES);
  return path => {
    const file = Buffer.from(`${path}\0`);
    const length = Number(llistxattr(file, ptr(buffer), BUFFER_BYTES));
    if (length === 0) {
      return '';
    }
    if (length < 0) {
      // Unsupported by the file system, gone, or too long. Never equal to `''`, so never taken for "none"
      // on one side only.
      return 'unreadable';
    }
    const names = buffer.toString('utf8', 0, length).split('\0').filter(Boolean).sort();
    return names
      .filter(name => !OVERLAY_NOTES.test(name))
      .map(name => {
        const size = Number(lgetxattr(file, Buffer.from(`${name}\0`), ptr(buffer), BUFFER_BYTES));
        return `${name}=${size < 0 ? 'unreadable' : buffer.toString('base64', 0, size)}`;
      })
      .join('\n');
  };
}
