import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The app's data folder for the tests: a temporary one, so a test never writes into the repository's .AgenticRouter
const root = mkdtempSync(join(tmpdir(), "ar-test-root-"));
process.env.AGENTICROUTER_ROOT = root;
process.on("exit", () => rmSync(root, { recursive: true, force: true }));

// No test reaches this computer's Ollama or Hugging Face: a test that needs one starts a fake
process.env.OLLAMA_HOST = "127.0.0.1:1";
process.env.HF_ENDPOINT = "http://127.0.0.1:1";
