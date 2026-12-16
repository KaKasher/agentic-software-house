import { constants, createReadStream } from 'node:fs';
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export function worktreeTools(cwd, { createEditTool, createLsTool, createReadTool, createWriteTool }, readPageLines, ownedFiles = []) {
  // Check path components individually. A missing suffix is valid for a new file,
  // while an existing symlink (including a dangling one) must never be followed.
  async function inspectPath(path) {
    const absolute = resolve(cwd, path);
    const fromRoot = relative(cwd, absolute);
    const parts = fromRoot ? fromRoot.split(sep) : [];
    if (isAbsolute(fromRoot) || parts[0] === '..' || parts.some((part) => part.toLowerCase() === '.git')) {
      throw new Error(`Path is outside the allowed worktree: ${path}`);
    }
    let current = cwd;
    let stats = await lstat(current);
    for (const part of parts) {
      current = join(current, part);
      try {
        stats = await lstat(current);
      } catch (error) {
        if (error.code === 'ENOENT') return { absolute };
        throw error;
      }
      if (!stats.isDirectory() && (!stats.isFile() || stats.nlink !== 1)) {
        throw new Error(`Path must use regular files and directories in the worktree: ${path}`);
      }
    }
    return { absolute, stats };
  }

  function scope(tool, { defaultPath, defaultLimit, requireExistingFile = true } = {}) {
    return {
      ...tool,
      ...(defaultLimit ? { description: `${tool.description} By default, read at most ${defaultLimit} lines per call.` } : {}),
      async execute(id, args, ...rest) {
        const path = args?.path ?? defaultPath;
        if (typeof path !== 'string' || !path || path.includes('\0')) {
          throw new Error('A valid worktree path is required');
        }
        const { absolute, stats } = await inspectPath(path);
        if (requireExistingFile && !stats?.isFile()) {
          throw new Error(`File not found in the worktree: ${path}`);
        }
        const scopedArgs = { ...args, path: absolute };
        if (defaultLimit && scopedArgs.limit == null) scopedArgs.limit = defaultLimit;
        return tool.execute(id, scopedArgs, ...rest);
      },
    };
  }

  // Recheck the SDK's resolved path at the filesystem boundary, including its
  // alternate read spellings. O_NOFOLLOW also covers replacement of a final component.
  async function checkedPath(path) {
    return (await inspectPath(path)).absolute;
  }

  const readOperations = {
    access: checkedPath,
    async readFile(path) {
      return readFile(await checkedPath(path), { flag: constants.O_RDONLY | constants.O_NOFOLLOW });
    },
  };

  async function writeText(path, content) {
    const flag = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW;
    const absolute = await checkedPath(path);
    if (ownedFiles.length && !ownedFiles.includes(relative(cwd, absolute))) {
      throw new Error(`Outside your assignment. Only edit ${ownedFiles.join(', ')}.`);
    }
    await writeFile(absolute, content, { flag });
  }

  return [
    scope(
      createLsTool(cwd, {
        operations: {
          async exists(path) {
            return Boolean((await inspectPath(path)).stats);
          },
          async stat(path) {
            return (await inspectPath(path)).stats;
          },
          async readdir(path) {
            const entries = await readdir(await checkedPath(path), { withFileTypes: true });
            return entries
              .filter((entry) => entry.name.toLowerCase() !== '.git' && (entry.isDirectory() || entry.isFile()))
              .map((entry) => entry.name);
          },
        },
      }),
      { defaultPath: '.', requireExistingFile: false },
    ),
    scope(
      createReadTool(cwd, {
        operations: {
          ...readOperations,
          async *createReadStream(path, { signal }) {
            const flags = constants.O_RDONLY | constants.O_NOFOLLOW;
            yield* createReadStream(await checkedPath(path), { flags, signal });
          },
        },
      }),
      { defaultLimit: readPageLines },
    ),
    scope(
      createEditTool(cwd, { operations: { ...readOperations, writeFile: writeText } }),
      { requireExistingFile: true },
    ),
    scope(
      createWriteTool(cwd, {
        operations: {
          async mkdir(path) {
            await mkdir(await checkedPath(path), { recursive: true });
          },
          writeFile: writeText,
        },
      }),
      { requireExistingFile: false },
    ),
  ];
}
