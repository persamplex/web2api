# Security

Run the service behind HTTPS when administrators connect remotely. Use the supported unprivileged container and leave the Chromium sandbox on. Keep access to the Docker host and data volume restricted. The volume contains the database and, by default, the browser session encryption key. An externally supplied `DATA_ENCRYPTION_KEY` must encode exactly 32 random bytes in Base64 and must be retained for restoring sessions.

Keep `PRIVATE_BROWSER_ORIGINS` empty unless an authorized private service needs to be reached. Use exact origins. The scoped, DNS-resolving proxy blocks non-global destinations by default. For defense in depth, apply infrastructure-level outbound network controls. Treat allowlisted sites and the data returned by them as untrusted. Do not copy passwords, tokens, private URLs or secret-bearing selectors into AI prompts.

Report suspected security issues privately to the repository owner.
