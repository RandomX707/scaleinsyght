import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { execFileSync } from 'node:child_process';

/**
 * Model spend tally (test and development machines only). When SPEND_TALLY_FILE is set, the gateway appends one line
 * per live model call at the moment it records that call's usage: time, run label, model, tokens and cost. Replayed
 * calls (decision 69) write nothing. "{date}" in the path becomes the local date (YYYY-MM-DD). The line holds no
 * prompt, question, answer or data. A deployment never writes it (SI_DEPLOYMENT=true or NODE_ENV=production).
 */
const pad = (value: number) => String(value).padStart(2, '0');
export const localDate = (at: Date) => `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
export function tallyPath(template: string, at: Date): string { return template.replaceAll('{date}', localDate(at)); }

/** The branch and commit being run, or SPEND_LABEL when set (for example a PR number). */
export function runLabel(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SPEND_LABEL?.trim()) return env.SPEND_LABEL.trim().slice(0, 80);
  try {
    const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const branch = git('rev-parse', '--abbrev-ref', 'HEAD'); const commit = git('rev-parse', '--short', 'HEAD');
    return branch === 'HEAD' ? commit : `${branch} ${commit}`;
  } catch { return 'unknown run'; }
}

export type TallyEntry = { at: Date; label: string; model: string; inputTokens: number; outputTokens: number; costUsd: number };
export function tallyLine(entry: TallyEntry): string {
  return `${pad(entry.at.getHours())}:${pad(entry.at.getMinutes())}:${pad(entry.at.getSeconds())} · ${entry.label} · ${entry.model} · ${entry.inputTokens} in / ${entry.outputTokens} out tokens · ${entry.costUsd.toFixed(6)} · live call\n`;
}

export function tallyEnabled(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.SPEND_TALLY_FILE?.trim()) && env.SI_DEPLOYMENT !== 'true' && env.NODE_ENV !== 'production';
}

const labels = new Map<string, string>();
/** Appends one live call's line; returns it, or null when the tally is off. Replayed calls must not be passed here. */
export function appendSpendTally(env: NodeJS.ProcessEnv, entry: Omit<TallyEntry, 'label' | 'at'> & { at?: Date }): string | null {
  if (!tallyEnabled(env)) return null;
  const at = entry.at ?? new Date();
  const key = env.SPEND_LABEL ?? '';
  const label = labels.get(key) ?? runLabel(env); labels.set(key, label);
  const path = tallyPath(env.SPEND_TALLY_FILE!.trim(), at);
  mkdirSync(dirname(path), { recursive: true });
  const line = tallyLine({ ...entry, at, label });
  appendFileSync(path, line);
  return line;
}
