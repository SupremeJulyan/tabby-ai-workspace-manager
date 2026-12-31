import { posix } from 'node:path';
import { object } from './operations';
import type { ForwardingBackend } from './forwarding-server';

export const isHomePath = (value: unknown): value is string =>
  typeof value === 'string' && (value === '~' || value.startsWith('~/'));

/** Resolve HOME on the selected host, once per request and only when needed. */
export function remoteHomePaths(backend: ForwardingBackend, signal: AbortSignal) {
  let pending: Promise<string> | undefined;
  const enabled = posix.isAbsolute(backend.workspace.root) && !backend.terminalOnly?.();
  const home = () => pending ??= (async () => {
    const lookupSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    const result = object(await backend.run('printf %s "$HOME"', lookupSignal, {maxBytes:4096}));
    lookupSignal.throwIfAborted();
    if (result.exitCode !== 0 || typeof result.stdout !== 'string' || !posix.isAbsolute(result.stdout) || /[\x00-\x1f\x7f]/.test(result.stdout)) {
      throw new Error('Cannot determine remote HOME; pass an absolute remote path');
    }
    return result.stdout;
  })();
  return {
    async fields(args: Record<string, unknown>, keys: readonly string[]) {
      if (!enabled || !keys.some(key => isHomePath(args[key]))) return args;
      const directory = await home();
      const expanded = {...args};
      for (const key of keys) {
        const value = args[key];
        if (isHomePath(value)) expanded[key] = directory.replace(/\/$/, '') + (value === '~' ? '/' : value.slice(1));
      }
      return expanded;
    },
    async command(command: string) {
      // Only rewrite plain shell words in simple commands. Do not interpret
      // quoting, variables, globs, comments, or nested shell syntax here.
      if (!enabled || !backend.validateCommand || !/^[A-Za-z0-9_./~%:+,= \t;&>-]+$/.test(command)
          || /(?:^|[^&])&(?!&)|(^|[^ \t>])>|>(?![ \t>])/.test(command)) return command;
      const pattern = /(^|[ \t;])~(?:\/[A-Za-z0-9_./%:+,=-]*)?(?=$|[ \t;])/g;
      if (!command.match(pattern)) return command;
      const directory = await home();
      if (!/^\/[A-Za-z0-9_./%:+,=-]*$/.test(directory) || directory.split('/').includes('..')) return command;
      return command.replace(pattern, (word, prefix: string) => {
        const suffix = word.slice(prefix.length + 1);
        if (suffix.split('/').includes('..')) return word;
        return prefix + (directory.replace(/\/$/, '') + suffix || '/');
      });
    },
  };
}
