/**
 * A certificate that signs itself, for tests: what a service principal signs in with in
 * place of a secret. Made here, with a new key each time, so that no key is kept in a file.
 */
import { createSign, generateKeyPairSync } from "node:crypto";

const der = (tag: number, ...parts: Uint8Array[]): Buffer => {
  const content = Buffer.concat(parts);
  const length =
    content.length < 0x80
      ? [content.length]
      : content.length < 0x100
        ? [0x81, content.length]
        : [0x82, content.length >> 8, content.length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), content]);
};
const sequence = (...parts: Uint8Array[]) => der(0x30, ...parts);
/** sha256WithRSAEncryption, with the NULL its parameters are. */
const SIGNED_WITH = sequence(der(0x06, Buffer.from([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b])), der(0x05));
const utcTime = (at: Date) => der(0x17, Buffer.from(`${at.toISOString().replace(/[-:T]/g, "").slice(2, 14)}Z`));
const pem = (label: string, bytes: Uint8Array) =>
  `-----BEGIN ${label}-----\n${(
    Buffer.from(bytes)
      .toString("base64")
      .match(/.{1,64}/g) ?? []
  ).join("\n")}\n-----END ${label}-----\n`;

export interface SelfSignedCertificate {
  /** The certificate alone: what the directory is given. */
  certificate: string;
  /** The certificate and its private key in one text: what the principal's file holds. */
  withKey: string;
}

export function selfSignedCertificate(name = "lanterna-rubra-test"): SelfSignedCertificate {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  // commonName, in a name of one part.
  const subject = sequence(der(0x31, sequence(der(0x06, Buffer.from([0x55, 0x04, 0x03])), der(0x0c, Buffer.from(name)))));
  const now = Date.now();
  const body = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.from([0x01, ...crypto.getRandomValues(new Uint8Array(8)).map((byte) => byte & 0x7f)])),
    SIGNED_WITH,
    subject,
    sequence(utcTime(new Date(now - 3_600_000)), utcTime(new Date(now + 365 * 86_400_000))),
    subject,
    publicKey.export({ type: "spki", format: "der" }),
  );
  const signature = createSign("RSA-SHA256").update(body).sign(privateKey);
  const certificate = pem("CERTIFICATE", sequence(body, SIGNED_WITH, der(0x03, Buffer.from([0]), signature)));
  return { certificate, withKey: certificate + privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
}
