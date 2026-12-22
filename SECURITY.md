# Security

Please report vulnerabilities privately through [GitHub's security advisories](https://github.com/keenanlk/wp-sandbox/security/advisories/new), not in a public issue.

The manager holds the Docker socket, which is root-equivalent on the host. Anything that gets past the `/mcp` bearer token, or lets a sandbox site reach the manager, the Docker socket, the host, your private network, another site or another site's database, or lets an unlisted visitor reach a site, is in scope. ## Fixed in 0.2.0

0.1.0 put sites on the open internet and gave their containers a route to the host and its private network. Sites on WordPress 6.9.0-6.9.4 and 7.0.0-7.0.1 were taken over through [wp2shell](https://www.wordfence.com/blog/2026/07/wp2shell-wordpress-exploit-technical-analysis-and-real-attack-data/) (CVE-2026-63030, CVE-2026-60137) within minutes of being created. If you ran 0.1.0, delete its sites, upgrade, and treat any credential stored on a site as exposed.

Vulnerabilities in WordPress or in plugins you install on a sandbox site are not.
