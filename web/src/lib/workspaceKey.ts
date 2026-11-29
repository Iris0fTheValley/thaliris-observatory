export function workspaceKey(value: string) {
  const normal = value.replaceAll('\\', '/');
  const trimmed = normal.replace(/\/+$/, '') || normal;
  return /^[a-z]:|^\/\//i.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}
