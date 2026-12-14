import { UpdateSettingsSchema, VerifyProviderSchema, type IncomingMessgageType, type OutgoingMessageType } from "commons/types";
import { invalid } from "../middleware/validate";
import { getAdapter } from "../adapters/index";
import { getSettings, PROVIDERS, toClientSettings, updateSettings } from "../services/settings/settings";

export async function changeSettings(msg: Extract<IncomingMessgageType, { type: "update-settings" }>): Promise<OutgoingMessageType> {
    const { success, data, error } = UpdateSettingsSchema.safeParse(
        msg.payload,
    );
    if (!success) {
        throw invalid(msg.type, error);
    }

    return {
        type: "settings",
        payload: {
            settings: toClientSettings(await updateSettings(data)),
        },
    };
}

export async function verifyProvider(msg: Extract<IncomingMessgageType, { type: "verify-provider" }>): Promise<OutgoingMessageType> {
    const { success, data, error } = VerifyProviderSchema.safeParse(
        msg.payload,
    );
    if (!success) {
        throw invalid(msg.type, error);
    }

    const provider = PROVIDERS[data.provider];
    const key = (await getSettings()).apiKeys[data.provider];
    let result: { ok: boolean; message: string };
    if (key && provider.verifyKey) {
        result = await provider.verifyKey(key);
    } else if (key) {
        result = {
            ok: true,
            message: `Key saved. ${provider.name} keys can't be verified from here yet.`,
        };
    } else {
        // No key: report how the provider's agent is signed in instead (e.g. Claude Code login)
        const account = getAdapter(provider.agents[0]!).account;
        result = account
            ? await account()
            : {
                  ok: false,
                  message: `No ${provider.name} API key set.`,
              };
    }

    return {
        type: "provider-verified",
        payload: { provider: data.provider, ...result },
    };
}
