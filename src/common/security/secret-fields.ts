/**
 * F0.5-A (SEC-F8): free-form configuration (`provider_config`, `metadata`) is
 * stored in clear jsonb and returned by the API. Secrets never belong there:
 * they go through a dedicated encrypted path (the A1 through the fiscal
 * intake; future provider credentials through the credential store of F1).
 *
 * `findSecretPaths` lists the paths that look like a secret, by key name or by
 * value shape. It never returns the values themselves.
 */

/** Compared against the key lowercased, without separators. */
const SECRET_KEY_PARTS = [
  'password',
  'passwd',
  'passphrase',
  'senha',
  'secret',
  'token',
  'apikey',
  'privatekey',
  'accesskey',
  'credential',
  'certificate',
  'certificado',
  'pkcs12',
  'authorization',
  'bearer',
  'cookie',
];
const SECRET_KEY_EXACT = new Set(['pin', 'pfx', 'p12', 'key', 'pwd']);

const SECRET_VALUE = [
  /-----BEGIN [A-Z ]*(PRIVATE KEY|CERTIFICATE)-----/,
  /^Bearer\s+\S{8,}/i,
  /^Basic\s+[A-Za-z0-9+/=]{8,}$/i,
];

const MAX_DEPTH = 8;

function isSecretKey(key: string): boolean {
  const compact = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return (
    SECRET_KEY_EXACT.has(compact) ||
    SECRET_KEY_PARTS.some((part) => compact.includes(part))
  );
}

export function findSecretPaths(value: unknown, path = ''): string[] {
  const found: string[] = [];
  const visit = (node: unknown, at: string, depth: number) => {
    if (depth > MAX_DEPTH) return;
    if (typeof node === 'string') {
      if (SECRET_VALUE.some((pattern) => pattern.test(node.trim())))
        found.push(at || '(valor)');
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, index) => visit(item, `${at}[${index}]`, depth + 1));
      return;
    }
    if (node && typeof node === 'object') {
      for (const [key, child] of Object.entries(node)) {
        const next = at ? `${at}.${key}` : key;
        if (isSecretKey(key)) found.push(next);
        else visit(child, next, depth + 1);
      }
    }
  };
  visit(value, path, 0);
  return found;
}
