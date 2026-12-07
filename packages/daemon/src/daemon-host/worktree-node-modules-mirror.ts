import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
  symlinkSync,
} from "node:fs";
import path from "node:path";

/**
 * The one implementation of "give a checkout the root store's dependencies without sharing its workspace links"
 * (dec_8B3FCCD256CAC5B0BF3CCEDE58 CH3). npm workspaces hoist every package's dependencies to the repository root
 * store, so a fresh checkout shares that store entry by entry instead of installing.
 *
 * Linking the whole store would also share its workspace links, and every workspace import would resolve to the
 * canonical checkout's source (F-81A23176). Worse, the shared directory is then writable through the link: a
 * `ln -sfn` or an install inside the checkout rewrites the canonical links in place, and deleting the checkout
 * leaves the canonical root resolving into a path that no longer exists (the 2026-10-27 incident).
 *
 * npm writes workspace links relative (`@scope/pkg -> ../../packages/pkg`), so a relative link copied verbatim
 * resolves inside the new checkout's own `packages`. Every link source must resolve within this repository; a link
 * into an ancestor runtime store is refused instead of being reused.
 *
 * Scope directories and `.bin` hold links of their own, so they are mirrored rather than linked.
 */
export function mirrorNodeModules(
  rootDir: string,
  checkoutDir: string,
  options?: { readonly skipPackages?: ReadonlySet<string> },
): void {
  mirrorStore(rootDir, checkoutDir, "node_modules", options?.skipPackages);
}

function mirrorStore(rootDir: string, checkoutDir: string, relative: string, skipPackages?: ReadonlySet<string>): void {
  const canonicalRootDir = existsSync(rootDir) ? realpathSync.native(rootDir) : path.resolve(rootDir);
  /* @gate-identity non-state/environment-io.9538dcd0559cba9f */ mkdirSync(path.join(checkoutDir, relative));
  for (const entry of readdirSync(path.join(rootDir, relative), { withFileTypes: true })) {
    const name = path.join(relative, entry.name),
      source = path.join(rootDir, name),
      packageName = path.relative("node_modules", name).split(path.sep).join("/");
    if (skipPackages?.has(packageName)) continue;
    if (entry.isDirectory() && (entry.name.startsWith("@") || entry.name === ".bin")) {
      mirrorStore(rootDir, checkoutDir, name, skipPackages);
      continue;
    }
    const link = entry.isSymbolicLink() ? readlinkSync(source) : null,
      resolvedTarget = link === null ? null : path.resolve(path.dirname(source), link),
      canonicalTarget =
        resolvedTarget !== null && existsSync(resolvedTarget) ? realpathSync.native(resolvedTarget) : resolvedTarget,
      relativeToRoot = canonicalTarget === null ? null : path.relative(canonicalRootDir, canonicalTarget),
      inRepository =
        relativeToRoot !== null &&
        relativeToRoot !== "" &&
        !relativeToRoot.startsWith("..") &&
        !path.isAbsolute(relativeToRoot),
      type = statSync(source, { throwIfNoEntry: false })?.isDirectory() ? "junction" : "file";
    if (canonicalTarget !== null && !inRepository)
      throw new Error(`Cannot mirror node_modules link outside repository root ${canonicalRootDir}: ${source}`);
    if (type === "file" && process.platform === "win32") {
      // Ordinary Windows users cannot create file symlinks. The package store is immutable
      // for the checkout lifetime, so a byte copy is the usable equivalent for .bin entries.
      /* @gate-identity non-state/environment-io.03922c1e35489b17 */ copyFileSync(
        inRepository ? resolvedTarget! : source,
        path.join(checkoutDir, name),
      );
    } else {
      const target = inRepository
        ? path.isAbsolute(link!) || (process.platform === "win32" && type === "junction")
          ? path.join(checkoutDir, relativeToRoot!)
          : link!
        : source;
      /* @gate-identity non-state/environment-io.25160125d6541765 */ symlinkSync(
        target,
        path.join(checkoutDir, name),
        type,
      );
    }
  }
}
