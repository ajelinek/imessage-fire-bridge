// F022: the bridge's skills (the MCP Skills extension, SEP-2640): the SKILL.md files in the package's skills folder,
// shipped with the function (package.json `files`), so a redeploy updates them. Each one's `## Rule` paragraph is the
// only copy of its rule: the tool descriptions (mcp.ts) state it from here, for clients without skills support.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SkillCatalog } from '@modelcontextprotocol/server/ext/skills';
import { loadSkills } from '@modelcontextprotocol/server/ext/skills/node';

// Next to src/ in the repo and to lib/ in dist/function.
const SKILLS_DIR = fileURLToPath(new URL('../skills', import.meta.url));

/** Before send_text or a changing edit_send: who may ask (askedBy), and what to show the owner and wait for otherwise. */
export const CONFIRM_BEFORE_SEND_RULE = skillRule('imessage-confirm-before-send');
/** What a message's trust means and allows, and who changes the trusted list. */
export const TRUSTED_PEOPLE_RULE = skillRule('imessage-trusted-people');
/** How an agent keeps messages_since's cursor between runs (the action-items skill's rule). */
export const SINCE_CURSOR_RULE = skillRule('imessage-action-items');

let catalog: Promise<SkillCatalog> | undefined;

/** The skills catalog, loaded on first use (strict: any skill problem fails it) and shared by every request. */
export function skillCatalog(): Promise<SkillCatalog> {
  catalog ??= loadSkills(SKILLS_DIR, { strict: true }).catch((error: unknown) => {
    catalog = undefined; // a failed load (say, a transient fs error) is retried by the next request
    throw error;
  });
  return catalog;
}

// The skill's rule: the paragraph under its SKILL.md's `## Rule` heading, on one line. Throws when there is none, so
// the function fails at load rather than serving tools without their rules.
export function skillRule(skill: string): string {
  return ruleFromMarkdown(readFileSync(join(SKILLS_DIR, skill, 'SKILL.md'), 'utf8'), `${skill}/SKILL.md`);
}

// The paragraph after the one `## Rule` line (LF or CRLF), up to the next blank or heading line. Throws unless there is
// exactly one Rule heading with a non-empty paragraph under it.
export function ruleFromMarkdown(markdown: string, source = 'SKILL.md'): string {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const headings = lines.flatMap((line, index) => (line.trim() === '## Rule' ? [index] : []));
  const [heading] = headings;
  if (heading === undefined || headings.length > 1) {
    throw new Error(`skills: ${source} has ${headings.length} Rule headings, not one`);
  }
  const after = lines.slice(heading + 1);
  const start = after.findIndex((line) => line.trim() !== '');
  const rest = start < 0 ? [] : after.slice(start);
  const end = rest.findIndex((line) => line.trim() === '' || line.trimStart().startsWith('#'));
  const paragraph = rest.slice(0, end < 0 ? rest.length : end).join(' ').replace(/\s+/g, ' ').trim();
  if (!paragraph) throw new Error(`skills: ${source} has no Rule paragraph`);
  return paragraph;
}
