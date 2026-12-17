# Security

SubSmelt is a single-user administration service, not a multi-user security boundary.
By default it listens on all interfaces and has **no authentication**; anyone who
can connect can read library paths, logs and job data, change settings, start
work that incurs charges, and cause the service to access configured files and
backends. Settings responses redact configured secrets, but that is not a
substitute for access control. Use only on a network where every reachable
client is trusted; LAN membership alone does not make a network trustworthy.
Do not expose the default service to the internet.

## Translation privacy

The model you select receives subtitle text. SubSmelt also sends a separate
request to translate the media title, which it derives from the video or
subtitle file name. Opening a finished translation in **Preview** can trigger
that request if the title is missing.

For private media, use local models for every connection the job can use,
including fallback and parallel connections. If you use speech recognition,
check where the Whisper backend runs before sending audio or video.

Translated titles are stored in `.subsmelt_titles.json` beside the output
subtitles. Treat those files, logs, and [backups](backup-restore.md) as
private. Before sharing screenshots or logs, remove titles, paths, server
addresses, credentials, and subtitle text.

## Host allow-list

`SUBSMELT_ALLOWED_HOSTS` guards ingress. Unset, SubSmelt accepts a request only
when its HTTP Host is an IP address (IPv6 in brackets, e.g. `[::1]:3000`) or
`localhost`, on any port. Any other name gets 403 with a message that names
this variable. To open SubSmelt by a name, set the variable to a
comma-separated list of exact Host authorities, for example
`127.0.0.1:3000,localhost:3000,192.0.2.10:3000,subs.example.com`. The list replaces the
default, so include every IP address and port you use as well. Matching is
case-insensitive, includes the port when present, and also applies to reads,
static files, SSE, and health checks. No wildcards, schemes, paths, or
forwarded host headers are accepted. A configured empty or malformed list
prevents startup. Either way this blocks browser DNS rebinding through a
name SubSmelt does not answer to, including same-origin GET requests; it
does not stop a direct client forging an allowed Host or an attacker who
controls an allowed hostname.

## Reverse proxy

For authenticated remote ingress, place a TLS reverse proxy with authentication
in front of SubSmelt, preserve the original `Host` header and configure its
exact public authority in the allow-list.
Bind the backend to loopback or a private container network and firewall it so
clients cannot bypass the proxy. In Docker, `HOST=127.0.0.1` inside the container
is not accessible from a separate proxy container; use a private network instead.
The proxy must overwrite untrusted forwarding headers. This does not secure the
separate Whisper backend: isolate and authenticate it independently.

## Health check and cross-site guard

The bundled Docker health check sends an unauthenticated request to
`127.0.0.1:<PORT>`; it will fail if `SUBSMELT_ALLOWED_HOSTS` is set without
`127.0.0.1:<PORT>`. Host validation intentionally does not exempt `/api/health`.
The existing cross-site request guard blocks common browser cross-origin writes,
but is not authentication and, without a configured host allow-list, cannot
prevent DNS rebinding. Non-browser clients can forge browser headers.
Scripts that use legacy `GET /api/models` should send `X-SubSmelt-Client: cli`.
Model discovery also accepts a JSON `POST /api/models` request.

## Media folders

Media subfolder checks reject traversal and resolve existing symlinks (including
existing ancestors of new paths); symlinks that resolve outside the media root
or are dangling are refused. This is a point-in-time check, **not** an atomic
filesystem sandbox: a local process able to replace paths/symlinks between
validation and use can redirect later operations, and other file operations and
external downloaders are not all covered by this helper. Restrict write access to
media directories to trusted users and run the service with least filesystem
privilege. Do not mount sensitive host directories into the container.
