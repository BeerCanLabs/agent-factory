# Optional connector packages

A fresh factory install does not enable these packages. Each folder is one connector: the skill or adapter notes, the system definitions (how the factory connects to the service), and the egress routes that service needs.

Add a package only when the adopter chooses that service:

```bash
factory connector list
factory connector add gmail
```

The console Systems & Egress screen lists the same packages. An admin can add one there and grant its routes to an owner-built agent. Adding a package proposes and approves its systems. When the package bundles a skill that is not already registered, adding it registers that skill so the console can adopt it. It does not grant any agent those routes, it does not store credentials, and it does not adopt the skill onto an agent. An admin still grants the route on the agent, supplies the OAuth client, bot token, or API key, and adopts the skill. The Gmail package includes Calendar read (`google-calendar` and `calendar.readonly`); adding it still does not grant those routes.

## Packages

| Package | What it reuses | What adding it creates |
| --- | --- | --- |
| `gmail` | Donna's Gmail skill, Calendar read path, and Google gatekeeper-egress client | `google`, `google-oauth`, `google-gmail`, `google-calendar` |
| `hotmail` | Higgins's Microsoft Graph client and Hotmail mail operations | `microsoft`, `microsoft-graph` |
| `discord` | The existing Discord ingress adapter and Discord system | `discord` |
| `buzz` | The existing Buzz ingress head and Buzz egress route | `buzz` |
| `tavily-search` | BeerCanLabs/skill-tavily-search | `tavily` |

## Slack

Slack is not a package here. `packages/gatekeeper/src/ingress/slack.ts` exists, but `server.ts` does not start the Slack adapter, and live Slack app registration was deferred. Packaging it would present Slack as a finished connector.

## Fresh install

Landing zones start with an empty systems catalog and a default policy that grants no Discord, Gmail, Hotmail, Buzz or Tavily search routes. Model routes stay on the gatekeeper-egress. Connector packages sit in this directory until an admin adds one.
