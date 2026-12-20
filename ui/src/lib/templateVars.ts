/**
 * Variable names in a template's subject and bodies, for the live sample fields while editing.
 * Mirrors `VARIABLE` and `variablesOf` in src/services/templates.ts (`{{ name }}`: letters, digits
 * and underscore, optional spaces). The server's list (`template.variables`) is authoritative once saved.
 */
const VARIABLE = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

export function variablesIn(...parts: string[]): string[] {
  const names = new Set<string>();
  for (const part of parts) for (const match of part.matchAll(VARIABLE)) names.add(match[1]!);
  return [...names].sort();
}
