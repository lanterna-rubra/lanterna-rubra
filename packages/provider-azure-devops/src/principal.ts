import { constants, createHash, sign, X509Certificate } from "node:crypto";

import { ProviderError, untrustedCertificate, withoutTrailingSlashes } from "@lanterna-rubra/core";

import type { AzureDevOpsCredential } from "./client.ts";

/** Azure DevOps, as Microsoft Entra ID knows it: the resource every token of a principal is asked for. */
export const AZURE_DEVOPS_RESOURCE = "499b84ac-1321-427f-aa17-267ca6975798";
const DEFAULT_AUTHORITY = "https://login.microsoftonline.com";
/** A token is renewed when less than this is left of it: no request goes out with one that runs out on the way. */
const RENEW_BEFORE_MS = 5 * 60_000;
/** How long the statement a certificate signs is good for. */
const ASSERTION_SECONDS = 300;

export interface ServicePrincipalOptions {
  /** The directory (tenant) of Microsoft Entra ID the principal is of. */
  tenantId: string;
  /** The application (client) id of the principal. */
  clientId: string;
  /** A client secret. This, or a certificate. */
  clientSecret?: string;
  /** A certificate and its private key, as PEM, in one text. This, or a secret. */
  certificate?: string;
  /** Where Microsoft Entra ID is. `https://login.microsoftonline.com` unless a test says otherwise. */
  authority?: string;
  fetch?: typeof fetch;
  now?(): number;
}

/** A credential whose token runs out: when the one it holds does. */
export interface ServicePrincipalCredential extends AzureDevOpsCredential {
  token(): Promise<string>;
  /** When the token last given runs out, as an ISO timestamp. Absent before the first. */
  expiresAt(): string | undefined;
}

const base64url = (value: Buffer | string): string => Buffer.from(value).toString("base64url");

/**
 * What a principal says of itself in place of a secret: a statement that it is who it is, for
 * this directory and for a few minutes, signed with the private key of a certificate the
 * directory holds the public half of.
 */
export function clientAssertion(options: { clientId: string; audience: string; certificate: string; now: number }): string {
  // One text holds both: the certificate, which says which key the directory is to check with, and the key that signs.
  const block = (kind: RegExp) => options.certificate.match(new RegExp(`-----BEGIN (${kind.source})-----[\\s\\S]*?-----END \\1-----`))?.[0];
  const certificate = block(/CERTIFICATE/);
  const key = block(/(?:RSA )?PRIVATE KEY/);
  if (certificate === undefined)
    throw new ProviderError(
      "The certificate of the Azure DevOps service principal could not be read: the file holds no certificate in PEM",
    );
  if (key === undefined)
    throw new ProviderError(
      "The certificate of the Azure DevOps service principal cannot sign: the file has to hold its private key in PEM beside the certificate, and not one protected by a passphrase",
    );
  let thumbprint: Buffer;
  try {
    thumbprint = createHash("sha256").update(new X509Certificate(certificate).raw).digest();
  } catch {
    throw new ProviderError("The certificate of the Azure DevOps service principal could not be read: it is not a certificate in PEM");
  }
  const seconds = Math.floor(options.now / 1000);
  // As the directory documents it: PS256, and the certificate named by the SHA-256 of its DER encoding.
  const header = base64url(JSON.stringify({ alg: "PS256", typ: "JWT", "x5t#S256": base64url(thumbprint) }));
  const claims = base64url(
    JSON.stringify({
      aud: options.audience,
      iss: options.clientId,
      sub: options.clientId,
      jti: crypto.randomUUID(),
      nbf: seconds - 60,
      exp: seconds + ASSERTION_SECONDS,
    }),
  );
  try {
    const signature = sign("sha256", Buffer.from(`${header}.${claims}`), {
      key,
      padding: constants.RSA_PKCS1_PSS_PADDING,
      saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
    });
    return `${header}.${claims}.${base64url(signature)}`;
  } catch {
    throw new ProviderError("The certificate of the Azure DevOps service principal cannot sign: its private key has to be an RSA key");
  }
}

/**
 * A service principal of Microsoft Entra ID, as a credential: its token is asked for when
 * first needed, kept, and asked for again before it runs out. Several requests at once wait
 * for one answer. Neither the secret nor a token is ever in a message.
 */
export function servicePrincipal(options: ServicePrincipalOptions): ServicePrincipalCredential {
  if ((options.clientSecret === undefined) === (options.certificate === undefined))
    throw new ProviderError("An Azure DevOps service principal signs in with a client secret or with a certificate: one of them, not both");
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const endpoint = `${withoutTrailingSlashes(options.authority ?? DEFAULT_AUTHORITY)}/${encodeURIComponent(options.tenantId)}/oauth2/v2.0/token`;
  let held: { token: string; expiresAt: number } | undefined;
  let asking: Promise<string> | undefined;

  const ask = async (): Promise<string> => {
    const form = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: options.clientId,
      scope: `${AZURE_DEVOPS_RESOURCE}/.default`,
    });
    if (options.clientSecret !== undefined) form.set("client_secret", options.clientSecret);
    else {
      form.set("client_assertion_type", "urn:ietf:params:oauth:client-assertion-type:jwt-bearer");
      form.set(
        "client_assertion",
        clientAssertion({ clientId: options.clientId, audience: endpoint, certificate: options.certificate as string, now: now() }),
      );
    }
    let response: Response;
    try {
      response = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: form.toString(),
      });
    } catch (error) {
      throw new ProviderError(
        `Microsoft Entra ID could not be reached for the token of the Azure DevOps service principal: ${untrustedCertificate(error, endpoint) ?? (error as Error).message}`,
      );
    }
    const answer = (await response.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };
    if (!response.ok || typeof answer.access_token !== "string") {
      // The first line says what is wrong; the rest are identifiers of the request.
      const why = (answer.error_description ?? answer.error ?? `HTTP ${response.status}`).split(/\r?\n/)[0];
      throw new ProviderError(`Microsoft Entra ID gave the Azure DevOps service principal no token: ${why}`);
    }
    const seconds = typeof answer.expires_in === "number" && answer.expires_in > 0 ? answer.expires_in : 3600;
    held = { token: answer.access_token, expiresAt: now() + seconds * 1000 };
    return held.token;
  };

  return {
    async token() {
      if (held && held.expiresAt - now() > RENEW_BEFORE_MS) return held.token;
      asking ??= ask().finally(() => {
        asking = undefined;
      });
      return asking;
    },
    expiresAt: () => (held ? new Date(held.expiresAt).toISOString() : undefined),
  };
}
