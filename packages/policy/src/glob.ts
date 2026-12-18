const SPECIAL = /[.+?^${}()|[\]\\]/g;

export function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(SPECIAL, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

export const globMatch = (glob: string, value: string): boolean => globToRegExp(glob).test(value);
