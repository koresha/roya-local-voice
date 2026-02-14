import crypto from 'node:crypto';

function sortObjectKeys(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return input;
  }

  const keys = Object.keys(input).sort();
  const output = {};

  for (const key of keys) {
    output[key] = sortObjectKeys(input[key]);
  }

  return output;
}

export function fingerprintJwk(publicJwk) {
  const canonical = JSON.stringify(sortObjectKeys(publicJwk));
  return crypto.createHash('sha256').update(canonical).digest('hex');
}
