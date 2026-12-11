# One-click cloud AI provider (AWS Bedrock, Google Vertex AI)

A new factory starts with an **empty model catalog**. On first login the admin connects a provider and picks the models
the factory offers. The easiest provider is the AI service of the cloud the factory already runs on:

| Factory runs on | One-click provider | Identity used | API key |
|---|---|---|---|
| AWS | **AWS Bedrock** | the gatekeeper-egress task role | none |
| Google Cloud | **Google Vertex AI** (Gemini, and Claude on Vertex) | the gatekeeper-egress VM service account | none |

API-key providers (Anthropic, OpenAI, xAI, Gemini API, custom OpenAI-compatible endpoints) stay available as other options.

```mermaid
flowchart LR
  A[Admin: Models & Providers<br/>No models are set up yet] -->|Set up AWS Bedrock / Google Vertex AI| B[Console]
  B -->|GET /api/v1/models/cloud-providers<br/>POST /api/v1/models/cloud-scan| C[Control plane]
  C -->|POST /internal/cloud-models<br/>service token| D[gatekeeper-egress<br/>cloud identity]
  D -->|ListFoundationModels, ListInferenceProfiles,<br/>GetFoundationModelAvailability| E[(Bedrock)]
  D -->|publishers/*/models| F[(Vertex AI)]
  B -->|POST /api/v1/models/admit<br/>provider + region, no vendor| C
```

## What the admin sees

1. **Models & Providers** shows "No models are set up yet." with a **Set up AWS Bedrock** (or **Set up Google Vertex AI**)
   button, labelled "One click, no API key". The button appears only when the factory's identity can reach that service.
2. One click lists the chat models the service offers in this deployment's region, each with an access badge:
   - **Ready to use**: the factory can call it now.
   - **Needs access** (Bedrock): the AWS account has not turned the model on (for example Anthropic models need a short
     use-case form first). The row says what to do and links to the Bedrock model catalog. It cannot be picked yet.
   - **Check access** (Claude on Vertex): partner models must be enabled once in Vertex AI Model Garden and need quota.
     Google offers no free check, so the row links to Model Garden; probe the model after admitting it.
   - **Not in this region**: Bedrock does not offer it here.
3. A few ready models with a known reference price are pre-selected. The admin changes the selection, sets prices
   (per million tokens), and admits them. They are written to the catalog by `provider` and `region`, with no vendor key.

The **Onboard AI Provider** dialog shows the same cloud options at the top ("Your cloud's AI service (no API key
needed)"), with the native one marked **Recommended**. The other cloud's provider is listed but disabled, with the
reason (for example "This factory has no AWS identity").

## What is listed

- **Bedrock**: text-output foundation models that are active and callable on demand, plus, for models that run only
  through a cross-region inference profile, that region's geography profile (`us.`, `eu.`, `apac.`...) or else the
  `global.` one. Embedding, rerank and speech models are left out. Access comes from `GetFoundationModelAvailability`.
- **Vertex AI**: Gemini (`google`) and Claude (`anthropic`) publisher models. A model offered in the deployment region
  is admitted with that region; otherwise with `global`. Experimental, embedding, image, speech and live models are
  left out.

Nothing is invoked while listing; these are free catalog calls.

## Permissions

- AWS landing zone: the gatekeeper-egress role has `bedrock:InvokeModel` (calls) and `bedrock:ListFoundationModels`,
  `bedrock:ListInferenceProfiles`, `bedrock:GetFoundationModelAvailability` (listing and access checks; these support
  no resource scoping). The task gets `AWS_REGION`. An older install without the listing grants still lists nothing
  (the scan reports a permission error); without only the availability grant, models show **Check access**.
- GCP landing zone: the gatekeeper-egress service account has `roles/aiplatform.user`, and `aiplatform.googleapis.com`
  is enabled. That is enough to list publisher models and call Gemini.

## API and MCP

| REST | MCP tool | Privilege |
|---|---|---|
| `GET /api/v1/models/cloud-providers` | `list_cloud_model_providers` | `models.manage` |
| `POST /api/v1/models/cloud-scan {"provider":"bedrock"\|"vertex"}` | `scan_cloud_models` | `models.manage` |
| `POST /api/v1/models/admit {"name","id","provider","region","price"}` | `admit_model` | `models.manage` |

So the Factory Manager (or any admin agent) can run the same setup without the console.
