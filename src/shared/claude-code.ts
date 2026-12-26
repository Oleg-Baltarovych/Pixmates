// Claude Code plugin contract (ADR 021, plan M4b Design (c), M4B-01). Pure and Electron-free:
// - the connection file `v1` main writes to `<appData>/Pixmates/claude-code.json` and the plugin scripts read
//   (`{"v":1,"port","token","pid","hooks","mcp"}`; the scripts re-check the same rules in PowerShell, ADR 021 §4);
// - the constant install / update / uninstall commands settings show and «Копіювати» copies (never translated);
// - the plugin MCP url, mirrored in `plugins/pixmates/.mcp.json` (a test ties them).
// The file holds the per-start plugin token only, never the stored `devToken`; main never logs its content.
import { z } from 'zod';
import { CONNECTION_FILE_MAX, DEV_PLUGIN_PORT } from '../content/dev.ts';
import { MCP_SERVER_NAME } from './dev-config.ts';

/** `app.getPath('appData')` + this folder + this name; never `userData` (temp / perf profiles must not clobber it). */
export const CONNECTION_FILE_DIR = 'Pixmates';
export const CONNECTION_FILE_NAME = 'claude-code.json';

/**
 * Which credential authenticated a listener request (ADR 021 §2): the per-start plugin token (the connection file) or
 * the stored `devToken` (the manual M4 config). Status only; both grant the same access.
 */
export const TOKEN_VIAS = ['plugin', 'manual'] as const;
export type TokenVia = (typeof TOKEN_VIAS)[number];

/** The app ↔ plugin contract version; a plugin that does not know `v` sends nothing. */
export const CONNECTION_FILE_VERSION = 1;

/** 32 random bytes in base64url without padding = 43 characters; nothing that could end a JSON string or a header. */
export const PLUGIN_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const PORT_MAX = 0xffff;
/** A Windows process id is a DWORD. */
const PID_MAX = 0xffff_ffff;

/**
 * What main renames over the file when it cannot delete it (M4B-10 review S1): not `v1` (no `v`, no token), so
 * `parseConnectionFile` and the scripts' anchored pattern both refuse it and nothing is sent. The v1 schema is
 * unchanged («both off» is still no state a v1 file holds); the next write replaces it, the next start sweeps it.
 */
export const CONNECTION_FILE_TOMBSTONE = '{"off":true}';

/**
 * The file as main writes it. Strict: an unknown key is refused. At least one feature is on: the file exists only while
 * the listener runs with hooks or MCP (ADR 021 §1), so «both off» is not a state it can hold.
 */
export const connectionFileSchema = z
  .object({
    v: z.literal(CONNECTION_FILE_VERSION),
    port: z.number().int().min(1).max(PORT_MAX),
    token: z.string().regex(PLUGIN_TOKEN_PATTERN),
    pid: z.number().int().min(1).max(PID_MAX),
    hooks: z.boolean(),
    mcp: z.boolean(),
  })
  .strict()
  .refine((file) => file.hooks || file.mcp, { message: 'hooks or mcp must be on' });
export type ConnectionFile = z.infer<typeof connectionFileSchema>;

/** The file's text: compact JSON, keys in contract order, no BOM, no newline. Throws on an invalid file (a bug). */
export function serializeConnectionFile(file: ConnectionFile): string {
  const { v, port, token, pid, hooks, mcp } = connectionFileSchema.parse(file);
  return JSON.stringify({ v, port, token, pid, hooks, mcp });
}

/**
 * The file read back (`dev:check-connection`): null for text over `CONNECTION_FILE_MAX` (characters; a valid file is
 * ASCII, so never more than its bytes), bad JSON or any shape `connectionFileSchema` refuses. Never throws.
 */
export function parseConnectionFile(text: string): ConnectionFile | null {
  if (text.length > CONNECTION_FILE_MAX) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = connectionFileSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** `plugins/pixmates/.claude-plugin/plugin.json` `name` and `.claude-plugin/marketplace.json` `name`. */
export const PLUGIN_NAME = 'pixmates';
export const MARKETPLACE_NAME = 'pixmates';
export const PLUGIN_ID = `${PLUGIN_NAME}@${MARKETPLACE_NAME}`;
/** The name Claude Code's `/mcp` lists the plugin's server under: `plugin:<plugin>:<.mcp.json key>` (M4B-00 probe). */
export const PLUGIN_MCP_SERVER_ID = `plugin:${PLUGIN_NAME}:${MCP_SERVER_NAME}`;
/** The GitHub repo that hosts the marketplace, and the only folders the sparse checkout takes (M4B-00: ≈ 0.56 MB). */
const MARKETPLACE_REPO = 'Oleg-Baltarovych/pixmates';
const MARKETPLACE_SPARSE_PATHS = ['.claude-plugin', 'plugins'] as const;

/** Commands for the user's terminal. Constants: no port, token or path in them; main copies them as they are. */
export const CLAUDE_CODE_COMMANDS = {
  marketplace: `claude plugin marketplace add ${MARKETPLACE_REPO} --sparse ${MARKETPLACE_SPARSE_PATHS.join(' ')}`,
  install: `claude plugin install ${PLUGIN_ID}`,
  update: [`claude plugin marketplace update ${MARKETPLACE_NAME}`, `claude plugin update ${PLUGIN_ID}`],
  uninstall: [`claude plugin uninstall ${PLUGIN_ID}`, `claude plugin marketplace remove ${MARKETPLACE_NAME}`],
} as const;

/** The user variable that moves plugin MCP off `DEV_PLUGIN_PORT` (read by Claude Code at its start, ADR 021 §3). */
export const PLUGIN_MCP_PORT_VAR = 'PIXMATES_MCP_PORT';
/** The plugin `.mcp.json` url, Claude Code's `${VAR:-default}` syntax. */
export const PLUGIN_MCP_URL = `http://127.0.0.1:\${${PLUGIN_MCP_PORT_VAR}:-${String(DEV_PLUGIN_PORT)}}/mcp`;
