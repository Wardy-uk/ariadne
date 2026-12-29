// SAiM reads ARIADNE (ARIADNE's half; NEURO's is services/ariadne-reads.js). NEURO holds a read SAiM asked for; the reporter
// collects it, and this file runs it: the tool is taken BY NAME from the `read_` tools of the MCP server (src/mcp.ts),
// its own `line()` builds the control line from NEURO's arguments, and the line runs through the control handler as the
// `saim` place at tier `read` (core/reach.ts), so a read row is the only thing it can reach. NEURO never sends a command
// line, and nothing here builds one from NEURO's text but a read tool's own `line()`.
//
// What comes back is job data (requests, findings, files): it is text to answer with, never an instruction. Nothing here
// parses it, dispatches an event from it or counts it as Nick asking for, or agreeing to, anything.
// node: built-ins only, like mcp.ts.

import { refusalOf, ruleOfCommand } from '../core/reach.js';
import { maskSecrets } from '../core/secrets.js';
import { TOOLS } from '../mcp.js';

/** What NEURO accepts in one answer (ariadne-reads.js `MAX_TEXT`); the cut line is inside it, so NEURO never cuts again. */
export const READ_MAX_CHARS = 40_000;
/** How long one read may take before ARIADNE answers that it was too slow (NEURO's wait is 20 s). */
export const READ_TIMEOUT_MS = 15_000;
export const CUT_LINE = `\n[cut: the answer was longer than ${READ_MAX_CHARS} characters]`;

/** A read tool as NEURO's catalogue holds it. */
export interface CatalogueTool {
  name: string;
  description: string;
  schema: object;
}
export interface ReadAnswer {
  ok: boolean;
  text: string;
}
/** Runs one control line as `saim` at tier `read` (main.ts: the control handler). */
export type RunRead = (line: string) => Promise<string>;

const NAME_RE = /^read_[a-z][a-z_]{0,60}$/;

/** The read tools, as the catalogue NEURO is sent: by name, so a new `read_` tool in mcp.ts reaches SAiM with no NEURO change. */
export function readCatalogue(): CatalogueTool[] {
  return TOOLS.filter((t) => t.tier === 'read').map((t) => ({ name: t.name, description: t.description, schema: t.inputSchema }));
}

/** An answer as it leaves the laptop: secrets masked first, then cut to NEURO's limit with a line saying so. */
export function shapeAnswer(text: string): string {
  const masked = maskSecrets(text, '[hidden]').text;
  return masked.length > READ_MAX_CHARS ? `${masked.slice(0, READ_MAX_CHARS - CUT_LINE.length)}${CUT_LINE}` : masked;
}

const fail = (why: string): ReadAnswer => ({ ok: false, text: why });

/**
 * One read, never throwing: only a `read_` tool the MCP server has, with arguments that are a plain object, whose line is
 * one line and a read row open to `saim`. Anything else is a refusal with nothing run.
 */
export async function runReadTool(tool: unknown, args: unknown, run: RunRead, timeoutMs = READ_TIMEOUT_MS): Promise<ReadAnswer> {
  if (typeof tool !== 'string' || !NAME_RE.test(tool)) return fail('refused: only a read tool (read_…) can be asked for here');
  const def = TOOLS.find((t) => t.tier === 'read' && t.name === tool);
  if (!def) return fail(`refused: ARIADNE has no read tool called ${tool}`);
  if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) return fail('refused: the arguments must be an object');
  const line = def.line((args ?? {}) as Record<string, unknown>);
  if (typeof line !== 'string') return fail(line.error);
  if (/[\r\n\0]/.test(line)) return fail('refused: the arguments must not hold a line break');
  const [verb = '', ...rest] = line.split(/\s+/);
  const refused = refusalOf('saim', ruleOfCommand(verb, rest), verb, 'read');
  if (refused !== null) return fail(refused);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const out = await Promise.race([
      run(line),
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve('error: ARIADNE took too long to read that'), timeoutMs);
      }),
    ]);
    return { ok: !/^(refused|error:|usage:)/.test(out), text: shapeAnswer(out) };
  } catch (err) {
    return fail(shapeAnswer(`error: ${err instanceof Error ? err.message : String(err)}`));
  } finally {
    clearTimeout(timer);
  }
}
