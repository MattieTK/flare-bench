/**
 * Strips ANSI escape sequences (CSI/OSC) and collapses carriage-return spinner
 * overwrites so container & CLI logs render cleanly in the browser terminal viewer.
 */
export function cleanTerminalOutput(raw: string | undefined | null): string {
  if (!raw) return "";
  const noAnsi = raw
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "");

  return noAnsi
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line;
      const parts = line.split("\r").filter(Boolean);
      return parts.length > 0 ? parts[parts.length - 1] : "";
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
