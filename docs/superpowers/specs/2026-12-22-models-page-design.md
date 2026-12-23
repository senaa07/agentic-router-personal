# Models page like LM Studio, and faster local models

The owner asked for an interface "more similar to LM Studio" and for efficiency. Structure and behaviour follow LM Studio 0.3/0.4; colours, icons and words are our own (no LM Studio logo, name or artwork).

## Interface

1. **Icon rail**, far left, always there, 48 px: Chat, Discover, My Models; at the bottom Downloads (with a ring or count while one runs) and Settings. Tooltips, `aria-current`. Chat is the app as it is today, with its session sidebar. The view lives in the address (`#/discover`, `#/models`), so back and reload work. A run, a draft and an open search survive a change of view.
2. **Discover**, full page: search on top, sort, "Fits this computer" filter, how many results are shown. Left: result rows as cards (name, author, weights, downloads, likes, date, capabilities). Right: the model, with ONE download option chosen in a list (recommended one first and preselected; quantization, size, bits, fit badge), one big "Download 18.6 GB" button that turns into progress, then "Use in chat"; then the specs; then the model card, which folds. No table of 27 rows any more: the options open on demand.
3. **My Models**, full page: a table (architecture, weights, name with publisher, quantization, size, modified, state) with filter and sorting by column, and per row: load or eject, gear (load settings), more (use in chat, open on Hugging Face, delete). On top: number of models, disk used and free, memory in use by loaded models as a bar out of this computer's RAM.
4. **Load settings** dialog (gear, and in the loader): context length as a slider over CONTEXT_SIZES up to the model's maximum with the number next to it, "Keep in memory" (KEEP_ALIVE), an estimate of the memory at that size (weights + context x bytesPerToken) against the RAM in the FIT colours, a line about 32k for agent work. Buttons: Cancel, Save, Load model.
5. **Model loader** in the chat: the pill next to the message box opens a dialog in the middle: type to filter, then the providers' models, grouped; local ones as rows with architecture, weights, quantization, size and a dot when in memory. Arrow keys, Enter and Escape work. Choosing a local model that isn't in memory also loads it (LM Studio does that), with the progress state in the pill; nothing loads just by opening. Next to the pill, for a local model in memory: eject and gear buttons. Switching the provider keeps its confirmation.
6. **Under each answer of a local model**: tokens per second, tokens, time to first token.
7. **Downloads** popover from the rail: name, bar, done of total, speed, time left, stop, resume, remove.
8. Settings > Local models goes away; the entry opens My Models.

Narrow windows: Discover shows the list or the model, with a back button; the table drops columns. Light and dark. Everything reachable by keyboard.

## Efficiency

- Done: the changing first line of the CLI's prompt is off, so a new chat reuses the start of the prompt (measured 71 -> 11,988 of 21,000 characters).
- A model stays in memory for 30 minutes instead of 5 (choice per model), and choosing one loads it at once: no wait at the first message.
- `prepare()` runs twice per message (context cap, then the run): the second one uses the first one's answer when nothing changed.
- State goes out when it changes, not on a timer; the page asks only while My Models or the loader is visible.
- Speed shown, so the owner can see what a setting does.

## Not now

Speculative decoding (Ollama has no setting per request), GPU layers (all on the GPU on this Mac), split view, own server page.
