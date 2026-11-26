import * as fs from "node:fs";
import type { TestContext } from "vitest";
import { vi } from "vitest";

// Junctions retain lstat/Dirent symlink semantics without Windows symlink privileges.
export const directorySymlinkType = process.platform === "win32" ? "junction" : "dir";

/** Only real file-symlink integration tests may skip for missing Windows privileges. */
export function createFileSymlink(target: string, link: string, context: TestContext): void {
  try {
    fs.symlinkSync(target, link, "file");
  } catch (error) {
    if (process.platform === "win32" && error instanceof Error && "code" in error && error.code === "EPERM") {
      context.skip("Windows denied file symlink creation (EPERM); the corresponding mocked-boundary rejection test still runs");
    }
    throw error;
  }
}

/** Model one file symlink at the fs boundary; never create a regular-file stand-in. */
export function mockFileSymlink(target: string, link: string) {
  const { existsSync, lstatSync, readFileSync } = fs;
  const linkStat = lstatSync(target);
  linkStat.isSymbolicLink = () => true;
  linkStat.isFile = () => false;

  vi.spyOn(fs, "existsSync").mockImplementation(path => path === link || existsSync(path));
  const lstat = vi.spyOn(fs, "lstatSync").mockImplementation((path, options) => path === link ? linkStat : lstatSync(path, options));
  // If a guard regresses, reading the virtual link reveals the target and fails the test.
  const readFile = vi.spyOn(fs, "readFileSync").mockImplementation((path, options) => readFileSync(path === link ? target : path, options));
  return { lstat, readFile };
}
