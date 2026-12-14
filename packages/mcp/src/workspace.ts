import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * The workspace is the only part of the filesystem the MCP server touches.
 *
 *   <root>/projects/<name>   deck-designer projects (a deck.yaml at the top)
 *   <root>/repos/<name>      code and other repositories, read-write
 *   <root>/archive/<name>    originals kept for reference, read-only
 *
 * Every path a tool receives is relative to <root>. Paths are resolved through
 * symlinks before the containment check, so a link cannot lead outside.
 */
export const AREAS = ['projects', 'repos', 'archive'] as const;
export type Area = (typeof AREAS)[number];

export class WorkspaceError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

export interface Entry {
  name: string;
  area: Area;
  path: string;
  kind: 'deck' | 'repo' | 'dir';
  git: boolean;
}

export class Workspace {
  constructor(readonly root: string) {}

  /** Resolves a workspace-relative path, refusing anything outside the root. */
  async resolve(relative: string, opts: { write?: boolean; mustExist?: boolean } = {}): Promise<string> {
    const cleaned = relative.replace(/^\/+/, '').trim();
    if (cleaned === '' && opts.write) throw new WorkspaceError('Refusing to write the workspace root.', 'path/root');
    const absolute = path.resolve(this.root, cleaned);
    const real = await this.realpathAllowingMissing(absolute);
    const rootReal = await fs.realpath(this.root);
    if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
      throw new WorkspaceError(`Path escapes the workspace: ${relative}`, 'path/escape');
    }
    const parts = path.relative(rootReal, real).split(path.sep);
    if (opts.write) {
      if (parts[0] === 'archive') throw new WorkspaceError('archive/ is read-only.', 'path/read-only');
      if (parts.includes('.git')) throw new WorkspaceError('Writing inside .git is not allowed; use the git tools.', 'path/git');
      if (parts.length < 3) {
        throw new WorkspaceError('Write inside a project or repo, e.g. projects/<name>/...', 'path/shallow');
      }
    }
    if (opts.mustExist) {
      try {
        await fs.access(real);
      } catch {
        throw new WorkspaceError(`Not found: ${relative}`, 'path/not-found');
      }
    }
    return real;
  }

  relative(absolute: string): string {
    return path.relative(this.root, absolute).split(path.sep).join('/');
  }

  private async realpathAllowingMissing(absolute: string): Promise<string> {
    // Walk up to the nearest existing ancestor, realpath it, re-append the rest.
    let current = absolute;
    const tail: string[] = [];
    for (;;) {
      try {
        const real = await fs.realpath(current);
        return path.join(real, ...tail.reverse());
      } catch {
        const parent = path.dirname(current);
        if (parent === current) return absolute;
        tail.push(path.basename(current));
        current = parent;
      }
    }
  }

  async entries(): Promise<Entry[]> {
    const out: Entry[] = [];
    for (const area of AREAS) {
      const dir = path.join(this.root, area);
      let names: string[] = [];
      try {
        names = (await fs.readdir(dir, { withFileTypes: true }))
          .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
          .map((d) => d.name)
          .sort();
      } catch {
        continue;
      }
      for (const name of names) {
        const full = path.join(dir, name);
        const isDeck = await exists(path.join(full, 'deck.yaml')) || (await exists(path.join(full, 'deck.yml')));
        out.push({
          name,
          area,
          path: `${area}/${name}`,
          kind: isDeck ? 'deck' : area === 'repos' ? 'repo' : 'dir',
          git: await exists(path.join(full, '.git')),
        });
      }
    }
    return out;
  }

  /** Accepts "never-trust-a-chicken", "projects/never-trust-a-chicken" or a deeper path inside it. */
  async project(ref: string): Promise<string> {
    const candidates = ref.includes('/') ? [ref] : AREAS.map((a) => `${a}/${ref}`);
    for (const candidate of candidates) {
      const abs = await this.resolve(candidate);
      if ((await exists(path.join(abs, 'deck.yaml'))) || (await exists(path.join(abs, 'deck.yml')))) return abs;
    }
    throw new WorkspaceError(
      `No deck-designer project called "${ref}". Use list_projects to see what exists.`,
      'project/not-found',
    );
  }

  /** The top-level directory (area/name) that contains a path; git tools operate there. */
  async owner(ref: string): Promise<string> {
    const candidates = ref.includes('/') ? [ref] : AREAS.map((a) => `${a}/${ref}`);
    for (const candidate of candidates) {
      const abs = await this.resolve(candidate);
      const parts = this.relative(abs).split('/');
      if (parts.length >= 2 && (await exists(path.join(this.root, parts[0]!, parts[1]!)))) {
        return path.join(this.root, parts[0]!, parts[1]!);
      }
    }
    throw new WorkspaceError(`No project or repo called "${ref}".`, 'project/not-found');
  }
}

export async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}
