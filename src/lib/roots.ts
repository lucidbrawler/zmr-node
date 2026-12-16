// The programs live in the app directory. Chain data and config live in a
// writable directory. The AppImage sets both. A checkout uses its own folder.
export function appRoot(): string {
  return process.env.ZMR_APP || process.cwd();
}

export function dataRoot(): string {
  return process.env.ZMR_DATA || process.cwd();
}
