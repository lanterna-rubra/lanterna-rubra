import {
  type Identity,
  SignInError,
  type SignInProvider,
  type SignInRequest,
  untrustedCertificate,
  withoutTrailingSlashes,
} from "@lanterna-rubra/core";

export interface GitHubSignInOptions {
  /** The client id and secret of the GitHub App — not its App ID. */
  clientId: string;
  clientSecret: string;
  /** The REST API: `https://api.github.com`, or `https://HOSTNAME/api/v3` on GitHub Enterprise Server. */
  apiUrl?: string;
  /** Where people sign in: `https://github.com`, or the server's own address on GitHub Enterprise Server. */
  webUrl?: string;
  fetch?: typeof fetch;
}

const DEFAULT_API = "https://api.github.com";
const API_VERSION = "2022-11-28";

/** Where the web pages of the GitHub behind an API address are: github.com, or the host of an Enterprise Server. */
export function webUrlForApi(apiUrl: string = DEFAULT_API): string {
  const url = new URL(apiUrl);
  if (url.hostname === "api.github.com") return "https://github.com";
  return url.origin;
}

const HEADERS = { accept: "application/vnd.github+json", "x-github-api-version": API_VERSION, "user-agent": "lanterna-rubra" };

/**
 * Sign-in through GitHub, with the web application flow of a GitHub App
 * (docs.github.com: "Generating a user access token for a GitHub App"), PKCE included.
 *
 * The user access token GitHub issues is used for one request — who is this — and then revoked.
 * It carries no permission of its own that this needs: the App's permissions are not touched.
 */
export function githubSignIn(options: GitHubSignInOptions): SignInProvider {
  const apiUrl = withoutTrailingSlashes(options.apiUrl ?? DEFAULT_API);
  const webUrl = withoutTrailingSlashes(options.webUrl ?? webUrlForApi(apiUrl));
  const call = options.fetch ?? fetch;
  const basic = `Basic ${Buffer.from(`${options.clientId}:${options.clientSecret}`).toString("base64")}`;

  /** Best effort: the token expires by itself, and a failure here must not undo a sign-in. */
  const revoke = async (token: string): Promise<void> => {
    try {
      await call(`${apiUrl}/applications/${encodeURIComponent(options.clientId)}/token`, {
        method: "DELETE",
        headers: { ...HEADERS, authorization: basic, "content-type": "application/json" },
        body: JSON.stringify({ access_token: token }),
      });
    } catch {
      // Nothing to do, and nothing to tell: the token is not kept either way.
    }
  };

  return {
    id: "github",
    label: "GitHub",
    authorizeUrl(request: SignInRequest): string {
      const url = new URL(`${webUrl}/login/oauth/authorize`);
      url.searchParams.set("client_id", options.clientId);
      url.searchParams.set("redirect_uri", request.redirectUri);
      url.searchParams.set("state", request.state);
      url.searchParams.set("code_challenge", request.challenge);
      url.searchParams.set("code_challenge_method", "S256");
      return url.toString();
    },
    async identify(answer): Promise<Identity> {
      let exchanged: Response;
      try {
        exchanged = await call(`${webUrl}/login/oauth/access_token`, {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/json", "user-agent": HEADERS["user-agent"] },
          body: JSON.stringify({
            client_id: options.clientId,
            client_secret: options.clientSecret,
            code: answer.code,
            redirect_uri: answer.redirectUri,
            code_verifier: answer.verifier,
          }),
        });
      } catch (error) {
        throw new SignInError(`GitHub could not be reached (${untrustedCertificate(error, webUrl) ?? (error as Error).message})`);
      }
      // GitHub reports a refused exchange in the body, not always in the status.
      const body = (await exchanged.json().catch(() => ({}))) as { access_token?: unknown; error?: unknown; error_description?: unknown };
      if (!exchanged.ok || typeof body.access_token !== "string" || body.access_token === "") {
        const reason = typeof body.error === "string" ? body.error : `HTTP ${exchanged.status}`;
        const detail = typeof body.error_description === "string" ? `: ${body.error_description}` : "";
        throw new SignInError(`GitHub did not accept the sign-in (${reason}${detail})`);
      }
      const token = body.access_token;
      try {
        const response = await call(`${apiUrl}/user`, { headers: { ...HEADERS, authorization: `Bearer ${token}` } });
        if (!response.ok) throw new SignInError(`GitHub did not say who signed in (HTTP ${response.status})`);
        const user = (await response.json()) as { id?: unknown; login?: unknown; name?: unknown; email?: unknown; avatar_url?: unknown };
        if (typeof user.id !== "number" || typeof user.login !== "string" || user.login === "") {
          throw new SignInError("GitHub's answer does not name an account");
        }
        const identity: Identity = { provider: "github", id: String(user.id), login: user.login };
        if (typeof user.name === "string" && user.name !== "") identity.name = user.name;
        if (typeof user.email === "string" && user.email !== "") identity.email = user.email;
        if (typeof user.avatar_url === "string" && user.avatar_url !== "") identity.avatarUrl = user.avatar_url;
        return identity;
      } catch (error) {
        if (error instanceof SignInError) throw error;
        throw new SignInError(`GitHub could not be reached (${untrustedCertificate(error, apiUrl) ?? (error as Error).message})`);
      } finally {
        await revoke(token);
      }
    },
  };
}
