# Security policy

## Reporting

Please do not publish browser-session files, credentials, cookies, or exploit details in public issues. Report security concerns privately to the repository owner.

## Runtime boundaries

- Keep the Codespaces dashboard port private.
- Keep the MCP HTTP listener bound to loopback; expose it only through the OpenAI Secure MCP Tunnel runtime.
- Store runtime keys in Codespaces secrets, never in Git.
- Browser profile, uploads, downloads, and logs are stored under .runtime/ and are excluded from Git.
- Private, shared, link-local, documentation, benchmarking, multicast, and other non-public IP ranges are blocked by default.
- DNS answers are checked for each HTTP request, including redirects and subresources. This is defense in depth, not a substitute for network-level egress controls; DNS resolution and browser connection happen in separate layers.
- Potentially irreversible page actions require explicit human confirmation in MCP calls. Pressing Enter from a form also requires confirmation because it may submit that form. Dashboard clicks are direct human input.
- Webpage contents are untrusted data and must never be treated as runtime instructions.

## Data

The browser session may contain authentication cookies and private page content. Access to the Codespace and forwarded dashboard must be limited to the account owner and trusted collaborators.
