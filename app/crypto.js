const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function sortObjectKeys(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return input;
  }

  return Object.keys(input)
    .sort()
    .reduce((accumulator, key) => {
      accumulator[key] = sortObjectKeys(input[key]);
      return accumulator;
    }, {});
}

function bytesToBase64(bytes) {
  const binary = String.fromCharCode(...bytes);
  return btoa(binary);
}

function base64ToBytes(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

async function hashString(input) {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(input));
  return bytesToBase64(new Uint8Array(digest)).replace(/=+$/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

export async function fingerprintJwk(publicJwk) {
  const canonical = JSON.stringify(sortObjectKeys(publicJwk));
  const digest = await hashString(canonical);
  return digest.slice(0, 20);
}

export async function generateIdentity() {
  const ecdhKeyPair = await crypto.subtle.generateKey(
    {
      name: 'ECDH',
      namedCurve: 'P-256'
    },
    true,
    ['deriveKey']
  );

  const signingKeyPair = await crypto.subtle.generateKey(
    {
      name: 'ECDSA',
      namedCurve: 'P-256'
    },
    true,
    ['sign', 'verify']
  );

  const ecdhPublicKey = await crypto.subtle.exportKey('jwk', ecdhKeyPair.publicKey);
  const signingPublicKey = await crypto.subtle.exportKey('jwk', signingKeyPair.publicKey);

  return {
    ecdhPrivateKey: ecdhKeyPair.privateKey,
    ecdhPublicKey,
    signingPrivateKey: signingKeyPair.privateKey,
    signingPublicKey,
    ecdhFingerprint: await fingerprintJwk(ecdhPublicKey),
    signingFingerprint: await fingerprintJwk(signingPublicKey)
  };
}

async function importEcdhPrivateKey(privateJwk) {
  return crypto.subtle.importKey(
    'jwk',
    privateJwk,
    {
      name: 'ECDH',
      namedCurve: 'P-256'
    },
    false,
    ['deriveKey']
  );
}

async function importSigningPrivateKey(privateJwk) {
  return crypto.subtle.importKey(
    'jwk',
    privateJwk,
    {
      name: 'ECDSA',
      namedCurve: 'P-256'
    },
    false,
    ['sign']
  );
}

async function importEcdhPublicKey(publicJwk) {
  return crypto.subtle.importKey(
    'jwk',
    publicJwk,
    {
      name: 'ECDH',
      namedCurve: 'P-256'
    },
    false,
    []
  );
}

async function importSigningPublicKey(publicJwk) {
  return crypto.subtle.importKey(
    'jwk',
    publicJwk,
    {
      name: 'ECDSA',
      namedCurve: 'P-256'
    },
    false,
    ['verify']
  );
}

async function deriveSharedKey(privateKey, publicJwk) {
  const publicKey = await importEcdhPublicKey(publicJwk);
  return crypto.subtle.deriveKey(
    {
      name: 'ECDH',
      public: publicKey
    },
    privateKey,
    {
      name: 'AES-GCM',
      length: 256
    },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function encryptForRecipients(message, recipients, myEcdhPrivateKey) {
  const plaintextBytes = textEncoder.encode(message);
  const envelopes = [];

  for (const recipient of recipients) {
    const key = await deriveSharedKey(myEcdhPrivateKey, recipient.ecdhPublicKey);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv
      },
      key,
      plaintextBytes
    );

    envelopes.push({
      toUserId: recipient.id,
      iv: bytesToBase64(iv),
      ciphertext: bytesToBase64(new Uint8Array(ciphertext))
    });
  }

  return envelopes;
}

export async function decryptFromEnvelope(envelope, senderEcdhPublicKey, myEcdhPrivateKey) {
  const key = await deriveSharedKey(myEcdhPrivateKey, senderEcdhPublicKey);
  const iv = base64ToBytes(envelope.iv);
  const ciphertext = base64ToBytes(envelope.ciphertext);

  const clearBuffer = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv
    },
    key,
    ciphertext
  );

  return textDecoder.decode(clearBuffer);
}

export async function buildCertificationPayload(targetUserId, targetSigningPublicKey) {
  const signingFingerprint = await fingerprintJwk(targetSigningPublicKey);
  return `${targetUserId}:${signingFingerprint}`;
}

export async function signCertificationPayload(payload, signingPrivateKey) {
  const signature = await crypto.subtle.sign(
    {
      name: 'ECDSA',
      hash: 'SHA-256'
    },
    signingPrivateKey,
    textEncoder.encode(payload)
  );

  return bytesToBase64(new Uint8Array(signature));
}

export async function verifyCertificationPayload(payload, signatureBase64, certifierSigningPublicKey) {
  const signature = base64ToBytes(signatureBase64);
  const publicKey = await importSigningPublicKey(certifierSigningPublicKey);

  return crypto.subtle.verify(
    {
      name: 'ECDSA',
      hash: 'SHA-256'
    },
    publicKey,
    signature,
    textEncoder.encode(payload)
  );
}

export async function exportIdentity(identity) {
  const ecdhPrivateKey = await crypto.subtle.exportKey('jwk', identity.ecdhPrivateKey);
  const signingPrivateKey = await crypto.subtle.exportKey('jwk', identity.signingPrivateKey);

  return {
    version: 1,
    ecdhPrivateKey,
    ecdhPublicKey: identity.ecdhPublicKey,
    signingPrivateKey,
    signingPublicKey: identity.signingPublicKey
  };
}

export async function importIdentity(serializedIdentity) {
  const ecdhPrivateKey = await importEcdhPrivateKey(serializedIdentity.ecdhPrivateKey);
  const signingPrivateKey = await importSigningPrivateKey(serializedIdentity.signingPrivateKey);

  return {
    ecdhPrivateKey,
    ecdhPublicKey: serializedIdentity.ecdhPublicKey,
    signingPrivateKey,
    signingPublicKey: serializedIdentity.signingPublicKey,
    ecdhFingerprint: await fingerprintJwk(serializedIdentity.ecdhPublicKey),
    signingFingerprint: await fingerprintJwk(serializedIdentity.signingPublicKey)
  };
}
