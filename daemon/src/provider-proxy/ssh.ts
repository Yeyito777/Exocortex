/** Never let SendEnv copy the daemon's environment to the SSH host.
 * The local agent can authenticate ssh itself, but is never forwarded. */
export function proxySshEnv(): Record<string, string | undefined> {
  const { HOME, USER, LOGNAME, PATH, SSH_AUTH_SOCK } = process.env;
  return { HOME, USER, LOGNAME, PATH, SSH_AUTH_SOCK };
}

/** No local interfaces, inherited port forwards or credential delegation. */
export const REMOTE_ONLY_SSH_ARGS = [
  "-a", "-x", "-o", "ClearAllForwardings=yes", "-o", "Tunnel=no", "-o", "PermitLocalCommand=no",
  "-o", "ForwardAgent=no", "-o", "GSSAPIDelegateCredentials=no", "-o", "ForwardX11=no", "-o", "EscapeChar=none",
] as const;
