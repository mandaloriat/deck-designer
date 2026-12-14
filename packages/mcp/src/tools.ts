import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  Reporter,
  atlasCommand,
  buildCommand,
  cardsCommand,
  doctorCommand,
  exportCommand,
  initCommand,
  printPlanCommand,
  validateCommand,
  type CommandResult,
} from '@deck-designer/cli';
import { Workspace, WorkspaceError, exists } from './workspace.js';

const run = promisify(execFile);

const TEXT_LIMIT = 256 * 1024;
const IMAGE_LIMIT = 4 * 1024 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.venv', '__pycache__']);
const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const quiet = () => new Reporter({ json: true, quiet: true, color: false });

/** Selection flags shared by every deck command, mirroring the CLI. */
const selection = {
  project: z.string().describe('Project name (e.g. "never-trust-a-chicken") or workspace path (e.g. "projects/guizzo").'),
  type: z.array(z.string()).optional().describe('Restrict to these component type ids.'),
  id: z.array(z.string()).optional().describe('Restrict to these component ids.'),
  where: z.array(z.string()).optional().describe('field=value filters, all must match.'),
  limit: z.number().int().positive().optional().describe('Take at most this many components.'),
};

export interface ToolOptions {
  /** Returns a time-limited download URL for a workspace file, when the HTTP server can serve one. */
  shareLink?: (absolute: string, hours: number) => string;
}

export function registerTools(server: McpServer, ws: Workspace, options: ToolOptions = {}): void {
  const text = (value: unknown): CallToolResult => ({
    content: [{ type: 'text', text: typeof value === 'string' ? value : relativise(ws, JSON.stringify(value, null, 2)) }],
  });

  const guard =
    <A>(fn: (args: A) => Promise<CallToolResult>) =>
    async (args: A): Promise<CallToolResult> => {
      try {
        return await fn(args);
      } catch (error) {
        const code = error instanceof WorkspaceError ? error.code : 'error';
        const message = error instanceof Error ? error.message : String(error);
        return { isError: true, content: [{ type: 'text', text: relativise(ws, `[${code}] ${message}`) }] };
      }
    };

  const envelope = (command: string, result: CommandResult): CallToolResult => {
    const diagnostics = result.diagnostics ?? [];
    const failed = diagnostics.some((d) => d.severity === 'error') || (result.exitCode ?? 0) !== 0;
    return {
      ...(failed ? { isError: true } : {}),
      content: [
        {
          type: 'text',
          text: relativise(ws, JSON.stringify({ ok: !failed, command, data: result.data ?? null, diagnostics }, null, 2)),
        },
      ],
    };
  };

  const sel = async (args: { project: string; type?: string[]; id?: string[]; where?: string[]; limit?: number }) => ({
    project: await ws.project(args.project),
    ...(args.type ? { type: args.type } : {}),
    ...(args.id ? { id: args.id } : {}),
    ...(args.where ? { where: args.where } : {}),
    ...(args.limit ? { limit: args.limit } : {}),
  });

  // ---------------------------------------------------------------- workspace

  server.registerTool(
    'list_projects',
    {
      title: 'List projects',
      description:
        'Lists everything in the workspace: deck-designer projects (projects/), code repos (repos/) and read-only originals (archive/). Start here.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    guard(async () => text(await ws.entries())),
  );

  server.registerTool(
    'list_files',
    {
      title: 'List files',
      description:
        'Lists files under a workspace path. Skips .git, node_modules and dist unless the path points inside them.',
      inputSchema: {
        path: z.string().describe('Workspace-relative directory, e.g. "projects/guizzo/templates".'),
        recursive: z.boolean().optional().default(false),
        max: z.number().int().positive().optional().default(500),
      },
      annotations: { readOnlyHint: true },
    },
    guard(async ({ path: rel, recursive, max }) => {
      const root = await ws.resolve(rel, { mustExist: true });
      const out: string[] = [];
      await walk(root, recursive, max, async (file, stat) => {
        out.push(`${ws.relative(file)}${stat.isDirectory() ? '/' : `  ${stat.size}`}`);
      });
      return text(out.join('\n') + (out.length >= max ? `\n... truncated at ${max}` : ''));
    }),
  );

  server.registerTool(
    'read_file',
    {
      title: 'Read a text file',
      description: 'Reads a text file. Use offset/limit (in lines) for long files. For images use view_image.',
      inputSchema: {
        path: z.string(),
        offset: z.number().int().min(0).optional(),
        limit: z.number().int().positive().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    guard(async ({ path: rel, offset, limit }) => {
      const file = await ws.resolve(rel, { mustExist: true });
      const stat = await fs.stat(file);
      if (stat.isDirectory()) throw new WorkspaceError(`${rel} is a directory; use list_files.`, 'path/is-dir');
      const buffer = await fs.readFile(file);
      if (buffer.subarray(0, 8000).includes(0)) {
        throw new WorkspaceError(`${rel} looks binary (${stat.size} bytes). Use view_image for images.`, 'file/binary');
      }
      let content = buffer.toString('utf8');
      if (offset !== undefined || limit !== undefined) {
        const lines = content.split('\n');
        const start = offset ?? 0;
        content = lines
          .slice(start, limit ? start + limit : undefined)
          .map((line, i) => `${String(start + i + 1).padStart(5)}\t${line}`)
          .join('\n');
      }
      if (content.length > TEXT_LIMIT) {
        content = `${content.slice(0, TEXT_LIMIT)}\n... truncated (${content.length} chars); use offset/limit`;
      }
      return text(content);
    }),
  );

  server.registerTool(
    'write_file',
    {
      title: 'Write a file',
      description:
        'Creates or overwrites a text file inside a project or repo. Parent directories are created. archive/ is read-only.',
      inputSchema: { path: z.string(), content: z.string() },
      annotations: { destructiveHint: true },
    },
    guard(async ({ path: rel, content }) => {
      const file = await ws.resolve(rel, { write: true });
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, content);
      return text(`Wrote ${ws.relative(file)} (${Buffer.byteLength(content)} bytes)`);
    }),
  );

  server.registerTool(
    'edit_file',
    {
      title: 'Edit a file',
      description:
        'Replaces one exact occurrence of old_string with new_string. Fails if old_string is missing or not unique, unless replace_all is set.',
      inputSchema: {
        path: z.string(),
        old_string: z.string().min(1),
        new_string: z.string(),
        replace_all: z.boolean().optional().default(false),
      },
      annotations: { destructiveHint: true },
    },
    guard(async ({ path: rel, old_string, new_string, replace_all }) => {
      const file = await ws.resolve(rel, { write: true, mustExist: true });
      const content = await fs.readFile(file, 'utf8');
      const count = content.split(old_string).length - 1;
      if (count === 0) throw new WorkspaceError('old_string not found.', 'edit/not-found');
      if (count > 1 && !replace_all) {
        throw new WorkspaceError(`old_string occurs ${count} times; widen it or set replace_all.`, 'edit/ambiguous');
      }
      const next = replace_all ? content.split(old_string).join(new_string) : content.replace(old_string, () => new_string);
      await fs.writeFile(file, next);
      return text(`Edited ${ws.relative(file)} (${replace_all ? count : 1} replacement(s))`);
    }),
  );

  server.registerTool(
    'move_path',
    {
      title: 'Move or rename',
      description: 'Moves or renames a file or directory inside the workspace.',
      inputSchema: { from: z.string(), to: z.string() },
      annotations: { destructiveHint: true },
    },
    guard(async ({ from, to }) => {
      const src = await ws.resolve(from, { write: true, mustExist: true });
      const dst = await ws.resolve(to, { write: true });
      if (await exists(dst)) throw new WorkspaceError(`${to} already exists.`, 'path/exists');
      await fs.mkdir(path.dirname(dst), { recursive: true });
      await fs.rename(src, dst);
      return text(`Moved ${ws.relative(src)} -> ${ws.relative(dst)}`);
    }),
  );

  server.registerTool(
    'delete_path',
    {
      title: 'Delete',
      description:
        'Deletes a file, or a directory when recursive is true. Projects are git repos: commit first so the deletion can be undone.',
      inputSchema: { path: z.string(), recursive: z.boolean().optional().default(false) },
      annotations: { destructiveHint: true },
    },
    guard(async ({ path: rel, recursive }) => {
      const target = await ws.resolve(rel, { write: true, mustExist: true });
      await fs.rm(target, { recursive });
      return text(`Deleted ${ws.relative(target)}`);
    }),
  );

  server.registerTool(
    'search',
    {
      title: 'Search file contents',
      description: 'Case-insensitive regular-expression search over text files under a path.',
      inputSchema: {
        pattern: z.string(),
        path: z.string().optional().default(''),
        glob: z.string().optional().describe('Filename suffix filter, e.g. ".liquid" or ".csv".'),
        max: z.number().int().positive().optional().default(200),
      },
      annotations: { readOnlyHint: true },
    },
    guard(async ({ pattern, path: rel, glob, max }) => {
      const root = await ws.resolve(rel, { mustExist: true });
      const re = new RegExp(pattern, 'i');
      const hits: string[] = [];
      await walk(root, true, 20000, async (file, stat) => {
        if (hits.length >= max || stat.isDirectory() || stat.size > 2_000_000) return;
        if (glob && !file.endsWith(glob)) return;
        const buffer = await fs.readFile(file);
        if (buffer.subarray(0, 8000).includes(0)) return;
        buffer
          .toString('utf8')
          .split('\n')
          .forEach((line, i) => {
            if (hits.length < max && re.test(line)) hits.push(`${ws.relative(file)}:${i + 1}: ${line.slice(0, 300)}`);
          });
      });
      return text(hits.length ? hits.join('\n') : 'No matches.');
    }),
  );

  server.registerTool(
    'view_image',
    {
      title: 'View an image',
      description: 'Returns an image file (PNG, JPEG, WebP, GIF) so it can be looked at. SVG is returned as text.',
      inputSchema: { path: z.string() },
      annotations: { readOnlyHint: true },
    },
    guard(async ({ path: rel }) => {
      const file = await ws.resolve(rel, { mustExist: true });
      const ext = path.extname(file).toLowerCase();
      if (ext === '.svg') return text(await fs.readFile(file, 'utf8'));
      const mimeType = IMAGE_TYPES[ext];
      if (!mimeType) throw new WorkspaceError(`Not an image type I can return: ${ext}`, 'file/type');
      const stat = await fs.stat(file);
      if (stat.size > IMAGE_LIMIT) {
        throw new WorkspaceError(
          `${rel} is ${(stat.size / 1e6).toFixed(1)} MB; render a lower-dpi preview with deck_render instead.`,
          'file/too-large',
        );
      }
      return { content: [{ type: 'image', data: (await fs.readFile(file)).toString('base64'), mimeType }] };
    }),
  );

  // ---------------------------------------------------------------- deck

  server.registerTool(
    'deck_validate',
    {
      title: 'Validate a deck',
      description:
        'Loads deck.yaml, type-checks every row, checks images exist and compiles templates. No rendering. Run before and after every edit.',
      inputSchema: { ...selection, strict: z.boolean().optional() },
      annotations: { readOnlyHint: true },
    },
    guard(async (args) => envelope('validate', await validateCommand({ ...(await sel(args)), ...(args.strict ? { strict: true } : {}) }, quiet()))),
  );

  server.registerTool(
    'deck_cards',
    {
      title: 'List components',
      description: "Lists a project's components with their resolved field values and the file/row each came from.",
      inputSchema: { ...selection },
      annotations: { readOnlyHint: true },
    },
    guard(async (args) => envelope('cards', await cardsCommand(await sel(args), quiet()))),
  );

  server.registerTool(
    'deck_render',
    {
      title: 'Render components and look at them',
      description:
        'Renders the selected components and returns the PNGs inline. Defaults to a 150 dpi preview of at most 6 faces, written to a temp dir. Set save=true to write full-resolution files into the project output (dist/cards) instead.',
      inputSchema: {
        ...selection,
        face: z.array(z.enum(['front', 'back'])).optional().default(['front']),
        dpi: z.number().positive().max(1200).optional(),
        bleed: z.boolean().optional(),
        rounded: z.boolean().optional(),
        guides: z.boolean().optional().describe('Draw bleed and safe-area guides (previews only).'),
        save: z.boolean().optional().default(false),
        inline: z.number().int().min(0).max(12).optional().default(6).describe('How many images to return inline.'),
      },
    },
    guard(async (args) => {
      const base = await sel({ ...args, limit: args.limit ?? (args.save ? undefined : args.inline || 6) });
      const out = args.save ? undefined : await fs.mkdtemp(path.join(os.tmpdir(), 'deck-preview-'));
      const result = await exportCommand(
        {
          ...base,
          face: args.face,
          ...(out ? { out } : {}),
          ...(args.dpi !== undefined ? { dpi: args.dpi } : args.save ? {} : { dpi: 150 }),
          ...(args.bleed !== undefined ? { bleed: args.bleed } : {}),
          ...(args.rounded !== undefined ? { rounded: args.rounded } : {}),
          ...(args.guides && !args.save ? { guides: true } : {}),
        },
        quiet(),
      );
      const summary = envelope('render', result);
      const files = ((result.data as { files?: { file: string }[] } | null)?.files ?? []).slice(0, args.inline);
      for (const { file } of files) {
        summary.content.push({ type: 'text', text: ws.relative(file).startsWith('..') ? path.basename(file) : ws.relative(file) });
        summary.content.push({ type: 'image', data: (await fs.readFile(file)).toString('base64'), mimeType: 'image/png' });
      }
      if (out) await fs.rm(out, { recursive: true, force: true });
      return summary;
    }),
  );

  server.registerTool(
    'deck_build',
    {
      title: 'Build a deck',
      description: 'Renders every selected component into the project output directory and writes manifest.json.',
      inputSchema: { ...selection, clean: z.boolean().optional(), dpi: z.number().positive().max(1200).optional() },
    },
    guard(async (args) =>
      envelope(
        'build',
        await buildCommand(
          { ...(await sel(args)), ...(args.clean ? { clean: true } : {}), ...(args.dpi ? { dpi: args.dpi } : {}) },
          quiet(),
        ),
      ),
    ),
  );

  server.registerTool(
    'deck_atlas',
    {
      title: 'Tabletop atlas',
      description:
        'Renders one grid image of all faces plus a back, as Tabletop Simulator imports a deck. Select a single component type when sizes differ.',
      inputSchema: {
        ...selection,
        columns: z.number().int().min(1).max(10).optional(),
        rows: z.number().int().min(1).max(7).optional(),
        max_size: z.number().int().positive().optional(),
      },
    },
    guard(async (args) =>
      envelope(
        'atlas',
        await atlasCommand(
          {
            ...(await sel(args)),
            ...(args.columns ? { columns: args.columns } : {}),
            ...(args.rows ? { rows: args.rows } : {}),
            ...(args.max_size ? { maxSize: args.max_size } : {}),
          },
          quiet(),
        ),
      ),
    ),
  );

  server.registerTool(
    'deck_print',
    {
      title: 'Print sheets',
      description:
        'Builds the deck, lays the PNGs onto sheets with deck print-plan and runs print-cards to produce the PDFs. Returns the PDF paths.',
      inputSchema: {
        ...selection,
        page: z.string().optional().default('A4').describe('A3 A4 A5 Letter Legal, or with an L suffix for landscape.'),
        duplex: z.enum(['none', 'long-edge', 'short-edge']).optional(),
        bleed_width: z.string().optional().describe('Solid bleed border, e.g. "2" (mm).'),
        bleed_color: z.string().optional(),
        copies: z.boolean().optional().default(true).describe('Honour the copies column.'),
        build: z.boolean().optional().default(true).describe('Rebuild the PNGs first.'),
      },
    },
    guard(async (args) => {
      const base = await sel(args);
      if (args.build) {
        const built = await buildCommand(base, quiet());
        if ((built.diagnostics ?? []).some((d) => d.severity === 'error')) return envelope('build', built);
      }
      const plan = await printPlanCommand(
        {
          ...base,
          page: args.page,
          copies: args.copies,
          ...(args.duplex ? { duplex: args.duplex } : {}),
          ...(args.bleed_width ? { bleedWidth: args.bleed_width } : {}),
          ...(args.bleed_color ? { bleedColor: args.bleed_color } : {}),
        },
        quiet(),
      );
      const data = plan.data as { script?: string; out?: string } | null;
      if (!data?.script) return envelope('print-plan', plan);
      const { stdout, stderr } = await run('sh', [data.script], { cwd: base.project, maxBuffer: 16 * 1024 * 1024 });
      const pdfs = (await fs.readdir(data.out!, { recursive: true }))
        .filter((f) => f.endsWith('.pdf'))
        .sort()
        .map((f) => path.join(data.out!, f));
      return text({ ok: true, pdfs, plan: data, log: (stdout + stderr).slice(-4000) });
    }),
  );

  server.registerTool(
    'deck_init',
    {
      title: 'New project',
      description: 'Scaffolds a new deck-designer project under projects/<name> and initialises a git repo.',
      inputSchema: { name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/), title: z.string().optional() },
    },
    guard(async ({ name, title }) => {
      const dir = await ws.resolve(`projects/${name}`);
      if (await exists(dir)) throw new WorkspaceError(`projects/${name} already exists.`, 'path/exists');
      const result = await initCommand(dir, { ...(title ? { name: title } : {}) }, quiet());
      await git(dir, ['init', '-q']);
      return envelope('init', result);
    }),
  );

  server.registerTool(
    'deck_doctor',
    {
      title: 'Check the toolchain',
      description: 'Reports Node, Chromium and font status, optionally for a project.',
      inputSchema: { project: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    guard(async ({ project }) =>
      envelope('doctor', await doctorCommand(project ? { project: await ws.project(project) } : {}, quiet())),
    ),
  );

  if (options.shareLink) {
    const shareLink = options.shareLink;
    server.registerTool(
      'share_file',
      {
        title: 'Download link',
        description:
          'Returns a time-limited download link for a workspace file (a print PDF, an atlas, a rendered card) that Mattia can open in a browser. Give him the link.',
        inputSchema: { path: z.string(), hours: z.number().positive().max(168).optional().default(24) },
        annotations: { readOnlyHint: true },
      },
      guard(async ({ path: rel, hours }) => {
        const file = await ws.resolve(rel, { mustExist: true });
        if ((await fs.stat(file)).isDirectory()) throw new WorkspaceError('Share a file, not a directory.', 'path/is-dir');
        return text(`${shareLink(file, hours)}\n(valid ${hours} h)`);
      }),
    );
  }

  // ---------------------------------------------------------------- git

  server.registerTool(
    'git_status',
    {
      title: 'Git status',
      description: 'Short status and current branch of a project or repo.',
      inputSchema: { project: z.string() },
      annotations: { readOnlyHint: true },
    },
    guard(async ({ project }) => {
      const dir = await ws.owner(project);
      return text(await git(dir, ['status', '--short', '--branch']));
    }),
  );

  server.registerTool(
    'git_diff',
    {
      title: 'Git diff',
      description: 'Uncommitted changes (or against a ref) in a project or repo, optionally limited to a path.',
      inputSchema: { project: z.string(), ref: z.string().optional(), path: z.string().optional(), stat: z.boolean().optional() },
      annotations: { readOnlyHint: true },
    },
    guard(async ({ project, ref, path: sub, stat }) => {
      const dir = await ws.owner(project);
      const args = ['diff', ...(stat ? ['--stat'] : []), ...(ref ? [ref] : []), '--', ...(sub ? [sub] : [])];
      const out = await git(dir, args);
      return text(out.length > TEXT_LIMIT ? `${out.slice(0, TEXT_LIMIT)}\n... truncated` : out || 'No changes.');
    }),
  );

  server.registerTool(
    'git_log',
    {
      title: 'Git log',
      description: 'Recent commits of a project or repo.',
      inputSchema: { project: z.string(), n: z.number().int().positive().max(200).optional().default(20) },
      annotations: { readOnlyHint: true },
    },
    guard(async ({ project, n }) => text(await git(await ws.owner(project), ['log', `-${n}`, '--format=%h %ad %s', '--date=short']))),
  );

  server.registerTool(
    'git_commit',
    {
      title: 'Git commit',
      description:
        'Stages all changes (or the given paths, relative to the project) and commits them. Commit after each coherent change so it can be undone.',
      inputSchema: { project: z.string(), message: z.string().min(3), paths: z.array(z.string()).optional() },
    },
    guard(async ({ project, message, paths }) => {
      const dir = await ws.owner(project);
      await git(dir, ['add', '--', ...(paths?.length ? paths : ['.'])]);
      const staged = await git(dir, ['diff', '--cached', '--stat']);
      if (!staged.trim()) return text('Nothing to commit.');
      await git(dir, ['commit', '-q', '-m', message]);
      return text(`${await git(dir, ['log', '-1', '--format=%h %s'])}\n${staged}`);
    }),
  );

  server.registerTool(
    'git_restore',
    {
      title: 'Discard changes',
      description: 'Restores a path in a project to its last committed state (git restore). Untracked files are not touched.',
      inputSchema: { project: z.string(), path: z.string() },
      annotations: { destructiveHint: true },
    },
    guard(async ({ project, path: sub }) => {
      const dir = await ws.owner(project);
      if (ws.relative(dir).startsWith('archive/')) throw new WorkspaceError('archive/ is read-only.', 'path/read-only');
      await git(dir, ['restore', '--', sub]);
      return text(`Restored ${sub}`);
    }),
  );

  server.registerTool(
    'git_push',
    {
      title: 'Git push',
      description: 'Pushes the current branch to its upstream, if the server has credentials for it.',
      inputSchema: { project: z.string() },
    },
    guard(async ({ project }) => text((await git(await ws.owner(project), ['push'])) || 'Pushed.')),
  );
}

async function git(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout, stderr } = await run('git', args, { cwd, maxBuffer: 32 * 1024 * 1024 });
    return (stdout + stderr).trimEnd();
  } catch (error) {
    const e = error as { stderr?: string; stdout?: string; message: string };
    throw new WorkspaceError((e.stderr || e.stdout || e.message).trim(), 'git/failed');
  }
}

async function walk(
  dir: string,
  recursive: boolean,
  max: number,
  visit: (file: string, stat: import('node:fs').Stats) => Promise<void>,
): Promise<void> {
  let count = 0;
  const queue = [dir];
  while (queue.length && count < max) {
    const current = queue.shift()!;
    const entries = await fs.readdir(current, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (count >= max) return;
      const full = path.join(current, entry.name);
      const stat = await fs.stat(full).catch(() => undefined);
      if (!stat) continue;
      count++;
      await visit(full, stat);
      if (recursive && stat.isDirectory() && !SKIP_DIRS.has(entry.name)) queue.push(full);
    }
  }
}

/** Absolute paths in tool output are rewritten relative to the workspace root. */
function relativise(ws: Workspace, s: string): string {
  return s.split(ws.root + path.sep).join('').split(ws.root).join('.');
}
