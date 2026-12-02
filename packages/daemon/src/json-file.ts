// The app's small JSON files in its data folder (F007, split from history-state.ts): the watermark file and the
// rebuild schedule's file are each read whole, and written whole to a temporary file renamed over it, so a crash
// mid-write leaves the old file.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

/** The JSON object this file holds; undefined for a missing or unreadable file, or one that holds no object. */
export function readJsonFile(path: string): Record<string, unknown> | undefined {
  try {
    const read: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return typeof read === 'object' && read !== null ? (read as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** Writes these fields as the file's JSON, through a temporary file renamed over it. */
export function writeJsonFile(path: string, fields: Record<string, unknown>): void {
  writeFileSync(`${path}.tmp`, JSON.stringify(fields));
  renameSync(`${path}.tmp`, path);
}

/** This JSON field's value when it is a safe integer; undefined otherwise. */
export function safeInteger(value: unknown): number | undefined {
  return Number.isSafeInteger(value) ? (value as number) : undefined;
}
