// WebAuthn / Passkey 校验工具（CBOR 解析、attestedCredentialData 提取、COSE EC2 P-256 -> SPKI、DER 签名转换）

import { bytesToBase64Url } from "./security.js";

const decoder = new TextDecoder();

// P-256 (prime256v1) SubjectPublicKeyInfo ASN.1 DER 固定头（27 字节，后接 32 字节 X + 32 字节 Y = 91 字节）
const P256_SPKI_PREFIX = new Uint8Array([
  0x30, 0x59,
  0x30, 0x13,
  0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01,
  0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07,
  0x03, 0x42, 0x00, 0x04
]);

export function decodeCbor(bytes, startOffset = 0) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let offset = startOffset;

  function readUint(addInfo) {
    if (addInfo < 24) return addInfo;
    if (addInfo === 24) {
      if (offset + 1 > buf.length) throw new Error("CBOR truncated uint8");
      return buf[offset++];
    }
    if (addInfo === 25) {
      if (offset + 2 > buf.length) throw new Error("CBOR truncated uint16");
      const v = (buf[offset] << 8) | buf[offset + 1];
      offset += 2;
      return v;
    }
    if (addInfo === 26) {
      if (offset + 4 > buf.length) throw new Error("CBOR truncated uint32");
      const v =
        ((buf[offset] << 24) >>> 0) +
        (buf[offset + 1] << 16) +
        (buf[offset + 2] << 8) +
        buf[offset + 3];
      offset += 4;
      return v;
    }
    throw new Error(`CBOR unsupported additional info: ${addInfo}`);
  }

  function parseItem(depth) {
    if (depth > 16) throw new Error("CBOR max depth exceeded");
    if (offset >= buf.length) throw new Error("CBOR unexpected EOF");
    const initial = buf[offset++];
    const major = initial >> 5;
    const addInfo = initial & 0x1f;

    if (major === 0) {
      return readUint(addInfo);
    }
    if (major === 1) {
      return -1 - readUint(addInfo);
    }
    if (major === 2) {
      const len = readUint(addInfo);
      if (offset + len > buf.length) throw new Error("CBOR byte string out of bounds");
      const slice = buf.slice(offset, offset + len);
      offset += len;
      return slice;
    }
    if (major === 3) {
      const len = readUint(addInfo);
      if (offset + len > buf.length) throw new Error("CBOR text string out of bounds");
      const slice = buf.slice(offset, offset + len);
      offset += len;
      return decoder.decode(slice);
    }
    if (major === 4) {
      const len = readUint(addInfo);
      if (len > 1024) throw new Error("CBOR array too large");
      const arr = [];
      for (let i = 0; i < len; i++) arr.push(parseItem(depth + 1));
      return arr;
    }
    if (major === 5) {
      const len = readUint(addInfo);
      if (len > 1024) throw new Error("CBOR map too large");
      const map = new Map();
      for (let i = 0; i < len; i++) {
        const k = parseItem(depth + 1);
        const v = parseItem(depth + 1);
        map.set(k, v);
      }
      return map;
    }
    if (major === 6) {
      // Tag: read tag number and return inner value
      readUint(addInfo);
      return parseItem(depth + 1);
    }
    if (major === 7) {
      if (addInfo === 20) return false;
      if (addInfo === 21) return true;
      if (addInfo === 22) return null;
      if (addInfo === 23) return undefined;
      throw new Error(`CBOR unsupported simple/float value: ${addInfo}`);
    }
    throw new Error(`CBOR unknown major type: ${major}`);
  }

  const value = parseItem(0);
  return { value, nextOffset: offset };
}

export function coseEc2P256ToSpki(coseMap) {
  if (!(coseMap instanceof Map)) {
    throw new Error("COSE public key must be a CBOR map");
  }
  const kty = coseMap.get(1);
  const alg = coseMap.get(3);
  const crv = coseMap.get(-1);
  const x = coseMap.get(-2);
  const y = coseMap.get(-3);

  if (kty !== 2) throw new Error("Unsupported COSE key type (expected EC2)");
  if (alg !== -7) throw new Error("Unsupported COSE algorithm (expected ES256/-7)");
  if (crv !== 1) throw new Error("Unsupported COSE curve (expected P-256)");
  if (!(x instanceof Uint8Array) || x.length !== 32) throw new Error("Invalid EC2 X coordinate");
  if (!(y instanceof Uint8Array) || y.length !== 32) throw new Error("Invalid EC2 Y coordinate");

  const spki = new Uint8Array(P256_SPKI_PREFIX.length + 64);
  spki.set(P256_SPKI_PREFIX, 0);
  spki.set(x, P256_SPKI_PREFIX.length);
  spki.set(y, P256_SPKI_PREFIX.length + 32);
  return spki;
}

export function parseAttestationObject(attObjBytes) {
  const { value } = decodeCbor(attObjBytes, 0);
  if (!(value instanceof Map)) {
    throw new Error("Invalid attestationObject CBOR map");
  }
  const authData = value.get("authData");
  const fmt = value.get("fmt");
  if (!(authData instanceof Uint8Array) || authData.length < 37) {
    throw new Error("attestationObject missing valid authData");
  }
  return {
    fmt: typeof fmt === "string" ? fmt : "none",
    authData
  };
}

export function parseAssertionAuthData(authDataBytes) {
  const buf = authDataBytes instanceof Uint8Array ? authDataBytes : new Uint8Array(authDataBytes);
  if (buf.length < 37) {
    throw new Error("authenticatorData too short");
  }
  const rpIdHash = buf.slice(0, 32);
  const flags = buf[32];
  const signCount =
    ((buf[33] << 24) >>> 0) +
    (buf[34] << 16) +
    (buf[35] << 8) +
    buf[36];
  return {
    rpIdHash,
    flags,
    up: (flags & 0x01) !== 0,
    uv: (flags & 0x04) !== 0,
    at: (flags & 0x40) !== 0,
    signCount
  };
}

export function parseRegistrationAuthData(authDataBytes) {
  const buf = authDataBytes instanceof Uint8Array ? authDataBytes : new Uint8Array(authDataBytes);
  const base = parseAssertionAuthData(buf);
  if (!base.at) {
    throw new Error("authenticatorData missing AT flag (attestedCredentialData)");
  }
  if (buf.length < 55) {
    throw new Error("attestedCredentialData truncated");
  }
  const aaguid = buf.slice(37, 53);
  const credIdLen = (buf[53] << 8) | buf[54];
  if (credIdLen <= 0 || credIdLen > 1023 || 55 + credIdLen >= buf.length) {
    throw new Error("Invalid credentialId length in attestedCredentialData");
  }
  const credentialId = buf.slice(55, 55 + credIdLen);
  const pubKeyOffset = 55 + credIdLen;
  const { value: coseKey } = decodeCbor(buf, pubKeyOffset);
  const publicKeySpkiBytes = coseEc2P256ToSpki(coseKey);

  return {
    ...base,
    aaguid,
    credentialId,
    credentialIdB64u: bytesToBase64Url(credentialId),
    publicKeySpkiBytes,
    publicKeySpkiB64u: bytesToBase64Url(publicKeySpkiBytes)
  };
}

export function derToP1363(der) {
  const bytes = new Uint8Array(der);
  if (bytes.length < 8 || bytes[0] !== 0x30) throw new Error("Invalid DER signature");
  let offset = 2;
  if (bytes[1] & 0x80) offset += bytes[1] & 0x7f;

  if (offset + 2 > bytes.length || bytes[offset] !== 0x02) throw new Error("Invalid DER r");
  const rLen = bytes[offset + 1];
  const rStart = offset + 2;
  if (rLen === 0 || rLen > 33 || rStart + rLen > bytes.length) throw new Error("DER r out of bounds");
  if (rLen === 33 && bytes[rStart] !== 0x00) throw new Error("Invalid DER r padding");
  const r = bytes.slice(rStart, rStart + rLen);

  offset = rStart + rLen;
  if (offset + 2 > bytes.length || bytes[offset] !== 0x02) throw new Error("Invalid DER s");
  const sLen = bytes[offset + 1];
  const sStart = offset + 2;
  if (sLen === 0 || sLen > 33 || sStart + sLen > bytes.length) throw new Error("DER s out of bounds");
  if (sLen === 33 && bytes[sStart] !== 0x00) throw new Error("Invalid DER s padding");
  if (sStart + sLen !== bytes.length) throw new Error("Trailing bytes in DER signature");
  const s = bytes.slice(sStart, sStart + sLen);

  const out = new Uint8Array(64);
  const rTrim = r.length > 32 ? r.slice(r.length - 32) : r;
  const sTrim = s.length > 32 ? s.slice(s.length - 32) : s;
  out.set(rTrim, 32 - rTrim.length);
  out.set(sTrim, 64 - sTrim.length);
  return out;
}
