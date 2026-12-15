import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  cpSync,
  createWriteStream,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rm,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  copyFile,
  cp,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
  rm as rmAsync,
  stat,
  symlink,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import { consumeKnownError } from "@harness-anything/kernel/internal/error-consumption";

/** Shared physical filesystem binding for immutable-CAS hardlink cloning within packages/storage. */
export const localImmutableCloneFileSystem = {
  constants,
  copyFile,
  copyFileSync,
  cp,
  cpSync,
  link,
  linkSync,
  lstat,
  lstatSync,
  mkdir,
  mkdirSync,
  readdir,
  readdirSync,
  readlink,
  readlinkSync,
  realpath,
  realpathSync,
  rm: rmAsync,
  rmSync,
  stat,
  statSync,
  symlink,
  symlinkSync,
  unlink,
  unlinkSync,
} as const;

export type WriteFence = <T>(operation: () => T) => T;
export type SymbolicLinkMaterialization = "symbolic-link" | "pointer-file";

/** Non-elevated Windows without Developer Mode raises EPERM on symlinkSync; other errors stay fatal. */
export function isWindowsSymlinkPermissionError(error: unknown, platform: NodeJS.Platform = process.platform): boolean {
  return (
    platform === "win32" &&
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "EPERM"
  );
}

/** Attempt symlink creation, returning an explicit degradation sentinel only on Windows EPERM. */
export function tryCreateSymbolicLink(target: string, linkPath: string): "symbolic-link" | "windows-eperm" {
  try {
    /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ symlinkSync(
      target,
      linkPath,
    );
    return "symbolic-link";
  } catch (error) {
    if (!isWindowsSymlinkPermissionError(error)) throw error;
    return "windows-eperm";
  }
}

const windowsRenameDelaysMs = [10, 25, 50, 100, 200, null] as const;
const windowsRenameWaitBuffer = new Int32Array(new SharedArrayBuffer(4));

function renameStep(
  source: string,
  target: string,
): { readonly done: true } | { readonly done: false; readonly error: unknown } {
  try {
    /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ renameSync(
      source,
      target,
    );
    return { done: true };
  } catch (error) {
    return { done: false, error };
  }
}

function renameReplacingSync(source: string, target: string): void {
  for (const delayMs of windowsRenameDelaysMs) {
    const step = renameStep(source, target);
    if (step.done) return;
    const code = step.error instanceof Error ? (step.error as NodeJS.ErrnoException).code : undefined;
    if (delayMs === null || process.platform !== "win32" || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES"))
      throw step.error;
    Atomics.wait(windowsRenameWaitBuffer, 0, 0, delayMs);
  }
}

// Windows refuses fsync on a handle that was not opened for writing: FlushFileBuffers needs
// write access, so `openSync(target, "r")` followed by fsync raises EPERM and takes the whole
// write down before the bytes it was meant to make durable can be observed (#1586, measured on
// Windows 11 / Node 24). Two consequences, and they differ:
//
//   - A file can always be flushed -- open it "r+" and every platform agrees. No branch needed.
//   - A directory has no writable handle on Windows at all. Windows makes the rename durable on
//     its own, so skipping the flush there is not a weaker guarantee, and the branch is real.
//
// Every durable write in this package goes through here. The rule was previously restated in
// six modules and had drifted in three of them, so it is stated once instead.
export function syncDirectory(directory: string): void {
  if (process.platform === "win32") return;
  const descriptor =
    /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ openSync(directory, "r");
  try {
    /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ fsyncSync(descriptor);
  } finally {
    /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ closeSync(descriptor);
  }
}

export function syncFile(file: string): void {
  const descriptor =
    /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ openSync(file, "r+");
  try {
    /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ fsyncSync(descriptor);
  } finally {
    /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ closeSync(descriptor);
  }
}

export function linkFileDurablyReplacing(source: string, destination: string): void {
  const directory = path.dirname(destination),
    temp = `${destination}.${randomUUID()}.tmp`;
  let linked = false;
  try {
    /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ linkSync(source, temp);
    linked = true;
    renameReplacingSync(temp, destination);
    syncDirectory(directory);
  } catch (error) {
    if (linked) removeFileDurably(temp);
    throw error;
  }
}

export async function copyFileWithParent(source: string, destination: string): Promise<void> {
  await /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ mkdir(
    path.dirname(destination),
    { recursive: true },
  );
  await /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ copyFile(
    source,
    destination,
  );
}

export function writeFileDurably(file: string, body: string | Uint8Array, mode?: number, withFence?: WriteFence): void {
  writeFileDurablyFrom(
    file,
    {
      write: (descriptor) =>
        /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ writeFileSync(
          descriptor,
          body,
        ),
    },
    mode,
    withFence,
  );
}

/** Publish a link with an atomic rename, flushing its directory entry without opening the referent. */
export function writeSymbolicLinkDurably(
  file: string,
  target: string,
  withFence?: WriteFence,
): SymbolicLinkMaterialization {
  return writeFileDurablyFrom(file, { symbolicLink: target }, undefined, withFence) ?? "symbolic-link";
}

/**
 * Streams chunks into a sibling temp file, fsyncs, and atomically renames into `file`.
 * If `chunks` throws (e.g. SHA-256 or byte-length mismatch), the temp file is removed
 * and `file` is never created or modified.
 */
export async function writeFileDurablyStream(
  file: string,
  chunks: AsyncIterable<Uint8Array>,
  mode?: number,
): Promise<void> {
  const directory = path.dirname(file);
  await /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ mkdir(directory, {
    recursive: true,
  });
  const temp = `${file}.${randomUUID()}.tmp`;
  let committed = false;
  try {
    const out =
      /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ createWriteStream(
        temp,
        { flags: "wx", mode: mode ?? 0o600 },
      );
    await pipeline(Readable.from(chunks), out);
    syncFile(temp);
    renameReplacingSync(temp, file);
    syncDirectory(directory);
    committed = true;
  } finally {
    if (!committed) {
      await /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ rmAsync(temp, {
        force: true,
      }).catch(consumeKnownError);
    }
  }
}

const DURABLE_TEMP_FILE_PATTERN =
  /(?:^|[/\\])[^/\\]+(?:\.\d+)?\.[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\.tmp$/u;

/** Match atomic staging files written by this module (`<file>.<uuid>.tmp` and `<file>.<pid>.<uuid>.tmp`). */
export function isDurableTempFilePath(filePath: string): boolean {
  return DURABLE_TEMP_FILE_PATTERN.test(filePath);
}

/**
 * Async sibling of {@link writeFileDurably}. The body is flushed with `FileHandle.sync`
 * before the rename, so a hello or chunk path does not call `fsyncSync` on the main thread.
 * Directory fsync stays on the synchronous helper: Windows has no writable directory handle,
 * and this helper is for transport telemetry and staging bytes rather than the L1 ledger.
 */
function durableTempPath(file: string): string {
  return `${file}.${process.pid}.${randomUUID()}.tmp`;
}

export async function writeFileDurablyAsync(file: string, body: string | Uint8Array, mode?: number): Promise<void> {
  const directory = path.dirname(file);
  await /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ mkdir(directory, {
    recursive: true,
  });
  const temp = durableTempPath(file);
  const handle = await /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ open(
    temp,
    "wx",
    mode ?? 0o600,
  );
  try {
    const stageBody = handle.writeFile.bind(handle);
    await stageBody(body);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    renameReplacingSync(temp, file);
  } catch (error) {
    await /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ rmAsync(temp, {
      force: true,
    }).then(
      () => undefined,
      () => undefined,
    );
    throw error;
  }
}

/** Publish incrementally-produced bytes with the same atomic replacement as a complete body. */
export function writeFileDurablyFrom(
  file: string,
  writer: { readonly write: (descriptor: number) => void } | { readonly symbolicLink: string },
  mode?: number,
  withFence?: WriteFence,
): SymbolicLinkMaterialization | void {
  const directory = path.dirname(file);
  /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ mkdirSync(directory, {
    recursive: true,
  });
  const temp = durableTempPath(file);
  let created = false;
  // The temp name carries this process's pid, so no second party will ever reclaim it.
  // A throw between the open and the rename therefore has to take its own leftover with it,
  // or the file outlives the process that owned it (F-FAED015B measured one such orphan
  // surviving 7h46m under a fleet edge .staging/ after its writer was killed).
  try {
    if ("symbolicLink" in writer) {
      if (tryCreateSymbolicLink(writer.symbolicLink, temp) === "windows-eperm") {
        writeFileDurably(file, writer.symbolicLink, mode, withFence);
        return "pointer-file";
      }
      created = true;
    } else {
      const descriptor =
        mode === undefined
          ? /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ openSync(
              temp,
              "wx",
            )
          : /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ openSync(
              temp,
              "wx",
              mode,
            );
      created = true;
      try {
        writer.write(descriptor);
        /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ fsyncSync(
          descriptor,
        );
      } finally {
        /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ closeSync(
          descriptor,
        );
      }
    }
    // Byte preparation and flush may be slow; ownership must hold only for publication.
    const publish = () => renameReplacingSync(temp, file);
    if (withFence) withFence(publish);
    else publish();
  } catch (error) {
    if (created)
      /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ rmSync(temp, {
        force: true,
      });
    throw error;
  }
  syncDirectory(directory);
  return "symbolicLink" in writer ? "symbolic-link" : undefined;
}

// Positioned read for replay comparison: both fleet upload paths retry one
// chunk against a durable prefix that can be far larger than the contested
// window. A short read returns the shorter buffer so callers can reject it by
// comparison. This is the only read-only file handle outside the flush ports
// above (#1586: one implementation per capability).
export function readFileWindow(file: string, offset: number, length: number): Buffer {
  const descriptor =
    /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ openSync(file, "r");
  try {
    const window = Buffer.alloc(length);
    const read = readSync(descriptor, window, 0, length, offset);
    return read === length ? window : window.subarray(0, read);
  } finally {
    /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ closeSync(descriptor);
  }
}

/** Run a bounded synchronous reader while the shared file port owns the read-only handle. */
export function withReadOnlyFile<Value>(file: string, read: (descriptor: number) => Value): Value {
  const descriptor =
    /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ openSync(file, "r");
  try {
    return read(descriptor);
  } finally {
    /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ closeSync(descriptor);
  }
}

/** Persistent read-only handle for repeated positioned reads without reopening the descriptor. */
export function openReadOnlyFileHandle(file: string) {
  const descriptor =
    /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ openSync(file, "r");
  let closed = false;
  return {
    size: (): number => fstatSync(descriptor).size,
    read: (offset: number, length: number): Buffer => {
      const window = Buffer.allocUnsafe(length);
      let total = 0;
      while (total < length) {
        const read = readSync(descriptor, window, total, length - total, offset + total);
        if (read === 0) break;
        total += read;
      }
      return total === length ? window : window.subarray(0, total);
    },
    close: (): void => {
      if (closed) return;
      closed = true;
      /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ closeSync(descriptor);
    },
  };
}

/** Incremental file writer: buffers to a sibling temp file, optionally fsyncs, and atomically renames on commit. */
export function openDurableFileWriter(file: string, mode = 0o600, durable = true) {
  const directory = path.dirname(file);
  /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ mkdirSync(directory, {
    recursive: true,
  });
  const temp = `${file}.${randomUUID()}.tmp`,
    descriptor = /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ openSync(
      temp,
      "wx",
      mode,
    );
  let closed = false,
    committed = false,
    bytesWritten = 0;
  const close = () => {
    if (closed) return;
    closed = true;
    /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ closeSync(descriptor);
  };
  return {
    get offset(): number {
      return bytesWritten;
    },
    emit(chunk: string | Uint8Array): number {
      const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      let written = 0;
      while (written < bytes.byteLength)
        written += /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ writeSync(
          descriptor,
          bytes,
          written,
          bytes.byteLength - written,
        );
      bytesWritten += bytes.byteLength;
      return bytes.byteLength;
    },
    commit(): void {
      if (committed) return;
      try {
        if (durable)
          /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ fsyncSync(
            descriptor,
          );
      } finally {
        close();
      }
      renameReplacingSync(temp, file);
      if (durable) syncDirectory(directory);
      committed = true;
    },
    abort(): void {
      if (committed) return;
      try {
        close();
      } finally {
        removeFileDurably(temp);
      }
    },
  };
}

/** Delete one private object and durably publish the directory entry change. */
export function removeFileDurably(file: string, withFence?: WriteFence, syncParent = true): void {
  const remove = () =>
    /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ rmSync(file, {
      force: true,
    });
  if (withFence) withFence(remove);
  else remove();
  if (syncParent) syncDirectory(path.dirname(file));
}

/** Delete one private directory tree and durably publish the parent directory entry change. */
export function removeDirectoryDurably(directory: string): void {
  /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ rmSync(directory, {
    recursive: true,
    force: true,
  });
  syncDirectory(path.dirname(directory));
}

/** Private replay scratch: never published, removed on close and discarded on interrupted sessions. */
export function openTemporaryFile(file: string) {
  /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ mkdirSync(
    path.dirname(file),
    { recursive: true },
  );
  const descriptor =
    /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ openSync(file, "wx+");
  return {
    write: (bytes: Buffer): void => {
      let offset = 0;
      while (offset < bytes.length)
        offset += /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ writeSync(
          descriptor,
          bytes,
          offset,
        );
    },
    read: (bytes: Buffer, offset: number): number => readSync(descriptor, bytes, 0, bytes.length, offset),
    close: (): void => {
      try {
        /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ closeSync(
          descriptor,
        );
      } finally {
        /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ rmSync(file, {
          force: true,
        });
      }
    },
  };
}

/** Private, expiring auxiliary files for a sorted date-window read. The data consists
 * exclusively of fixed-width revision keys and is never used as canonical evidence. */
const auditScratchTtlMs = 30 * 60_000;

export function openAuditRevisionScratch(file: string) {
  const pending = `${file}.pending`;
  const descriptor =
    /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ openSync(
      pending,
      "wx",
      0o600,
    );
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ closeSync(descriptor);
  };
  const write = (buffer: Buffer) => {
    let offset = 0;
    while (offset < buffer.length)
      offset += /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ writeSync(
        descriptor,
        buffer,
        offset,
      );
  };
  return {
    write,
    seal(footer: Buffer) {
      write(footer);
      close();
      renameReplacingSync(pending, file);
      // The timer owns only this export's immutable file and never holds the worker open.
      setTimeout(() => {
        /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ rm(
          file,
          {
            force: true,
          },
          (error) => {
            if (error) process.emitWarning(error);
          },
        );
      }, auditScratchTtlMs).unref();
    },
    abort() {
      try {
        close();
      } finally {
        /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ rmSync(pending, {
          force: true,
        });
      }
    },
  };
}

export function readAuditRevisionScratch<Value>(
  file: string,
  readPage: (readWords: (buffer: Buffer, index: number) => void, count: number) => Value,
): Value | "missing" {
  let descriptor: number;
  try {
    descriptor = /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ openSync(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.size < 8 || stat.size % 8 !== 0 || Date.now() - stat.mtimeMs >= auditScratchTtlMs)
      return "missing";
    return readPage((buffer, index) => {
      let offset = 0;
      while (offset < buffer.length) {
        const read = readSync(descriptor, buffer, offset, buffer.length - offset, index * 8 + offset);
        if (read === 0) throw new Error("Audit revision scratch ended mid-page");
        offset += read;
      }
    }, stat.size / 8);
  } finally {
    /* @gate-identity state-store/document.source.storage.src.durable-file.filesystem-store */ closeSync(descriptor);
  }
}
