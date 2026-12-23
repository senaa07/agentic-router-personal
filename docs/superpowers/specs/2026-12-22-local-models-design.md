# Local models: find, download and use open models

**Why.** The owner wants open models next to Claude and Codex, found and downloaded inside the app the way LM Studio does it: search Hugging Face, see the specs, download, then pick the model in the chat. Ollama runs them.

**Rule.** Only models that are on this computer can be picked in the chat.

## Approaches

| | Trade-off |
| --- | --- |
| **A. Claude's agent on top of Ollama (chosen)** | Ollama speaks Claude's API format (`/v1/messages`). The existing agent, approvals, sandbox, steps, undo and memory all work. Little new code. |
| B. Codex `--oss` | Codex can't ask before each change in this app, so local models would lose the approval cards. |
| C. An own agent loop on `/api/chat` | Full control, but tools, approvals and sandbox would have to be written a second time. |

Tried for real on 22 December 2026: `qwen3.5:9b` read a file, fixed a bug in it and explained it, in 17 s, with no request to Anthropic. The spike showed three things the adapter must correct:
- The agent assumes a 200,000-token window. The real one was 16,384. Ollama drops the start of a longer prompt without an error.
- It reports a made-up cost ($0.03).
- With the owner's own `~/.claude` plugins and all tools the prompt is far too large. With six tools and project settings only it is about 2,800 tokens.

## Facts used

- Search: `GET https://huggingface.co/api/models?search=&filter=gguf&sort=trendingScore|downloads|likes|lastModified&limit=20&expand[]=gguf&expand[]=downloads&expand[]=likes&expand[]=tags&expand[]=lastModified&expand[]=gated&expand[]=pipeline_tag`. Next page: the `cursor` in the `Link` header. 500 requests per 5 minutes without an account.
- Details: `GET /api/models/<repo>?blobs=true` gives `gguf.{total,architecture,context_length,chat_template}`, `cardData.{license,base_model,language}`, `siblings[].{rfilename,size}`. **`gguf.total` in both is a size in bytes for some repositories and a number of weights for others: don't show it as the number of weights without checking it against the file sizes.** Model card: `/<repo>/raw/main/README.md`.
- Download: Ollama `POST /api/pull {"model":"hf.co/<repo>:<tag>"}` streams JSON lines (`status`, `digest`, `total`, `completed`, or `error`). Closing the connection stops it; pulling again goes on where it stopped.
- Installed: `GET /api/tags`, `POST /api/show {"model"}` (`capabilities`, `model_info["<arch>.context_length"]`, `general.parameter_count`), `GET /api/ps` (loaded, with `context_length` and `size_vram`), `GET /api/version`, `DELETE /api/delete {"model"}`.
- A context size per model: `/v1/messages` takes none. `POST /api/create {"model":"agenticrouter/<slug>:<size>","from":"<model>","parameters":{"num_ctx":N},"stream":false}` makes a copy that shares the weights. Tried with a GGUF model; not tried with an MLX (safetensors) one.
- The agent takes the real window from `CLAUDE_CODE_MAX_CONTEXT_TOKENS`.

## Behaviour

**Settings > Local models**, two tabs:
- **Discover**: search with sort; a list on the left, the chosen model on the right: author, downloads, likes, updated, license, architecture, context length, capabilities, and its files (version, size, bits, "Runs well / Tight / Too big for this computer", one recommended, Download). Below it the model card. A gated model links to Hugging Face instead of a button.
- **Downloaded**: running downloads with progress, speed, time left, Stop, Resume, Remove; then installed models with specs, disk size, context size, memory while loaded, Use in chat, Delete (asks first). Models that Ollama already had are listed too. Free disk space and RAM are shown.
- Ollama missing or not running: one clear sentence with what to do, a link to ollama.com/download and Try again. Discover still works; Download is off.

**Chat**: the model menu next to the message box lists every provider's models in groups: Claude Code, Codex, Local models, Cursor (not available yet). A model of another provider switches the session first, through the existing confirmation, and is then set. The last entry of the local group is "Get more models...".

**Running**:
- A model with tool support works as an agent. One without tools only chats, and the menu says "Chat only".
- Embedding models are never offered.
- The context size is Ollama's own unless one is chosen in the app. Below 32k the app says that agent work needs more.
- No cost is shown; the window shown is the real one.
- No API key or Claude sign-in reaches Ollama, and nothing is sent to Anthropic.

**Disk**: a download that doesn't fit in the free space (with 2 GB to spare) is refused with both numbers.

## Not done

Models from other formats than GGUF, private or gated repositories, starting or installing Ollama, a queue of downloads that survives a restart (downloading again resumes), and models on another computer.
