/**
 * Preset project colours. The mockups showed two sets of five (project detail and Add a project);
 * this is their union with names for screen readers, used on both screens.
 */
export const PROJECT_COLORS: { value: string; name: string }[] = [
  { value: "#0B5E58", name: "Teal" },
  { value: "#D97706", name: "Orange" },
  { value: "#8B5CF6", name: "Violet" },
  { value: "#BE185D", name: "Pink" },
  { value: "#475569", name: "Slate" },
  { value: "#0EA5E9", name: "Sky" },
  { value: "#DC2626", name: "Red" },
  { value: "#65A30D", name: "Green" },
];

/** A preset not yet used by another project, so a new project stands apart. */
export function suggestColor(used: string[]): string {
  const taken = new Set(used.map((color) => color.toUpperCase()));
  return (PROJECT_COLORS.find((color) => !taken.has(color.value.toUpperCase())) ?? PROJECT_COLORS[0]!).value;
}
