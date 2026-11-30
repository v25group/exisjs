// One spelling per file. On Windows a drive letter or folder can be spelled
// two ways (`z:\app` and `Z:\app`, as VS Code terminals start) and Node's
// ESM cache keys on the URL, so the same module loaded under both spellings
// is two modules: the app's registerDatabase() and the framework's
// DatabaseManager would not be the same instance.
import fs from 'node:fs'

/** The real on-disk spelling of a path; the input when it cannot be resolved */
export function canonicalPath(file: string): string {
  try {
    return fs.realpathSync.native(file)
  } catch {
    return file
  }
}

/** Moves the process to the real spelling of its working directory */
export function canonicalizeCwd(): string {
  const cwd = process.cwd()
  const real = canonicalPath(cwd)
  if (real !== cwd) {
    try {
      process.chdir(real)
    } catch {
      // keep the spelling the shell gave
    }
  }
  return process.cwd()
}
