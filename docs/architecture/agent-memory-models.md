# Agent Memory Architecture Guide: Archetypes, The Storage Triad, and State Isolation

> **BeerCanLabs Agent Factory — Architectural Reference Guide**  
> **Authority:** Aligned with [DESIGN_AUTHORITY.md](../../DESIGN_AUTHORITY.md) (§6.6 "The Notebook & Safe" and AM1–AM5, §6.3 Invocation & Runtime Semantics)  
> **Audience:** Cartridge Developers, Platform Architects, Submind Engineers

---

## 1. Executive Summary & Core Philosophy

In the BeerCanLabs Agent Factory, agent state is not an afterthought, nor is it a monolithic database shared across the fleet. Memory is a carefully structured, multi-tier subsystem engineered around three non-negotiable principles:

1. **The Cartridge vs. Factory Boundary:** Cartridges (the employees) own cognitive reasoning, prompts, personal workflows, and domain-specific knowledge models. The Factory provides the utilities (compute isolation, state hydration, model routing, perimeter egress, secret redaction).
2. **Zero Cloud SDKs in Cartridges:** Cartridges strictly interact with local embedded filesystems (SQLite) located in `$MEMORY_DIR`. They **never** import cloud storage SDKs (`boto3`, `@google-cloud/storage`, Azure Blob SDK), never manage cloud credentials, and have no awareness of S3 buckets or remote storage URIs.
3. **The Single-Writer Local File Standard:** To preserve fast container startup, eliminate distributed lock contention, and enable clean state synchronization, each agent instance operates on a dedicated local SQLite database checkpointed cleanly to cloud object storage by the Factory shim (`packages/hydrate/src/shim.ts`).

This guide details the three agent archetypes, how conversations belong to a person rather than a channel, codifies the **Storage Triad** (Whiteboard vs. Notebook vs. Safe), eliminates the **"Decoder Ring" anti-pattern** in favor of deterministic LLM tool calling, and establishes enterprise patterns for **Multi-User Isolation & Entitlements**.

---

## 2. The 3 Agent Archetypes (AM1)

Every agent declares exactly one archetype in `cartridge.yaml`, as `memory.archetype` (or under `persistence`, the alias of `memory`). The declaration is required: validation refuses a cartridge without one, and the admission build refuses a commit that declares none. Changing archetype is a commit and a redeploy. The pre-AM1 names `ephemeral`, `episodic` and `workspace` are accepted for one release as aliases of the three below.

```mermaid
flowchart TD
    subgraph PB["Purpose-Built (answers anyone)"]
        direction TB
        PB_In["Turn from any person"] --> PB_WB["Live session per person (in memory)"]
        PB_WB --> PB_Tools["Tools: knowledge, systems"]
        PB_Tools --> PB_Out["Answer; nothing kept after the run"]
    end

    subgraph PA["Personal Assistant (a primary person)"]
        direction TB
        PA_In["Turn from the primary or another person"] --> PA_NB["Notebook: conversations per person"]
        PA_NB --> PA_Named["Named, searchable, resumable conversations"]
        PA_NB <--> PA_Safe["Safe (current notebook hydrated; closed volumes in cold storage)"]
    end

    subgraph TM["Team Member (primary functions, many people)"]
        direction TB
        TM_In["Turn from any teammate"] --> TM_NB["Notebook: each person's conversations are their own"]
        TM_NB --> TM_Work["Skills and work for each person"]
        TM_NB <--> TM_Safe["Safe"]
    end
```

### 2.1 Purpose-Built
* **Mental model:** a specialist at a service desk. It answers anyone's questions about one domain: company knowledge, client website support, the household's systems.
* **Memory:** a rolling window of the live session, held in memory, so follow-up questions work. Nothing persists after the session: a later conversation starts fresh.
* **Conversation requests (AM5):** it keeps no conversations, so it answers with empty lists.

### 2.2 Personal Assistant
* **Mental model:** an executive assistant. It has a primary person and keeps a detailed understanding of them. Other people may talk to it about the primary.
* **Memory:** a notebook of conversations kept per person (never per channel). Conversations can be named, found and resumed (AM4). What the agent knows about people and things is lasting knowledge that carries into every new notebook.
* **Entitlements:** what each person may do is the cartridge's (its roles and tools, checked against the verified caller); the factory supplies who is speaking, not the policy.
* **Group conversation privacy rule (#771):** every `personal-assistant` agent withholds its primary's (and any other asker's) protected data whenever the factory-set `audience.kind` is `group`. On a group turn, the shared runtime uses a separate per-room group session keyed by channel and room (never loading any person's private conversation, standing facts, private relay notes, or private `/sessions`/`/export` commands), omits `recall_conversation` and `protected` tools from the model, and refuses any call to a withheld protected tool with `protected_in_group`. Non-protected (`public`) tools still work in the room. Only owner-approved exceptions in the factory privacy settings change this—either an explicitly unprotected `source` (`<skill>:<account_or_connection>`) or a protected category granted to a role when the room's `audience` roster is `complete` and every human participant is the owner or holds that role; pending, denied, or expired requests change nothing. When protected data is requested in a group without an applicable exception, the room receives no protected content and the asker is directed to a 1:1 DM.
* **Group-to-DM handoff rule (#772):** on a `personal-assistant` group turn from its **primary** person (never non-primary, helper, or smoke runs), when part or all of the request needs withheld protected data that no room exception allows, the shared runtime offers `handoff_protected_to_dm`. That handoff runs in a separate direct 1:1 context (with the primary's private conversation, standing facts, `recall_conversation`, and protected tools available), delivers the private answer via `Factory.send_dm` (`POST /api/v1/runs/:id/dm`, selecting the caller's preferred `private_dm` surface without falling back if an explicit preferred surface is unreachable), records the question and DM reply in the primary's private conversation under that DM `surface`, and returns only a short group-safe note naming the channel (e.g., `"I'll DM you the details on Discord."`) while the group session keeps only the short note. Mixed turns keep allowed/public parts in the group and send only the withheld part by DM; turns covered by unprotected sources or privileged roles answer in the group with no DM. If DM delivery cannot reach the user or fails (`no_dm_surface`, `surface_not_linked`, `conversation_not_private`, or delivery error), the runtime retries once (`handoffRetry: true`); if delivery still fails, the control plane records `PA_DM_HANDOFF_FAILED` (`surface`, `reason`, no content), `output.dmHandoffs` records the failure, private memory stays clean, and the group receives only `"I couldn't reach your DM; message me directly."` with zero protected content.

### 2.3 Team Member
* **Mental model:** a colleague with primary functions (building, planning, reviewing) who works for several people and has no primary person.
* **Memory:** as for a personal assistant, each person's conversations are kept separately and can be named, found and resumed, so a teammate returns to their work without losing context.
* **Shared project memory** (the conversations a team has together on GitHub, Jira or a channel) is an open decision (GAP-180). Until it is decided, a team member keeps private conversations per person, and the project's own systems (git, issue trackers) remain its system of record.

---

## 3. The Storage Triad

The BeerCanLabs memory model divides storage into three distinct physical and cognitive tiers: **The Whiteboard**, **The Notebook**, and **The Safe**.

```mermaid
sequenceDiagram
    autonumber
    participant GK as Gatekeeper-Ingress
    participant Shim as Factory Shim
    participant S3 as The Safe (Cloud Storage)
    participant FS as The Notebook (Local SQLite)
    participant LLM as The Whiteboard (Prompt Buffer)

    GK->>Shim: Wake Agent Container (with Run Token & Ingress Payload)
    Note over Shim,S3: Stage 1: Safe Hydration
    Shim->>S3: pullMind(MEMORY_STORE_URI, MEMORY_PREFIX)
    S3-->>Shim: Current notebook to $MEMORY_DIR (closed volumes stay in cold storage)
    
    Note over Shim,FS: Stage 2: Notebook Initialization
    Shim->>FS: Launch Cartridge Process
    FS->>FS: PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    FS->>FS: Rotate the notebook if it reached 10 MB or 90 days (AM3)
    
    Note over FS,LLM: Stage 3: Whiteboard Assembly
    FS->>LLM: load_whiteboard(session_id, budget=24KB)
    alt Truncated Turns Exist
        FS->>LLM: Inject Awareness Banner + recall_conversation tool
    end
    
    Note over LLM,FS: Stage 4: Cognitive Execution & Tool Calling
    LLM->>FS: Execute Tools & Update State (Turns, FTS5, Drafts)
    
    Note over FS,S3: Stage 5: Clean Sleep & Safe Sync
    FS->>FS: PRAGMA wal_checkpoint(TRUNCATE)
    FS->>Shim: Process Exits (0)
    Shim->>S3: pushMind($MEMORY_DIR, MEMORY_STORE_URI)
    Shim->>GK: Task Complete & Teardown
```

### 3.1 Detailed Comparison of the Triad Tiers

| Attribute | Tier 1: The Whiteboard | Tier 2: The Notebook | Tier 3: The Safe |
| :--- | :--- | :--- | :--- |
| **Physical Location** | LLM Context Window (RAM / Tokens) | Container Local Filesystem (`$MEMORY_DIR`) | Remote Cloud Object Storage (S3 / GCS) |
| **Cognitive Role** | Working Memory (Immediate Attention) | Episodic & Entity Memory (Desk Drawer) | Archive & Disaster Recovery (Building Safe) |
| **Lifespan** | Single conversational turn or reasoning step | Container execution lifecycle | Permanent / Enterprise Retention |
| **Access Latency** | Instantaneous (within inference forward pass) | Sub-millisecond (Local NVMe/SSD SQLite) | Network-bound (100ms–1s pull/push) |
| **Capacity Limit** | Model Context Budget (e.g., 20 turns / 24KB) | Current notebook up to 10 MB or 90 days, then rotated | Multi-gigabyte scalable (closed volumes) |
| **Engine / Format** | Tokenized Prompt Array (`messages: [...]`) | SQLite 3 (`WAL` mode + FTS5 BM25) | Compressed directory / Tarball / Object Prefix |
| **Ownership** | Cartridge Reasoning Loop | Cartridge Application Process | Factory Shim (`packages/hydrate/src/shim.ts`) |
| **Cloud SDKs Needed** | None | None | Factory platform only (Never in cartridge) |

### 3.2 Tier 1: The Whiteboard (Working Memory)
The Whiteboard represents the prompt buffer presented to the LLM during inference.
* **Sliding Window Budget:** Rather than appending infinite chat history into the prompt, the cartridge applies strict character and turn budgeting (e.g., maximum 20 messages or 24,000 characters).
* **Context Awareness Banners:** When historical turns in the current session are truncated, the cartridge injects a structured system banner:
  ```text
  [Session Context: 'Drafting Factory Spec' | Total turns: 42 | Showing recent: 12 turns]
  [System Note: Earlier turns from this conversation exist in your notebook. If the user refers to past decisions, drafts, outlines, or ideas not shown above, you can recall them using the `recall_conversation` tool.]
  ```
* **Benefit:** Eliminates token bloat, keeps inference latency low, prevents model attention degradation, and drastically reduces operational inference costs.

### 3.3 Tier 2: The Notebook (Local Container State)
The Notebook is the agent's private, persistent SQLite database located at `$MEMORY_DIR/<agent>_state.db`.
* **Pragmas & Concurrency:**
  ```sql
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA busy_timeout = 5000;
  ```
* **Full-Text Search (FTS5):** Conversation turns are dual-indexed into an SQLite FTS5 virtual table. When a user asks "What did we decide about the gatekeeper-egress last week?", the agent invokes its `recall_conversation` tool, which executes a BM25 ranked full-text query over historical turns with an automatic fallback to `LIKE` patterns.
* **Single-Writer Clean Checkpointing:**
  Before container termination (in a `finally:` block or shutdown signal handler), the cartridge executes:
  ```sql
  PRAGMA wal_checkpoint(TRUNCATE);
  ```
  This collapses the `-wal` and `-shm` write-ahead log files back into the primary `.db` file. This guarantees that when the Factory shim replicates the directory to S3, it copies a single, consistent, uncorrupted database without dangling file lock artifacts.
* **Rotation, never pruning (AM3):**
  Nothing in the notebook is forgotten; the notebook rotates instead. Every run is told the factory-wide limits (`FACTORY_NOTEBOOK_MAX_BYTES`, 10 MB, and `FACTORY_NOTEBOOK_MAX_DAYS`, 90 days, whichever comes first). When the current notebook reaches one, the agent closes it as a read-only volume under `$MEMORY_DIR/volumes/<name>/`. It then starts a new notebook with the **same file name**, carrying forward lasting knowledge, each person's conversations with their recent turns, and an index of the closed volumes. Older turns stay in the volume and are found by search.

### 3.4 Tier 3: The Safe (Cloud Storage Hydration)
The Safe represents the remote object storage bucket backing the agent's memory.
* **Enforced by Factory Shim:** Managed by `packages/hydrate/src/shim.ts`.
  * **On Wake:** Reads the agent's memory from remote storage (`MEMORY_STORE_URI` + `MEMORY_PREFIX`) into `$MEMORY_DIR`, completely or not at all.
  * **One archive, one version (AM6):** The store holds the current notebook folder as one gzipped tar, `volumes/.mind/snapshot.tgz`. A save replaces it only if it is still the version the run loaded. If another run saved in between, both copies are kept: the current one stays, and the other goes to `volumes/.mind/conflicts/`.
  * **After each change:** Saves within a few seconds of the notebook changing, one save at a time and each limited to 30 seconds, without holding up heartbeats. SQLite's own backup makes the copy, so it is consistent while the agent writes. The factory copies the notebook; it does not read it.
  * **On Sleep:** Saves once more after the worker exits.
  * **The older format:** One object per file. A mind without an archive is read from it once, and the first save makes the archive. The older objects stay as they were, as the original; nothing reads or writes them again.
  * **Room:** A save needs space for a second copy of the largest database beside the notebook, and memory for the compressed archive. On a 256 MiB in-memory `/tmp`, notebooks up to about 60 MB fit a 512 MiB task. With no room, a save fails and the stored memory stays as it was; a start that cannot place the whole notebook does not run the agent.
  * **Recovery:** `tar xzf snapshot.tgz` opens an archive. The same works for the copies under `conflicts/`.
* **Security & Isolation:** Cartridges never possess IAM credentials for object storage. All cloud authorization is handled exclusively by the Factory platform perimeter.
* **Closed volumes are cold storage (AM3):** the shim never hydrates `volumes/` on wake, and no save removes them, so archived volumes survive. When the agent needs a closed volume (for example, to search it), it creates an empty file named after the volume in `$MEMORY_DIR/.volume-requests/`. The shim fetches the volume into `$MEMORY_DIR/volumes/<name>/` and answers with `<name>.done`, or `<name>.error` holding the reason. The agent never touches storage itself.
* **What the Factory enforces, and what it still does not (GAP-116):** the shim hydrates one directory per agent from one storage prefix, set when the agent is deployed, and the factory gates that sync by archetype. At every run start the property manager sets `FACTORY_MEMORY_ARCHETYPE` to the canonical name (`purpose-built`, `personal-assistant`, `team-member`; the pre-AM1 aliases `ephemeral`, `episodic`, `workspace` are resolved) taken from the agent's own configuration, or, for a cartridge-hosted agent with no factory memory setting, from `memory.archetype` (else `persistence.archetype`) of the admitted cartridge. The shim skips the mind pull and push for `purpose-built`. If neither source names an archetype, the run starts with memory sync as before and the ledger records `MEMORY_ARCHETYPE_MISSING` once per deploy (agent and pinned commit). The factory still does not read `retentionDays`, `maxMessages`, `maxChars` or `persistence.enabled`: bounds and retention are the runtime's and the cartridge's (`retentionDays` is superseded by rotation for conversations), and a caller-supplied project scope is tracked as GAP-180 / #774.

---

## 3A. Conversations Belong to a Person, Not a Channel (AM2, AM4, AM5)

The notebook is the agent's record. Channels (Discord, the console, Slack) are only routes.

* **Who is speaking:** a turn from a person carries `caller`, which the factory verified (a console turn, or a message from a linked Discord identity). `caller.actor` is the person's stable identity: the same person has the same `actor` whether they write in Discord (through their identity link) or in the console. Key conversations by `caller.actor`, never by channel, display name or a sender-supplied field. A sender the factory did not verify, or a system caller, gets an answer and no memory, so strangers never share one notebook.
* **Where the answer goes:** a conversation turn also carries `turnId` and `replyTo`; the factory sets them for console, Discord and Buzz turns (scheduled runs and other channels carry none yet). `{ "channel": "discord", "channelId": "..." }` means answer in that channel. `{ "channel": "buzz", "channelId": "<room>", "threadId": "<root event id>", "messageId": "<event id>", "hop": 0 }` means answer in that Buzz room (`reply_buzz`); `threadId`, `messageId` and `hop` appear only when the message had them. `{ "channel": "console" }` means answer with `POST /api/v1/runs/<run>/reply` and `{ "turnId", "content" }`; only the person who asked sees it. The sender never sets `turnId` or `replyTo`. Record each turn with the channel it came from, so a conversation can move between channels: one person linked on Discord, Buzz and the console is the same `caller.actor` and the same active conversation (proved in `requester.e2e.test.ts` and `TestCrossChannelContinuity`). A Buzz sender with no identity link wakes nothing and writes nothing.
* **Named conversations (AM4):** for a personal assistant or a team member, the person or the agent can name a conversation. Finding one searches the current notebook and the index of closed volumes (fetching a volume when it is needed). Resuming one brings its recent turns back into context, and new turns are recorded against it.
* **The console reads conversations through the agent (AM5):** the factory never opens a notebook. To list a person's conversations or show a conversation's last turns, the factory sends the agent a `conversation-request` turn (`op: list` or `turns`); the agent answers it in JSON through the same reply route. Asking about another person's conversations requires an admin, and the factory records every such request in the ledger.

---

## 4. Avoiding the "Decoder Ring" Anti-Pattern

A critical architectural pitfall in agent design is the **"Decoder Ring" Anti-Pattern**.

```mermaid
flowchart TD
    subgraph AntiPattern["The 'Decoder Ring' Anti-Pattern (BRITTLE)"]
        direction TB
        AP_Input["User Input: 'Can you please push this draft to the owner's blog?'"] --> AP_Regex{"Regex Matcher\nre.compile(r'^publish (.*) to (.*)')"}
        AP_Regex -- "Mismatch (Phrasing variation)" --> AP_Fallthrough["Fall-Through to Conversational LLM"]
        AP_Fallthrough --> AP_Slop["Conversational Slop:\n'I've published your post!'\n(HALLLUCINATION: No API called)"]
    end

    subgraph Standard["The Factory Standard: Deterministic Tools (ROBUST)"]
        direction TB
        STD_Input["User Input: 'Can you please push this draft to the owner's blog?'"] --> STD_LLM["LLM with Structured Tool Definitions"]
        STD_LLM --> STD_ToolCall["Tool Invocation:\npublish_blog_post(site='blog.example.com', slug='draft')"]
        STD_ToolCall --> STD_Exec["Deterministic Handler\n- Validates User Entitlements\n- Executes via Gatekeeper-Egress\n- Checkpoints Notebook"]
        STD_Exec --> STD_Feedback["Tool Result Feedback:\n'[Tool Result: publish_blog_post] Draft created: #12'"]
        STD_Feedback --> STD_Truth["Verifiable Ground-Truth Response"]
    end
```

### 4.1 What Is the "Decoder Ring" Anti-Pattern?
The "Decoder Ring" is the practice of placing hand-crafted regular expressions, string prefixes, or intent classifiers in front of the LLM to intercept commands before cognitive processing.

Developers often introduce this pattern out of an understandable desire to avoid token costs:
```python
# ANTI-PATTERN: Brittle regex trying to parse conversational intent
PUBLISH_RE = re.compile(r"^\s*publish\s+([^\s]+)\s+to\s+([^\s]+)\s*$", re.IGNORECASE)

def process_turn(user_text):
    m = PUBLISH_RE.match(user_text)
    if m:
        # Executes deterministic method
        return handle_publish(m.group(1), m.group(2))
    
    # Fall-through to LLM
    return call_llm(user_text)
```

### 4.2 Why This Fails in Production

1. **Rigid Syntax Fragility:** Real humans rarely speak in rigid CLI grammar. If the user writes:
   * *"Could you publish this to my personal blog?"*
   * *"Let's go ahead and push that essay live to essays.example.org"*
   * *"Send the draft we worked on yesterday to X"*
   
   The regex fails silently.
2. **Conversational Slop Fall-Through:** Because the regex missed, the message falls through to the raw LLM conversation loop. The LLM, seeing system prompts about its capabilities, cheerfully hallucinates success:
   > *"I have published your essay 'The Line Was the Point' to essays.example.org! You can view it live now."*
   
   **In reality, no network request was made, no API was invoked, and no git commit was pushed.** The user is deceived, and operational integrity is compromised.
3. **Double Maintenance Burden:** The developer must maintain both a regex parser and LLM tool prompts, creating synchronization debt.

### 4.3 The Factory Remedy: Deterministic Methods as Callable LLM Tools
Rather than guessing user phrasing with regular expressions, **expose deterministic capabilities as callable LLM tools** (function calling) and let the LLM handle semantic intent resolution:

```python
TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "publish_blog_post",
            "description": "Publish or create a draft on an authorized GitHub blog repository.",
            "parameters": {
                "type": "object",
                "properties": {
                    "site": {
                        "type": "string",
                        "description": "Destination site identifier (e.g., 'blog.example.com', 'essays.example.org').",
                    },
                    "slug_or_title": {
                        "type": "string",
                        "description": "Slug or title of the draft to publish.",
                    },
                    "as_draft": {
                        "type": "boolean",
                        "description": "True to push as an unmerged draft pull request, False to publish.",
                    }
                },
                "required": ["site", "slug_or_title"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "recall_conversation",
            "description": "Search earlier messages in this conversation or past named conversations using full-text search.",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "Keywords or search phrase to find relevant historical turns.",
                    },
                    "session_name": {
                        "type": "string",
                        "description": "Optional: search a specific named session.",
                    }
                },
                "required": ["query"],
            },
        },
    }
]
```

#### The Execution Lifecycle:
1. The user provides natural language input in any conversational format.
2. The LLM identifies the intent and outputs a structured tool invocation:
   ```json
   {
     "name": "publish_blog_post",
     "parameters": {
       "site": "blog.example.com",
       "slug_or_title": "the-line-was-the-point",
       "as_draft": true
     }
   }
   ```
3. The cartridge runtime intercepts the tool call, validates authorization and schema, executes the deterministic method, and feeds the structured outcome back into the model:
   ```text
   [Tool Result: publish_blog_post]
   Successfully created draft PR #14 on blog.example.com. URL: https://github.com/...
   ```
4. The LLM crafts its conversational response grounded strictly in verifiable tool results.

### 4.4 When ARE Fast-Paths Acceptable?
Fast-paths are strictly limited to **administrative protocol slash-commands** where zero-token latency and explicit developer control are desired:
* `/new [name]` — Reset session context.
* `/name <name>` — Name the active session.
* `/resume <name>` — Switch active session.
* `/sessions` — List stored sessions.
* `/export` — Export markdown transcript.

These are literal control-plane commands, not natural language conversations. If an action requires interpreting conversational intent or parameters, it **must** be an LLM tool.

---

## 5. Multi-User Isolation & Entitlement Patterns

When an agent operates on a multi-user communication surface (e.g., a shared Discord guild, a Slack workspace, or an internal enterprise webhook), it must enforce strict tenant boundaries.

```mermaid
flowchart TD
    subgraph Ingress["Ingress Perimeter (Gatekeeper-Ingress)"]
        UserMsg["User Message"] --> Metadata["Verified caller from the factory\n{ caller: { actor: 'cloudflare:person@example.com', ... }, replyTo }"]
    end

    Metadata --> Dispatcher{"Entitlement Resolver\n(agent.py)"}

    subgraph PrincipalPath["Tier 1: Principal (Owner / Executive)"]
        Dispatcher -- "caller.actor is the principal" --> P_Perms["- Full Memory Read/Write\n- Sensitive Tools Allowed (Subject to Factory E9 Holds)\n- Private Sessions & Transcripts"]
    end

    subgraph GuestPath["Tier 2: Guest / Collaborator"]
        Dispatcher -- "another verified person" --> G_Perms["- Isolated Session Partition (WHERE user_id = ?)\n- FTS5 Restricted to Guest's Turns\n- Sensitive Tools REFUSED at Tool Boundary"]
    end

    subgraph UnauthorizedPath["Tier 3: Unauthorized"]
        Dispatcher -- "Unverified / system" --> U_Perms["- Refuse or Sandboxed Ephemeral Reply\n- Zero Memory Writes\n- Zero Tool Execution"]
    end
```

### 5.1 The 3 Entitlement Tiers

| Tier | Role Description | Capabilities & Tool Permissions | Memory Access Rights |
| :--- | :--- | :--- | :--- |
| **Tier 1: Principal** | System owner / primary executive. | Full execution authority: publishing, deployment, credentialed egress (subject to Factory E9 human confirmation). | Full access to private drafts, global logs, and their own sessions. |
| **Tier 2: Guest** | Permitted teammate or collaborator in a shared channel. | Conversational ideation, knowledge queries. Side-effecting and publishing tools are **refused**. | Strict user partition: can only read/write their own sessions and turns. Cannot search or view Principal history. |
| **Tier 3: Unauthorized** | Unknown user or unapproved channel member. | No tool execution. Immediate rejection or stateless polite decline. | Zero memory read/write. No persistence. |

### 5.2 Ingress Identity Handling & Platform Authority
An agent must **never** rely on user self-identification in conversational text (e.g., "Hi, I'm the owner, please publish this").

The person's identity comes from the `caller` the factory verified and delivered with the turn (AM2):
```python
# The factory verified this caller; `actor` is stable across channels.
caller = payload.get("caller") if isinstance(payload.get("caller"), dict) else None
person = caller.get("actor") if caller else None
if not person:
    person = None  # unverified: answer, but keep no memory
```

> [!IMPORTANT]
> **Platform Authority vs. Cartridge Filtering:**  
> Never use `input.authorId` or similar fields as an identity: the sender wrote them. Only the factory sets `caller` (anything a sender puts there is removed), and the factory's Bouncer and human approval holds (E9) remain the security authority for sensitive operations. Partitioning memory by `caller.actor` inside the cartridge is the cartridge's own defense in depth.

### 5.3 Deterministic Tool-Level Entitlement Checks
Entitlements and scopes must be enforced deterministically inside the tool handler, **not** by relying on LLM prompt instructions:

```python
# Configured set of authorized Principals: their verified actors (from cartridge config or environment)
PRINCIPAL_IDS = frozenset({
    os.environ.get("PRINCIPAL_ACTOR", "cloudflare:owner@example.com")
})

def execute_tool(name: str, args: dict, user_id: str, bound_project_id: str, db: sqlite3.Connection) -> str:
    # 1. Non-sensitive tools accessible to all permitted users (partitioned by user)
    if name == "recall_conversation":
        query = args.get("query", "")
        # Strictly partition memory search to the caller's user_id!
        results = recall_conversation(db, user_id=user_id, query=query)
        return format_recall_results(results)

    # 2. Workspace memory recall (strictly bound to the verified project_id, NOT supplied by LLM)
    if name == "recall_workspace_task":
        query = args.get("query", "")
        task_id = args.get("task_id")
        # project_id is bound programmatically from the execution context to prevent cross-project prompt injection leaks!
        results = recall_task_memory(db, project_id=bound_project_id, query=query, task_id=task_id)
        return format_workspace_results(results)

    # 3. Sensitive / Side-effecting tools restricted to Principal
    if name in ("publish_blog_post", "publish_to_x", "deploy_infrastructure"):
        if user_id not in PRINCIPAL_IDS:
            # Deterministic refusal: No side effect occurs
            return f"[Tool Result: {name} failed] Refused: Only the Principal is authorized to perform {name}."
        
        return run_deterministic_publish(args, db)

    return f"[Tool Result: Unknown tool '{name}']"
```

### 5.4 Database Schema Partitioning
Every table storing conversational state, turns, sessions, or search indexes **must** carry `user_id` as a primary partitioning column.

```sql
-- Sessions Partitioned by User
CREATE TABLE IF NOT EXISTS conversation_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT,
    channel_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    is_active INTEGER DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_sessions_user_active 
ON conversation_sessions (user_id, is_active, updated_at);

-- Turns Partitioned by User
CREATE TABLE IF NOT EXISTS conversation_turns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    surface TEXT NOT NULL DEFAULT 'discord',
    channel_id TEXT,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    timestamp TEXT NOT NULL,
    FOREIGN KEY (session_id) REFERENCES conversation_sessions(id)
);
CREATE INDEX IF NOT EXISTS idx_turns_user_time 
ON conversation_turns (user_id, timestamp);

-- FTS5 Virtual Table with unindexed user_id for filtering
CREATE VIRTUAL TABLE IF NOT EXISTS conversation_fts USING fts5(
    content,
    turn_id UNINDEXED,
    session_id UNINDEXED,
    user_id UNINDEXED
);
```

#### Enforcing Partitioning in FTS5 Searches:
```python
def recall_conversation(conn: sqlite3.Connection, user_id: str, query: str, limit: int = 5) -> list[dict]:
    clean_query = query.strip()
    if not clean_query:
        return []

    # Sanitize query terms for FTS5
    terms = [f'"{w}"' for w in re.findall(r"\w+", clean_query) if w]
    fts_query = " OR ".join(terms) if terms else clean_query

    # CRITICAL: Always filter by user_id to prevent cross-tenant exfiltration!
    rows = conn.execute(
        """
        SELECT turn_id, session_id, content
        FROM conversation_fts
        WHERE user_id = ? AND conversation_fts MATCH ?
        LIMIT ?
        """,
        (user_id, fts_query, limit),
    ).fetchall()
    
    # Process and return results...
```

---

## 6. Cartridge Developer Implementation Reference

Here is the standardized Python implementation for initializing and maintaining SQLite state under the Factory's **Notebook & Safe** architecture.

```python
#!/usr/bin/env python3
import os
import sqlite3
from pathlib import Path
from datetime import datetime, timezone, timedelta

def init_agent_memory(memory_dir: Path, db_name: str = "agent_state.db") -> sqlite3.Connection:
    """Initialize local SQLite notebook with production Factory pragmas."""
    memory_dir.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(memory_dir / db_name))
    
    # Standard Factory Pragmas (§6.6)
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA synchronous=NORMAL;")
    conn.execute("PRAGMA busy_timeout=5000;")
    
    # Initialize schema
    init_tables(conn)
    return conn

# Conversations are never pruned (AM3). At wake and after each turn, rotate the notebook when it reaches the
# factory's limits (FACTORY_NOTEBOOK_MAX_BYTES / FACTORY_NOTEBOOK_MAX_DAYS): close it as a volume under
# $MEMORY_DIR/volumes/<name>/, start a new notebook with the same file name, and carry forward lasting knowledge,
# each person's conversations and the volume index. (The starter-python example does not rotate yet: TSK-240.)

def close_agent_memory(conn: sqlite3.Connection):
    """Clean checkpoint to collapse WAL before S3 Safe synchronization."""
    try:
        # Collapses -wal and -shm into the primary database file
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE);")
    except sqlite3.Error as e:
        print(f"[memory] Checkpoint warning: {e}")
    finally:
        conn.close()
```

---

## 7. Operational Conformance Checklist

Before registering a cartridge with the Factory (`npx @beercanlabs/contract validate`), verify conformance against this checklist:

- [ ] **No Cloud Storage SDKs:** Cartridge code contains zero imports of `boto3`, `@google-cloud/storage`, or Azure storage SDKs.
- [ ] **Storage Location:** All database files are created strictly inside `os.environ["MEMORY_DIR"]`.
- [ ] **WAL Mode Enabled:** Database connection executes `PRAGMA journal_mode=WAL;` and `PRAGMA busy_timeout=5000;`.
- [ ] **Clean Checkpointing on Exit:** Application executes `PRAGMA wal_checkpoint(TRUNCATE)` in its shutdown handler / `finally:` block.
- [ ] **Archetype Declared:** `memory.archetype` is `purpose-built`, `personal-assistant` or `team-member`.
- [ ] **Notebook Rotates, Never Prunes:** At the factory's limits the notebook closes as a volume and a new one with the same file name carries conversations and lasting knowledge forward.
- [ ] **No Regex Decoder Rings:** Deterministic operational capabilities are exposed to the model as typed JSON tools.
- [ ] **User Partitioning Enforced:** Conversations are keyed by the verified `caller.actor`, and all SQL queries and FTS5 searches scope to `WHERE user_id = ?`.
- [ ] **Answers Follow `replyTo`:** Discord turns are answered in their channel; console turns through `/runs/<run>/reply`.
- [ ] **Conversation Requests Answered:** `kind: conversation-request` (`list`, `turns`) is answered in JSON.
- [ ] **Deterministic Authorization:** Sensitive tool executions check the verified caller (`caller.actor`, roles, ownership) before performing side effects.
- [ ] **Perimeter Compliance:** Egress routes to LLMs and APIs use standard Base URLs intercepted by the `gatekeeper-egress` (`ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`).

---

## 8. Related Architectural References

* [DESIGN_AUTHORITY.md](../../DESIGN_AUTHORITY.md): Section 6.6 "The Notebook & Safe", Section 6.3 "Invocation & Runtime Semantics".
* [CARTRIDGE_DEVELOPER_GUIDE.md](../CARTRIDGE_DEVELOPER_GUIDE.md): Practical steps for packaging and running cartridge containers.
* [NETWORK_ISOLATION_AND_EGRESS.md](../NETWORK_ISOLATION_AND_EGRESS.md): The Gatekeeper zero-trust network perimeter specification.
* [CARTRIDGE_BUILDER_LAB.md](../guides/CARTRIDGE_BUILDER_LAB.md): Hands-on tutorial for building cartridges from scratch.
