# Security

Please report vulnerabilities privately through [GitHub's security advisories](https://github.com/keenanlk/wp-sandbox/security/advisories/new), not in a public issue.

The manager holds the Docker socket, which is root-equivalent on the host. Anything that gets past the `/mcp` bearer token, or lets a sandbox site reach the manager, the Docker socket or another site's database, is in scope. Vulnerabilities in WordPress or in plugins you install on a sandbox site are not.
