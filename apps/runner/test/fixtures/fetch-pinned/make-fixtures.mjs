// Makes the OpenPGP fixtures of the aom fetch-pinned tests, without gpg-agent: two throwaway Ed25519 keys (A and B), detached
// signatures of file.txt by each, and a SHA256SUMS file signed by A. Only public keys and signatures are written; the private
// keys are dropped when the script ends. The packets follow RFC 4880 (v4 keys, EdDSA, SHA-256); the tests then check them with
// the real gpg/gpgv, so a mistake here shows up as a failing test, never as a pass.
//   node apps/runner/test/fixtures/fetch-pinned/make-fixtures.mjs
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const u32 = (n) => Buffer.from([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const u16 = (n) => Buffer.from([(n >>> 8) & 255, n & 255]);
const packet = (tag, body) => {
  const len =
    body.length < 192 ? Buffer.from([body.length]) : Buffer.concat([Buffer.from([0xff]), u32(body.length)]);
  return Buffer.concat([Buffer.from([0xc0 | tag]), len, body]);
};
const mpi = (buf) => {
  let i = 0;
  while (i < buf.length - 1 && buf[i] === 0) i++;
  const b = buf.subarray(i);
  const bits = (b.length - 1) * 8 + (32 - Math.clz32(b[0]));
  return Buffer.concat([u16(bits), b]);
};
const OID = Buffer.from('2b06010401da470f01', 'hex');
const created = 1796000000; // fixed: the fixtures are the same on every run, apart from the keys

function makeKey(uid) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  const body = Buffer.concat([
    Buffer.from([4]),
    u32(created),
    Buffer.from([22, OID.length]),
    OID,
    mpi(Buffer.concat([Buffer.from([0x40]), raw])),
  ]);
  const keyHash = Buffer.concat([Buffer.from([0x99]), u16(body.length), body]);
  const fpr = createHash('sha1').update(keyHash).digest();
  return { privateKey, body, keyHash, fpr, uid: Buffer.from(uid) };
}

const subpacket = (type, data) => Buffer.concat([Buffer.from([data.length + 1, type]), data]);

function signature(key, type, hashPrefix) {
  const hashed = Buffer.concat([
    subpacket(33, Buffer.concat([Buffer.from([4]), key.fpr])),
    subpacket(2, u32(created + 60)),
    ...(type === 0x13 ? [subpacket(27, Buffer.from([0x03]))] : []),
  ]);
  const header = Buffer.concat([Buffer.from([4, type, 22, 8]), u16(hashed.length), hashed]);
  const trailer = Buffer.concat([Buffer.from([4, 0xff]), u32(header.length)]);
  const digest = createHash('sha256').update(hashPrefix).update(header).update(trailer).digest();
  const sig = sign(null, digest, key.privateKey);
  const unhashed = subpacket(16, key.fpr.subarray(12));
  return packet(
    2,
    Buffer.concat([
      header,
      u16(unhashed.length),
      unhashed,
      digest.subarray(0, 2),
      mpi(sig.subarray(0, 32)),
      mpi(sig.subarray(32)),
    ]),
  );
}

function crc24(buf) {
  let crc = 0xb704ce;
  for (const byte of buf) {
    crc ^= byte << 16;
    for (let i = 0; i < 8; i++) {
      crc <<= 1;
      if (crc & 0x1000000) crc ^= 0x1864cfb;
    }
  }
  return crc & 0xffffff;
}
function armor(kind, buf) {
  const b64 = buf
    .toString('base64')
    .replace(/(.{64})/g, '$1\n')
    .replace(/\n$/, '');
  const crc = Buffer.from([(crc24(buf) >> 16) & 255, (crc24(buf) >> 8) & 255, crc24(buf) & 255]).toString(
    'base64',
  );
  return `-----BEGIN PGP ${kind}-----\n\n${b64}\n=${crc}\n-----END PGP ${kind}-----\n`;
}

function publicBlock(key) {
  const uidPacket = packet(13, key.uid);
  const certPrefix = Buffer.concat([key.keyHash, Buffer.from([0xb4]), u32(key.uid.length), key.uid]);
  return Buffer.concat([packet(6, key.body), uidPacket, signature(key, 0x13, certPrefix)]);
}

const file = readFileSync(join(dir, 'file.txt'));
const detached = (key, data) => armor('SIGNATURE', signature(key, 0x00, data));

const a = makeKey('Fixture Key A <a@fixture.test>');
const b = makeKey('Fixture Key B <b@fixture.test>');
writeFileSync(join(dir, 'pgp-a.pub.asc'), armor('PUBLIC KEY BLOCK', publicBlock(a)));
writeFileSync(join(dir, 'pgp-b.pub.asc'), armor('PUBLIC KEY BLOCK', publicBlock(b)));
writeFileSync(join(dir, 'pgp-a.fpr'), `${a.fpr.toString('hex').toUpperCase()}\n`);
writeFileSync(join(dir, 'pgp-b.fpr'), `${b.fpr.toString('hex').toUpperCase()}\n`);
writeFileSync(join(dir, 'file.txt.asc'), detached(a, file));
writeFileSync(join(dir, 'file.txt.b.asc'), detached(b, file));
const sums = Buffer.from(`${createHash('sha256').update(file).digest('hex')}  file.txt\n`);
writeFileSync(join(dir, 'SHA256SUMS'), sums);
writeFileSync(join(dir, 'SHA256SUMS.asc'), detached(a, sums));
console.log(`fixtures written (key A ${a.fpr.toString('hex')}, key B ${b.fpr.toString('hex')})`);
