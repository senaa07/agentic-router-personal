// Puts every chat back into its session document, for the version before storage 2. Stop the app first.
//   bun run apps/backend/scripts/chats-to-v1.ts
import { join } from "node:path";
import mongoose from "mongoose";
import { chatsToV1 } from "../src/services/chat/migrate";

// Bun loads .env only from the folder it starts in
const url = process.env.DB_URL ?? (await Bun.file(join(import.meta.dir, "../.env")).text().catch(() => "")).match(/^DB_URL=["']?([^"'\n]+)/m)?.[1];
if (!url) throw new Error("Set DB_URL.");
await mongoose.connect(url);
const { restored, refused } = await chatsToV1();
console.log(`Chats put back: ${restored}`);
for (const r of refused) console.log(`Left as it is, chat ${r.id}: ${r.reason}`);
await mongoose.disconnect();
process.exit(refused.length ? 1 : 0);
