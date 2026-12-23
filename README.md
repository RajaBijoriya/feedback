# FeedbackHub on Render

1. Push the extracted backend ZIP contents or the full workspace to a private Git repository. Keep render.yaml at the root. The browser-extension package manifest is included for npm workspace resolution only. No extension build runs on Render.
2. Choose New > Blueprint in Render and connect the repository. Keep the service root at repository root. Use one instance for WebSocket events. The free plan can sleep. Choose an always-on instance if delays are unacceptable.
3. Enter these values in Render only. Keep secrets out of Git and the extension.

| Variable | Value |
| --- | --- |
| MONGODB_URI | Atlas Drivers connection string with a database user granted readWrite on the target database. URL-encode credentials. |
| MONGODB_DATABASE | Exact existing database name, e.g. feedbackhub. This setting selects the database even when the URI includes a name. |
| EXTENSION_IDS | Comma-separated IDs from chrome://extensions. Unpacked copies may have different IDs. |
| RESEND_API_KEY | Resend sending key for codes and invitations |
| MAIL_FROM | FeedbackHub <reviews@your-verified-domain.example> using your verified sender |

The Blueprint generates AUTH_SECRET. If moving an existing service, set the original secret before switching clients to preserve authentication continuity. Optionally set EXTENSION_INSTALL_URL for invites. Leave VERCEL unset. TRUST_PROXY_HOPS assumes one trusted proxy hop. Verify it if adding a reverse proxy.

4. In Render open the service's Connect > Outbound and add the listed outbound IP ranges to Atlas Network Access. Restart the deployment if the initial database connection timed out. Keep the database restricted to authorized networks.
5. Open /ready on the assigned HTTPS service URL and check for {"ok":true}. Check /health for websocket mode. In extension settings sign out of the local API, enter the HTTPS origin without a path and sign in. Approve the origin permission. If packaging from the full source, run npm run package:extension -- --api https://YOUR-SERVICE.onrender.com. Keep the original extension installed until local projects are copied through the migration workflow. Switching API addresses does not copy a local MongoDB database.
6. Verify sign-in, invite a second reviewer, add a pin and attachment, then reply and resolve from the second browser. Confirm live changes and persistence after reload.

For manual setup use the build and start commands and environment settings in render.yaml. Render supplies PORT. To test the backend locally use npm ci --workspace server --include-workspace-root then npm --workspace server test. The tests use isolated MongoDB and mail fixtures.

[Render Blueprint reference](https://render.com/docs/blueprint-spec) · [Outbound IPs](https://render.com/docs/outbound-ip-addresses) · [Free service limits](https://render.com/docs/free)
