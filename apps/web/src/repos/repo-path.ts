/** The address of a repo's settings. Its id holds a slash, such as `acme/website`. */
export const repoPath = (id: string): string =>
  `/repos/${id.split("/").map(encodeURIComponent).join("/")}`;

/** The id in such an address. Null when it is none. */
export function repoIdOfPath(parts: string[]): string | null {
  try {
    return parts.map(decodeURIComponent).join("/");
  } catch {
    return null;
  }
}
