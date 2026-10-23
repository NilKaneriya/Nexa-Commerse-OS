# n8n licensing and client access

Checked 2026-10-22 against n8n's official [license FAQ](https://docs.n8n.io/n8n-community-license/community-license/license-faq). This is a reading of public documentation, **not legal advice**. Confirm with n8n before any commercial launch.

## What the Community Edition (Sustainable Use License) allows, per the FAQ

- Running workflows on our own instance for clients **as long as clients cannot create or edit them**.
- Using n8n as a backend engine when end users **do not access the n8n UI or configure workflows**.
- Charging for building, setting up and maintaining workflows, plus training and consulting.

## What it does not allow

- Hosting n8n as a service where clients build workflows.
- External users building or configuring workflows through our product, including through a custom UI, API, MCP or an AI agent.
- Removing n8n branding and offering it as is (white-labelling).

For edge cases n8n points to license@n8n.io, and to sales@n8n.io for commercial or embed licensing.

## Decisions for this project

1. **Clients never receive access to the n8n editor, n8n credentials, or any API that creates or changes workflows.** Workflow definitions live in `automation/n8n/workflows/` and are deployed by us only.
2. n8n binds to localhost in development. In production it must sit on a private network, behind our own access controls, reachable only by our API and our staff.
3. Clients see **outputs** (run history, results, approvals) through the Nexa dashboard, which reads from our API, not from n8n.
4. The dashboard's "Run now" buttons trigger **fixed, pre-built** workflows. Users cannot choose or edit workflow logic. If we ever let clients configure automations themselves, that needs a commercial n8n agreement first.
5. Core business logic stays in the API. n8n only schedules and orchestrates, so the product does not depend on n8n for its value, and n8n can be replaced.

## Open question for you

Selling a managed service where Nexa runs the automations for each client is within the FAQ as long as the clients cannot edit workflows. If you plan a self-service "build your own automation" feature, ask n8n for an embed licence quote before building it.
