export interface SecretVault {
  get(name: string): string | undefined;
}

export class MissingSecretError extends Error {
  override readonly name = "MissingSecretError";
  constructor(readonly secretName: string) {
    super(`secret not found in vault: ${secretName}`);
  }
}

export const envVault = (env: NodeJS.ProcessEnv = process.env): SecretVault => ({ get: (n) => env[n] });

const PLACEHOLDER = /\$\{secret:([A-Za-z0-9_.-]+)\}/g;

/** Substitutes `${secret:NAME}` at the tool boundary. Optionally records resolved values for later scrubbing. */
export function resolveSecrets(value: string, vault: SecretVault, used?: Set<string>): string {
  return value.replace(PLACEHOLDER, (_m, name: string) => {
    const secret = vault.get(name);
    if (secret === undefined || secret === "") throw new MissingSecretError(name);
    used?.add(secret);
    return secret;
  });
}

export function scrubSecrets(text: string, secrets: Iterable<string>): string {
  let out = text;
  for (const s of secrets) out = out.split(s).join("[REDACTED:secret]");
  return out;
}
