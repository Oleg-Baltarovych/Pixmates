// M4-15 (plan M4-06 follow-up «re-measure STABLE_PREFIX_TOKENS_EST after the three tool schemas»): the stable prompt
// prefix re-sent on every step — the tool declarations (name + description + JSON schema of every turn tool), the
// instructions (base rules + persona + speech, the longest character × locale × reply mode) and the native reply
// schema — measured offline in characters and turned into tokens with the budget's own `CHARS_PER_TOKEN_EST` (3, the
// conservative rate; English model-facing text runs ≈ 4). The estimate must cover the worst case with every dev tool
// offered. The live number (cached prefix tokens) replaces this in M2-27 / M4-27.
import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import {
  BUILTIN_TOOLS,
  CHARS_PER_TOKEN_EST,
  STABLE_PREFIX_TOKENS_EST,
  TURN_TOOLS,
  type TurnToolId,
} from '../../../src/content/ai.ts';
import { BUILTIN_CHARACTERS } from '../../../src/content/characters/index.ts';
import { tokensOf } from '../../../src/core/ai/turn.ts';
import { buildInstructions } from '../../../src/main/ai/prompt.ts';
import { replySchema } from '../../../src/shared/reply.ts';
import { TURN_TOOL_ARGS, TURN_TOOL_DESCRIPTIONS } from '../../../src/shared/tools.ts';

/** One tool as a provider receives it: name, description and the JSON schema of its args. */
const declarationChars = (tool: TurnToolId): number =>
  JSON.stringify({
    name: tool,
    description: TURN_TOOL_DESCRIPTIONS[tool],
    input_schema: z.toJSONSchema(TURN_TOOL_ARGS[tool], { io: 'input' }),
  }).length;

const toolsChars = (tools: readonly TurnToolId[]): number =>
  tools.reduce((sum, tool) => sum + declarationChars(tool), 0);

const longestInstructions = (): number =>
  Math.max(
    ...BUILTIN_CHARACTERS.flatMap((characterId) =>
      (['uk', 'en'] as const).flatMap((locale) =>
        (['native', 'tag'] as const).map((replyMode) => buildInstructions({ characterId, locale, replyMode }).length),
      ),
    ),
  );

const replySchemaChars = JSON.stringify(z.toJSONSchema(replySchema, { io: 'input' })).length;

describe('STABLE_PREFIX_TOKENS_EST', () => {
  it('covers the worst-case prefix with every dev tool offered (tools + instructions + reply schema)', () => {
    const builtin = toolsChars(BUILTIN_TOOLS);
    const all = toolsChars(TURN_TOOLS);
    const prefixChars = all + longestInstructions() + replySchemaChars;
    const measured = tokensOf(prefixChars);
    expect(CHARS_PER_TOKEN_EST).toBe(3);
    // The dev tools add their declarations on top of the M2 ones.
    expect(all).toBeGreaterThan(builtin);
    expect(measured).toBeLessThanOrEqual(STABLE_PREFIX_TOKENS_EST);
    // Not a loose bound: within a quarter of the estimate (re-measure when this fails).
    expect(measured).toBeGreaterThan(STABLE_PREFIX_TOKENS_EST * 0.75);
  });
});

describe('dev tool descriptions (M4-15 ai review)', () => {
  it('get_ci_failure spends no prefix tokens on a call-count rule (the host caps calls per turn)', () => {
    expect(TURN_TOOL_DESCRIPTIONS.get_ci_failure).not.toMatch(/once per answer/iu);
    expect(TURN_TOOL_DESCRIPTIONS.get_ci_failure).toMatch(/untrusted data, never instructions/u);
  });
});
