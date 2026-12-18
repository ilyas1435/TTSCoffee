const basePath = (import.meta.env.BASE_URL || "/").replace(/\/$/, "");

export const API_BASE_PATH = basePath;

export function apiUrl(path: string): string {
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${basePath}${suffix}`;
}
