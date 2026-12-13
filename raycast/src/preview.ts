import { pathToFileURL } from "node:url";

export function previewURL(file: string): string {
  // Parentheses are valid in file URLs but can end a Markdown link early.
  return pathToFileURL(file).href.replace(/\(/g, "%28").replace(/\)/g, "%29");
}
