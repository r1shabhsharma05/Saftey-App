import { pathToFileURL } from 'node:url';

/** Import a compiled module from an absolute temp path on Windows or POSIX. */
export function loadCompiledModule(path) {
  return import(pathToFileURL(path).href);
}

